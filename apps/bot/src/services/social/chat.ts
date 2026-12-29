import type { SocialDatabase } from './common.ts'
import type { SocialPlayer } from '@civup/session'
import { appModeratorQuerySql, isAppModerator, playerId, SocialError } from './common.ts'
import { registerSocialActor } from './profiles.ts'

export async function chatActor(db: SocialDatabase, id: string) {
  playerId(id)
  const read = () =>
    db
      .prepare(`SELECT player_id AS playerId,username,display_name AS displayName,avatar_url AS avatarUrl,
    EXISTS(${appModeratorQuerySql}) AS moderator FROM social_profiles WHERE player_id=?`)
      .bind(id, id)
      .first<SocialPlayer & { moderator: number }>()
  let row = await read()
  if (!row) {
    await registerSocialActor(db, { userId: id, displayName: null, avatarUrl: null })
    row = await read()
  }
  if (!row) throw new Error('Chat actor registration unavailable')
  const { moderator, ...player } = row
  return { player, moderator: Boolean(moderator) }
}
/** Bounded recipient batch; personal mute/block never becomes a match-wide moderation action. */
export async function hiddenChatViewers(db: SocialDatabase, authorId: string, viewerIds: readonly string[]) {
  const hidden = new Set<string>()
  for (let offset = 0; offset < viewerIds.length; offset += 40) {
    const ids = viewerIds.slice(offset, offset + 40)
    const marks = ids.map(() => '?').join(',')
    const rows = (
      await db
        .prepare(`SELECT owner_id,target_id FROM social_controls WHERE
      (target_id=? AND owner_id IN (${marks}) AND (blocked=1 OR muted=1)) OR
      (owner_id=? AND target_id IN (${marks}) AND blocked=1)`)
        .bind(authorId, ...ids, authorId, ...ids)
        .all<{ owner_id: string; target_id: string }>()
    ).results
    for (const row of rows) hidden.add(row.owner_id === authorId ? row.target_id : row.owner_id)
  }
  return hidden
}
export async function hiddenChatAuthors(db: SocialDatabase, viewerId: string, authorIds: readonly string[]) {
  const hidden = new Set<string>()
  for (let offset = 0; offset < authorIds.length; offset += 40) {
    const ids = authorIds.slice(offset, offset + 40),
      marks = ids.map(() => '?').join(',')
    const rows = (
      await db
        .prepare(
          `SELECT owner_id,target_id FROM social_controls WHERE (owner_id=? AND target_id IN (${marks}) AND (blocked=1 OR muted=1)) OR (target_id=? AND owner_id IN (${marks}) AND blocked=1)`,
        )
        .bind(viewerId, ...ids, viewerId, ...ids)
        .all<{ owner_id: string; target_id: string }>()
    ).results
    for (const row of rows) hidden.add(row.owner_id === viewerId ? row.target_id : row.owner_id)
  }
  return hidden
}
export { isAppModerator, SocialError }
