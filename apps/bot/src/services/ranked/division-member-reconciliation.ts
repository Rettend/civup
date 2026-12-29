import type { DivisionRolePreparation } from './division-role-preparation.ts'
import type { Database } from '@civup/db'
import { and, eq, sql } from 'drizzle-orm'
import { divisionRankPolicies, divisionRankStates, players } from '@civup/db'
import { fetchGuildMemberPage } from '../discord/index.ts'
import { runAtomicSeasonBatch } from '../season/report.ts'
import { diffDivisionMemberRoles } from './division-role-diff.ts'
import { divisionSourceGuard } from './division-source-guard.ts'

export const DIVISION_MEMBER_SCAN_INTERVAL_MS = 60 * 60 * 1000
export const DIVISION_MEMBER_SCAN_PAGE_DELAY_MS = 60_000
const SCAN_RETRY_MS = 300_000

/** One Discord page per invocation; independent of the one-time preparation scan.
 * Only enqueue drift. Never replace calculation, delivery, or retry state from a snapshot.
 */
export async function reconcileDivisionMembers(
  db: Database,
  token: string,
  policy: typeof divisionRankPolicies.$inferSelect,
  now = Date.now(),
) {
  if (policy.phase !== 'active' || policy.nextMemberScanAt > now) return { scanned: 0, queued: 0 }
  const reservedAt = now + DIVISION_MEMBER_SCAN_PAGE_DELAY_MS
  const claimed = await db
    .update(divisionRankPolicies)
    .set({ nextMemberScanAt: reservedAt })
    .where(
      and(
        eq(divisionRankPolicies.guildId, policy.guildId),
        eq(divisionRankPolicies.phase, 'active'),
        eq(divisionRankPolicies.configJson, policy.configJson),
        sql`${divisionRankPolicies.memberCursor} is ${policy.memberCursor}`,
        eq(divisionRankPolicies.nextMemberScanAt, policy.nextMemberScanAt),
      ),
    )
    .returning({ guildId: divisionRankPolicies.guildId })
  if (!claimed.length) return { scanned: 0, queued: 0 }
  try {
    const page = await fetchGuildMemberPage(token, policy.guildId, policy.memberCursor ?? undefined)
    const { preparation } = JSON.parse(policy.configJson) as { preparation: DivisionRolePreparation }
    const states = await db
      .select()
      .from(divisionRankStates)
      .where(
        and(
          eq(divisionRankStates.guildId, policy.guildId),
          sql`${divisionRankStates.playerId} in (select value from json_each(${JSON.stringify(page.map(member => member.user.id))}))`,
        ),
      )
    const byPlayer = new Map(states.map(row => [row.playerId, row]))
    const updates: Parameters<typeof runAtomicSeasonBatch>[1] = []
    let queued = 0
    for (const member of page) {
      if (member.user.bot) continue
      const state = byPlayer.get(member.user.id)
      const diff = diffDivisionMemberRoles({
        preparation,
        roleIds: member.roles,
        assignment: state
          ? {
              desiredRoleId: state.desiredRoleId,
              appliedRoleId: state.appliedRoleId,
              ranked: !!(state.resultJson && JSON.parse(state.resultJson).band),
              pending: state.pending,
            }
          : null,
      })
      if (!diff.drifted) continue
      queued++
      if (!state) {
        // Discover only holders of managed rank roles, not the whole guild population.
        updates.push(
          db
            .insert(players)
            .values({ id: member.user.id, displayName: member.user.id, createdAt: now })
            .onConflictDoNothing(),
        )
        updates.push(
          db
            .insert(divisionRankStates)
            .values({
              guildId: policy.guildId,
              playerId: member.user.id,
              nextCheckAt: 0,
              pending: true,
            })
            .onConflictDoUpdate({
              target: [divisionRankStates.guildId, divisionRankStates.playerId],
              set: { pending: true },
            }),
        )
      } else {
        // A newer calculation may have committed since the read. Queuing it too is safe;
        // overwriting its desired role, retry time, or source revision is not.
        updates.push(
          db
            .update(divisionRankStates)
            .set({
              pending: true,
              nextCheckAt: sql`case when ${divisionRankStates.resultJson} is null or ${divisionRankStates.desiredRoleId} is null
            then coalesce(${divisionRankStates.nextCheckAt}, 0) else ${divisionRankStates.nextCheckAt} end`,
            })
            .where(
              and(eq(divisionRankStates.guildId, policy.guildId), eq(divisionRankStates.playerId, state.playerId)),
            ),
        )
      }
    }
    for (let offset = 0; offset < updates.length; offset += 100) {
      await runAtomicSeasonBatch(db, [
        divisionSourceGuard(
          db,
          sql`exists(select 1 from division_rank_policies where guild_id = ${policy.guildId}
          and phase = 'active' and config_json = ${policy.configJson} and next_member_scan_at = ${reservedAt}
          and member_cursor is ${policy.memberCursor})`,
        ),
        ...updates.slice(offset, offset + 100),
      ])
    }
    const complete = page.length < 1000
    await finish(
      complete ? null : page.at(-1)!.user.id,
      now + (complete ? DIVISION_MEMBER_SCAN_INTERVAL_MS : DIVISION_MEMBER_SCAN_PAGE_DELAY_MS),
    )
    return { scanned: page.length, queued }
  } catch (error) {
    await finish(policy.memberCursor, now + SCAN_RETRY_MS)
    console.error('[division-ranks] Member reconciliation failed', error)
    return { scanned: 0, queued: 0, failed: true }
  }

  async function finish(cursor: string | null, nextAt: number) {
    await db
      .update(divisionRankPolicies)
      .set({ memberCursor: cursor, nextMemberScanAt: nextAt })
      .where(
        and(
          eq(divisionRankPolicies.guildId, policy.guildId),
          eq(divisionRankPolicies.phase, 'active'),
          eq(divisionRankPolicies.configJson, policy.configJson),
          sql`${divisionRankPolicies.memberCursor} is ${policy.memberCursor}`,
          eq(divisionRankPolicies.nextMemberScanAt, reservedAt),
        ),
      )
  }
}
