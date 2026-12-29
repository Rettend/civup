import type { Database } from '@civup/db'
import { and, eq, sql } from 'drizzle-orm'
import { accountPlayers, appModeratorAudit, authUsers } from '@civup/db'
import { runAtomicSeasonBatch, seasonSourceGuard } from '../season/report.ts'

export async function getCurrentAppModerator(db: Database, playerId: string): Promise<string | null> {
  const [account] = await db
    .select({ id: authUsers.id })
    .from(authUsers)
    .innerJoin(accountPlayers, eq(accountPlayers.accountId, authUsers.id))
    .where(and(eq(accountPlayers.playerId, playerId), eq(authUsers.role, 'moderator')))
    .limit(1)
  return account?.id ?? null
}

export async function setAppModerator(
  db: Database,
  actorPlayerId: string,
  targetAccountId: string,
  role: 'user' | 'moderator',
  reason: string,
): Promise<{ ok: true } | { error: string; status: 400 | 403 | 404 | 409 }> {
  const actorAccountId = await getCurrentAppModerator(db, actorPlayerId)
  if (!actorAccountId) return { error: 'Only CivUp moderators can assign moderators.', status: 403 }
  if (!reason.trim() || reason.trim().length > 1000)
    return { error: 'Give a reason of up to 1,000 characters.', status: 400 }
  if (actorAccountId === targetAccountId)
    return { error: 'Ask another CivUp moderator to change your role.', status: 400 }
  const [target] = await db.select().from(authUsers).where(eq(authUsers.id, targetAccountId)).limit(1)
  if (!target) return { error: 'Account not found.', status: 404 }
  if (target.role === role) return { ok: true }
  try {
    await runAtomicSeasonBatch(db, [
      seasonSourceGuard(
        db,
        sql`EXISTS(SELECT 1 FROM ${authUsers} WHERE id = ${actorAccountId} AND role = 'moderator')
        AND EXISTS(SELECT 1 FROM ${authUsers} WHERE id = ${targetAccountId} AND role = ${target.role})
        AND (${role} = 'moderator' OR (SELECT COUNT(*) FROM ${authUsers} WHERE role = 'moderator') > 1)`,
      ),
      db.update(authUsers).set({ role }).where(eq(authUsers.id, targetAccountId)),
      db.insert(appModeratorAudit).values({
        id: crypto.randomUUID(),
        actorAccountId,
        targetAccountId,
        oldRole: target.role,
        newRole: role,
        reason: reason.trim(),
        createdAt: Date.now(),
      }),
    ])
    return { ok: true }
  } catch (error) {
    console.error('[app-moderators] role change failed', error)
    return { error: 'Moderator roles changed. Check the list before trying again.', status: 409 }
  }
}
