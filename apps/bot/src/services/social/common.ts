export type SocialDatabase = Pick<D1Database, 'prepare' | 'batch'>
export const socialSessionPhasesSql = "('open','draft','swap','active')"
export const inviteSessionActiveSql = `EXISTS(SELECT 1 FROM session_directory d WHERE d.session_id=social_invites.session_id AND d.phase IN ${socialSessionPhasesSql})`
export const appModeratorQuerySql =
  "SELECT 1 FROM account_players m JOIN auth_users u ON u.id=m.account_id WHERE m.player_id=? AND u.role='moderator'"
export class SocialError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 429 = 400,
  ) {
    super(message)
  }
}
export function playerId(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{1,20}$/.test(value)) throw new SocialError('Choose a player.')
  return value
}
export function textId(value: unknown): string {
  if (typeof value !== 'string' || !/^[\w-]{1,100}$/.test(value))
    throw new SocialError('Choose a valid match or request.')
  return value
}
export function pageOptions(limit: unknown = 20, cursor?: string) {
  const size = Number(limit)
  if (!Number.isInteger(size) || size < 1 || size > 50) throw new SocialError('Choose between 1 and 50 items.')
  let after: [number, string] | null = null
  if (cursor) {
    try {
      const value = JSON.parse(atob(cursor))
      if (
        cursor.length > 300 ||
        !Array.isArray(value) ||
        value.length !== 2 ||
        !Number.isSafeInteger(value[0]) ||
        typeof value[1] !== 'string' ||
        !/^[\w-]{1,100}$/.test(value[1])
      )
        throw new Error()
      after = [value[0], value[1]]
    } catch {
      throw new SocialError('This page is invalid. Open the first page again.')
    }
  }
  return { size, after }
}
export function cursorFor(at: number, id: string) {
  return btoa(JSON.stringify([at, id]))
}
export async function consumeSocialLimit(
  db: SocialDatabase,
  id: string,
  bucket: string,
  count: number,
  interval = 60000,
  now = Date.now(),
) {
  const allowed = await db
    .prepare(`INSERT INTO social_limits(player_id,bucket,count,resets_at) VALUES (?,?,1,?)
    ON CONFLICT(player_id,bucket) DO UPDATE SET count=CASE WHEN resets_at<=? THEN 1 ELSE count+1 END,
    resets_at=CASE WHEN resets_at<=? THEN ? ELSE resets_at END WHERE resets_at<=? OR count<? RETURNING player_id`)
    .bind(id, bucket, now + interval, now, now, now + interval, now, count)
    .first()
  if (!allowed) throw new SocialError('Wait a moment before doing that again.', 429)
}
export const mutualBlockSql = `EXISTS(SELECT 1 FROM social_controls WHERE blocked=1 AND ((owner_id=? AND target_id=?) OR (owner_id=? AND target_id=?)))`
export async function areBlocked(db: SocialDatabase, a: string, b: string) {
  return Boolean(await db.prepare(`SELECT 1 WHERE ${mutualBlockSql}`).bind(a, b, b, a).first())
}
export async function isAppModerator(db: SocialDatabase, id: string) {
  return Boolean(await db.prepare(appModeratorQuerySql).bind(id).first())
}
