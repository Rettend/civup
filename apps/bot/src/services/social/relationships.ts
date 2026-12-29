import type { SocialDatabase } from './common.ts'
import type { Friendship, MatchInvite, SocialControl, SocialPage, SocialPlayer } from '@civup/session'
import {
  areBlocked,
  consumeSocialLimit,
  cursorFor,
  inviteSessionActiveSql,
  mutualBlockSql,
  pageOptions,
  SocialError,
} from './common.ts'
import { getSocialPlayer } from './profiles.ts'

interface FriendRow {
  id: string
  low_id: string
  high_id: string
  requested_by: string
  state: 'pending' | 'accepted'
  updated_at: number
}
export async function friendshipView(db: SocialDatabase, actor: string, row: FriendRow): Promise<Friendship> {
  const other = row.low_id === actor ? row.high_id : row.low_id
  const player = (await getSocialPlayer(db, other)) ?? {
    playerId: other,
    username: null,
    displayName: other,
    avatarUrl: null,
  }
  return {
    id: row.id,
    player,
    state: row.state === 'accepted' ? 'accepted' : row.requested_by === actor ? 'outgoing' : 'incoming',
  }
}
export async function requestFriend(db: SocialDatabase, actor: string, target: string) {
  if (actor === target || !(await getSocialPlayer(db, target)) || (await areBlocked(db, actor, target)))
    throw new SocialError('You cannot send this player a friend request.', 403)
  const [low, high] = [actor, target].sort()
  const existing = await db
    .prepare('SELECT * FROM social_friends WHERE low_id=? AND high_id=?')
    .bind(low, high)
    .first<FriendRow>()
  if (existing) return existing
  await consumeSocialLimit(db, actor, 'friend', 5)
  const now = Date.now(),
    id = crypto.randomUUID()
  await db.batch([
    db
      .prepare(`INSERT INTO social_friends(id,low_id,high_id,requested_by,state,updated_at) SELECT ?,?,?,?,'pending',?
      WHERE NOT ${mutualBlockSql} AND (SELECT count(*) FROM social_friends WHERE low_id=? OR high_id=?)<200 AND
      (SELECT count(*) FROM social_friends WHERE low_id=? OR high_id=?)<200 ON CONFLICT(low_id,high_id) DO NOTHING`)
      .bind(id, low, high, actor, now, actor, target, target, actor, actor, actor, target, target),
    db
      .prepare(`INSERT INTO social_inbox(id,recipient_id,event,dedupe_key,payload_json,action_id,created_at)
      SELECT ?,?,'friend_request','friend:'||id,json_object('fromPlayerId',requested_by),id,? FROM social_friends
      WHERE low_id=? AND high_id=? AND requested_by=? AND state='pending' ON CONFLICT(recipient_id,dedupe_key) DO NOTHING`)
      .bind(crypto.randomUUID(), target, now, low, high, actor),
  ])
  const row = await db
    .prepare('SELECT * FROM social_friends WHERE low_id=? AND high_id=?')
    .bind(low, high)
    .first<FriendRow>()
  if (!row) throw new SocialError('This friend request is unavailable. Your friend list or theirs may be full.', 409)
  return row
}

export async function acceptFriend(db: SocialDatabase, actor: string, id: string) {
  const row = await db
    .prepare('SELECT * FROM social_friends WHERE id=? AND (low_id=? OR high_id=?) AND requested_by!=?')
    .bind(id, actor, actor, actor)
    .first<FriendRow>()
  if (!row) throw new SocialError('This friend request is not available.', 404)
  const other = row.low_id === actor ? row.high_id : row.low_id
  const now = Date.now()
  await db.batch([
    db
      .prepare(
        `UPDATE social_friends SET state='accepted',updated_at=? WHERE id=? AND state='pending' AND NOT ${mutualBlockSql}`,
      )
      .bind(now, id, actor, other, other, actor),
    db
      .prepare(
        `UPDATE social_inbox SET resolved_at=coalesce(resolved_at,?) WHERE action_id=? AND EXISTS(SELECT 1 FROM social_friends WHERE id=? AND state='accepted')`,
      )
      .bind(now, id, id),
    db
      .prepare(`INSERT INTO social_inbox(id,recipient_id,event,dedupe_key,payload_json,created_at)
      SELECT ?,requested_by,'friend_accepted','friend-accepted:'||id,json_object('fromPlayerId',?),? FROM social_friends WHERE id=? AND state='accepted'
      ON CONFLICT(recipient_id,dedupe_key) DO NOTHING`)
      .bind(crypto.randomUUID(), actor, now, id),
  ])
  const accepted = await db
    .prepare("SELECT * FROM social_friends WHERE id=? AND state='accepted'")
    .bind(id)
    .first<FriendRow>()
  if (!accepted || (await areBlocked(db, actor, other)))
    throw new SocialError('This friend request is no longer available.', 409)
  return accepted
}

export async function removeFriend(db: SocialDatabase, actor: string, target: string) {
  const [low, high] = [actor, target].sort()
  await db.batch([
    db
      .prepare(
        'UPDATE social_inbox SET resolved_at=coalesce(resolved_at,?) WHERE action_id IN (SELECT id FROM social_friends WHERE low_id=? AND high_id=?)',
      )
      .bind(Date.now(), low, high),
    db.prepare('DELETE FROM social_friends WHERE low_id=? AND high_id=?').bind(low, high),
  ])
}
export async function dismissFriendRequest(db: SocialDatabase, actor: string, id: string) {
  await db.batch([
    db
      .prepare(
        "UPDATE social_inbox SET resolved_at=coalesce(resolved_at,?) WHERE action_id=? AND EXISTS(SELECT 1 FROM social_friends WHERE id=? AND (low_id=? OR high_id=?) AND state='pending')",
      )
      .bind(Date.now(), id, id, actor, actor),
    db
      .prepare("DELETE FROM social_friends WHERE id=? AND (low_id=? OR high_id=?) AND state='pending'")
      .bind(id, actor, actor),
  ])
}

export async function listFriends(
  db: SocialDatabase,
  actor: string,
  state: string,
  limit: unknown = 20,
  cursor?: string,
): Promise<SocialPage<Friendship>> {
  if (!['accepted', 'incoming', 'outgoing'].includes(state))
    throw new SocialError('Choose friends or incoming or outgoing requests.')
  const { size, after } = pageOptions(limit, cursor)
  const condition =
    state === 'accepted'
      ? "f.state='accepted'"
      : `f.state='pending' AND f.requested_by${state === 'incoming' ? '!=' : '='}?`
  const values: (string | number)[] = [actor, actor, actor]
  if (state !== 'accepted') values.push(actor)
  if (after) values.push(after[0], after[1])
  values.push(size + 1)
  const rows = (
    await db
      .prepare(`SELECT f.id,f.updated_at,p.player_id AS playerId,p.username,p.display_name AS displayName,p.avatar_url AS avatarUrl
    FROM social_friends f JOIN social_profiles p ON p.player_id=CASE WHEN f.low_id=? THEN f.high_id ELSE f.low_id END
    WHERE (f.low_id=? OR f.high_id=?) AND ${condition}${after ? ' AND (f.updated_at,f.id)<(?,?)' : ''}
    ORDER BY f.updated_at DESC,f.id DESC LIMIT ?`)
      .bind(...values)
      .all<SocialPlayer & { id: string; updated_at: number }>()
  ).results
  const last = rows[size - 1]
  return {
    items: rows
      .slice(0, size)
      .map(({ id, updated_at, ...player }) => ({ id, player, state: state as Friendship['state'] })),
    nextCursor: rows.length > size && last ? cursorFor(last.updated_at, last.id) : null,
  }
}

export async function setSocialControl(db: SocialDatabase, actor: string, target: string, input: unknown) {
  const value = input as { blocked?: boolean; muted?: boolean } | null
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some(key => !['blocked', 'muted'].includes(key)) ||
    Object.values(value).some(flag => typeof flag !== 'boolean') ||
    !Object.keys(value).length
  )
    throw new SocialError('Choose whether to block or mute this player.')
  if (actor === target || !(await getSocialPlayer(db, target))) throw new SocialError('Choose another player.')
  const existing = await db
    .prepare('SELECT 1 FROM social_controls WHERE owner_id=? AND target_id=?')
    .bind(actor, target)
    .first()
  if (!existing) {
    const count = await db
      .prepare('SELECT count(*) AS count FROM social_controls WHERE owner_id=?')
      .bind(actor)
      .first<{ count: number }>()
    if (count!.count >= 200) throw new SocialError('Your block and mute list is full.', 409)
  }
  const [low, high] = [actor, target].sort(),
    now = Date.now()
  const statements = [
    db
      .prepare(
        `INSERT INTO social_controls(owner_id,target_id,blocked,muted) VALUES (?,?,?,?) ON CONFLICT(owner_id,target_id) DO UPDATE SET blocked=coalesce(?,blocked),muted=coalesce(?,muted)`,
      )
      .bind(
        actor,
        target,
        value.blocked ? 1 : 0,
        value.muted ? 1 : 0,
        value.blocked === undefined ? null : Number(value.blocked),
        value.muted === undefined ? null : Number(value.muted),
      ),
  ]
  if (value.blocked) {
    statements.push(
      db
        .prepare(
          'UPDATE social_inbox SET resolved_at=? WHERE resolved_at IS NULL AND (action_id IN (SELECT id FROM social_friends WHERE low_id=? AND high_id=?) OR action_id IN (SELECT id FROM social_invites WHERE (sender_id=? AND recipient_id=?) OR (sender_id=? AND recipient_id=?)))',
        )
        .bind(now, low, high, actor, target, target, actor),
      db.prepare('DELETE FROM social_friends WHERE low_id=? AND high_id=?').bind(low, high),
      db
        .prepare(
          "UPDATE social_invites SET state='withdrawn' WHERE state='pending' AND ((sender_id=? AND recipient_id=?) OR (sender_id=? AND recipient_id=?))",
        )
        .bind(actor, target, target, actor),
    )
  }
  statements.push(
    db
      .prepare('DELETE FROM social_controls WHERE owner_id=? AND target_id=? AND blocked=0 AND muted=0')
      .bind(actor, target),
  )
  await db.batch(statements)
}
export async function listSocialControls(db: SocialDatabase, id: string): Promise<SocialControl[]> {
  return (
    await db
      .prepare(
        `SELECT c.target_id AS playerId,c.blocked,c.muted,p.username,p.display_name AS displayName,p.avatar_url AS avatarUrl FROM social_controls c JOIN social_profiles p ON p.player_id=c.target_id WHERE c.owner_id=? ORDER BY c.target_id LIMIT 200`,
      )
      .bind(id)
      .all<SocialPlayer & { blocked: number; muted: number }>()
  ).results.map(row => ({
    playerId: row.playerId,
    username: row.username,
    displayName: row.displayName,
    avatarUrl: row.avatarUrl,
    blocked: Boolean(row.blocked),
    muted: Boolean(row.muted),
  }))
}

interface InviteRow {
  id: string
  sender_id: string
  recipient_id: string
  session_id: string
  state: MatchInvite['state']
  expires_at: number
  read_at: number | null
  session_active?: number
}
function inviteDto(row: InviteRow, now = Date.now()): MatchInvite {
  return {
    id: row.id,
    senderId: row.sender_id,
    recipientId: row.recipient_id,
    sessionId: row.session_id,
    url: `/web/session/${encodeURIComponent(row.session_id)}`,
    state: row.state === 'pending' && (row.expires_at <= now || row.session_active === 0) ? 'expired' : row.state,
    expiresAt: row.expires_at,
    readAt: row.read_at,
  }
}
export async function sendInvite(
  db: SocialDatabase,
  actor: string,
  target: string,
  sessionId: string,
  requestId: string,
) {
  if (actor === target || !(await getSocialPlayer(db, target)) || (await areBlocked(db, actor, target)))
    throw new SocialError('You cannot invite this player.', 403)
  const existing = await db
    .prepare(
      `SELECT *,${inviteSessionActiveSql} AS session_active FROM social_invites WHERE sender_id=? AND request_id=?`,
    )
    .bind(actor, requestId)
    .first<InviteRow>()
  if (existing) {
    if (existing.recipient_id !== target || existing.session_id !== sessionId)
      throw new SocialError('This invite request was already used for another player or match.', 409)
    return inviteDto(existing)
  }
  await consumeSocialLimit(db, actor, 'invite', 5)
  const id = crypto.randomUUID(),
    now = Date.now(),
    expiry = now + 86400000
  await db.batch([
    db
      .prepare(
        `INSERT INTO social_invites(id,sender_id,recipient_id,session_id,request_id,created_at,expires_at) SELECT ?,?,?,?,?,?,? WHERE NOT ${mutualBlockSql} ON CONFLICT(sender_id,request_id) DO NOTHING`,
      )
      .bind(id, actor, target, sessionId, requestId, now, expiry, actor, target, target, actor),
    db
      .prepare(
        `INSERT INTO social_inbox(id,recipient_id,event,dedupe_key,payload_json,action_id,expires_at,created_at) SELECT ?,recipient_id,'invite','invite:'||id,json_object('fromPlayerId',sender_id,'sessionId',session_id),id,expires_at,created_at FROM social_invites WHERE sender_id=? AND request_id=? ON CONFLICT(recipient_id,dedupe_key) DO NOTHING`,
      )
      .bind(crypto.randomUUID(), actor, requestId),
  ])
  const row = await db
    .prepare(
      `SELECT *,${inviteSessionActiveSql} AS session_active FROM social_invites WHERE sender_id=? AND request_id=?`,
    )
    .bind(actor, requestId)
    .first<InviteRow>()
  if (!row) throw new SocialError('This invite is no longer available.', 409)
  if (row.recipient_id !== target || row.session_id !== sessionId)
    throw new SocialError('This invite request was already used for another player or match.', 409)
  return inviteDto(row)
}
export async function getInvite(db: SocialDatabase, actor: string, id: string) {
  const row = await db
    .prepare(
      `SELECT *,${inviteSessionActiveSql} AS session_active FROM social_invites WHERE id=? AND (sender_id=? OR recipient_id=?)`,
    )
    .bind(id, actor, actor)
    .first<InviteRow>()
  if (!row) throw new SocialError('Invite not found.', 404)
  return inviteDto(row)
}
export async function readInvite(db: SocialDatabase, actor: string, id: string) {
  const invite = await getInvite(db, actor, id)
  if (invite.recipientId === actor) {
    await db.batch([
      db
        .prepare('UPDATE social_invites SET read_at=coalesce(read_at,?) WHERE id=? AND recipient_id=?')
        .bind(Date.now(), id, actor),
      db
        .prepare('UPDATE social_inbox SET read_at=coalesce(read_at,?) WHERE action_id=? AND recipient_id=?')
        .bind(Date.now(), id, actor),
    ])
  }
  return getInvite(db, actor, id)
}
/** The selected match's canonical owner confirmed it ended, even if its directory projection is still retrying. */
export async function expireTerminalInvite(db: SocialDatabase, actor: string, id: string) {
  await db.batch([
    db
      .prepare("UPDATE social_invites SET state='expired' WHERE id=? AND recipient_id=? AND state='pending'")
      .bind(id, actor),
    db
      .prepare(
        "UPDATE social_inbox SET resolved_at=? WHERE action_id=? AND recipient_id=? AND resolved_at IS NULL AND EXISTS(SELECT 1 FROM social_invites WHERE id=? AND state='expired')",
      )
      .bind(Date.now(), id, actor, id),
  ])
}
export async function respondInvite(
  db: SocialDatabase,
  actor: string,
  id: string,
  response: 'accepted' | 'declined' | 'withdrawn',
) {
  const invite = await getInvite(db, actor, id)
  if (response === 'withdrawn' ? invite.senderId !== actor : invite.recipientId !== actor)
    throw new SocialError('You cannot change this invite.', 403)
  const now = Date.now()
  await db.batch([
    db
      .prepare(
        `UPDATE social_invites SET state=? WHERE id=? AND state='pending' AND expires_at>? AND ${inviteSessionActiveSql} AND NOT ${mutualBlockSql}`,
      )
      .bind(response, id, now, invite.senderId, invite.recipientId, invite.recipientId, invite.senderId),
    db
      .prepare(
        "UPDATE social_inbox SET resolved_at=coalesce(resolved_at,?) WHERE action_id=? AND EXISTS(SELECT 1 FROM social_invites WHERE id=? AND state!='pending')",
      )
      .bind(now, id, id),
  ])
  const result = await getInvite(db, actor, id)
  if (result.state !== response) throw new SocialError('This invite is no longer waiting for a response.', 409)
  return result
}
