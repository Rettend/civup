import type { SocialDatabase } from './common.ts'
import type {
  InboxItem,
  NotificationChannel,
  NotificationEvent,
  NotificationPreferences,
  SocialPage,
} from '@civup/session'
import { cursorFor, pageOptions, socialSessionPhasesSql, SocialError } from './common.ts'

// One predicate for pages, individual items and badges; ended invites remain in history.
const actionableSql = `action_id IS NOT NULL AND resolved_at IS NULL AND (expires_at IS NULL OR expires_at>?) AND
  (event!='invite' OR EXISTS(SELECT 1 FROM social_invites i JOIN session_directory d ON d.session_id=i.session_id
    WHERE i.id=social_inbox.action_id AND i.state='pending' AND i.expires_at>? AND d.phase IN ${socialSessionPhasesSql}))`
export const SOCIAL_INBOX_EXPIRY_BATCH_SIZE = 500

/** Cron only: resolve one indexed oldest-expiry batch, never delete durable history. */
export async function resolveExpiredInboxActions(db: SocialDatabase, now = Date.now()): Promise<number> {
  const result = await db
    .prepare(`UPDATE social_inbox SET resolved_at=? WHERE resolved_at IS NULL AND id IN (
    SELECT id FROM social_inbox WHERE action_id IS NOT NULL AND resolved_at IS NULL AND expires_at IS NOT NULL AND expires_at<=?
    ORDER BY expires_at,id LIMIT ?)`)
    .bind(now, now, SOCIAL_INBOX_EXPIRY_BATCH_SIZE)
    .run()
  return result.meta.changes
}

const events = new Set<NotificationEvent>([
  'friend_request',
  'friend_accepted',
  'invite',
  'result_reported',
  'result_revised',
  'ready_check',
  'rank_increase',
  'division_change',
  'voice_join',
  'opponent_join',
  'reminder',
  'friend_live',
])
const channels = new Set<NotificationChannel>(['sound', 'system', 'discord_dm', 'celebration'])
export function defaultPreferences(): NotificationPreferences {
  return {
    channels: {},
    quietHours: { enabled: false, startMinute: 1320, endMinute: 480, timeZone: 'UTC' },
    deferWhilePlaying: true,
  }
}
export function parsePreferences(value: unknown): NotificationPreferences {
  if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value).length > 4096)
    throw new SocialError('Choose valid notification settings.')
  const input = value as NotificationPreferences
  const result = defaultPreferences()
  if (input.channels) {
    for (const [event, selected] of Object.entries(input.channels)) {
      if (
        !events.has(event as NotificationEvent) ||
        !Array.isArray(selected) ||
        selected.length > 4 ||
        selected.some(channel => !channels.has(channel))
      )
        throw new SocialError('Choose supported notification events and channels.')
      result.channels[event as NotificationEvent] = [...new Set(selected)]
    }
  }
  if (input.quietHours) {
    const quiet = input.quietHours
    if (
      typeof quiet.enabled !== 'boolean' ||
      !Number.isInteger(quiet.startMinute) ||
      !Number.isInteger(quiet.endMinute) ||
      quiet.startMinute < 0 ||
      quiet.startMinute > 1439 ||
      quiet.endMinute < 0 ||
      quiet.endMinute > 1439 ||
      typeof quiet.timeZone !== 'string' ||
      quiet.timeZone.length > 64 ||
      (quiet.enabled && quiet.startMinute === quiet.endMinute)
    )
      throw new SocialError('Choose a start time, end time, and time zone for quiet hours.')
    try {
      new Intl.DateTimeFormat('en', { timeZone: quiet.timeZone }).format()
    } catch {
      throw new SocialError('Choose a supported time zone.')
    }
    result.quietHours = { ...quiet }
  }
  if (input.deferWhilePlaying !== undefined) {
    if (typeof input.deferWhilePlaying !== 'boolean')
      throw new SocialError('Choose when notifications can interrupt a game.')
    result.deferWhilePlaying = input.deferWhilePlaying
  }
  return result
}
export async function getPreferences(db: SocialDatabase, id: string) {
  const row = await db
    .prepare('SELECT preferences_json FROM social_profiles WHERE player_id=?')
    .bind(id)
    .first<{ preferences_json: string }>()
  return row ? parsePreferences(JSON.parse(row.preferences_json)) : defaultPreferences()
}
export async function savePreferences(db: SocialDatabase, id: string, value: unknown) {
  const prefs = parsePreferences(value)
  await db
    .prepare('UPDATE social_profiles SET preferences_json=? WHERE player_id=?')
    .bind(JSON.stringify(prefs), id)
    .run()
  return prefs
}
export function deliveryChannels(
  prefs: NotificationPreferences,
  event: NotificationEvent,
  now = Date.now(),
  playing = false,
): NotificationChannel[] {
  return alertsPaused(prefs, now, playing) ? [] : (prefs.channels[event] ?? [])
}
function alertsPaused(prefs: NotificationPreferences, now: number, playing: boolean) {
  if (playing && prefs.deferWhilePlaying) return true
  const quiet = prefs.quietHours
  if (quiet.enabled) {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: quiet.timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now)
    const minute =
      Number(parts.find(part => part.type === 'hour')!.value) * 60 +
      Number(parts.find(part => part.type === 'minute')!.value)
    if (
      quiet.startMinute < quiet.endMinute
        ? minute >= quiet.startMinute && minute < quiet.endMinute
        : minute >= quiet.startMinute || minute < quiet.endMinute
    )
      return true
  }
  return false
}

export function inboxInsert(
  db: SocialDatabase,
  recipient: string,
  event: NotificationEvent,
  key: string,
  payload: Record<string, string | number>,
  actionId: string | null = null,
  expiresAt: number | null = null,
  now = Date.now(),
) {
  return db
    .prepare(
      'INSERT INTO social_inbox(id,recipient_id,event,dedupe_key,payload_json,action_id,expires_at,created_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(recipient_id,dedupe_key) DO NOTHING',
    )
    .bind(crypto.randomUUID(), recipient, event, key, JSON.stringify(payload), actionId, expiresAt, now)
}

export async function readInbox(
  db: SocialDatabase,
  id: string,
  filter: string,
  limit: unknown = 20,
  cursor?: string,
): Promise<SocialPage<InboxItem>> {
  const { size, after } = pageOptions(limit, cursor)
  if (!['all', 'unread', 'actionable'].includes(filter))
    throw new SocialError('Choose all, unread, or actionable notifications.')
  const now = Date.now()
  const condition =
    filter === 'unread' ? ' AND read_at IS NULL' : filter === 'actionable' ? ` AND (${actionableSql})` : ''
  const values: (string | number)[] = [now, now, id]
  if (filter === 'actionable') values.push(now, now)
  if (after) values.push(after[0], after[1])
  values.push(size + 1)
  const rows = (
    await db
      .prepare(
        `SELECT *,(${actionableSql}) AS actionable FROM social_inbox WHERE recipient_id=?${condition}${after ? ' AND (created_at,id)<(?,?)' : ''} ORDER BY created_at DESC,id DESC LIMIT ?`,
      )
      .bind(...values)
      .all<InboxRow>()
  ).results
  const own = await db
    .prepare('SELECT preferences_json,last_seen_at,presence_state FROM social_profiles WHERE player_id=?')
    .bind(id)
    .first<{ preferences_json: string; last_seen_at: number; presence_state: string }>()
  const prefs = own ? parsePreferences(JSON.parse(own.preferences_json)) : defaultPreferences()
  const playing = Boolean(
    own && own.last_seen_at > now - 180000 && ['drafting', 'in_game'].includes(own.presence_state),
  )
  const paused = alertsPaused(prefs, now, playing)
  const payloads = rows.slice(0, size).map(row => JSON.parse(row.payload_json) as Record<string, string | number>)
  const senders = [
    ...new Set(payloads.flatMap(payload => (typeof payload.fromPlayerId === 'string' ? [payload.fromPlayerId] : []))),
  ]
  const hidden = new Set<string>()
  for (let offset = 0; offset < senders.length; offset += 40) {
    const ids = senders.slice(offset, offset + 40),
      marks = ids.map(() => '?').join(',')
    const controls = (
      await db
        .prepare(
          `SELECT owner_id,target_id FROM social_controls WHERE (owner_id=? AND target_id IN (${marks}) AND (blocked=1 OR muted=1)) OR (target_id=? AND owner_id IN (${marks}) AND blocked=1)`,
        )
        .bind(id, ...ids, id, ...ids)
        .all<{ owner_id: string; target_id: string }>()
    ).results
    for (const control of controls) hidden.add(control.owner_id === id ? control.target_id : control.owner_id)
  }
  const items = rows.slice(0, size).map((row, index) => ({
    id: row.id,
    event: row.event,
    createdAt: row.created_at,
    readAt: row.read_at,
    actionable: Boolean(row.actionable),
    actionId: row.action_id,
    payload: payloads[index]!,
    channels: paused || hidden.has(String(payloads[index]!.fromPlayerId)) ? [] : (prefs.channels[row.event] ?? []),
  }))
  const last = rows[size - 1]
  return { items, nextCursor: rows.length > size && last ? cursorFor(last.created_at, last.id) : null }
}
interface InboxRow {
  id: string
  event: NotificationEvent
  created_at: number
  read_at: number | null
  resolved_at: number | null
  action_id: string | null
  expires_at: number | null
  payload_json: string
  actionable: number
}
export async function inboxCounts(db: SocialDatabase, id: string) {
  const now = Date.now()
  const unread = await db
    .prepare(
      'SELECT count(*) AS count FROM (SELECT 1 FROM social_inbox WHERE recipient_id=? AND read_at IS NULL LIMIT 101)',
    )
    .bind(id)
    .first<{ count: number }>()
  const actions = await db
    .prepare(
      `SELECT count(*) AS count FROM (SELECT 1 FROM social_inbox WHERE recipient_id=? AND ${actionableSql} LIMIT 101)`,
    )
    .bind(id, now, now)
    .first<{ count: number }>()
  return {
    unread: Math.min(unread!.count, 100),
    actionable: Math.min(actions!.count, 100),
    moreUnread: unread!.count > 100,
    moreActionable: actions!.count > 100,
  }
}
export async function markInboxRead(db: SocialDatabase, id: string, ids: unknown) {
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > 50 ||
    ids.some(value => typeof value !== 'string' || value.length > 100)
  )
    throw new SocialError('Choose between 1 and 50 notifications.')
  await db
    .prepare(
      `UPDATE social_inbox SET read_at=coalesce(read_at,?) WHERE recipient_id=? AND id IN (${ids.map(() => '?').join(',')})`,
    )
    .bind(Date.now(), id, ...ids)
    .run()
}

/** Use accepted revision 0 for the first report and N for corrections, without an offset. Retry this hook, not rating/report mutation. */
export async function enqueueResultNotifications(
  db: SocialDatabase,
  input: {
    matchId: string
    sessionId: string
    revision: number
    event: 'result_reported' | 'result_revised'
    affectedPlayerIds?: readonly string[]
  },
) {
  if (
    !Number.isSafeInteger(input.revision) ||
    input.revision < 0 ||
    input.matchId.length > 100 ||
    input.sessionId.length > 100
  )
    throw new Error('Invalid accepted result revision')
  const participants = (
    await db
      .prepare('SELECT player_id FROM match_participants WHERE match_id=?')
      .bind(input.matchId)
      .all<{ player_id: string }>()
  ).results.map(row => row.player_id)
  const ids = [...new Set([...participants, ...(input.affectedPlayerIds ?? [])])]
  if (ids.length > 128) throw new Error('Too many result recipients')
  if (!ids.length) return
  await db.batch(
    ids.map(id =>
      inboxInsert(db, id, input.event, `result:${input.matchId}:${input.revision}`, {
        matchId: input.matchId,
        sessionId: input.sessionId,
        revision: input.revision,
      }),
    ),
  )
}
