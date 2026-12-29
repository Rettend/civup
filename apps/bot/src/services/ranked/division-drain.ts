import type { Database, divisionRankPolicies } from '@civup/db'
import { divisionRankContinuation } from './division-projection.ts'
import { getDivisionRankPolicy, maintainDivisionRanks } from './division-rank-runtime.ts'

export const DIVISION_DRAIN_TIME_BUDGET_MS = 20_000
export const DIVISION_DRAIN_MAX_WORK = 64
export const DIVISION_DRAIN_PASS_SIZE = 16

export interface DivisionDrainBudgetOptions {
  now?: () => number
  timeBudgetMs?: number
  maxWork?: number
}

/** Share one instance across sequential guild drains in the same invocation. */
export interface DivisionDrainBudget {
  now: () => number
  deadlineAt: number
  remainingWork: number
}

export function createDivisionDrainBudget(options: DivisionDrainBudgetOptions = {}): DivisionDrainBudget {
  const now = options.now ?? Date.now
  return {
    now,
    deadlineAt: now() + Math.max(0, options.timeBudgetMs ?? DIVISION_DRAIN_TIME_BUDGET_MS),
    remainingWork: Math.max(0, Math.floor(options.maxWork ?? DIVISION_DRAIN_MAX_WORK)),
  }
}

export interface DivisionDrainOptions extends DivisionDrainBudgetOptions {
  /** The shared clock is authoritative. Local time/work limits may only shorten
   * this guild's allowance; they cannot replenish the invocation's budget. */
  budget?: DivisionDrainBudget
  maxPasses?: number
  /** Bound request work as well as elapsed time; one calculation, delivery,
   * publication, or scanned member counts as one unit. Charged after each pass,
   * so local and shared allowances permit one bounded-pass overshoot. */
  maxWork?: number
  limit?: number
}

/** Drain current work, not future per-player deadlines. Each pass stays small;
 * larger queues get multiple passes and an overflow continuation when needed. */
export async function drainDivisionRanks(
  db: Database,
  kv: KVNamespace,
  token: string,
  policy: typeof divisionRankPolicies.$inferSelect,
  options: DivisionDrainOptions = {},
) {
  const budget = options.budget ?? createDivisionDrainBudget(options)
  const clock = budget.now
  const startedAt = clock()
  const deadlineAt = startedAt + Math.max(0, options.timeBudgetMs ?? DIVISION_DRAIN_TIME_BUDGET_MS)
  const maxPasses = Math.max(0, Math.floor(options.maxPasses ?? 8))
  const maxWork = Math.max(0, Math.floor(options.maxWork ?? DIVISION_DRAIN_MAX_WORK))
  const limit = Math.max(1, Math.min(DIVISION_DRAIN_PASS_SIZE, Math.floor(options.limit ?? DIVISION_DRAIN_PASS_SIZE)))
  const result = {
    calculated: 0,
    attempted: 0,
    applied: 0,
    published: 0,
    scanned: 0,
    queued: 0,
    passes: 0,
    workUsed: 0,
    blocked: null as 'maintenance-or-season' | 'rating-writers' | 'source-changed' | null,
    ready: false,
    nextAlarmAt: null as number | null,
  }
  let next = await divisionRankContinuation(db, policy.guildId, clock())
  const withinBudget = () => {
    const now = clock()
    return now < deadlineAt && now < budget.deadlineAt && result.workUsed < maxWork && budget.remainingWork > 0
  }
  while (result.passes < maxPasses && withinBudget()) {
    // Idle guilds need only the continuation query. Writers get one pass even
    // without runnable work so completed rating leases can still be recovered.
    if (next.blocked && next.blocked !== 'rating-writers') break
    if (!next.ready && next.blocked !== 'rating-writers') break
    // Reload scan cursors and deadlines between pages and stop when a policy
    // changed, rather than delivering against the caller's outdated policy.
    const fresh = await getDivisionRankPolicy(db, policy.guildId)
    if (
      !fresh ||
      fresh.phase !== 'active' ||
      fresh.seasonId !== policy.seasonId ||
      fresh.configJson !== policy.configJson
    ) {
      result.blocked = 'maintenance-or-season'
      break
    }
    const pass = await maintainDivisionRanks(db, kv, token, fresh, clock(), limit, { shouldContinue: withinBudget })
    result.passes++
    result.calculated += pass.calculated
    result.attempted += pass.attempted
    result.applied += pass.applied
    result.published += pass.published
    result.scanned += pass.scanned
    result.queued += pass.queued
    const workUsed = Math.max(1, pass.calculated + pass.attempted + pass.published + pass.scanned)
    result.workUsed += workUsed
    budget.remainingWork = Math.max(0, budget.remainingWork - workUsed)
    result.blocked = pass.blocked ?? null
    next = await divisionRankContinuation(db, policy.guildId, clock())
    if (result.blocked) break
    if (!next.ready || next.blocked) break
  }
  result.ready = next.ready
  result.blocked ??= next.blocked
  // A source race should not spin, and neither should paused maintenance or
  // unresolved rating writers. The next hourly run will recheck their guards.
  result.nextAlarmAt = result.blocked ? null : next.nextAlarmAt
  return result
}
