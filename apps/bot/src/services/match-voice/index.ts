import type { WriteOutcome } from './discord-calls.ts'
import type { IdentifyPermission, VoiceSnapshot, VoiceSnapshotResult } from './snapshot.ts'
import type { GameMode } from '@civup/game'
import { isTeamMode, slotToTeamIndex } from '@civup/game'
import { isDiscordApiError } from '../discord/index.ts'
import { canUseModCommands } from '../permissions/index.ts'
import { getSystemChannel } from '../system/channels.ts'
import {
  AUDIT_REASON,
  createChannelMessage,
  discordApi,
  discordWrite,
  editChannelMessage,
  MatchVoiceAbandonedError,
} from './discord-calls.ts'
import { dropVoiceSnapshot, readVoiceSnapshot, recordVoiceMoves, takeVoiceSnapshot } from './snapshot.ts'

export { matchVoiceDeps } from './discord-calls.ts'
export { voiceSnapshotDeps } from './snapshot.ts'

export const MATCH_VOICE_SETTING_KEY = 'system:match-voice'
export const MATCH_VOICE_POLL_INTERVAL_MS = 20_000
/** Players still not in voice this long after the draft started are checked less often. */
export const MATCH_VOICE_SLOW_POLL_AFTER_MS = 5 * 60_000
export const MATCH_VOICE_SLOW_POLL_INTERVAL_MS = 90_000
export const MATCH_VOICE_POLL_WINDOW_MS = 45 * 60_000
export const MATCH_VOICE_DELETE_DEADLINE_MS = 2 * 60 * 60_000
export const MATCH_VOICE_UNMUTE_WINDOW_MS = 7 * 24 * 60 * 60_000
export const MATCH_VOICE_UNMUTE_RETRY_MS = 5 * 60_000
const LINKS_KEY_PREFIX = 'match-voice:links:'
const PERMISSION_NOTE_PREFIX = 'match-voice:permission-note:'
const CATEGORY_CHANNEL_LIMIT = 50
const VOICE_RETRY_MS = 60_000
/** A grant whose write may still land is checked again after this long. */
export const MATCH_VOICE_RECHECK_MS = 30_000
/** After a write that may still land: clean reads 30 seconds and then two minutes later close the grant. */
const LATE_WRITE_CHECKS_MS = [MATCH_VOICE_RECHECK_MS, 2 * 60_000]
/** Failed permission removals are retried at most this far apart. */
const MAX_GRANT_RETRY_MS = 60 * 60_000
const VOICE_IDLE_MS = 6 * 60 * 60_000
const SESSION_IDENTIFY_SPACING_MS = 60_000
const SESSION_IDENTIFY_CAP = 5
/** A startable lobby reads voice again without a roster change only when its own last read is older than this. */
const PREP_REFRESH_MS = 2 * 60_000
const PREP_IDENTIFY_CAP = 2
/** Gateway connections per hour that lobbies may use before their draft; drafts keep the rest. */
const PREP_HOURLY_SHARE = 15
/** How old a stored voice snapshot may be for preparing a lobby. */
const PREP_SNAPSHOT_TRUST_MS = 2 * 60_000
/** A prepared lobby with no news for this long gives its War channels and access back. */
export const MATCH_VOICE_PREP_IDLE_MS = 5 * 60_000
const HOUR_MS = 60 * 60_000
const DISCORD_EPOCH = 1420070400000n

const VIEW_CHANNEL = 1n << 10n
const CONNECT = 1n << 20n
const MUTE_MEMBERS = 1n << 22n
const MOVE_MEMBERS = 1n << 24n
export const PLAYER_VOICE_PERMISSIONS = VIEW_CHANNEL | CONNECT | MUTE_MEMBERS | MOVE_MEMBERS

export interface MatchVoiceEnv {
  DB: D1Database
  KV: KVNamespace
  DISCORD_TOKEN: string
  /** The current time, read at each decision. */
  clock?: () => number
  /** Aborted once the coordinator gave up on the operation; no Discord change is sent after that. */
  signal?: AbortSignal
}

export interface MatchVoiceSetting {
  guildId: string
  categoryId: string
}

export interface MatchVoicePlayer {
  playerId: string
  room: string
}

export interface MatchVoiceInput {
  sessionId: string
  guildId: string | null
  matchId: string | null
  mode: GameMode
  phase: 'open' | 'draft' | 'swap' | 'active' | 'reported' | 'cancelled'
  epoch: string | null
  players: MatchVoicePlayer[]
  message: { channelId: string; messageId: string } | null
  endedAt?: number | null
  appVoice: boolean
  /** False when the host turned match voice channels off for this lobby. */
  matchVoice?: boolean
  /** True while an open lobby could start, so voice is prepared before the draft. */
  prepare?: boolean
}

export interface MatchVoiceLinks {
  guildId: string
  rooms: { room: string; channelId: string }[]
}

export interface MatchVoiceSyncResult {
  tracked: boolean
  links: MatchVoiceLinks | null
  pollAt: number | null
}

interface SessionRow {
  session_id: string
  guild_id: string
  category_id: string
  match_id: string | null
  mode: string
  name_prefix: string
  state: 'live' | 'lobby' | 'prepared' | 'ended' | 'done'
  players: string
  participants: string
  epoch: string | null
  epoch_at: number | null
  placed_epoch: string | null
  pending_moves: string
  poll_until: number | null
  afk_channel_id: string | null
  message_channel_id: string | null
  message_id: string | null
  created_at: number
  updated_at: number
  ended_at: number | null
  audit_done_at: number | null
  snapshot_at: number
  snapshot_count: number
}

interface ChannelRow {
  session_id: string
  room: string
  channel_id: string
  created_at: number
  deleted_at: number | null
  /** 1 for a server channel the session borrowed, 0 for a channel the bot created and deletes later. */
  reused: number
}

interface GrantRow {
  session_id: string
  player_id: string
  channel_id: string
  granted_at: number
  /** The player's own overwrite before the grant as JSON, or 'null' when there was none. Older grants on created channels have no value. */
  base: string | null
  /** The overwrite the bot wrote, as JSON with the allow bits it added. */
  applied: string | null
  /** 1 while a write for this grant may have landed without Discord confirming it. */
  uncertain: number
  /** Set once the grant was taken back but a late write could still land; the row stays until a later check. */
  revoked_at: number | null
  recheck_at: number | null
  /** Clean reads since the last write that may still land. */
  rechecks: number
  /** Failed removal attempts in a row; sets how long until the next one. */
  failures: number
}

interface UnmuteRow {
  guild_id: string
  user_id: string
  session_id: string
  actor_id: string
  entry_id: string
  created_at: number
  expires_at: number
  attempts: number
  next_attempt_at: number
}

interface Overwrite {
  id: string
  type: number
  allow: string
  deny: string
}

interface AuditEntry {
  id: string
  user_id?: string | null
  target_id?: string | null
  action_type: number
  changes?: { key: string; new_value?: unknown; old_value?: unknown }[]
  options?: { count?: string; channel_id?: string }
}

type PermissionProblem = 'create' | 'grant' | 'move' | 'audit' | 'unmute' | 'delete'

const PERMISSION_PROBLEMS: Record<PermissionProblem, string> = {
  create:
    'The bot could not create match voice channels. Give it Manage Channels and Manage Roles in the match voice category, and every permission that the category allows or denies for roles.',
  grant:
    'The bot could not give players voice permissions on their match channel. Give it Manage Roles, Mute Members and Move Members in the match voice category.',
  move: 'The bot could not move players into their match voice channel. Give it Move Members and Connect for the voice channels in this server.',
  audit: 'The bot could not read the audit log to undo mutes after matches. Give it View Audit Log.',
  unmute: 'The bot could not undo mutes that players set during matches. Give it Mute Members.',
  delete:
    'The bot could not delete finished match voice channels. Give it Manage Channels in the match voice category.',
}

export const MATCH_VOICE_BOT_PERMISSIONS = [
  { name: 'Manage Channels', bit: 1n << 4n },
  { name: 'Manage Roles', bit: 1n << 28n },
  { name: 'Move Members', bit: MOVE_MEMBERS },
  { name: 'Mute Members', bit: MUTE_MEMBERS },
  { name: 'View Audit Log', bit: 1n << 7n },
  { name: 'Connect', bit: CONNECT },
  { name: 'View Channels', bit: VIEW_CHANNEL },
] as const

export async function getMatchVoiceSetting(kv: KVNamespace): Promise<MatchVoiceSetting | null> {
  const value = (await kv.get(MATCH_VOICE_SETTING_KEY, 'json')) as Partial<MatchVoiceSetting> | null
  if (!value || !isSnowflake(value.guildId) || !isSnowflake(value.categoryId)) return null
  return { guildId: value.guildId, categoryId: value.categoryId }
}

export async function setMatchVoiceSetting(kv: KVNamespace, setting: MatchVoiceSetting | null): Promise<void> {
  if (!setting) await kv.delete(MATCH_VOICE_SETTING_KEY)
  else await kv.put(MATCH_VOICE_SETTING_KEY, JSON.stringify(setting))
}

export function isSnowflake(value: unknown): value is string {
  return typeof value === 'string' && /^\d{17,20}$/.test(value)
}

/** Each seated player's voice room: their team in team modes, one shared room in FFA and duels. */
export function matchVoicePlayers(mode: GameMode, slots: readonly (string | null)[]): MatchVoicePlayer[] {
  const players: MatchVoicePlayer[] = []
  slots.forEach((playerId, index) => {
    if (!playerId || players.some(player => player.playerId === playerId)) return
    const team = isTeamMode(mode) ? slotToTeamIndex(mode, index, slots.length) : null
    players.push({ playerId, room: team == null ? 'all' : `team:${team}` })
  })
  return players
}

export function matchVoiceRoomLabel(room: string): string | null {
  const team = /^team:(\d)$/.exec(room)
  return team ? `Team ${String.fromCharCode(65 + Number(team[1]))}` : null
}

export function matchVoiceChannelName(number: number): string {
  return `War ${number}`
}

const POOL_NAME = /^war (\d+)$/i

/** The number of a "War N" channel name, or null for other names. */
export function matchVoicePoolNumber(name: string | undefined): number | null {
  const match = POOL_NAME.exec(name?.trim() ?? '')
  return match ? Number(match[1]) : null
}

export interface PoolChannel {
  id: string
  number: number
}

/**
 * Orders the free "War N" channels each room could borrow, from a snapshot of everyone in voice. A room first
 * gets a channel where its team makes up at least half of the people, then the empty channels by number.
 */
export function planMatchVoiceRooms(input: {
  rooms: string[]
  players: readonly MatchVoicePlayer[]
  pool: readonly PoolChannel[]
  voice: ReadonlyMap<string, string>
}): Map<string, string[]> {
  const roomOf = new Map(input.players.map(player => [player.playerId, player.room]))
  const occupants = new Map<string, string[]>()
  for (const [userId, channelId] of input.voice) occupants.set(channelId, [...(occupants.get(channelId) ?? []), userId])
  const claims: { room: string; id: string; number: number; count: number }[] = []
  for (const channel of input.pool) {
    const people = occupants.get(channel.id) ?? []
    for (const room of input.rooms) {
      const count = people.filter(userId => roomOf.get(userId) === room).length
      if (count > 0 && count * 2 >= people.length) claims.push({ room, id: channel.id, number: channel.number, count })
    }
  }
  claims.sort(
    (a, b) => b.count - a.count || input.rooms.indexOf(a.room) - input.rooms.indexOf(b.room) || a.number - b.number,
  )
  const claimed = new Map<string, string>()
  const used = new Set<string>()
  for (const claim of claims) {
    if (claimed.has(claim.room) || used.has(claim.id)) continue
    claimed.set(claim.room, claim.id)
    used.add(claim.id)
  }
  const empty = [...input.pool]
    .sort((a, b) => a.number - b.number)
    .filter(channel => !occupants.get(channel.id)?.length)
    .map(channel => channel.id)
  return new Map(
    input.rooms.map(room => [room, [...(claimed.has(room) ? [claimed.get(room)!] : []), ...empty]] as const),
  )
}

interface EmbedField {
  name: string
  value: string
  inline?: boolean
}

const VOICE_MENTION_LINE = /\n?<#\d{17,20}>$/
const PLAYER_FIELD = /^(Team [A-Z]|Slots|Players)$/

function stripVoiceMentions(value: string): string {
  let result = value
  while (VOICE_MENTION_LINE.test(result)) result = result.replace(VOICE_MENTION_LINE, '')
  return result || value
}

/** Puts each voice channel on the last line of its team's field, or the first player column for a shared room. */
export function withMatchVoiceLinks(embeds: readonly unknown[], links: MatchVoiceLinks | null): unknown[] {
  if (embeds.length === 0) return [...embeds]
  const first = embeds[0] as { toJSON?: () => unknown }
  const embed = { ...((typeof first.toJSON === 'function' ? first.toJSON() : first) as Record<string, unknown>) }
  const fields = ((embed.fields as EmbedField[] | undefined) ?? []).map(field => ({
    ...field,
    value: PLAYER_FIELD.test(field.name) ? stripVoiceMentions(field.value) : field.value,
  }))
  for (const room of links?.rooms ?? []) {
    const label = matchVoiceRoomLabel(room.room)
    const field = fields.find(candidate =>
      label ? candidate.name === label : room.room === 'all' && PLAYER_FIELD.test(candidate.name),
    )
    if (field) field.value = `${field.value}\n<#${room.channelId}>`
  }
  if (embed.fields) embed.fields = fields
  return [embed, ...embeds.slice(1)]
}

export async function getMatchVoiceLinks(kv: KVNamespace, sessionId: string): Promise<MatchVoiceLinks | null> {
  const value = (await kv.get(`${LINKS_KEY_PREFIX}${sessionId}`, 'json')) as MatchVoiceLinks | null
  return value && Array.isArray(value.rooms) && typeof value.guildId === 'string' ? value : null
}

/** The voice channels to show on a drafting or active lobby message, or null. */
export async function matchVoiceLinksForMessage(
  kv: KVNamespace,
  lobby: { id: string; status: string },
): Promise<MatchVoiceLinks | null> {
  if (lobby.status !== 'drafting' && lobby.status !== 'active') return null
  try {
    return await getMatchVoiceLinks(kv, lobby.id)
  } catch (error) {
    console.warn('[match-voice] could not read voice links for lobby message', lobby.id, error)
    return null
  }
}

/**
 * Draft start opens a limited window for placing players. Reopening the lobby keeps rooms without grants. An open
 * lobby that could start prepares: it holds War channels and gives players access, without moving anyone.
 */
export async function syncMatchVoice(
  env: MatchVoiceEnv,
  input: MatchVoiceInput,
  now = Date.now(),
): Promise<MatchVoiceSyncResult> {
  const db = env.DB
  let existing = await readSession(db, input.sessionId)
  const voiceOn = !input.appVoice && input.matchVoice !== false
  const prepare = input.phase === 'open' && input.prepare === true && voiceOn
  const rearm =
    (existing?.state === 'done' || existing?.state === 'ended') &&
    voiceOn &&
    (prepare || (input.phase === 'draft' && input.epoch && input.epoch !== existing.epoch))
  // A lobby that fills again keeps its gateway budget; one that drafted since keeps only the spacing.
  const carried =
    rearm && prepare && existing
      ? { at: existing.snapshot_at, count: existing.epoch == null ? existing.snapshot_count : 0 }
      : null
  if (rearm && existing?.state === 'ended') existing = await rearmEndedSession(env, existing, now)
  else if (rearm) {
    // Voice was turned off and on again, or the lobby drafts again after its last match was cleaned up.
    await db.batch([
      db.prepare("DELETE FROM match_voice_sessions WHERE session_id = ? AND state = 'done'").bind(input.sessionId),
      db
        .prepare('DELETE FROM match_voice_channels WHERE session_id = ? AND deleted_at IS NOT NULL')
        .bind(input.sessionId),
    ])
    existing = await readSession(db, input.sessionId)
  }
  const terminal = input.phase === 'reported' || input.phase === 'cancelled' || input.matchVoice === false
  let trigger: PrepareTrigger = 'new'
  if (!existing) {
    const draft = input.phase === 'draft' && !!input.epoch
    if ((!draft && !prepare) || !voiceOn || !input.guildId) return { tracked: false, links: null, pollAt: null }
    const setting = await getMatchVoiceSetting(env.KV)
    if (!setting || setting.guildId !== input.guildId) return { tracked: false, links: null, pollAt: null }
    await db
      .prepare(
        `INSERT OR IGNORE INTO match_voice_sessions (session_id, guild_id, category_id, match_id, mode, name_prefix, state,
          players, participants, epoch, epoch_at, pending_moves, poll_until, message_channel_id, message_id, created_at, updated_at,
          snapshot_at, snapshot_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        input.sessionId,
        setting.guildId,
        setting.categoryId,
        input.matchId,
        input.mode,
        '',
        draft ? 'live' : 'prepared',
        JSON.stringify(input.players),
        JSON.stringify(input.players.map(player => player.playerId)),
        draft ? input.epoch : null,
        draft ? now : null,
        draft ? JSON.stringify(input.players.map(player => player.playerId).filter(isSnowflake)) : '[]',
        draft ? now + MATCH_VOICE_POLL_WINDOW_MS : null,
        input.message?.channelId ?? null,
        input.message?.messageId ?? null,
        now,
        now,
        carried?.at ?? 0,
        carried?.count ?? 0,
      )
      .run()
  } else {
    const finished = existing.state === 'ended' || existing.state === 'done'
    const state: SessionRow['state'] = finished
      ? existing.state
      : terminal
        ? 'ended'
        : input.phase === 'open'
          ? prepare
            ? 'prepared'
            : 'lobby'
          : 'live'
    const participants = [...new Set([...parseList(existing.participants), ...input.players.map(p => p.playerId)])]
    const epoch = state === 'live' && input.epoch ? input.epoch : existing.epoch
    const freshDraft =
      state === 'live' && (existing.state === 'lobby' || existing.state === 'prepared' || epoch !== existing.epoch)
    const epochAt = freshDraft ? now : (existing.epoch_at ?? now)
    const previous = new Map(parsePlayers(existing.players).map(player => [player.playerId, player.room]))
    const waiting = new Set(pendingMoves(existing).players)
    const pending = input.players
      .filter(({ playerId, room }) => freshDraft || previous.get(playerId) !== room || waiting.has(playerId))
      .map(player => player.playerId)
      .filter(isSnowflake)
    const players = JSON.stringify(input.players)
    const resetMoves = state !== 'live' || freshDraft || existing.players !== players
    // After a draft the lobby gets a new gateway budget but keeps the spacing between connections.
    const resetCount =
      freshDraft || (existing.state === 'live' && (state === 'prepared' || state === 'lobby')) || carried?.count === 0
    // Grants from a scrapped draft are taken back before the lobby prepares; until then the row stays a lobby.
    const reopen = state === 'prepared' && (existing.state === 'live' || existing.state === 'lobby')
    if (existing.state === 'prepared') trigger = existing.players !== players ? 'roster' : 'refresh'
    const update = db
      .prepare(
        `UPDATE match_voice_sessions SET state = ?, players = ?, participants = ?, match_id = COALESCE(?, match_id),
          epoch = ?, epoch_at = ?, pending_moves = COALESCE(?, pending_moves), poll_until = ?, message_channel_id = COALESCE(?, message_channel_id),
          snapshot_count = CASE WHEN ? THEN 0 ELSE snapshot_count END, snapshot_at = CASE WHEN ? THEN 0 ELSE snapshot_at END,
          message_id = COALESCE(?, message_id), ended_at = ?, updated_at = ? WHERE session_id = ?`,
      )
      .bind(
        reopen ? 'lobby' : state,
        terminal || finished ? existing.players : players,
        JSON.stringify(participants),
        input.matchId,
        epoch,
        epochAt,
        resetMoves ? JSON.stringify(state === 'live' ? pending : []) : null,
        state === 'live' ? epochAt + MATCH_VOICE_POLL_WINDOW_MS : null,
        input.message?.channelId ?? null,
        resetCount ? 1 : 0,
        freshDraft ? 1 : 0,
        input.message?.messageId ?? null,
        state === 'ended' ? (existing.ended_at ?? Math.min(input.endedAt ?? now, now)) : existing.ended_at,
        now,
        input.sessionId,
      )
    const relabel =
      existing.state === 'prepared' && state === 'live' ? await relabelPreparedRooms(db, existing, input.players) : []
    if (relabel.length) await db.batch([...relabel, update])
    else await update.run()
    if (existing.state === 'prepared' && state === 'lobby')
      console.log('[match-voice] released prepared voice', { sessionId: input.sessionId, reason: 'unfilled' })
    if (reopen) {
      try {
        const lobby = await readSession(db, input.sessionId)
        if (lobby) await reopenLobby(env, lobby, now)
        await db
          .prepare("UPDATE match_voice_sessions SET state = 'prepared' WHERE session_id = ? AND state = 'lobby'")
          .bind(input.sessionId)
          .run()
      } catch (error) {
        if (error instanceof MatchVoiceAbandonedError) throw error
        console.error(
          '[match-voice] could not reopen the lobby before preparing voice',
          { sessionId: input.sessionId },
          error,
        )
        return readSyncResult(env, input.sessionId)
      }
    }
  }
  await processMatchVoiceSession(env, input.sessionId, now, false, trigger)
  return readSyncResult(env, input.sessionId)
}

/** The draft start time from an epoch, which is `${matchId}:${frozenAt}`. */
export function matchVoiceEpochStart(epoch: string | null | undefined): number | null {
  if (!epoch) return null
  const value = Number(epoch.slice(epoch.lastIndexOf(':') + 1))
  return Number.isFinite(value) && value > 0 ? value : null
}

/**
 * Start shuffles which team number each group gets but keeps the groups. Rooms held while preparing follow their
 * group to the new team number, so nobody needs a new channel. Returns no statements unless every held room with
 * players maps without taking another held room's label.
 */
async function relabelPreparedRooms(
  db: D1Database,
  row: SessionRow,
  next: readonly MatchVoicePlayer[],
): Promise<D1PreparedStatement[]> {
  const held = await readChannels(db, row.session_id)
  if (!held.length) return []
  const group = (players: readonly MatchVoicePlayer[], room: string) =>
    players
      .filter(player => player.room === room)
      .map(player => player.playerId)
      .sort()
      .join(',')
  const before = parsePlayers(row.players)
  const byGroup = new Map([...new Set(next.map(player => player.room))].map(room => [group(next, room), room]))
  const mapping = new Map<string, string>()
  for (const channel of held) {
    const key = group(before, channel.room)
    if (!key) continue
    const target = byGroup.get(key)
    if (!target) return []
    mapping.set(channel.room, target)
  }
  const targets = new Set(mapping.values())
  if (targets.size !== mapping.size || [...mapping].every(([from, to]) => from === to)) return []
  if (held.some(channel => !mapping.has(channel.room) && targets.has(channel.room))) return []
  const names = (
    await db
      .prepare('SELECT room FROM match_voice_names WHERE session_id = ?')
      .bind(row.session_id)
      .all<{ room: string }>()
  ).results
  if (names.some(name => !mapping.has(name.room) && targets.has(name.room))) return []
  const temporary = (room: string) => `relabel:${room}`
  const statements = [
    db.prepare('DELETE FROM match_voice_channels WHERE session_id = ? AND deleted_at IS NOT NULL').bind(row.session_id),
  ]
  for (const [from, to] of mapping)
    statements.push(
      db
        .prepare('UPDATE match_voice_channels SET room = ? WHERE session_id = ? AND room = ? AND deleted_at IS NULL')
        .bind(temporary(to), row.session_id, from),
      db
        .prepare('UPDATE match_voice_names SET room = ? WHERE session_id = ? AND room = ?')
        .bind(temporary(to), row.session_id, from),
    )
  for (const to of targets)
    statements.push(
      db
        .prepare('UPDATE match_voice_channels SET room = ? WHERE session_id = ? AND room = ?')
        .bind(to, row.session_id, temporary(to)),
      db
        .prepare('UPDATE match_voice_names SET room = ? WHERE session_id = ? AND room = ?')
        .bind(to, row.session_id, temporary(to)),
    )
  return statements
}

export async function readSyncResult(env: MatchVoiceEnv, sessionId: string): Promise<MatchVoiceSyncResult> {
  const row = await readSession(env.DB, sessionId)
  if (!row) return { tracked: false, links: null, pollAt: null }
  const used = new Set(parsePlayers(row.players).map(player => player.room))
  const channels = (await readChannels(env.DB, sessionId)).filter(channel => used.has(channel.room))
  const rooms = channels.map(channel => ({ room: channel.room, channelId: channel.channel_id }))
  return {
    tracked: true,
    links:
      (row.state === 'live' || (row.state === 'lobby' && row.epoch != null)) && rooms.length > 0
        ? { guildId: row.guild_id, rooms }
        : null,
    pollAt: nextPollAt(row),
  }
}

interface PendingMoves {
  players: string[]
  retryAt?: number
}

function pendingMoves(row: SessionRow): PendingMoves {
  const saved = JSON.parse(row.pending_moves) as PendingMoves | string[]
  return Array.isArray(saved) ? { players: saved } : saved
}

export function nextPollAt(row: SessionRow): number | null {
  if (row.state !== 'live' || !row.poll_until) return null
  const { players, retryAt } = pendingMoves(row)
  if (!players.length) return null
  return Math.min(retryAt ?? row.updated_at + pollInterval(row, row.updated_at), row.poll_until)
}

function pollInterval(row: SessionRow, at: number): number {
  return at - (row.epoch_at ?? at) < MATCH_VOICE_SLOW_POLL_AFTER_MS
    ? MATCH_VOICE_POLL_INTERVAL_MS
    : MATCH_VOICE_SLOW_POLL_INTERVAL_MS
}

/** Applies one session's stored state. Only the server's voice coordinator calls this, one operation at a time. */
export async function processMatchVoiceSession(
  env: MatchVoiceEnv,
  sessionId: string,
  now = Date.now(),
  maintenance = false,
  trigger: PrepareTrigger = 'refresh',
) {
  const row = await readSession(env.DB, sessionId)
  if (!row) return
  try {
    if (row.state === 'prepared') {
      if (!maintenance) await prepareMatchVoice(env, row, now, trigger)
      else if (now - row.updated_at >= MATCH_VOICE_PREP_IDLE_MS) await releasePreparedVoice(env, row, now, 'idle')
      return
    }
    if (maintenance && (row.state === 'live' || row.state === 'lobby')) {
      const idle = now - row.updated_at > VOICE_IDLE_MS
      const stale = idle || (row.state === 'live' && (await matchEnded(env.DB, row, now)))
      if (stale) {
        if (idle) {
          // Borrowed War channels count too: players still talking there keep the match's rooms.
          const held = await readChannels(env.DB, sessionId)
          if (held.length && !(await noPlayersIn(env, row, new Set(held.map(channel => channel.channel_id))))) {
            if (row.state === 'lobby') await reopenLobby(env, row, now)
            return
          }
        }
        // Without a confirmed end time, never undo mutes or force a disconnect on a timer.
        const ended = await env.DB.prepare(
          `UPDATE match_voice_sessions SET state = 'ended', audit_done_at = ?, updated_at = ?
           WHERE session_id = ? AND state = ? AND updated_at = ? RETURNING *`,
        )
          .bind(now, now, sessionId, row.state, row.updated_at)
          .first<SessionRow>()
        if (ended) await finishMatchVoice(env, ended, now, idle)
        return
      }
    }
    if (row.state === 'live') {
      const due = nextPollAt(row)
      if (!maintenance || due == null || due <= now) await placeMatchVoice(env, row, now)
      if (maintenance) await deleteUnusedRooms(env, row, now)
    } else if (row.state === 'lobby') {
      await reopenLobby(env, row, now)
      await finishUnusedLobby(env.DB, row, now)
    } else if (row.state === 'ended') await finishMatchVoice(env, row, now)
  } catch (error) {
    if (error instanceof MatchVoiceAbandonedError) throw error
    console.error('[match-voice] could not update match voice', { sessionId, state: row.state }, error)
  }
}

/** Moves players still waiting for their first voice connection. Returns when to check again. */
export async function pollMatchVoice(env: MatchVoiceEnv, sessionId: string, now = Date.now()): Promise<number | null> {
  const row = await readSession(env.DB, sessionId)
  if (!row) return null
  try {
    const due = nextPollAt(row)
    if (due == null || due > now) return due
    if (!row.poll_until || now >= row.poll_until) {
      await env.DB.prepare("UPDATE match_voice_sessions SET pending_moves = '[]' WHERE session_id = ? AND epoch = ?")
        .bind(sessionId, row.epoch)
        .run()
      return null
    }
    return await placeMatchVoice(env, row, now, true)
  } catch (error) {
    console.error('[match-voice] could not check voice for waiting players', { sessionId }, error)
    const retryAt = Math.min(now + VOICE_RETRY_MS, row.poll_until ?? now + VOICE_RETRY_MS)
    await env.DB.prepare('UPDATE match_voice_sessions SET pending_moves = ? WHERE session_id = ? AND epoch IS ?')
      .bind(JSON.stringify({ ...pendingMoves(row), retryAt }), sessionId, row.epoch)
      .run()
      .catch(() => {})
    return retryAt
  }
}

/** Servers with match voice work left: unfinished sessions, grants or holds, or pending unmutes. */
export async function matchVoiceGuildsWithWork(db: D1Database, now = Date.now()): Promise<string[]> {
  const rows = (
    await db
      .prepare(
        `SELECT guild_id FROM match_voice_sessions s WHERE state IN ('live', 'lobby', 'prepared', 'ended')
           OR EXISTS (SELECT 1 FROM match_voice_grants g WHERE g.session_id = s.session_id)
           OR EXISTS (SELECT 1 FROM match_voice_channels c WHERE c.session_id = s.session_id AND c.deleted_at IS NULL)
         UNION SELECT guild_id FROM match_voice_unmutes WHERE expires_at > ?`,
      )
      .bind(now)
      .all<{ guild_id: string }>()
  ).results
  return [...new Set(rows.map(row => row.guild_id))]
}

/** Regular upkeep for one server: ends stale sessions, finishes ended ones, deletes empty channels and retries unmutes. */
export async function runMatchVoiceMaintenance(env: MatchVoiceEnv, guildId: string, now = Date.now()): Promise<void> {
  try {
    await recoverOrphans(env.DB, guildId, now)
  } catch (error) {
    if (error instanceof MatchVoiceAbandonedError) throw error
    console.error('[match-voice] could not look for leftover holds and grants', error)
  }
  try {
    await recheckGrants(env, guildId, now)
  } catch (error) {
    if (error instanceof MatchVoiceAbandonedError) throw error
    console.error('[match-voice] could not check grants that were taken back', error)
  }
  const rows = (
    await env.DB.prepare(
      `SELECT session_id FROM match_voice_sessions WHERE guild_id = ? AND state IN ('live', 'lobby', 'prepared', 'ended')
       ORDER BY updated_at`,
    )
      .bind(guildId)
      .all<Pick<SessionRow, 'session_id'>>()
  ).results
  for (const row of rows) {
    try {
      await processMatchVoiceSession(env, row.session_id, now, true)
    } catch (error) {
      console.error('[match-voice] maintenance failed for a session', { sessionId: row.session_id }, error)
    }
  }
  await env.DB.prepare('DELETE FROM match_voice_events WHERE guild_id = ? AND updated_at < ?')
    .bind(guildId, now - EVENT_MEMORY_MS)
    .run()
    .catch(error => console.warn('[match-voice] could not forget old session events', error))
  try {
    await retryPendingUnmutes(env, guildId, now)
  } catch (error) {
    console.error('[match-voice] could not retry pending unmutes', error)
  }
}

/** A finished session that still holds rooms or grants is cleaned up again. */
async function recoverOrphans(db: D1Database, guildId: string, now: number) {
  const recovered = (
    await db
      .prepare(
        `UPDATE match_voice_sessions SET state = 'ended', audit_done_at = COALESCE(audit_done_at, ?),
           ended_at = COALESCE(ended_at, ?), updated_at = ?
         WHERE guild_id = ? AND state = 'done' AND (
           EXISTS (SELECT 1 FROM match_voice_channels c WHERE c.session_id = match_voice_sessions.session_id AND c.deleted_at IS NULL)
           OR EXISTS (SELECT 1 FROM match_voice_grants g WHERE g.session_id = match_voice_sessions.session_id))
         RETURNING session_id`,
      )
      .bind(now, now, now, guildId)
      .all<{ session_id: string }>()
  ).results
  if (recovered.length)
    console.warn('[match-voice] cleaning up rooms or grants left by finished sessions', {
      sessions: recovered.map(row => row.session_id),
    })
}

async function matchEnded(db: D1Database, row: SessionRow, now: number): Promise<boolean> {
  if (!row.match_id) return false
  const match = await db
    .prepare('SELECT status FROM matches WHERE id = ?')
    .bind(row.match_id)
    .first<{ status: string }>()
  if (!match) return now - row.updated_at > 10 * 60_000
  return match.status !== 'drafting' && match.status !== 'active'
}

async function placeMatchVoice(env: MatchVoiceEnv, row: SessionRow, now: number, polling = false) {
  if (await isMatchVoiceDrained(env.DB, row.guild_id)) return null
  const clock = env.clock ?? Date.now
  const started = performance.now()
  const players = parsePlayers(row.players).filter(player => isSnowflake(player.playerId))
  const channels = new Map((await readChannels(env.DB, row.session_id)).map(channel => [channel.room, channel]))
  const saved = pendingMoves(row)
  const pending = new Set(row.poll_until && now < row.poll_until ? saved.players : [])
  /** Each waiting player's newest known voice channel (null when not in voice), and when it was seen. */
  const observed = new Map<string, { channelId: string | null; at: number }>()
  let afk = row.afk_channel_id
  let retry = false
  let category: Promise<CategoryChannels> | null = null
  let snapshot: VoiceSnapshotResult | null = null
  let snapshotMs: number | null = null
  const elapsed = () => Math.round(performance.now() - started)
  const readSnapshot = async () => {
    if (snapshot) return snapshot
    snapshot = await takeVoiceSnapshot(env, row.guild_id, () => claimSessionIdentify(env, row))
    snapshotMs = elapsed()
    return snapshot
  }
  const loadCategory = () =>
    (category ??= readCategoryChannels(env, row).catch(error => {
      category = null
      throw error
    }))
  const freePool = async () => {
    const held = await readHeldChannels(env.DB, row)
    return (await loadCategory()).pool.filter(
      channel => !held.ids.has(channel.id) && !held.numbers.has(channel.number) && channel.id !== afk,
    )
  }
  // Newer data wins: a snapshot replaces a player's own voice state only when it was taken later.
  const applySnapshot = (result: VoiceSnapshotResult) => {
    if (!result.snapshot || result.takenAt == null) return
    for (const playerId of pending) {
      const seen = observed.get(playerId)
      if (seen && (seen.at > result.takenAt || (seen.at === result.takenAt && !result.fresh))) continue
      observed.set(playerId, { channelId: result.snapshot.get(playerId) ?? null, at: result.takenAt })
    }
  }
  const inVoice = () => {
    const connected = new Map<string, string>()
    for (const [playerId, seen] of observed)
      if (seen.channelId && seen.channelId !== afk) connected.set(playerId, seen.channelId)
    return connected
  }
  const moves = new Map<string, Promise<WriteOutcome | 'failed'>>()
  const startAt = matchVoiceEpochStart(row.epoch)
  let firstMoveMs: number | null = null
  let lastMoveMs: number | null = null
  let firstMoveSinceStartMs: number | null = null
  let lastMoveSinceStartMs: number | null = null
  const appliedMoves: [string, string][] = []
  let unsureMove = false
  const moveOnce = (playerId: string, target: string) => {
    let move = moves.get(playerId)
    if (!move) {
      move = movePlayer(env, row, playerId, target).then(result => {
        if (result === 'uncertain') unsureMove = true
        if (result === 'applied') {
          appliedMoves.push([playerId, target])
          lastMoveMs = elapsed()
          firstMoveMs ??= lastMoveMs
          if (startAt != null) {
            lastMoveSinceStartMs = clock() - startAt
            firstMoveSinceStartMs ??= lastMoveSinceStartMs
          }
        }
        return result
      })
      moves.set(playerId, move)
    }
    return move
  }
  /** Players moved before anything else, because a lobby grant on their room's channel was already confirmed. */
  const fast = new Map<string, string>()
  const fastMoved = new Set<string>()
  let fastReads: Promise<void>[] = []
  let recorded = false
  try {
    if (pending.size && (!saved.retryAt || now >= saved.retryAt)) {
      const firstPlacement = !polling && row.placed_epoch !== row.epoch
      const roomless = players.some(player => pending.has(player.playerId) && !channels.has(player.room))
      const afkRead = readAfkChannel(env, row)
      if (firstPlacement && channels.size > 0) {
        const confirmed = new Map(
          (await readGrants(env.DB, row.session_id))
            .filter(grant => grant.granted_at >= 0 && grant.revoked_at == null && !grant.uncertain)
            .map(grant => [grant.player_id, grant.channel_id]),
        )
        for (const player of players) {
          const target = channels.get(player.room)?.channel_id
          if (target && pending.has(player.playerId) && confirmed.get(player.playerId) === target)
            fast.set(player.playerId, target)
        }
        fastReads = [...fast].map(async ([playerId, target]) => {
          try {
            const state = await getVoiceState(env, row.guild_id, playerId)
            const current = state?.channel_id ?? null
            observed.set(playerId, { channelId: current, at: clock() })
            const afkChannel = await afkRead
            if (afkChannel != null && current && current !== afkChannel && current !== target) {
              fastMoved.add(playerId)
              void moveOnce(playerId, target)
            }
          } catch (error) {
            retry = true
            console.warn('[match-voice] could not read a voice state', { sessionId: row.session_id, playerId }, error)
          }
        })
      }
      // Fast moves never wait for a snapshot, so one is taken first only when nobody can be moved fast.
      const firstPossible = firstPlacement && roomless && fast.size === 0
      // Only the Discord read starts early; a failure surfaces from the awaited call below.
      const prefetch = firstPossible ? loadCategory().catch(() => {}) : null
      ;[afk] = await Promise.all([afkRead, prefetch])
      if (afk == null) retry = true
      else {
        const first = firstPossible && (await freePool()).length ? await readSnapshot() : null
        if (first?.snapshot) applySnapshot(first)
        else {
          await Promise.allSettled(
            [...pending]
              .filter(playerId => !fast.has(playerId))
              .map(async playerId => {
                try {
                  const state = await getVoiceState(env, row.guild_id, playerId)
                  observed.set(playerId, { channelId: state?.channel_id ?? null, at: clock() })
                } catch (error) {
                  retry = true
                  console.warn(
                    '[match-voice] could not read a voice state',
                    { sessionId: row.session_id, playerId },
                    error,
                  )
                }
              }),
          )
          snapshotMs = elapsed()
        }
      }
      await Promise.all(fastReads)
      if (afk == null) observed.clear()
    }

    const roomsToFill = (connected: Map<string, string>) =>
      new Set(players.filter(p => connected.has(p.playerId) && !channels.has(p.room)).map(p => p.room))
    let connected = inVoice()
    let needed = roomsToFill(connected)
    let overwrites: Overwrite[] | undefined
    const originalCount = channels.size
    let deferUntil: number | null = null
    const pool = needed.size ? await freePool() : []
    const result = pool.length ? await readSnapshot() : null
    const seen = result?.snapshot ?? null
    if (result) {
      applySnapshot(result)
      connected = inVoice()
      needed = roomsToFill(connected)
    }
    // The gateway is only briefly rate limited: wait for the next snapshot instead of guessing who sits where.
    if (!seen && result?.retryAt != null && row.poll_until && result.retryAt < row.poll_until) {
      deferUntil = result.retryAt
      needed.clear()
    }
    if (needed.size) {
      const rooms = [...needed].sort()
      // Without a fresh snapshot nobody knows who sits in a War channel, so the rooms get extra channels instead.
      let plan = new Map<string, string[]>()
      if (seen) {
        const voice = new Map(seen)
        for (const [playerId, latest] of observed) {
          if (latest.channelId) voice.set(playerId, latest.channelId)
          else voice.delete(playerId)
        }
        plan = planMatchVoiceRooms({ rooms, players, pool, voice })
      }
      const categoryInfo = await loadCategory()
      const taken = new Set<string>()
      for (const room of rooms) {
        let held: ChannelRow | null = null
        for (const channelId of plan.get(room) ?? []) {
          if (taken.has(channelId)) continue
          held = await holdPoolChannel(env.DB, row, room, channelId, now)
          if (held) break
        }
        if (held) {
          taken.add(held.channel_id)
          channels.set(room, held)
          continue
        }
        if (categoryInfo.remaining <= 0) {
          retry = true
          continue
        }
        try {
          overwrites ??= await readCategoryOverwrites(env, row.category_id)
          channels.set(room, await createMatchChannel(env, row, room, categoryInfo.names, overwrites, now))
          categoryInfo.remaining--
        } catch (error) {
          retry = true
          console.warn('[match-voice] could not create a room', { sessionId: row.session_id, room }, error)
          break
        }
      }
    }

    const targets = new Map<string, string>()
    for (const player of players) {
      const channel = channels.get(player.room)
      if (channel) targets.set(player.playerId, channel.channel_id)
    }
    // Borrowed channels' overwrites are read again after the hold, never from the earlier channel list.
    const reused = new Set([...channels.values()].filter(channel => channel.reused).map(channel => channel.channel_id))
    const granted = await reconcileGrants(env, row, targets, now, {
      categoryOverwrites: overwrites,
      started,
      polling,
      reused,
      first: new Set(connected.keys()),
      // A player is moved as soon as their own grant is confirmed.
      onGranted: playerId => {
        const target = targets.get(playerId)
        const current = connected.get(playerId)
        if (target && current && current !== target) void moveOnce(playerId, target)
      },
    })
    const moved: [string, string][] = []
    const moving: [string, string][] = []
    for (const [playerId, current] of connected) {
      const target = targets.get(playerId)
      if (!target && deferUntil != null) continue
      if (!target || !granted.has(playerId)) {
        retry = true
        continue
      }
      if (current === target) {
        pending.delete(playerId)
        continue
      }
      moving.push([playerId, target])
      void moveOnce(playerId, target)
    }
    await Promise.allSettled(moves.values())
    const outcomes = await Promise.allSettled(moving.map(([playerId, target]) => moveOnce(playerId, target)))
    const rejected = outcomes.find(outcome => outcome.status === 'rejected')
    if (rejected) throw rejected.reason
    moving.forEach(([playerId, target], index) => {
      const result = (outcomes[index] as PromiseFulfilledResult<WriteOutcome | 'failed'>).value
      if (result === 'applied') {
        pending.delete(playerId)
        moved.push([playerId, target])
      } else {
        retry = true
      }
    })
    recorded = true
    await recordVoiceMoves(env.DB, row.guild_id, moved)
    // The player may or may not be in the room now, so the cached snapshot can no longer be trusted.
    if (unsureMove) await dropVoiceSnapshot(env.DB, row.guild_id)
    const next: PendingMoves = { players: [...pending] }
    if (retry) next.retryAt = now + VOICE_RETRY_MS
    else if (saved.retryAt && saved.retryAt > now) next.retryAt = saved.retryAt
    if (deferUntil != null) next.retryAt = Math.min(next.retryAt ?? deferUntil, deferUntil)
    if (saved.players.length || row.placed_epoch !== row.epoch || originalCount !== channels.size) {
      const stored = await env.DB.prepare(
        `UPDATE match_voice_sessions SET placed_epoch = ?, pending_moves = ?, afk_channel_id = ?, updated_at = ?
       WHERE session_id = ? AND state = 'live' AND epoch = ? AND players = ? RETURNING session_id`,
      )
        .bind(row.epoch, JSON.stringify(next), afk, now, row.session_id, row.epoch, row.players)
        .first()
      const used = new Set(players.map(player => player.room))
      const shown = [...channels.values()].filter(channel => used.has(channel.room))
      if (stored && shown.length && (originalCount !== channels.size || row.placed_epoch !== row.epoch))
        await publishLinks(env, row, shown)
    }
    if (!polling || moved.length > 0)
      console.log('[match-voice] placed players', {
        sessionId: row.session_id,
        inVoice: connected.size,
        moved: moved.length,
        prepared: fast.size,
        fastMoves: moved.filter(([playerId]) => fastMoved.has(playerId)).length,
        snapshotMs,
        firstMoveMs,
        lastMoveMs,
        firstMoveSinceStartMs,
        lastMoveSinceStartMs,
        ms: elapsed(),
      })
    return pending.size && row.poll_until
      ? Math.min(next.retryAt ?? now + pollInterval(row, now), row.poll_until)
      : null
  } catch (error) {
    // Moves already started finish within this operation, and the snapshot learns where they put people.
    await Promise.allSettled(fastReads)
    await Promise.allSettled(moves.values())
    if (!recorded)
      await (
        unsureMove ? dropVoiceSnapshot(env.DB, row.guild_id) : recordVoiceMoves(env.DB, row.guild_id, appliedMoves)
      ).catch(() => {})
    throw error
  }
}

type PrepareTrigger = 'new' | 'roster' | 'refresh'

/**
 * Gets an open lobby that could start ready for its draft: holds War channels for rooms with someone in voice and
 * gives the players access to them. Never moves anyone and never shows the channels.
 */
async function prepareMatchVoice(env: MatchVoiceEnv, row: SessionRow, now: number, trigger: PrepareTrigger) {
  const db = env.DB
  if (await isMatchVoiceDrained(db, row.guild_id)) return
  const clock = env.clock ?? Date.now
  const started = performance.now()
  const everyone = parsePlayers(row.players)
  const present = new Set(everyone.map(player => player.room))
  const players = everyone.filter(player => isSnowflake(player.playerId))
  const held = await readChannels(db, row.session_id)
  const channels = new Map(held.filter(channel => present.has(channel.room)).map(channel => [channel.room, channel]))
  const release = new Set(held.filter(channel => channel.reused && !present.has(channel.room)).map(c => c.room))
  let voice: { snapshot: VoiceSnapshot; takenAt: number } | null = null
  let identified = false
  if (trigger === 'refresh') voice = await readVoiceSnapshot(db, row.guild_id, clock(), PREP_SNAPSHOT_TRUST_MS)
  if (
    !voice &&
    (trigger !== 'refresh' || now - row.snapshot_at >= PREP_REFRESH_MS) &&
    (await mayPrepareIdentify(db, row, clock()))
  ) {
    const taken = await takeVoiceSnapshot(env, row.guild_id, () => claimPrepareIdentify(env, row))
    if (taken.snapshot && taken.takenAt != null) {
      voice = { snapshot: taken.snapshot, takenAt: taken.takenAt }
      identified = taken.fresh === true
    }
  }
  voice ??= await readVoiceSnapshot(db, row.guild_id, clock(), PREP_SNAPSHOT_TRUST_MS)
  let afk: string | null = null
  if (voice) {
    afk = await readAfkChannel(env, row)
    if (afk == null) voice = null
    else if (afk !== row.afk_channel_id)
      await db
        .prepare('UPDATE match_voice_sessions SET afk_channel_id = ? WHERE session_id = ?')
        .bind(afk, row.session_id)
        .run()
  }
  if (voice) {
    const seen = voice.snapshot
    const roomOf = new Map(everyone.map(player => [player.playerId, player.room]))
    const occupants = new Map<string, string[]>()
    for (const [userId, channelId] of seen) occupants.set(channelId, [...(occupants.get(channelId) ?? []), userId])
    // A War channel that filled up with other people is no longer this room's.
    for (const [room, channel] of channels) {
      if (!channel.reused) continue
      const people = occupants.get(channel.channel_id) ?? []
      if (people.filter(userId => roomOf.get(userId) === room).length * 2 < people.length) {
        channels.delete(room)
        release.add(room)
      }
    }
    const rooms = [
      ...new Set(
        players
          .filter(player => {
            const channelId = seen.get(player.playerId)
            return channelId && channelId !== afk && !channels.has(player.room) && !release.has(player.room)
          })
          .map(player => player.room),
      ),
    ].sort()
    if (rooms.length) {
      try {
        const [reserved, category] = await Promise.all([readHeldChannels(db, row), readCategoryChannels(env, row)])
        const pool = category.pool.filter(
          channel => !reserved.ids.has(channel.id) && !reserved.numbers.has(channel.number) && channel.id !== afk,
        )
        const plan = planMatchVoiceRooms({ rooms, players, pool, voice: seen })
        const taken = new Set<string>()
        for (const room of rooms)
          for (const channelId of plan.get(room) ?? []) {
            if (taken.has(channelId)) continue
            const hold = await holdPoolChannel(db, row, room, channelId, now)
            if (!hold) continue
            taken.add(channelId)
            channels.set(room, hold)
            break
          }
      } catch (error) {
        if (error instanceof MatchVoiceAbandonedError) throw error
        console.warn('[match-voice] could not hold War channels for a lobby', { sessionId: row.session_id }, error)
      }
    }
  }
  const targets = new Map<string, string>()
  for (const player of players) {
    const channel = channels.get(player.room)
    if (channel) targets.set(player.playerId, channel.channel_id)
  }
  const reused = new Set([...channels.values()].filter(channel => channel.reused).map(channel => channel.channel_id))
  const granted = await reconcileGrants(env, row, targets, now, { reused, access: true })
  const released = await releaseRoomsWithoutGrants(db, row.session_id, release, now)
  console.log('[match-voice] prepared voice', {
    sessionId: row.session_id,
    trigger,
    identified,
    snapshotAgeMs: voice ? clock() - voice.takenAt : null,
    held: channels.size,
    granted: granted.size,
    released,
    ms: Math.round(performance.now() - started),
  })
}

/** Gives back the borrowed War channels of these rooms once no grant of the session is left on them. */
async function releaseRoomsWithoutGrants(db: D1Database, sessionId: string, rooms: Set<string>, now: number) {
  if (!rooms.size) return 0
  const granted = new Set((await readGrants(db, sessionId)).map(grant => grant.channel_id))
  let released = 0
  for (const channel of await readChannels(db, sessionId)) {
    if (!rooms.has(channel.room) || !channel.reused || granted.has(channel.channel_id)) continue
    await db
      .prepare(
        'UPDATE match_voice_channels SET deleted_at = ? WHERE session_id = ? AND room = ? AND deleted_at IS NULL',
      )
      .bind(now, sessionId, channel.room)
      .run()
    released++
  }
  return released
}

/**
 * Lets a lobby open at most one gateway connection a minute and a few in total, and only while lobbies have used
 * less than their share of this hour's connections. Never waits for a later turn.
 */
async function claimPrepareIdentify(env: MatchVoiceEnv, row: SessionRow): Promise<IdentifyPermission> {
  const now = (env.clock ?? Date.now)()
  const claimed = await env.DB.prepare(
    `UPDATE match_voice_sessions SET snapshot_at = ?, snapshot_count = snapshot_count + 1
     WHERE session_id = ? AND snapshot_count < ? AND snapshot_at <= ?
       AND NOT EXISTS (SELECT 1 FROM match_voice_gateway WHERE id = 1 AND hour_start > ? AND hour_count >= ?)
     RETURNING session_id`,
  )
    .bind(now, row.session_id, PREP_IDENTIFY_CAP, now - SESSION_IDENTIFY_SPACING_MS, now - HOUR_MS, PREP_HOURLY_SHARE)
    .first()
  return claimed ? true : { retryAt: null }
}

/** The checks of `claimPrepareIdentify` without taking the gateway turn, so a refused lobby never makes a draft wait. */
async function mayPrepareIdentify(db: D1Database, row: SessionRow, now: number) {
  if (row.snapshot_count >= PREP_IDENTIFY_CAP || row.snapshot_at > now - SESSION_IDENTIFY_SPACING_MS) return false
  const gateway = await db
    .prepare('SELECT hour_start, hour_count FROM match_voice_gateway WHERE id = 1')
    .bind()
    .first<{ hour_start: number; hour_count: number }>()
  return !gateway || gateway.hour_start <= now - HOUR_MS || gateway.hour_count < PREP_HOURLY_SHARE
}

/** A prepared lobby that can no longer start, or went quiet, gives back its War channels and access. */
async function releasePreparedVoice(env: MatchVoiceEnv, row: SessionRow, now: number, reason: string) {
  const lobby = await env.DB.prepare(
    `UPDATE match_voice_sessions SET state = 'lobby', updated_at = ? WHERE session_id = ? AND state = 'prepared'
     RETURNING *`,
  )
    .bind(now, row.session_id)
    .first<SessionRow>()
  if (!lobby) return
  console.log('[match-voice] released prepared voice', { sessionId: row.session_id, reason })
  await reopenLobby(env, lobby, now)
  await finishUnusedLobby(env.DB, lobby, now)
}

/** Releases prepared lobbies that had no news for a while. */
export async function releaseIdlePreparedVoice(env: MatchVoiceEnv, guildId: string, now: number) {
  const rows = (
    await env.DB.prepare(
      `SELECT * FROM match_voice_sessions WHERE guild_id = ? AND state = 'prepared' AND updated_at <= ? ORDER BY updated_at`,
    )
      .bind(guildId, now - MATCH_VOICE_PREP_IDLE_MS)
      .all<SessionRow>()
  ).results
  for (const row of rows) {
    try {
      await releasePreparedVoice(env, row, now, 'idle')
    } catch (error) {
      if (error instanceof MatchVoiceAbandonedError) throw error
      console.error('[match-voice] could not release a prepared lobby', { sessionId: row.session_id }, error)
    }
  }
}

/** A lobby that never drafted is finished once it holds nothing. */
async function finishUnusedLobby(db: D1Database, row: SessionRow, now: number) {
  if (row.placed_epoch != null || row.epoch != null) return
  const [channels, grants] = await Promise.all([readChannels(db, row.session_id), readGrants(db, row.session_id)])
  if (channels.length || grants.length) return
  await db
    .prepare(
      `UPDATE match_voice_sessions SET state = 'done', audit_done_at = ?, updated_at = ?
       WHERE session_id = ? AND state = 'lobby' AND epoch IS NULL AND placed_epoch IS NULL`,
    )
    .bind(now, now, row.session_id)
    .run()
}

/** Lets a draft open at most one gateway connection a minute, and a few in total, however often it retries. */
async function claimSessionIdentify(env: MatchVoiceEnv, row: SessionRow): Promise<IdentifyPermission> {
  const now = (env.clock ?? Date.now)()
  const claimed = await env.DB.prepare(
    `UPDATE match_voice_sessions SET snapshot_at = ?, snapshot_count = snapshot_count + 1
     WHERE session_id = ? AND snapshot_count < ? AND snapshot_at <= ? RETURNING session_id`,
  )
    .bind(now, row.session_id, SESSION_IDENTIFY_CAP, now - SESSION_IDENTIFY_SPACING_MS)
    .first()
  if (claimed) return true
  const used = await env.DB.prepare('SELECT snapshot_at, snapshot_count FROM match_voice_sessions WHERE session_id = ?')
    .bind(row.session_id)
    .first<{ snapshot_at: number; snapshot_count: number }>()
  if (!used || used.snapshot_count >= SESSION_IDENTIFY_CAP) {
    console.warn('[match-voice] this draft used all its voice snapshots; using player voice states instead', {
      sessionId: row.session_id,
    })
    return { retryAt: null }
  }
  return { retryAt: used.snapshot_at + SESSION_IDENTIFY_SPACING_MS }
}
/**
 * Channels some match voice session holds, borrowed or created, and "War N" numbers reserved for channels
 * the bot is creating. A reserved number can belong to a channel whose creation was never confirmed.
 */
async function readHeldChannels(db: D1Database, row: SessionRow) {
  const [channels, names] = await db.batch([
    db.prepare('SELECT channel_id FROM match_voice_channels WHERE deleted_at IS NULL').bind(),
    db
      .prepare('SELECT number FROM match_voice_names WHERE guild_id = ? AND category_id = ?')
      .bind(row.guild_id, row.category_id),
  ])
  return {
    ids: new Set((channels!.results as { channel_id: string }[]).map(held => held.channel_id)),
    numbers: new Set((names!.results as { number: number }[]).map(reserved => reserved.number)),
  }
}

/** Holds a server channel for a room. The unique hold index makes this fail if another session holds it. */
async function holdPoolChannel(
  db: D1Database,
  row: SessionRow,
  room: string,
  channelId: string,
  now: number,
): Promise<ChannelRow | null> {
  await clearReleasedRoom(db, row.session_id, room)
  return db
    .prepare(
      `INSERT INTO match_voice_channels (session_id, room, channel_id, created_at, reused)
       VALUES (?, ?, ?, ?, 1)
       ON CONFLICT DO NOTHING RETURNING *`,
    )
    .bind(row.session_id, room, channelId, now)
    .first<ChannelRow>()
}

/** A room's earlier, released channel row would block recording its next channel. */
async function clearReleasedRoom(db: D1Database, sessionId: string, room: string) {
  await db
    .prepare('DELETE FROM match_voice_channels WHERE session_id = ? AND room = ? AND deleted_at IS NOT NULL')
    .bind(sessionId, room)
    .run()
}

async function createMatchChannel(
  env: MatchVoiceEnv,
  row: SessionRow,
  room: string,
  categoryNames: Set<string>,
  overwrites: Overwrite[],
  now: number,
): Promise<ChannelRow> {
  const db = env.DB
  const number = await reserveChannelNumber(db, row, room, categoryNames, now)
  let id: string
  try {
    // Never retried: a second attempt could create a duplicate room.
    const { outcome, data } = await discordWrite(
      env,
      'create match voice channel',
      'POST',
      `/guilds/${row.guild_id}/channels`,
      {
        name: matchVoiceChannelName(number),
        type: 2,
        parent_id: row.category_id,
        permission_overwrites: overwrites,
      },
    )
    if (outcome !== 'applied') throw new Error('Discord did not confirm the new voice channel')
    const created = (data ?? {}) as { id?: string }
    if (!isSnowflake(created.id)) throw new Error('Discord returned a voice channel without an id')
    id = created.id
  } catch (error) {
    if (isDiscordApiError(error) && error.status < 500) await releaseChannelNumber(db, row.session_id, room)
    if (isDiscordApiError(error, 403)) await notePermissionProblem(env, row.guild_id, 'create')
    throw error
  }
  try {
    await clearReleasedRoom(db, row.session_id, room)
    await db
      .prepare('INSERT INTO match_voice_channels (session_id, room, channel_id, created_at) VALUES (?, ?, ?, ?)')
      .bind(row.session_id, room, id, now)
      .run()
  } catch (error) {
    const recorded = (await readChannels(db, row.session_id)).find(channel => channel.channel_id === id)
    if (recorded) return recorded
    const { outcome } = await discordWrite(env, 'delete untracked match voice channel', 'DELETE', `/channels/${id}`)
    if (outcome === 'applied') await releaseChannelNumber(db, row.session_id, room)
    throw error
  }
  return { session_id: row.session_id, room, channel_id: id, created_at: now, deleted_at: null, reused: 0 }
}

interface CategoryChannels {
  children: { id: string; name: string; overwrites: Overwrite[] }[]
  /** "War N" voice channels in the category, lowest number first. The bot never renames or deletes them. */
  pool: (PoolChannel & { overwrites: Overwrite[] })[]
  names: Set<string>
  /** Discord's 50-channel category limit counts every channel in it, including the server's own. */
  remaining: number
}

async function readCategoryChannels(env: MatchVoiceEnv, row: SessionRow): Promise<CategoryChannels> {
  const channels = await discordApi<
    { id: string; type?: number; name?: string; parent_id?: string | null; permission_overwrites?: Overwrite[] }[]
  >(env.DISCORD_TOKEN, 'list guild channels', 'GET', `/guilds/${row.guild_id}/channels`)
  if (!channels) throw new Error('Missing guild channel list')
  const children = channels
    .filter(channel => channel.parent_id === row.category_id)
    .map(channel => ({
      id: channel.id,
      type: channel.type,
      name: channel.name ?? '',
      overwrites: (channel.permission_overwrites ?? []).map(normalizeOverwrite),
    }))
  const pool = children
    .filter(channel => channel.type === 2 && matchVoicePoolNumber(channel.name) != null)
    .map(channel => ({ id: channel.id, number: matchVoicePoolNumber(channel.name)!, overwrites: channel.overwrites }))
    .sort((a, b) => a.number - b.number)
  return {
    children,
    pool,
    names: new Set(children.map(channel => channel.name.trim().toLowerCase())),
    remaining: CATEGORY_CHANNEL_LIMIT - children.length,
  }
}

function normalizeOverwrite(overwrite: Overwrite): Overwrite {
  return { id: overwrite.id, type: overwrite.type, allow: String(overwrite.allow), deny: String(overwrite.deny) }
}

/**
 * Reserves the lowest "War N" number that no channel in the category uses and no other match voice channel
 * holds. The reservation lasts until the channel is deleted, so concurrent draft starts never share a name.
 */
async function reserveChannelNumber(
  db: D1Database,
  row: SessionRow,
  room: string,
  categoryNames: Set<string>,
  now: number,
): Promise<number> {
  const previous = await db
    .prepare('SELECT number FROM match_voice_names WHERE session_id = ? AND room = ?')
    .bind(row.session_id, room)
    .first<{ number: number }>()
  if (previous && categoryNames.has(matchVoiceChannelName(previous.number).toLowerCase()))
    throw new Error('A previous match voice channel creation could not be confirmed')
  if (previous) await releaseChannelNumber(db, row.session_id, room)
  for (let attempt = 0; attempt < 10; attempt++) {
    const reserved = new Set(
      (
        await db
          .prepare('SELECT number FROM match_voice_names WHERE guild_id = ? AND category_id = ?')
          .bind(row.guild_id, row.category_id)
          .all<{ number: number }>()
      ).results.map(reservation => reservation.number),
    )
    let number = 1
    while (reserved.has(number) || categoryNames.has(matchVoiceChannelName(number).toLowerCase())) number++
    const inserted = await db
      .prepare(
        `INSERT INTO match_voice_names (guild_id, category_id, number, session_id, room, reserved_at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING number`,
      )
      .bind(row.guild_id, row.category_id, number, row.session_id, room, now)
      .first<{ number: number }>()
    if (inserted) return number
  }
  throw new Error('Could not reserve a match voice channel name')
}

async function releaseChannelNumber(db: D1Database, sessionId: string, room: string) {
  await db.prepare('DELETE FROM match_voice_names WHERE session_id = ? AND room = ?').bind(sessionId, room).run()
}

async function readCategoryOverwrites(env: MatchVoiceEnv, categoryId: string): Promise<Overwrite[]> {
  const category = await discordApi<{ permission_overwrites?: Overwrite[] }>(
    env.DISCORD_TOKEN,
    'fetch match voice category',
    'GET',
    `/channels/${categoryId}`,
  )
  if (!category?.permission_overwrites) throw new Error('Missing match voice category permissions')
  return category.permission_overwrites.map(normalizeOverwrite)
}

async function readChannelOverwrites(env: MatchVoiceEnv, channelId: string): Promise<Overwrite[]> {
  const channel = await discordApi<{ permission_overwrites?: Overwrite[] }>(
    env.DISCORD_TOKEN,
    'fetch match voice channel',
    'GET',
    `/channels/${channelId}`,
  )
  if (!channel?.permission_overwrites) throw new Error('Missing match voice channel permissions')
  return channel.permission_overwrites.map(normalizeOverwrite)
}

function encodeBase(member: Overwrite | undefined): string {
  return JSON.stringify(member ? { allow: member.allow, deny: member.deny } : null)
}

function decodeBase(playerId: string, base: string): Overwrite | undefined {
  const value = JSON.parse(base) as { allow: string; deny: string } | null
  return value ? { id: playerId, type: 1, allow: value.allow, deny: value.deny } : undefined
}

/** The overwrite the bot wrote for a grant, and the allow bits it added to the player's own overwrite. */
interface AppliedGrant {
  allow: string
  deny: string
  added: string
  /** Set while a lobby grant gives less than the match permissions; draft start adds the rest. */
  access?: boolean
}

function parseApplied(value: string | null | undefined): AppliedGrant | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(value) as Partial<AppliedGrant> | null
    return parsed &&
      typeof parsed.allow === 'string' &&
      typeof parsed.deny === 'string' &&
      typeof parsed.added === 'string'
      ? {
          allow: parsed.allow,
          deny: parsed.deny,
          added: parsed.added,
          ...(parsed.access === true ? { access: true } : {}),
        }
      : null
  } catch {
    return null
  }
}

function sameOverwrite(a: { allow: string; deny: string }, b: { allow: string; deny: string }): boolean {
  return BigInt(a.allow) === BigInt(b.allow) && BigInt(a.deny) === BigInt(b.deny)
}

/** The match permissions for a player on top of their own overwrite. A direct deny keeps them to view and connect. */
function planGrant(member: Overwrite | undefined): AppliedGrant & { accessOnly: boolean } {
  const base = BigInt(member?.allow ?? '0')
  const deny = BigInt(member?.deny ?? '0')
  const accessOnly = deny !== 0n || (base & MUTE_MEMBERS) !== 0n
  const allow = (base | (deny ? VIEW_CHANNEL | CONNECT : PLAYER_VOICE_PERMISSIONS)) & ~deny
  return { allow: allow.toString(), deny: deny.toString(), added: (allow & ~base).toString(), accessOnly }
}

/** View and connect only, for a lobby before its draft. Marked when the match permissions would give more. */
function planAccess(member: Overwrite | undefined): AppliedGrant {
  const full = planGrant(member)
  const base = BigInt(member?.allow ?? '0')
  const deny = BigInt(member?.deny ?? '0')
  const allow = (base | VIEW_CHANNEL | CONNECT) & ~deny
  const grant: AppliedGrant = { allow: allow.toString(), deny: deny.toString(), added: (allow & ~base).toString() }
  return sameOverwrite(grant, full) ? grant : { ...grant, access: true }
}

interface GrantOptions {
  categoryOverwrites?: Overwrite[] | null
  started?: number
  polling?: boolean
  /** Borrowed server channels the targets may point to. */
  reused?: Set<string>
  /** Players granted in a first wave, before everyone else. */
  first?: Set<string>
  onGranted?: (playerId: string) => void
  /** Lobby grants: new grants give view and connect only. Otherwise lobby grants are raised to the match permissions. */
  access?: boolean
}

type ChannelOverwrites = (channelId: string) => Promise<Overwrite[] | null>

/** Reads overwrites once per operation: the player's category overwrite and each channel's current overwrites. */
function grantReaders(env: MatchVoiceEnv, row: SessionRow, categoryOverwrites?: Overwrite[] | null) {
  let categoryMembers: Promise<Map<string, Overwrite>> | undefined
  const categoryMember = async (playerId: string) => {
    categoryMembers ??= (async () =>
      new Map(
        (categoryOverwrites ?? (await readCategoryOverwrites(env, row.category_id)))
          .filter(o => o.type === 1)
          .map(o => [o.id, o]),
      ))().catch(error => {
      categoryMembers = undefined
      throw error
    })
    return (await categoryMembers).get(playerId)
  }
  const lists = new Map<string, Promise<Overwrite[] | null>>()
  const channelOverwrites: ChannelOverwrites = channelId => {
    let list = lists.get(channelId)
    if (!list) {
      list = readChannelOverwrites(env, channelId).catch(error => {
        if (isDiscordApiError(error, 404)) return null
        throw error
      })
      lists.set(channelId, list)
    }
    return list
  }
  return { categoryMember, channelOverwrites }
}

function withoutBits(overwrite: Overwrite | undefined, bits: bigint): Overwrite | undefined {
  if (!overwrite) return undefined
  const allow = BigInt(overwrite.allow) & ~bits
  return allow || BigInt(overwrite.deny) ? { ...overwrite, allow: allow.toString() } : undefined
}

async function reconcileGrants(
  env: MatchVoiceEnv,
  row: SessionRow,
  targets: Map<string, string>,
  now: number,
  {
    categoryOverwrites,
    started = performance.now(),
    polling = false,
    reused = new Set(),
    first = new Set(),
    onGranted,
    access = false,
  }: GrantOptions = {},
) {
  const db = env.DB
  const all = await readGrants(db, row.session_id)
  const grants = all.filter(grant => grant.revoked_at == null)
  const revoking = new Map(all.filter(grant => grant.revoked_at != null).map(grant => [grant.player_id, grant]))
  if (
    !revoking.size &&
    grants.length === targets.size &&
    grants.every(
      g => g.granted_at >= 0 && targets.get(g.player_id) === g.channel_id && !parseApplied(g.applied)?.access,
    ) &&
    (polling || !targets.size)
  )
    return new Set(targets.keys())
  const { categoryMember, channelOverwrites } = grantReaders(env, row, categoryOverwrites)
  const current = new Map(grants.map(grant => [grant.player_id, grant]))
  await settleAll(
    grants
      .filter(grant => targets.get(grant.player_id) !== grant.channel_id)
      .map(async grant => {
        const result = await revokeGrant(env, row, grant, channelOverwrites, categoryMember, now)
        current.delete(grant.player_id)
        if (result === 'pending') revoking.set(grant.player_id, grant)
      }),
  )
  const granted = new Set<string>()
  const add = (playerId: string) => {
    granted.add(playerId)
    onGranted?.(playerId)
  }
  const grantedAt = () => now + Math.floor(performance.now() - started)
  /** Adds the match permissions to a confirmed lobby grant, unless someone changed the player's overwrite since. */
  const upgrade = async (playerId: string, channelId: string, grant: GrantRow) => {
    const earlier = parseApplied(grant.applied)
    if (!earlier?.access) return
    // The lobby grant stays as it is and is not tried again.
    const keepAccess = () =>
      db
        .prepare(
          'UPDATE match_voice_grants SET granted_at = ?, applied = ?, uncertain = 0 WHERE session_id = ? AND player_id = ? AND channel_id = ?',
        )
        .bind(
          grant.granted_at,
          JSON.stringify({ allow: earlier.allow, deny: earlier.deny, added: earlier.added }),
          row.session_id,
          playerId,
          channelId,
        )
        .run()
    try {
      const seen = (await channelOverwrites(channelId))?.find(o => o.type === 1 && o.id === playerId)
      if (!seen || !sameOverwrite(seen, earlier)) {
        await keepAccess()
        console.warn('[match-voice] kept a changed voice permission instead of adding match permissions', {
          sessionId: row.session_id,
          playerId,
        })
        return
      }
    } catch (error) {
      if (error instanceof MatchVoiceAbandonedError) throw error
      console.warn('[match-voice] could not read voice permissions', { sessionId: row.session_id, playerId }, error)
      return
    }
    const plan = planGrant(grant.base != null ? decodeBase(playerId, grant.base) : undefined)
    const applied: AppliedGrant = { allow: plan.allow, deny: plan.deny, added: plan.added }
    const reserved = await db
      .prepare(
        `UPDATE match_voice_grants SET granted_at = -1, applied = ?, uncertain = 1
         WHERE session_id = ? AND player_id = ? AND channel_id = ? AND revoked_at IS NULL AND granted_at >= 0
         RETURNING session_id`,
      )
      .bind(JSON.stringify(applied), row.session_id, playerId, channelId)
      .first()
    if (!reserved) return
    let outcome: WriteOutcome
    try {
      ;({ outcome } = await discordWrite(
        env,
        'grant match voice permissions',
        'PUT',
        `/channels/${channelId}/permissions/${playerId}`,
        { type: 1, allow: applied.allow, deny: applied.deny },
      ))
    } catch (error) {
      // Refused, so the lobby grant is still what is on the channel.
      await keepAccess()
      if (isDiscordApiError(error, 403)) await notePermissionProblem(env, row.guild_id, 'grant')
      console.warn(
        '[match-voice] could not add match voice permissions',
        { sessionId: row.session_id, playerId },
        error,
      )
      return
    }
    if (outcome === 'uncertain') return
    await db
      .prepare('UPDATE match_voice_grants SET granted_at = ?, uncertain = 0 WHERE session_id = ? AND player_id = ?')
      .bind(plan.accessOnly ? 0 : grantedAt(), row.session_id, playerId)
      .run()
  }
  const grantOne = async (playerId: string, channelId: string) => {
    let previous = current.get(playerId)
    if (previous && previous.channel_id !== channelId) return
    const waiting = revoking.get(playerId)
    if (waiting) {
      // The player waits until a possible late write on their previous channel has been checked.
      if (waiting.channel_id !== channelId) return
      await db
        .prepare(
          `UPDATE match_voice_grants SET revoked_at = NULL, recheck_at = NULL, rechecks = 0, failures = 0, granted_at = -1
           WHERE session_id = ? AND player_id = ?`,
        )
        .bind(row.session_id, playerId)
        .run()
      previous = { ...waiting, revoked_at: null, recheck_at: null, rechecks: 0, failures: 0, granted_at: -1 }
    }
    // Writing a confirmed grant again could undo a moderator's later change.
    if (previous && previous.granted_at >= 0) {
      add(playerId)
      if (!access) await upgrade(playerId, channelId, previous)
      return
    }
    let member: Overwrite | undefined
    try {
      if (previous) {
        // A retry starts from the channel as it is now, so a moderator's change since the last attempt is kept.
        const list = await channelOverwrites(channelId)
        if (!list) return
        const seen = list.find(o => o.type === 1 && o.id === playerId)
        const earlier = parseApplied(previous.applied)
        if (earlier && seen && sameOverwrite(seen, earlier)) {
          const base = previous.base != null ? decodeBase(playerId, previous.base) : undefined
          const confirmedAt = earlier.access || planGrant(base).accessOnly ? 0 : grantedAt()
          await db
            .prepare(
              'UPDATE match_voice_grants SET granted_at = ?, uncertain = 0 WHERE session_id = ? AND player_id = ?',
            )
            .bind(confirmedAt, row.session_id, playerId)
            .run()
          add(playerId)
          if (!access) await upgrade(playerId, channelId, { ...previous, granted_at: confirmedAt, uncertain: 0 })
          return
        }
        // Bits an earlier write may have added never become part of the player's own overwrite.
        member = previous.uncertain && earlier ? withoutBits(seen, BigInt(earlier.added)) : seen
        if (reused.has(channelId)) member = await ownOverwrite(db, row.session_id, playerId, channelId, member)
      } else if (reused.has(channelId)) {
        const list = await channelOverwrites(channelId)
        if (!list) return
        member = await ownOverwrite(
          db,
          row.session_id,
          playerId,
          channelId,
          list.find(o => o.type === 1 && o.id === playerId),
        )
      } else member = await categoryMember(playerId)
    } catch (error) {
      console.warn('[match-voice] could not read voice permissions', { sessionId: row.session_id, playerId }, error)
      return
    }
    const plan = planGrant(member)
    const applied: AppliedGrant = access
      ? planAccess(member)
      : { allow: plan.allow, deny: plan.deny, added: plan.added }
    // Recorded before the write: until Discord answers, the grant may already be on the channel.
    const reserved = await db
      .prepare(
        `INSERT INTO match_voice_grants (session_id, player_id, channel_id, granted_at, base, applied, uncertain)
         VALUES (?, ?, ?, -1, ?, ?, 1)
         ON CONFLICT(session_id, player_id) DO UPDATE SET granted_at = -1, base = excluded.base,
           applied = excluded.applied, uncertain = 1
         WHERE match_voice_grants.channel_id = excluded.channel_id AND match_voice_grants.revoked_at IS NULL
         RETURNING session_id`,
      )
      .bind(row.session_id, playerId, channelId, encodeBase(member), JSON.stringify(applied))
      .first()
    if (!reserved) return
    let outcome: WriteOutcome
    try {
      ;({ outcome } = await discordWrite(
        env,
        'grant match voice permissions',
        'PUT',
        `/channels/${channelId}/permissions/${playerId}`,
        { type: 1, allow: applied.allow, deny: applied.deny },
      ))
    } catch (error) {
      // Discord refused this write. Only an earlier unconfirmed write could still be on the channel.
      await db
        .prepare('UPDATE match_voice_grants SET uncertain = ? WHERE session_id = ? AND player_id = ?')
        .bind(previous?.uncertain ? 1 : 0, row.session_id, playerId)
        .run()
      if (isDiscordApiError(error, 403)) await notePermissionProblem(env, row.guild_id, 'grant')
      console.warn('[match-voice] could not grant voice permissions', { sessionId: row.session_id, playerId }, error)
      return
    }
    if (outcome === 'uncertain') return
    await db
      .prepare('UPDATE match_voice_grants SET granted_at = ?, uncertain = 0 WHERE session_id = ? AND player_id = ?')
      .bind(access || plan.accessOnly ? 0 : grantedAt(), row.session_id, playerId)
      .run()
    add(playerId)
  }
  const waves = [
    [...targets].filter(([playerId]) => first.has(playerId)),
    [...targets].filter(([playerId]) => !first.has(playerId)),
  ]
  for (const wave of waves) await settleAll(wave.map(([playerId, channelId]) => grantOne(playerId, channelId)))
  return granted
}

/** Waits for every task, then throws the first failure, preferring an abandoned operation. */
async function settleAll<T>(tasks: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(tasks)
  const failed = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (failed.length)
    throw (failed.find(result => result.reason instanceof MatchVoiceAbandonedError) ?? failed[0]!).reason
  return results.map(result => (result as PromiseFulfilledResult<T>).value)
}
/**
 * A player's own overwrite on a borrowed channel. While another session's grant is still on it, the overwrite
 * from before that grant is used, so a temporary grant never becomes someone's permanent permissions.
 */
async function ownOverwrite(
  db: D1Database,
  sessionId: string,
  playerId: string,
  channelId: string,
  seen: Overwrite | undefined,
): Promise<Overwrite | undefined> {
  const others = (
    await db
      .prepare(
        'SELECT base, applied FROM match_voice_grants WHERE channel_id = ? AND player_id = ? AND session_id != ?',
      )
      .bind(channelId, playerId, sessionId)
      .all<Pick<GrantRow, 'base' | 'applied'>>()
  ).results
  const before = others.find(other => other.base != null)
  if (before) return decodeBase(playerId, before.base!)
  if (!others.length || !seen) return seen
  const added = others.reduce((bits, other) => bits | BigInt(parseApplied(other.applied)?.added ?? '0'), 0n)
  const allow = BigInt(seen.allow) & ~(added || PLAYER_VOICE_PERMISSIONS)
  return allow || BigInt(seen.deny) ? { ...seen, allow: allow.toString() } : undefined
}

type RevokeResult = 'done' | 'pending'

/** What is left to remove from the player's overwrite, or null when nothing the bot added is on it. */
function removalFor(
  grant: GrantRow,
  current: Overwrite | undefined,
  base: Overwrite | undefined,
  baseKnown: boolean,
): { allow: bigint; deny: bigint } | null {
  if (!current) return null
  const applied = parseApplied(grant.applied) ?? (baseKnown ? planGrant(base) : null)
  const untouched = applied != null && sameOverwrite(current, applied)
  const allow = untouched
    ? BigInt(base?.allow ?? '0')
    : BigInt(current.allow) & ~(applied ? BigInt(applied.added) : PLAYER_VOICE_PERMISSIONS)
  const deny = untouched ? BigInt(base?.deny ?? '0') : BigInt(current.deny)
  return allow === BigInt(current.allow) && deny === BigInt(current.deny) ? null : { allow, deny }
}

function grantRetryDelay(failures: number) {
  return Math.min(MATCH_VOICE_RECHECK_MS * 2 ** Math.max(0, failures - 1), MAX_GRANT_RETRY_MS)
}

/**
 * Takes back what a grant added and keeps any change someone else made to the player's overwrite since. The record
 * is only closed once a read of the channel shows the bot's permissions are gone. When a write may still land, the
 * channel is read again after 30 seconds and two minutes before the record is closed. Failures keep the record
 * and try again later, waiting longer each time.
 */
async function revokeGrant(
  env: MatchVoiceEnv,
  row: SessionRow,
  grant: GrantRow,
  channelOverwrites: ChannelOverwrites,
  categoryMember: (playerId: string) => Promise<Overwrite | undefined>,
  now: number,
): Promise<RevokeResult> {
  const db = env.DB
  const key = [grant.session_id, grant.player_id] as const
  const close = async () => {
    await db
      .prepare('DELETE FROM match_voice_grants WHERE session_id = ? AND player_id = ?')
      .bind(...key)
      .run()
    return 'done' as const
  }
  // Never sent, or Discord refused every write: nothing of the bot's can be on the channel.
  if (grant.granted_at < 0 && !grant.uncertain && grant.revoked_at == null) return close()

  let result: 'clean' | 'removed' | 'uncertain' | 'failed'
  let failure: unknown
  try {
    const list = await channelOverwrites(grant.channel_id)
    const current = list?.find(o => o.type === 1 && o.id === grant.player_id)
    let base: Overwrite | undefined
    let baseKnown = true
    if (current) {
      try {
        base = grant.base != null ? decodeBase(grant.player_id, grant.base) : await categoryMember(grant.player_id)
      } catch (error) {
        baseKnown = false
        console.warn(
          '[match-voice] could not read the permissions a player had before the match; removing only match permissions',
          { sessionId: row.session_id, playerId: grant.player_id },
          error,
        )
      }
    }
    const removal = removalFor(grant, current, base, baseKnown)
    if (!removal) result = 'clean'
    else {
      const keep = removal.allow !== 0n || removal.deny !== 0n
      let wrote: WriteOutcome
      try {
        ;({ outcome: wrote } = await discordWrite(
          env,
          'remove match voice permissions',
          keep ? 'PUT' : 'DELETE',
          `/channels/${grant.channel_id}/permissions/${grant.player_id}`,
          keep ? { type: 1, allow: removal.allow.toString(), deny: removal.deny.toString() } : undefined,
        ))
      } catch (error) {
        if (!isDiscordApiError(error, 404)) throw error
        wrote = 'applied'
      }
      if (wrote === 'uncertain') result = 'uncertain'
      else {
        // Confirmed by Discord; read the channel once more before trusting it.
        let after: Overwrite[] | null
        try {
          after = await readChannelOverwrites(env, grant.channel_id)
        } catch (error) {
          if (!isDiscordApiError(error, 404)) throw error
          after = null
        }
        const again = after?.find(o => o.type === 1 && o.id === grant.player_id)
        result = removalFor(grant, again, base, baseKnown) ? 'uncertain' : 'removed'
      }
    }
  } catch (error) {
    if (error instanceof MatchVoiceAbandonedError) throw error
    result = 'failed'
    failure = error
  }

  if (result === 'failed' || result === 'uncertain') {
    const failures = grant.failures + 1
    const delay =
      result === 'failed' ? grantRetryDelay(failures) : Math.max(MATCH_VOICE_RECHECK_MS, grantRetryDelay(failures))
    await db
      .prepare(
        `UPDATE match_voice_grants SET revoked_at = COALESCE(revoked_at, ?), recheck_at = ?, failures = ?,
           uncertain = CASE WHEN ? THEN 1 ELSE uncertain END, rechecks = CASE WHEN ? THEN 0 ELSE rechecks END
         WHERE session_id = ? AND player_id = ?`,
      )
      .bind(now, now + delay, failures, result === 'uncertain' ? 1 : 0, result === 'uncertain' ? 1 : 0, ...key)
      .run()
    if (result === 'failed') {
      if (isDiscordApiError(failure, 403) && grant.failures === 0)
        await notePermissionProblem(env, row.guild_id, 'grant')
      if (grant.failures === 0)
        console.warn(
          '[match-voice] could not remove voice permissions; trying again later',
          { sessionId: row.session_id, playerId: grant.player_id, channelId: grant.channel_id },
          failure,
        )
      else if (delay === MAX_GRANT_RETRY_MS && grantRetryDelay(grant.failures) < MAX_GRANT_RETRY_MS)
        console.warn('[match-voice] still cannot remove voice permissions; trying again every hour', {
          sessionId: row.session_id,
          playerId: grant.player_id,
          channelId: grant.channel_id,
        })
    }
    return 'pending'
  }

  // A write that may still land is ruled out only by clean reads spread over a few minutes.
  const lateWrite = grant.uncertain === 1
  if (lateWrite && (result === 'removed' || grant.rechecks < LATE_WRITE_CHECKS_MS.length)) {
    const step = result === 'removed' ? 0 : grant.rechecks
    await db
      .prepare(
        `UPDATE match_voice_grants SET revoked_at = COALESCE(revoked_at, ?), recheck_at = ?, rechecks = ?, failures = 0
         WHERE session_id = ? AND player_id = ?`,
      )
      .bind(now, now + LATE_WRITE_CHECKS_MS[step]!, step + 1, ...key)
      .run()
    return 'pending'
  }
  return close()
}

/** Checks grants that were taken back but not yet confirmed gone. Returns the sessions it checked. */
export async function recheckGrants(env: MatchVoiceEnv, guildId: string, now: number): Promise<Set<string>> {
  const due = (
    await env.DB.prepare(
      `SELECT g.* FROM match_voice_grants g JOIN match_voice_sessions s ON s.session_id = g.session_id
       WHERE s.guild_id = ? AND g.revoked_at IS NOT NULL AND g.recheck_at <= ? ORDER BY g.recheck_at`,
    )
      .bind(guildId, now)
      .all<GrantRow>()
  ).results
  const checked = new Set<string>()
  for (const grant of due) {
    try {
      const row = await readSession(env.DB, grant.session_id)
      if (!row) continue
      const { categoryMember, channelOverwrites } = grantReaders(env, row)
      await revokeGrant(env, row, grant, channelOverwrites, categoryMember, now)
      checked.add(row.session_id)
    } catch (error) {
      if (error instanceof MatchVoiceAbandonedError) throw error
      console.warn(
        '[match-voice] could not check a channel for leftover permissions',
        { sessionId: grant.session_id, playerId: grant.player_id },
        error,
      )
      await deferGrantCheck(env.DB, grant, now)
    }
  }
  return checked
}

/** Moves a grant's next check into the future after an error, so a failing check never repeats right away. */
async function deferGrantCheck(db: D1Database, grant: GrantRow, now: number) {
  await db
    .prepare(
      `UPDATE match_voice_grants SET revoked_at = COALESCE(revoked_at, ?), recheck_at = ?, failures = failures + 1
       WHERE session_id = ? AND player_id = ?`,
    )
    .bind(now, now + grantRetryDelay(grant.failures + 1), grant.session_id, grant.player_id)
    .run()
    .catch(() => {})
}
async function readAfkChannel(env: MatchVoiceEnv, row: SessionRow): Promise<string | null> {
  if (row.afk_channel_id != null) return row.afk_channel_id
  try {
    const guild = await discordApi<{ afk_channel_id?: string | null }>(
      env.DISCORD_TOKEN,
      'fetch guild',
      'GET',
      `/guilds/${row.guild_id}`,
    )
    return guild?.afk_channel_id === undefined ? null : (guild.afk_channel_id ?? '')
  } catch (error) {
    console.warn('[match-voice] could not read the AFK channel', { guildId: row.guild_id }, error)
    return null
  }
}

async function getVoiceState(env: MatchVoiceEnv, guildId: string, userId: string) {
  try {
    const state = await discordApi<{ channel_id: string | null; mute?: boolean }>(
      env.DISCORD_TOKEN,
      'fetch voice state',
      'GET',
      `/guilds/${guildId}/voice-states/${userId}`,
    )
    if (!state || state.channel_id === undefined) throw new Error('Missing Discord voice state')
    return state
  } catch (error) {
    if (isDiscordApiError(error, 404) && error.code === 10065) return null
    throw error
  }
}

async function movePlayer(
  env: MatchVoiceEnv,
  row: SessionRow,
  playerId: string,
  target: string,
): Promise<WriteOutcome | 'failed'> {
  try {
    const { outcome } = await discordWrite(
      env,
      'move player to match voice',
      'PATCH',
      `/guilds/${row.guild_id}/members/${playerId}`,
      { channel_id: target },
    )
    return outcome
  } catch (error) {
    if (isDiscordApiError(error, 400)) return 'failed'
    if (isDiscordApiError(error, 403)) await notePermissionProblem(env, row.guild_id, 'move')
    console.warn('[match-voice] could not move a player', { sessionId: row.session_id, playerId }, error)
    return 'failed'
  }
}

async function publishLinks(env: MatchVoiceEnv, row: SessionRow, channels: ChannelRow[]) {
  const links: MatchVoiceLinks = {
    guildId: row.guild_id,
    rooms: channels.map(channel => ({ room: channel.room, channelId: channel.channel_id })),
  }
  try {
    await env.KV.put(`${LINKS_KEY_PREFIX}${row.session_id}`, JSON.stringify(links), {
      expirationTtl: 3 * 24 * 60 * 60,
    })
    if (links.rooms.length > 0 && row.message_channel_id && row.message_id) {
      const message = await discordApi<{ embeds?: unknown[] }>(
        env.DISCORD_TOKEN,
        'read lobby message',
        'GET',
        `/channels/${row.message_channel_id}/messages/${row.message_id}`,
      )
      await editChannelMessage(env.DISCORD_TOKEN, row.message_channel_id, row.message_id, {
        content: null,
        embeds: withMatchVoiceLinks(message?.embeds ?? [], links),
        allowed_mentions: { parse: [] },
      })
    }
  } catch (error) {
    console.warn('[match-voice] could not show voice links on the lobby message', { sessionId: row.session_id }, error)
  }
}

/** A lobby back to open keeps the channels the bot created and gives back the server's War channels. */
async function reopenLobby(env: MatchVoiceEnv, row: SessionRow, now: number) {
  await reconcileGrants(env, row, new Map(), now)
  await releaseBorrowedChannels(env.DB, row.session_id, now)
  await env.KV.delete(`${LINKS_KEY_PREFIX}${row.session_id}`).catch(() => {})
}

/** Releases borrowed War channels that no longer carry a grant from this session. Returns the channels still held. */
async function releaseBorrowedChannels(db: D1Database, sessionId: string, now: number): Promise<ChannelRow[]> {
  const channels = await readChannels(db, sessionId)
  const grantedChannels = new Set((await readGrants(db, sessionId)).map(grant => grant.channel_id))
  const kept: ChannelRow[] = []
  for (const channel of channels) {
    if (channel.reused && !grantedChannels.has(channel.channel_id)) {
      await db
        .prepare(
          'UPDATE match_voice_channels SET deleted_at = ? WHERE session_id = ? AND room = ? AND deleted_at IS NULL',
        )
        .bind(now, sessionId, channel.room)
        .run()
    } else kept.push(channel)
  }
  return kept
}

async function finishMatchVoice(env: MatchVoiceEnv, row: SessionRow, now: number, checkedEmpty = false) {
  const db = env.DB
  if (!row.audit_done_at) {
    let done = false
    try {
      await reviewPlayerModeration(env, row, now)
      done = true
    } catch (error) {
      if (isDiscordApiError(error, 403)) {
        await notePermissionProblem(env, row.guild_id, 'audit')
        done = true
      } else console.warn('[match-voice] could not review voice moderation', { sessionId: row.session_id }, error)
    }
    if (done || now - (row.ended_at ?? now) > 60 * 60_000)
      await db
        .prepare('UPDATE match_voice_sessions SET audit_done_at = ? WHERE session_id = ?')
        .bind(now, row.session_id)
        .run()
  }

  await reconcileGrants(env, row, new Map(), now)
  await env.KV.delete(`${LINKS_KEY_PREFIX}${row.session_id}`).catch(() => {})
  await db
    .prepare(`UPDATE match_voice_sessions SET pending_moves = '[]' WHERE session_id = ?`)
    .bind(row.session_id)
    .run()

  const channels = await releaseBorrowedChannels(db, row.session_id, now)
  const created = channels.filter(channel => !channel.reused)
  if (created.length > 0) {
    const empty =
      checkedEmpty ||
      (row.ended_at != null && now - row.ended_at >= MATCH_VOICE_DELETE_DEADLINE_MS) ||
      (await noPlayersIn(env, row, new Set(created.map(channel => channel.channel_id))))
    if (empty) await deleteCreatedChannels(env, row, created, now)
  }

  const [left, grants, current] = await Promise.all([
    readChannels(db, row.session_id),
    readGrants(db, row.session_id),
    readSession(db, row.session_id),
  ])
  if (left.length === 0 && grants.length === 0 && current?.audit_done_at)
    await db.batch([
      db
        .prepare(`UPDATE match_voice_sessions SET state = 'done', updated_at = ? WHERE session_id = ?`)
        .bind(now, row.session_id),
      db.prepare('DELETE FROM match_voice_names WHERE session_id = ?').bind(row.session_id),
    ])
}

async function deleteCreatedChannels(env: MatchVoiceEnv, row: SessionRow, created: ChannelRow[], now: number) {
  for (const channel of created) {
    try {
      const { outcome } = await discordWrite(
        env,
        'delete match voice channel',
        'DELETE',
        `/channels/${channel.channel_id}`,
      )
      if (outcome === 'uncertain') continue
    } catch (error) {
      if (!isDiscordApiError(error, 404)) {
        if (isDiscordApiError(error, 403)) await notePermissionProblem(env, row.guild_id, 'delete')
        console.warn('[match-voice] could not delete a match voice channel', { sessionId: row.session_id }, error)
        continue
      }
    }
    await env.DB.prepare('UPDATE match_voice_channels SET deleted_at = ? WHERE session_id = ? AND room = ?')
      .bind(now, row.session_id, channel.room)
      .run()
    await releaseChannelNumber(env.DB, row.session_id, channel.room)
  }
}

/**
 * Rooms the bot created for an earlier draft that the current draft does not use are deleted once nobody is in
 * them, and borrowed ones without grants are given back.
 */
async function deleteUnusedRooms(env: MatchVoiceEnv, row: SessionRow, now: number) {
  const used = new Set(parsePlayers(row.players).map(player => player.room))
  const grantedChannels = new Set((await readGrants(env.DB, row.session_id)).map(grant => grant.channel_id))
  const unused = (await readChannels(env.DB, row.session_id)).filter(
    channel => !used.has(channel.room) && !grantedChannels.has(channel.channel_id),
  )
  for (const channel of unused.filter(candidate => candidate.reused))
    await env.DB.prepare(
      'UPDATE match_voice_channels SET deleted_at = ? WHERE session_id = ? AND room = ? AND deleted_at IS NULL',
    )
      .bind(now, row.session_id, channel.room)
      .run()
  const created = unused.filter(channel => !channel.reused)
  if (created.length && (await noPlayersIn(env, row, new Set(created.map(channel => channel.channel_id)))))
    await deleteCreatedChannels(env, row, created, now)
}

/**
 * Voice came back on while the last match's rooms still wait for cleanup. The old match's moderation is reviewed
 * first; its grants are taken back and borrowed channels given back, and the rooms the bot created stay with the
 * session, so the next draft reuses them and the old deadline never deletes them.
 */
async function rearmEndedSession(env: MatchVoiceEnv, row: SessionRow, now: number): Promise<SessionRow | null> {
  if (!row.audit_done_at) {
    try {
      await reviewPlayerModeration(env, row, now)
    } catch (error) {
      if (isDiscordApiError(error, 403)) await notePermissionProblem(env, row.guild_id, 'audit')
      else
        console.warn(
          '[match-voice] could not review voice moderation before the next draft',
          { sessionId: row.session_id },
          error,
        )
    }
  }
  await reconcileGrants(env, row, new Map(), now)
  await releaseBorrowedChannels(env.DB, row.session_id, now)
  await env.DB.prepare('DELETE FROM match_voice_channels WHERE session_id = ? AND deleted_at IS NOT NULL')
    .bind(row.session_id)
    .run()
  return env.DB.prepare(
    `UPDATE match_voice_sessions SET state = 'lobby', ended_at = NULL, audit_done_at = NULL, updated_at = ?
     WHERE session_id = ? RETURNING *`,
  )
    .bind(now, row.session_id)
    .first<SessionRow>()
}
async function noPlayersIn(env: MatchVoiceEnv, row: SessionRow, channelIds: Set<string>): Promise<boolean> {
  const players = parseList(row.participants).filter(isSnowflake)
  if (!players.length) return false
  for (const playerId of players) {
    try {
      const state = await getVoiceState(env, row.guild_id, playerId)
      if (state?.channel_id && channelIds.has(state.channel_id)) return false
    } catch (error) {
      console.warn('[match-voice] could not check who is still in match voice', { sessionId: row.session_id }, error)
      return false
    }
  }
  return true
}

/** Undoes server mutes that match players who are not moderators set, and posts a summary to the mod log. */
async function reviewPlayerModeration(env: MatchVoiceEnv, row: SessionRow, now: number) {
  const grants = new Map((await readGrants(env.DB, row.session_id)).map(grant => [grant.player_id, grant]))
  // Only actions during a confirmed match grant count, so a lobby that never had one has nothing to review.
  if (![...grants.values()].some(grant => grant.granted_at > 0) || !row.ended_at) return
  const end = snowflakeAt(row.ended_at + 1)
  const duringGrant = (entry: AuditEntry) => {
    const grant = entry.user_id && grants.get(entry.user_id)
    if (!grant || grant.granted_at <= 0 || BigInt(entry.id) >= end) return false
    if (entry.options?.channel_id && entry.options.channel_id !== grant.channel_id) return false
    return BigInt(entry.id) >= snowflakeAt(Math.max(row.created_at, row.epoch_at ?? 0, grant.granted_at))
  }
  const since = snowflakeAt(row.created_at) - 1n
  const updates = await fetchAuditEntries(env, row.guild_id, 24, since)
  const moves = await fetchAuditEntries(env, row.guild_id, 26, since)
  const disconnects = await fetchAuditEntries(env, row.guild_id, 27, since)
  const playerMutes = updates.filter(
    entry => isSnowflake(entry.target_id) && duringGrant(entry) && muteValue(entry) === true,
  )
  const actors = [...playerMutes, ...moves, ...disconnects].filter(duringGrant).map(entry => entry.user_id!)
  const moderators = await findModerators(env, row.guild_id, new Set(actors))

  const lines: string[] = []
  for (const entry of playerMutes) {
    if (moderators.has(entry.user_id!)) continue
    const outcome = latestMuteMatches(updates, entry.target_id!, entry.user_id!, entry.id)
      ? await undoMute(env, row, entry, now)
      : 'Their mute was changed again later, so the bot left it.'
    lines.push(`- <@${entry.user_id}> muted <@${entry.target_id}>. ${outcome}`)
  }
  for (const [entries, verb] of [
    [moves, 'moved'],
    [disconnects, 'disconnected'],
  ] as const) {
    const counts = new Map<string, number>()
    for (const entry of entries) {
      if (!entry.user_id || !duringGrant(entry) || moderators.has(entry.user_id)) continue
      counts.set(entry.user_id, (counts.get(entry.user_id) ?? 0) + Math.max(1, Number(entry.options?.count ?? 1) || 1))
    }
    for (const [actor, count] of counts) lines.push(`- <@${actor}> ${verb} ${count} member${count === 1 ? '' : 's'}.`)
  }
  if (lines.length === 0) return
  await postModLog(
    env,
    `**Voice moderation by players in match \`${row.match_id ?? row.session_id}\`**\n${lines.join('\n')}`,
  )
}

/** The given members who are server moderators: configured moderator roles, Administrator, Manage Server or owner. */
async function findModerators(env: MatchVoiceEnv, guildId: string, userIds: Set<string>): Promise<Set<string>> {
  const moderators = new Set<string>()
  if (userIds.size === 0) return moderators
  const guild = await discordApi<{ owner_id?: string }>(env.DISCORD_TOKEN, 'fetch guild', 'GET', `/guilds/${guildId}`)
  const roles = await discordApi<{ id: string; permissions?: string }[]>(
    env.DISCORD_TOKEN,
    'fetch guild roles',
    'GET',
    `/guilds/${guildId}/roles`,
  )
  const rolePermissions = new Map(
    (roles ?? []).filter(role => role.permissions != null).map(role => [role.id, BigInt(role.permissions!)]),
  )
  for (const userId of userIds) {
    if (guild?.owner_id === userId) {
      moderators.add(userId)
      continue
    }
    let member: { roles?: string[] } | null
    try {
      member = await discordApi<{ roles?: string[] }>(
        env.DISCORD_TOKEN,
        'fetch guild member',
        'GET',
        `/guilds/${guildId}/members/${userId}`,
      )
    } catch (error) {
      if (!isDiscordApiError(error, 404)) throw error
      member = null
    }
    const memberRoles = member?.roles
    if (
      !memberRoles ||
      !guild?.owner_id ||
      !rolePermissions.has(guildId) ||
      memberRoles.some(id => !rolePermissions.has(id))
    ) {
      moderators.add(userId)
      continue
    }
    let permissions = rolePermissions.get(guildId) ?? 0n
    for (const roleId of memberRoles) permissions |= rolePermissions.get(roleId) ?? 0n
    if (
      (permissions & MUTE_MEMBERS) !== 0n ||
      (await canUseModCommands({ permissions: permissions.toString(), roles: memberRoles, guildId, kv: env.KV }))
    )
      moderators.add(userId)
  }
  return moderators
}

function latestMuteMatches(entries: AuditEntry[], target: string, actor: string, id: string): boolean {
  let latest: AuditEntry | undefined
  for (const entry of entries) {
    if (entry.target_id && entry.target_id !== target) continue
    if (entry.changes?.length && !entry.changes.some(change => change.key === 'mute')) continue
    if (!latest || compareIds(entry.id, latest.id) > 0) latest = entry
  }
  return latest?.id === id && latest.target_id === target && latest.user_id === actor && muteValue(latest) === true
}

function muteValue(entry: AuditEntry): unknown {
  return entry.changes?.find(change => change.key === 'mute')?.new_value
}

async function undoMute(env: MatchVoiceEnv, row: SessionRow, entry: AuditEntry, now: number): Promise<string> {
  const target = entry.target_id!
  try {
    const state = await getVoiceState(env, row.guild_id, target)
    if (state?.channel_id) {
      if (!state.mute) return 'Already unmuted.'
      const entries = await fetchAuditEntries(env, row.guild_id, 24, BigInt(entry.id) - 1n, 1)
      if (!latestMuteMatches(entries, target, entry.user_id!, entry.id))
        return 'The bot could not confirm the latest mute.'
      await unmute(env, row.guild_id, target)
      return 'Unmuted.'
    }
  } catch (error) {
    if (isDiscordApiError(error, 403)) {
      await notePermissionProblem(env, row.guild_id, 'unmute')
      return 'The bot could not unmute them.'
    }
    console.warn('[match-voice] could not undo a mute right away', { sessionId: row.session_id }, error)
  }
  await env.DB.prepare(
    `INSERT INTO match_voice_unmutes (guild_id, user_id, session_id, actor_id, entry_id, created_at, expires_at, next_attempt_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(guild_id, user_id, session_id) DO NOTHING`,
  )
    .bind(
      row.guild_id,
      target,
      row.session_id,
      entry.user_id!,
      entry.id,
      now,
      now + MATCH_VOICE_UNMUTE_WINDOW_MS,
      now + MATCH_VOICE_UNMUTE_RETRY_MS,
    )
    .run()
  return 'The bot will check again when they join voice.'
}

async function unmute(env: MatchVoiceEnv, guildId: string, userId: string) {
  // Never retried: a second attempt could undo a newer moderator action.
  const { outcome } = await discordWrite(
    env,
    'undo player mute',
    'PATCH',
    `/guilds/${guildId}/members/${userId}`,
    { mute: false },
    `${AUDIT_REASON}: undo a mute set by a player`,
  )
  if (outcome === 'uncertain') throw new Error('Discord did not confirm the unmute')
}

/** Unmutes members once they reconnect, unless someone changed their mute after the match. */
export async function retryPendingUnmutes(env: MatchVoiceEnv, guildId: string, now = Date.now()) {
  const db = env.DB
  await db.prepare('DELETE FROM match_voice_unmutes WHERE guild_id = ? AND expires_at <= ?').bind(guildId, now).run()
  const rows = (
    await db
      .prepare(
        'SELECT * FROM match_voice_unmutes WHERE guild_id = ? AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT 25',
      )
      .bind(guildId, now)
      .all<UnmuteRow>()
  ).results
  for (const row of rows) {
    const key = [row.guild_id, row.user_id, row.session_id] as const
    const remove = () =>
      db
        .prepare('DELETE FROM match_voice_unmutes WHERE guild_id = ? AND user_id = ? AND session_id = ?')
        .bind(...key)
        .run()
    const later = () =>
      db
        .prepare(
          'UPDATE match_voice_unmutes SET attempts = attempts + 1, next_attempt_at = ? WHERE guild_id = ? AND user_id = ? AND session_id = ?',
        )
        .bind(now + MATCH_VOICE_UNMUTE_RETRY_MS, ...key)
        .run()
    try {
      const state = await getVoiceState(env, row.guild_id, row.user_id)
      if (!state?.channel_id) {
        await later()
        continue
      }
      if (state.mute === true) {
        const moderators = await findModerators(env, row.guild_id, new Set([row.actor_id]))
        if (!moderators.has(row.actor_id)) {
          const entries = await fetchAuditEntries(env, row.guild_id, 24, BigInt(row.entry_id) - 1n, 1)
          if (latestMuteMatches(entries, row.user_id, row.actor_id, row.entry_id))
            await unmute(env, row.guild_id, row.user_id)
        }
      }
      await remove()
    } catch (error) {
      if (isDiscordApiError(error, 403)) await notePermissionProblem(env, row.guild_id, 'unmute')
      console.warn('[match-voice] could not retry an unmute', { sessionId: row.session_id }, error)
      await later()
    }
  }
}

async function fetchAuditEntries(
  env: MatchVoiceEnv,
  guildId: string,
  actionType: number,
  since: bigint,
  pages = 5,
): Promise<AuditEntry[]> {
  const entries: AuditEntry[] = []
  let before: string | null = null
  for (let page = 0; page < pages; page++) {
    const query = new URLSearchParams({ action_type: String(actionType), limit: '100' })
    if (before) query.set('before', before)
    const response = await discordApi<{ audit_log_entries?: AuditEntry[] }>(
      env.DISCORD_TOKEN,
      'fetch audit log',
      'GET',
      `/guilds/${guildId}/audit-logs?${query}`,
    )
    const batch = response?.audit_log_entries ?? []
    entries.push(...batch.filter(entry => BigInt(entry.id) > since))
    if (batch.length < 100) break
    const oldest = batch.reduce((min, entry) => (compareIds(entry.id, min) < 0 ? entry.id : min), batch[0]!.id)
    if (BigInt(oldest) <= since) break
    before = oldest
  }
  return entries
}

async function postModLog(env: MatchVoiceEnv, content: string) {
  const channelId = await getSystemChannel(env.KV, 'mod-log')
  if (!channelId) {
    console.warn('[match-voice] no mod log channel is set; skipping a voice moderation note')
    return
  }
  await createChannelMessage(env.DISCORD_TOKEN, channelId, {
    content: content.slice(0, 2000),
    allowed_mentions: { parse: [] },
  })
}

async function notePermissionProblem(env: MatchVoiceEnv, guildId: string, problem: PermissionProblem) {
  console.warn('[match-voice] missing bot permission', { guildId, problem })
  const key = `${PERMISSION_NOTE_PREFIX}${guildId}:${problem}`
  let note = permissionNotes.get(key)
  if (!note) {
    note = (async () => {
      try {
        if (await env.KV.get(key)) return
        await env.KV.put(key, '1', { expirationTtl: 7 * 24 * 60 * 60 })
        await postModLog(env, PERMISSION_PROBLEMS[problem])
      } catch (error) {
        console.warn('[match-voice] could not post a permission note', error)
      }
    })().finally(() => permissionNotes.delete(key))
    permissionNotes.set(key, note)
  }
  await note
}

/** Concurrent permission failures share one check, so a problem is noted once. */
const permissionNotes = new Map<string, Promise<void>>()

export async function isMatchVoiceDrained(db: D1Database, guildId: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT drained_at FROM match_voice_guilds WHERE guild_id = ?')
    .bind(guildId)
    .first<{ drained_at: number | null }>()
  return row?.drained_at != null
}

/** How long the order of a session's events is remembered after its last event. */
const EVENT_MEMORY_MS = 30 * 24 * 60 * 60_000

/** The newest event from a session that was applied, whether or not the session has match voice. */
export async function readEventSeq(db: D1Database, sessionId: string): Promise<number | null> {
  const row = await db
    .prepare('SELECT seq FROM match_voice_events WHERE session_id = ?')
    .bind(sessionId)
    .first<{ seq: number }>()
  return row?.seq ?? null
}

export async function saveEventSeq(db: D1Database, guildId: string, sessionId: string, seq: number, now: number) {
  await db
    .prepare(
      `INSERT INTO match_voice_events (session_id, guild_id, seq, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET seq = MAX(match_voice_events.seq, excluded.seq), updated_at = excluded.updated_at`,
    )
    .bind(sessionId, guildId, seq, now)
    .run()
}

/** Live sessions whose waiting players are due a voice check. */
export async function dueMatchVoicePolls(db: D1Database, guildId: string, now: number): Promise<string[]> {
  const rows = (
    await db
      .prepare(`SELECT * FROM match_voice_sessions WHERE guild_id = ? AND state = 'live' ORDER BY updated_at`)
      .bind(guildId)
      .all<SessionRow>()
  ).results
  return rows.filter(row => (nextPollAt(row) ?? Infinity) <= now).map(row => row.session_id)
}

/** After late-write checks: a finished session continues its cleanup, a lobby gives back its War channels. */
export async function continueAfterRecheck(env: MatchVoiceEnv, sessionId: string, now: number) {
  const row = await readSession(env.DB, sessionId)
  if (row?.state === 'ended') await finishMatchVoice(env, row, now)
  else if (row?.state === 'lobby') {
    await releaseBorrowedChannels(env.DB, sessionId, now)
    await finishUnusedLobby(env.DB, row, now)
  } else if (row?.state === 'prepared') await releaseBorrowedChannels(env.DB, sessionId, now)
}

/** When this server next has voice work: a poll, a late-write check, or cleanup of finished matches and unmutes. */
export async function nextMatchVoiceWork(db: D1Database, guildId: string, upkeepAt: number): Promise<number | null> {
  const times: number[] = []
  if (!(await isMatchVoiceDrained(db, guildId))) {
    const live = (
      await db
        .prepare(`SELECT * FROM match_voice_sessions WHERE guild_id = ? AND state = 'live'`)
        .bind(guildId)
        .all<SessionRow>()
    ).results
    for (const row of live) {
      const due = nextPollAt(row)
      if (due != null) times.push(due)
    }
  }
  const [recheck, ended, unmute, prepared] = await db.batch([
    db
      .prepare(
        `SELECT MIN(g.recheck_at) AS at FROM match_voice_grants g JOIN match_voice_sessions s ON s.session_id = g.session_id
         WHERE s.guild_id = ? AND g.revoked_at IS NOT NULL`,
      )
      .bind(guildId),
    db.prepare(`SELECT COUNT(*) AS at FROM match_voice_sessions WHERE guild_id = ? AND state = 'ended'`).bind(guildId),
    db.prepare('SELECT MIN(next_attempt_at) AS at FROM match_voice_unmutes WHERE guild_id = ?').bind(guildId),
    db
      .prepare(`SELECT MIN(updated_at) AS at FROM match_voice_sessions WHERE guild_id = ? AND state = 'prepared'`)
      .bind(guildId),
  ])
  const value = (result: D1Result | undefined) => (result?.results[0] as { at: number | null } | undefined)?.at ?? null
  const recheckAt = value(recheck)
  if (recheckAt != null) times.push(recheckAt)
  if (value(ended)) times.push(upkeepAt)
  const unmuteAt = value(unmute)
  if (unmuteAt != null) times.push(Math.max(upkeepAt, unmuteAt))
  const preparedAt = value(prepared)
  if (preparedAt != null) times.push(preparedAt + MATCH_VOICE_PREP_IDLE_MS)
  return times.length ? Math.min(...times) : null
}

export interface MatchVoiceDrainReport {
  drained: boolean
  /** Grants still on server War channels. Zero once the drain is complete. */
  borrowedGrants: number
  /** Server War channels still held by a match. Zero once the drain is complete. */
  borrowedHolds: number
  problems: string[]
}

const BORROWED_GRANTS = `FROM match_voice_grants g JOIN match_voice_sessions s ON s.session_id = g.session_id
  WHERE s.guild_id = ? AND EXISTS (SELECT 1 FROM match_voice_channels c
    WHERE c.session_id = g.session_id AND c.channel_id = g.channel_id AND c.reused = 1)`

export async function readMatchVoiceStatus(
  db: D1Database,
  guildId: string,
  problems: string[] = [],
): Promise<MatchVoiceDrainReport> {
  const [grants, holds] = await db.batch([
    db.prepare(`SELECT COUNT(*) AS count ${BORROWED_GRANTS}`).bind(guildId),
    db
      .prepare(
        `SELECT COUNT(*) AS count FROM match_voice_channels c JOIN match_voice_sessions s ON s.session_id = c.session_id
         WHERE s.guild_id = ? AND c.reused = 1 AND c.deleted_at IS NULL`,
      )
      .bind(guildId),
  ])
  const count = (result: D1Result | undefined) => (result?.results[0] as { count: number } | undefined)?.count ?? 0
  return {
    drained: await isMatchVoiceDrained(db, guildId),
    borrowedGrants: count(grants),
    borrowedHolds: count(holds),
    problems,
  }
}

/** Gives back every borrowed War channel in the server that no grant needs anymore. Safe to repeat. */
export async function releaseBorrowedHolds(env: MatchVoiceEnv, guildId: string, now: number): Promise<string[]> {
  const sessions = (
    await env.DB.prepare(
      `SELECT DISTINCT c.session_id FROM match_voice_channels c JOIN match_voice_sessions s ON s.session_id = c.session_id
       WHERE s.guild_id = ? AND c.reused = 1 AND c.deleted_at IS NULL`,
    )
      .bind(guildId)
      .all<{ session_id: string }>()
  ).results
  const problems: string[] = []
  for (const { session_id } of sessions) {
    try {
      await releaseBorrowedChannels(env.DB, session_id, now)
      await env.KV.delete(`${LINKS_KEY_PREFIX}${session_id}`).catch(() => {})
    } catch (error) {
      if (error instanceof MatchVoiceAbandonedError) throw error
      console.warn('[match-voice] could not give back War channels', { sessionId: session_id }, error)
      problems.push(`Could not give back the War channels held by session ${session_id}.`)
    }
  }
  return problems
}

/**
 * One pass of a drain, which prepares for going back to a build without War channel borrowing: stops new
 * placements, takes back every due grant on a borrowed War channel exactly as cleanup does, and gives back the War
 * channels no grant needs anymore. Channels the bot created are left to the normal cleanup. `nextCheckAt` is when
 * the next grant is due to be checked again.
 */
export async function drainMatchVoiceRound(
  env: MatchVoiceEnv,
  guildId: string,
): Promise<MatchVoiceDrainReport & { nextCheckAt: number | null }> {
  const db = env.DB
  const now = (env.clock ?? Date.now)()
  await db
    .prepare(
      `INSERT INTO match_voice_guilds (guild_id, drained_at) VALUES (?, ?)
       ON CONFLICT(guild_id) DO UPDATE SET drained_at = COALESCE(match_voice_guilds.drained_at, excluded.drained_at)`,
    )
    .bind(guildId, now)
    .run()
  const released = (
    await db
      .prepare(
        `UPDATE match_voice_sessions SET state = 'lobby', updated_at = ? WHERE guild_id = ? AND state = 'prepared'
         RETURNING session_id`,
      )
      .bind(now, guildId)
      .all<{ session_id: string }>()
  ).results
  for (const row of released)
    console.log('[match-voice] released prepared voice', { sessionId: row.session_id, reason: 'drained' })
  const problems: string[] = []
  const due = (
    await db
      .prepare(`SELECT g.* ${BORROWED_GRANTS} AND (g.revoked_at IS NULL OR g.recheck_at <= ?)`)
      .bind(guildId, now)
      .all<GrantRow>()
  ).results
  for (const grant of due) {
    try {
      const row = await readSession(db, grant.session_id)
      if (!row) continue
      const { categoryMember, channelOverwrites } = grantReaders(env, row)
      await revokeGrant(env, row, grant, channelOverwrites, categoryMember, now)
    } catch (error) {
      if (error instanceof MatchVoiceAbandonedError) throw error
      console.warn('[match-voice] drain could not remove a grant', { sessionId: grant.session_id }, error)
      await deferGrantCheck(db, grant, now)
    }
  }
  problems.push(...(await releaseBorrowedHolds(env, guildId, now)))
  const left = (await db.prepare(`SELECT g.* ${BORROWED_GRANTS} ORDER BY g.recheck_at`).bind(guildId).all<GrantRow>())
    .results
  for (const grant of left.filter(grant => grant.failures > 0))
    problems.push(
      `Could not remove the permissions of ${grant.player_id} on channel ${grant.channel_id} ` +
        `(${grant.failures} tries so far).`,
    )
  const nextCheckAt = left.reduce<number | null>(
    (min, grant) => (grant.recheck_at == null ? min : min == null ? grant.recheck_at : Math.min(min, grant.recheck_at)),
    left.some(grant => grant.recheck_at == null) ? now : null,
  )
  return { ...(await readMatchVoiceStatus(db, guildId, problems)), nextCheckAt }
}
export async function resumeMatchVoice(db: D1Database, guildId: string) {
  await db.prepare('DELETE FROM match_voice_guilds WHERE guild_id = ?').bind(guildId).run()
}
async function readSession(db: D1Database, sessionId: string) {
  return db.prepare('SELECT * FROM match_voice_sessions WHERE session_id = ?').bind(sessionId).first<SessionRow>()
}

async function readChannels(db: D1Database, sessionId: string) {
  return (
    await db
      .prepare('SELECT * FROM match_voice_channels WHERE session_id = ? AND deleted_at IS NULL ORDER BY room')
      .bind(sessionId)
      .all<ChannelRow>()
  ).results
}

async function readGrants(db: D1Database, sessionId: string) {
  return (await db.prepare('SELECT * FROM match_voice_grants WHERE session_id = ?').bind(sessionId).all<GrantRow>())
    .results
}

function parsePlayers(value: string): MatchVoicePlayer[] {
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed)
      ? parsed.filter(
          (player): player is MatchVoicePlayer =>
            typeof player?.playerId === 'string' && typeof player?.room === 'string',
        )
      : []
  } catch {
    return []
  }
}

function parseList(value: string | null): string[] {
  try {
    const parsed = JSON.parse(value ?? '[]') as unknown
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

function snowflakeAt(ms: number): bigint {
  return ms <= Number(DISCORD_EPOCH) ? 0n : (BigInt(Math.floor(ms)) - DISCORD_EPOCH) << 22n
}

function compareIds(left: string, right: string): number {
  const a = BigInt(left)
  const b = BigInt(right)
  return a < b ? -1 : a > b ? 1 : 0
}
