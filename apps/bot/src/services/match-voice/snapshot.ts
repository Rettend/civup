import type { GatewayBotInfo, GatewaySocket } from './gateway.ts'
import { discordApi } from './discord-calls.ts'
import {
  collectGuildVoiceStates,
  GatewaySnapshotError,
  openWorkerGatewaySocket,
  VOICE_SNAPSHOT_TIMEOUT_MS,
} from './gateway.ts'

/** How long one server voice snapshot is shared between sessions that start together. */
export const VOICE_SNAPSHOT_FRESH_MS = 10_000
/** Discord allows one identify per 5 seconds per bucket; these connections always use shard 0, so one bucket. */
export const VOICE_SNAPSHOT_IDENTIFY_SPACING_MS = 5_000
/** Session starts kept back for anything else that uses the bot token. */
export const VOICE_SNAPSHOT_IDENTIFY_RESERVE = 50
/** Identifies allowed across the app in one hour; Discord allows 1,000 session starts a day. */
export const VOICE_SNAPSHOT_HOURLY_CAP = 35
const HOUR_MS = 60 * 60_000
const LEASE_MS = 8_000
const FAILURE_BACKOFF_MS = 30_000
const MAX_FAILURE_BACKOFF_MS = 30 * 60_000
const FATAL_BLOCK_MS = 6 * HOUR_MS
/** Authentication failed, or the intents are invalid or not allowed: retrying cannot help. */
const FATAL_CLOSE_CODES = new Set([4004, 4013, 4014])
/**
 * IDENTIFY must be sent within this long of claiming the gateway turn. The claim records the end of this window as
 * the send time, so the next identify anywhere waits five seconds from the latest moment this one could be sent.
 */
const IDENTIFY_SEND_WINDOW_MS = 1_000

/** Swappable in tests. */
export const voiceSnapshotDeps = {
  connect: openWorkerGatewaySocket as (url: string, timeoutMs: number) => Promise<GatewaySocket>,
  timeoutMs: VOICE_SNAPSHOT_TIMEOUT_MS,
}

/** User id to voice channel id for everyone in voice in the server. */
export type VoiceSnapshot = Map<string, string>

interface SnapshotEnv {
  DB: D1Database
  DISCORD_TOKEN: string
  /** The current time. Read at each decision, never taken from the event that started the work. */
  clock?: () => number
}

/** A snapshot taken within `freshMs` (by default the last few seconds), with when it was taken, or null. */
export async function readVoiceSnapshot(
  db: D1Database,
  guildId: string,
  now: number,
  freshMs = VOICE_SNAPSHOT_FRESH_MS,
): Promise<{ snapshot: VoiceSnapshot; takenAt: number } | null> {
  const row = await db
    .prepare(
      'SELECT voice_states, taken_at FROM match_voice_snapshots WHERE guild_id = ? AND taken_at >= ? AND taken_at <= ?',
    )
    .bind(guildId, now - freshMs, now + VOICE_SNAPSHOT_FRESH_MS)
    .first<{ voice_states: string; taken_at: number }>()
  return row ? { snapshot: new Map(JSON.parse(row.voice_states) as [string, string][]), takenAt: row.taken_at } : null
}

/**
 * A snapshot, or why there is none. `retryAt` is set when the gateway is only rate limited for a short while,
 * so the caller can wait for it instead of placing players without knowing who sits where. `fresh` is true when
 * this call read it from Discord rather than from the cache.
 */
export interface VoiceSnapshotResult {
  snapshot: VoiceSnapshot | null
  retryAt: number | null
  takenAt?: number
  fresh?: boolean
}

/** A caller's own limit on identifying: true to go ahead, or when it may try again (null for not soon). */
export type IdentifyPermission = true | { retryAt: number | null }

/** Rate limits that end within this long are waited out; anything longer counts as unavailable. */
export const VOICE_SNAPSHOT_SHORT_WAIT_MS = 2 * 60_000

const unavailable: VoiceSnapshotResult = { snapshot: null, retryAt: null }

/**
 * Reads who is in voice with one short gateway connection. Only one identify runs at a time across the app;
 * sessions that start together share its result. `mayIdentify` runs once this caller holds the gateway lease and
 * can refuse, for example when its own session already identified recently.
 */
export async function takeVoiceSnapshot(
  env: SnapshotEnv,
  guildId: string,
  mayIdentify: () => Promise<IdentifyPermission> = async () => true,
): Promise<VoiceSnapshotResult> {
  const db = env.DB
  const clock = env.clock ?? Date.now
  const soon = (retryAt: number | null): VoiceSnapshotResult => {
    const now = clock()
    return retryAt != null && retryAt - now <= VOICE_SNAPSHOT_SHORT_WAIT_MS
      ? { snapshot: null, retryAt: Math.max(retryAt, now + 1000) }
      : unavailable
  }
  try {
    const cached = await readVoiceSnapshot(db, guildId, clock())
    if (cached) return { snapshot: cached.snapshot, takenAt: cached.takenAt, retryAt: null }
    const now = clock()
    const blocked = await readBlock(db, now)
    if (blocked) return soon(blocked.kind === 'backoff' ? blocked.until : null)
    const holder = crypto.randomUUID()
    const lease = await db
      .prepare(
        `INSERT INTO match_voice_gateway (id, holder, lease_until, identified_at) VALUES (1, ?, ?, 0)
         ON CONFLICT(id) DO UPDATE SET holder = excluded.holder, lease_until = excluded.lease_until
         WHERE match_voice_gateway.lease_until <= ? AND match_voice_gateway.identified_at <= ?
           AND match_voice_gateway.blocked_until <= ?
         RETURNING holder`,
      )
      .bind(holder, now + LEASE_MS, now, now - VOICE_SNAPSHOT_IDENTIFY_SPACING_MS, now)
      .first<{ holder: string }>()
    if (!lease) {
      // Another server's coordinator holds the gateway turn or identified a moment ago.
      const gateway = await db
        .prepare('SELECT lease_until, identified_at FROM match_voice_gateway WHERE id = 1')
        .bind()
        .first<{ lease_until: number; identified_at: number }>()
      return soon(
        gateway ? Math.max(gateway.lease_until, gateway.identified_at + VOICE_SNAPSHOT_IDENTIFY_SPACING_MS) : now,
      )
    }
    try {
      const permission = await mayIdentify()
      if (permission !== true) return soon(permission.retryAt)
      const taken = await identifyForSnapshot(env, guildId, holder)
      if (!taken) return unavailable
      await db.prepare('UPDATE match_voice_gateway SET failures = 0 WHERE id = 1 AND holder = ?').bind(holder).run()
      return { snapshot: taken.snapshot, takenAt: taken.takenAt, fresh: true, retryAt: null }
    } catch (error) {
      if (error instanceof GatewaySnapshotError && error.skipped) throw error
      const until = await noteGatewayFailure(db, clock(), holder, error)
      console.warn('[match-voice] could not read who is in voice', { guildId }, error)
      return soon(until)
    } finally {
      await db.prepare('UPDATE match_voice_gateway SET lease_until = 0 WHERE id = 1 AND holder = ?').bind(holder).run()
    }
  } catch (error) {
    console.warn('[match-voice] could not read who is in voice; using player voice states instead', { guildId }, error)
    return unavailable
  }
}

async function readBlock(db: D1Database, now: number) {
  const gateway = await db
    .prepare('SELECT blocked_until, blocked_kind FROM match_voice_gateway WHERE id = 1')
    .bind()
    .first<{ blocked_until: number; blocked_kind: string | null }>()
  return gateway && gateway.blocked_until > now ? { until: gateway.blocked_until, kind: gateway.blocked_kind } : null
}

/**
 * Repeated failures wait longer each time before the next identify. A fatal close code stops identifies for hours.
 * Returns when a short backoff ends, or null when the gateway is out for longer.
 */
async function noteGatewayFailure(db: D1Database, now: number, holder: string, error: unknown) {
  const fatal =
    error instanceof GatewaySnapshotError && error.closeCode != null && FATAL_CLOSE_CODES.has(error.closeCode)
  const row = await db
    .prepare(`UPDATE match_voice_gateway SET failures = failures + 1 WHERE id = 1 AND holder = ? RETURNING failures`)
    .bind(holder)
    .first<{ failures: number }>()
  const failures = row?.failures ?? 1
  const wait = fatal
    ? FATAL_BLOCK_MS
    : Math.min(FAILURE_BACKOFF_MS * 2 ** Math.min(failures - 1, 10), MAX_FAILURE_BACKOFF_MS)
  await blockGateway(db, now + wait, fatal ? 'fatal' : 'backoff')
  if (fatal) {
    console.error('[match-voice] Discord refused the voice snapshot connection; not trying again for 6 hours', {
      closeCode: (error as GatewaySnapshotError).closeCode,
    })
    return null
  }
  return now + wait
}

async function blockGateway(db: D1Database, until: number, kind: 'backoff' | 'fatal' | 'reserve') {
  await db
    .prepare(
      `UPDATE match_voice_gateway SET blocked_kind = CASE WHEN ? >= blocked_until THEN ? ELSE blocked_kind END,
         blocked_until = MAX(blocked_until, ?) WHERE id = 1`,
    )
    .bind(until, kind, until)
    .run()
}
/** Forgets the cached snapshot, so the next placement reads voice again. */
export async function dropVoiceSnapshot(db: D1Database, guildId: string): Promise<void> {
  await db
    .prepare('DELETE FROM match_voice_snapshots WHERE guild_id = ?')
    .bind(guildId)
    .run()
    .catch(error => console.warn('[match-voice] could not drop the voice snapshot', { guildId }, error))
}

/** Adds the bot's own moves to the cached snapshot, so the next placement sees who it just moved. */
export async function recordVoiceMoves(db: D1Database, guildId: string, moves: [string, string][]): Promise<void> {
  if (!moves.length) return
  try {
    const row = await db
      .prepare('SELECT voice_states FROM match_voice_snapshots WHERE guild_id = ?')
      .bind(guildId)
      .first<{ voice_states: string }>()
    if (!row) return
    const states = new Map(JSON.parse(row.voice_states) as [string, string][])
    for (const [userId, channelId] of moves) states.set(userId, channelId)
    await db
      .prepare('UPDATE match_voice_snapshots SET voice_states = ? WHERE guild_id = ?')
      .bind(JSON.stringify([...states]), guildId)
      .run()
  } catch (error) {
    console.warn('[match-voice] could not add moves to the voice snapshot; dropping it', { guildId }, error)
    await db
      .prepare('DELETE FROM match_voice_snapshots WHERE guild_id = ?')
      .bind(guildId)
      .run()
      .catch(() => {})
  }
}
async function identifyForSnapshot(env: SnapshotEnv, guildId: string, holder: string) {
  const at = env.clock ?? Date.now
  const info = await discordApi<GatewayBotInfo>(env.DISCORD_TOKEN, 'read gateway info', 'GET', '/gateway/bot')
  const limit = info?.session_start_limit
  if (!info?.url || !limit) throw new Error('Discord returned no gateway address')
  if (limit.remaining <= VOICE_SNAPSHOT_IDENTIFY_RESERVE) {
    await blockGateway(env.DB, at() + Math.min(Math.max(limit.reset_after, 60_000), FATAL_BLOCK_MS), 'reserve')
    console.warn('[match-voice] few gateway session starts left; using player voice states until they reset', {
      remaining: limit.remaining,
      resetAfterMs: limit.reset_after,
    })
    return null
  }
  const socket = await voiceSnapshotDeps.connect(info.url, voiceSnapshotDeps.timeoutMs)
  // Checked and recorded right before IDENTIFY, so a lease that ran out during the lookup never identifies.
  const beforeIdentify = async () => {
    const time = at()
    const sendBy = time + IDENTIFY_SEND_WINDOW_MS
    const allowed = await env.DB.prepare(
      `UPDATE match_voice_gateway SET identified_at = ?,
         hour_count = CASE WHEN hour_start <= ? THEN 1 ELSE hour_count + 1 END,
         hour_start = CASE WHEN hour_start <= ? THEN ? ELSE hour_start END
       WHERE id = 1 AND holder = ? AND lease_until > ? AND identified_at <= ? AND blocked_until <= ?
         AND (hour_start <= ? OR hour_count < ?)
       RETURNING id`,
    )
      .bind(
        sendBy,
        time - HOUR_MS,
        time - HOUR_MS,
        time,
        holder,
        time,
        time - VOICE_SNAPSHOT_IDENTIFY_SPACING_MS,
        time,
        time - HOUR_MS,
        VOICE_SNAPSHOT_HOURLY_CAP,
      )
      .first()
    if (allowed == null) return false
    if (at() > sendBy) {
      // The database answered too late to send IDENTIFY in the claimed slot; this turn is spent.
      console.warn('[match-voice] the gateway turn was confirmed too late; skipping this voice snapshot', { guildId })
      return false
    }
    return true
  }
  const result = await collectGuildVoiceStates(
    socket,
    env.DISCORD_TOKEN,
    guildId,
    voiceSnapshotDeps.timeoutMs,
    beforeIdentify,
  )
  const takenAt = at()
  // An older snapshot never replaces a newer one.
  await env.DB.prepare(
    `INSERT INTO match_voice_snapshots (guild_id, voice_states, taken_at) VALUES (?, ?, ?)
     ON CONFLICT(guild_id) DO UPDATE SET voice_states = excluded.voice_states, taken_at = excluded.taken_at
     WHERE excluded.taken_at > match_voice_snapshots.taken_at`,
  )
    .bind(guildId, JSON.stringify(result.states), takenAt)
    .run()
  console.log('[match-voice] read who is in voice', {
    guildId,
    connected: result.states.length,
    identifyMs: result.identifyMs,
    sessionStartsLeft: limit.remaining - 1,
  })
  return { snapshot: new Map(result.states), takenAt }
}
