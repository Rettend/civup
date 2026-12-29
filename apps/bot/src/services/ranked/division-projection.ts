import type { CurrentRankAssignment } from './role-sync.ts'
import type { Database } from '@civup/db'
import type { resolveOverallRank } from '@civup/rating'
import { and, eq, sql } from 'drizzle-orm'
import { divisionRankPolicies, divisionRankStates } from '@civup/db'

export const divisionPlayerProjectionKey = (guildId: string, playerId: string) =>
  `ranked-role-player:v2:${guildId}:${playerId}`
export function divisionAssignment(row: typeof divisionRankStates.$inferSelect): CurrentRankAssignment | null {
  if (!row.resultJson) return null
  const result = JSON.parse(row.resultJson) as ReturnType<typeof resolveOverallRank>
  return {
    tier: result.band?.tier ?? 'tier5',
    sourceMode: result.sourceMode,
    unranked: !result.band,
    divisionMinimum: result.band?.minimum ?? null,
    policyVersion: result.policyVersion,
    appliedRoleId: row.appliedRoleId,
    overallRating: result.overallRating,
  }
}
/** Only changed player projections; never load or rewrite the guild's complete assignment map. */
export async function publishPendingDivisionPlayers(
  db: Database,
  kv: KVNamespace,
  guildId: string,
  limit = 40,
  deferRunnableDeliveryAt?: number,
) {
  const rows = await db
    .select()
    .from(divisionRankStates)
    .where(
      and(
        eq(divisionRankStates.guildId, guildId),
        eq(divisionRankStates.projectionPending, true),
        // Keep undelivered rows out of this pass's publication batch. A failed or
        // deferred calculation can still publish: retries and stale calculations
        // are not currently runnable delivery work.
        deferRunnableDeliveryAt === undefined
          ? undefined
          : sql`not (
        ${divisionRankStates.pending} = 1 and ${divisionRankStates.retryAt} <= ${deferRunnableDeliveryAt}
        and ${divisionRankStates.resultJson} is not null and ${divisionRankStates.desiredRoleId} is not null
        and (${divisionRankStates.nextCheckAt} is null or ${divisionRankStates.nextCheckAt} > ${deferRunnableDeliveryAt})
        and ${divisionRankStates.sourceRevision} = coalesce((select revision from division_rank_sources where player_id = ${divisionRankStates.playerId}), 0))`,
      ),
    )
    // The + keeps SQLite on the pending index instead of walking every player in order.
    .orderBy(sql`+${divisionRankStates.playerId}`)
    .limit(limit)
  let nextIndex = 0
  let failed = false
  const workers = Array.from({ length: Math.min(4, rows.length) }, async () => {
    while (!failed) {
      const row = rows[nextIndex++]
      if (!row) return
      try {
        await kv.put(divisionPlayerProjectionKey(guildId, row.playerId), JSON.stringify(divisionAssignment(row)))
        await db
          .update(divisionRankStates)
          .set({ projectionPending: false })
          .where(
            and(
              eq(divisionRankStates.guildId, guildId),
              eq(divisionRankStates.playerId, row.playerId),
              sql`${divisionRankStates.resultJson} is ${row.resultJson}`,
              sql`${divisionRankStates.appliedRoleId} is ${row.appliedRoleId}`,
            ),
          )
      } catch (error) {
        failed = true
        throw error
      }
    }
  })
  // A retry must not race unfinished writes or clears from this publication pass.
  const results = await Promise.allSettled(workers)
  const failure = results.find(result => result.status === 'rejected')
  if (failure) throw failure.reason
  return rows.length
}

/** Hourly maintenance only needs continuations for work runnable now or an
 * unfinished membership page. Ordinary future calculation/retry dates are not alarms.
 */
export async function divisionRankContinuation(db: Database, guildId: string, now = Date.now()) {
  const [state] = await db
    .select({
      phase: divisionRankPolicies.phase,
      memberCursor: divisionRankPolicies.memberCursor,
      nextMemberScanAt: divisionRankPolicies.nextMemberScanAt,
      available: sql<number>`exists(select 1 from rating_maintenance where state = 'open')
        and exists(select 1 from seasons where id = ${divisionRankPolicies.seasonId} and active = 1 and public_reads_enabled = 1)`,
      writers: sql<number>`exists(select 1 from rating_mutation_leases)`,
      seasonEnded: sql<number>`exists(select 1 from seasons where id = ${divisionRankPolicies.seasonId} and active = 0)`,
      calculation: sql<number>`exists(select 1 from division_rank_states where guild_id = ${guildId}
        and next_check_at <= ${now} and retry_at <= ${now})`,
      delivery: sql<number>`exists(select 1 from division_rank_states where guild_id = ${guildId}
        and pending = 1 and retry_at <= ${now} and result_json is not null and desired_role_id is not null
        and (next_check_at is null or next_check_at > ${now})
        and source_revision = coalesce((select revision from division_rank_sources where player_id = division_rank_states.player_id), 0))`,
      projection: sql<number>`exists(select 1 from division_rank_states where guild_id = ${guildId} and projection_pending = 1)`,
    })
    .from(divisionRankPolicies)
    .where(eq(divisionRankPolicies.guildId, guildId))
    .limit(1)
  // Between seasons there is nothing to calculate or deliver. That is idle, not blocked.
  if (state?.phase === 'active' && state.seasonEnded) return { ready: false, nextAlarmAt: null, blocked: null }
  const blocked =
    !state || state.phase !== 'active' || !state.available
      ? ('maintenance-or-season' as const)
      : state.writers
        ? ('rating-writers' as const)
        : null
  if (blocked || !state) return { ready: false, nextAlarmAt: null, blocked }
  const ready = !!(state.calculation || state.delivery || state.projection || state.nextMemberScanAt <= now)
  return {
    ready,
    nextAlarmAt: ready
      ? now + 60_000
      : state.memberCursor !== null
        ? Math.max(now + 1000, state.nextMemberScanAt)
        : null,
    blocked: null,
  }
}
