import type { Env } from '../env.ts'
import { eq, ne, sql } from 'drizzle-orm'
import { createDb, divisionRankPolicies, divisionRankStates } from '@civup/db'
import { getKvStore } from '../services/kv/batch.ts'
import { createDivisionDrainBudget, drainDivisionRanks } from '../services/ranked/division-drain.ts'
import { getDivisionRankPolicy } from '../services/ranked/division-rank-runtime.ts'

export type RankedRoleMaintenanceAction = 'hourly' | 'sync' | 'apply-pending'

export interface RankedRoleMaintenanceResult {
  action: RankedRoleMaintenanceAction
  guilds: number
  attemptedDiscordChanges: number
  appliedDiscordChanges: number
  /** The pending totals cover every guild on hourly runs, and only blocked guilds on other runs. */
  pendingDiscordChanges: number
  pendingDivisionCalculations: number
  pendingDivisionProjections: number
  oldestPendingAt: number | null
  blockedGuilds: Array<{ guildId: string; reason: string }>
  elapsedMs: number
}

export interface RankedRoleMaintenanceRun extends RankedRoleMaintenanceResult {
  divisionSchedules: Array<{ guildId: string; nextAlarmAt: number | null }>
}

const MAINTENANCE_GUILD_ROTATION_INTERVAL_MS = 60 * 60 * 1000

export async function runRankedRoleMaintenance(
  env: Env['Bindings'],
  action: RankedRoleMaintenanceAction,
  now = Date.now(),
): Promise<RankedRoleMaintenanceRun> {
  const startedAt = Date.now()
  const divisionBudget = createDivisionDrainBudget({ now: () => now + (Date.now() - startedAt) })
  const kv = getKvStore(env)
  const policies = await createDb(env.DB)
    .select({ guildId: divisionRankPolicies.guildId })
    .from(divisionRankPolicies)
    .where(ne(divisionRankPolicies.phase, 'prepared'))
  const guildIds = policies.map(row => row.guildId)
  const orderedGuildIds = rotateGuildIds(guildIds, now)
  let attemptedDiscordChanges = 0
  let appliedDiscordChanges = 0
  let pendingDiscordChanges = 0
  let pendingDivisionCalculations = 0
  let pendingDivisionProjections = 0
  let oldestPendingAt: number | null = null
  const blockedGuilds: RankedRoleMaintenanceResult['blockedGuilds'] = []
  const divisionSchedules: RankedRoleMaintenanceRun['divisionSchedules'] = []

  for (const [index, guildId] of orderedGuildIds.entries()) {
    const db = createDb(env.DB)
    const divisionPolicy = await getDivisionRankPolicy(db, guildId)
    if (!divisionPolicy || divisionPolicy.phase === 'prepared') continue
    const result = await drainDivisionRanks(db, kv, env.DISCORD_TOKEN, divisionPolicy, {
      budget: divisionBudget,
      maxWork: Math.ceil(divisionBudget.remainingWork / (orderedGuildIds.length - index)),
    })
    divisionSchedules.push({ guildId, nextAlarmAt: result.nextAlarmAt })
    attemptedDiscordChanges += result.attempted
    appliedDiscordChanges += result.applied
    // Counting reads every player's state, so skip it when nothing reports the totals.
    const [counts] =
      action === 'hourly' || result.blocked
        ? await db
            .select({
              pending: sql<number>`coalesce(sum(${divisionRankStates.pending}), 0)`,
              calculations: sql<number>`coalesce(sum(case when ${divisionRankStates.resultJson} is null or ${divisionRankStates.nextCheckAt} <= ${now} then 1 else 0 end), 0)`,
              projections: sql<number>`coalesce(sum(${divisionRankStates.projectionPending}), 0)`,
              oldestPendingAt: sql<
                number | null
              >`min(case when ${divisionRankStates.pending} then ${divisionRankStates.pendingSince} end)`,
            })
            .from(divisionRankStates)
            .where(eq(divisionRankStates.guildId, guildId))
        : []
    pendingDiscordChanges += counts?.pending ?? 0
    pendingDivisionCalculations += counts?.calculations ?? 0
    pendingDivisionProjections += counts?.projections ?? 0
    if (counts?.oldestPendingAt != null) {
      oldestPendingAt =
        oldestPendingAt == null ? counts.oldestPendingAt : Math.min(oldestPendingAt, counts.oldestPendingAt)
    }
    if (result.blocked) {
      blockedGuilds.push({ guildId, reason: result.blocked })
      console.warn('[maintenance] Rank role updates blocked', { guildId, reason: result.blocked, ...counts })
    }
  }

  return {
    action,
    guilds: guildIds.length,
    attemptedDiscordChanges,
    appliedDiscordChanges,
    pendingDiscordChanges,
    pendingDivisionCalculations,
    pendingDivisionProjections,
    oldestPendingAt,
    blockedGuilds,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    divisionSchedules,
  }
}

function rotateGuildIds(guildIds: string[], now: number): string[] {
  if (guildIds.length < 2) return guildIds
  const startIndex = Math.floor(now / MAINTENANCE_GUILD_ROTATION_INTERVAL_MS) % guildIds.length
  return [...guildIds.slice(startIndex), ...guildIds.slice(0, startIndex)]
}
