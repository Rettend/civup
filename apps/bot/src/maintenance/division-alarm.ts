import type { DivisionDrainBudget, DivisionDrainBudgetOptions } from '../services/ranked/division-drain.ts'
import { createDivisionDrainBudget } from '../services/ranked/division-drain.ts'

const GUILD_PREFIX = 'division-alarm:'
const LAST_RUN_KEY = 'division-alarm-last-run'
const RETRY_DELAY_MS = 30_000

interface DivisionAlarmStore {
  get<T>(key: string): Promise<T | undefined>
  put<T>(key: string, value: T): Promise<void>
  list<T>(options: { prefix: string }): Promise<Map<string, T>>
  delete(key: string): Promise<boolean>
  getAlarm(): Promise<number | null>
  setAlarm(at: number): Promise<void>
  deleteAlarm(): Promise<void>
}

export interface DivisionAlarmRun {
  startedAt: number
  finishedAt: number | null
  retryCount: number
  outcome: 'running' | 'completed' | 'retry'
  processedGuilds: number
  failedGuilds: number
  nextAlarmAt: number | null
  lastError: string | null
  consecutiveFailures?: number
  work?: DivisionAlarmWork
  lastServedGuildId?: string
}

interface DivisionAlarmWork {
  calculated: number
  attempted: number
  applied: number
  published: number
  scanned: number
  queued: number
  passes: number
}

interface DivisionAlarmContinuation extends DivisionAlarmWork {
  nextAlarmAt: number | null
}

interface DivisionAlarmAllowance {
  budget: DivisionDrainBudget
  maxWork: number
}

export async function armDivisionAlarm(store: DivisionAlarmStore, guildId: string, next: number, now = Date.now()) {
  const scheduledAt = Math.max(now + 1000, next)
  await store.put(`${GUILD_PREFIX}${guildId}`, scheduledAt)
  const current = await store.getAlarm()
  // An overdue timestamp is not evidence that another delivery is still scheduled.
  if (current == null || current <= now || current > scheduledAt) await store.setAlarm(scheduledAt)
}

export async function disarmDivisionAlarm(store: DivisionAlarmStore, guildId: string) {
  await store.delete(`${GUILD_PREFIX}${guildId}`)
  if ((await store.list({ prefix: GUILD_PREFIX })).size === 0) await store.deleteAlarm()
}

export async function divisionAlarmStatus(store: DivisionAlarmStore, guildId: string) {
  const [alarmAt, armed, lastRun] = await Promise.all([
    store.getAlarm(),
    store.get<boolean | number>(`${GUILD_PREFIX}${guildId}`),
    store.get<DivisionAlarmRun>(LAST_RUN_KEY),
  ])
  return { alarmAt, guildArmed: armed === true || typeof armed === 'number', lastRun: lastRun ?? null }
}

/** Continue due drains only. Future rank deadlines are discovered by hourly maintenance. */
export async function runDivisionAlarm(
  store: DivisionAlarmStore,
  maintainGuild: (
    guildId: string,
    allowance: DivisionAlarmAllowance,
  ) => Promise<number | DivisionAlarmContinuation | null>,
  options: DivisionDrainBudgetOptions & { retryCount?: number } = {},
) {
  const budget = createDivisionDrainBudget(options)
  const now = budget.now
  const summary: DivisionAlarmRun = {
    startedAt: now(),
    finishedAt: null,
    retryCount: options.retryCount ?? 0,
    outcome: 'running',
    processedGuilds: 0,
    failedGuilds: 0,
    nextAlarmAt: null,
    lastError: null,
    work: { calculated: 0, attempted: 0, applied: 0, published: 0, scanned: 0, queued: 0, passes: 0 },
  }
  let next: number | null = null
  let previousFailures = 0
  const schedule = (at: number) => {
    next = next == null ? at : Math.min(next, at)
  }
  const failed = (error: unknown, guildId?: string) => {
    console.error('[maintenance-do] Division alarm failed', { guildId }, error)
    summary.lastError = (error instanceof Error ? error.message : String(error)).slice(0, 512)
    const retryAt = now() + Math.min(60 * 60 * 1000, RETRY_DELAY_MS * 2 ** Math.min(previousFailures, 7))
    schedule(retryAt)
    return retryAt
  }
  try {
    // One overwritten record, not an unbounded event journal. A missing finish identifies an interrupted pass.
    const previous = await store.get<DivisionAlarmRun>(LAST_RUN_KEY)
    previousFailures = previous?.consecutiveFailures ?? 0
    summary.lastServedGuildId = previous?.lastServedGuildId
    await store.put(LAST_RUN_KEY, summary)
    const guilds = await store.list<boolean | number>({ prefix: GUILD_PREFIX })
    const dueKeys: string[] = []
    for (const [key, scheduledAt] of guilds) {
      // Boolean markers were written before per-guild continuation times existed.
      if (typeof scheduledAt === 'number' && scheduledAt > now()) {
        schedule(scheduledAt)
        continue
      }
      dueKeys.push(key)
    }
    // Resume after the last guild that received a pass, not after callbacks that
    // only checked overflow. A busy early guild must not monopolize every alarm.
    dueKeys.sort()
    const after = previous?.lastServedGuildId
      ? dueKeys.findIndex(key => key > `${GUILD_PREFIX}${previous.lastServedGuildId}`)
      : 0
    const orderedKeys = after > 0 ? [...dueKeys.slice(after), ...dueKeys.slice(0, after)] : dueKeys
    for (const [index, key] of orderedKeys.entries()) {
      const guildId = key.slice(GUILD_PREFIX.length)
      try {
        const result = await maintainGuild(guildId, {
          budget,
          maxWork: Math.ceil(budget.remainingWork / (orderedKeys.length - index)),
        })
        const due = typeof result === 'object' && result !== null ? result.nextAlarmAt : result
        if (typeof result === 'object' && result !== null) {
          for (const metric of [
            'calculated',
            'attempted',
            'applied',
            'published',
            'scanned',
            'queued',
            'passes',
          ] as const)
            summary.work![metric] += result[metric]
          if (result.passes > 0) summary.lastServedGuildId = guildId
        }
        if (due != null) {
          const continuation = Math.max(now() + 1000, due)
          await store.put(key, continuation)
          schedule(continuation)
        } else {
          await store.delete(key)
        }
        summary.processedGuilds++
      } catch (error) {
        // Keep this guild's marker and continue with the other guilds.
        summary.failedGuilds++
        await store.put(key, failed(error, guildId))
      }
    }
  } catch (error) {
    failed(error)
  } finally {
    // Explicitly retry ordinary failures instead of relying on Cloudflare's finite automatic retries.
    // If storage itself is broken, let setAlarm/put throw so the platform can retry too.
    if (next != null) {
      summary.nextAlarmAt = Math.max(now() + 1000, next)
      await store.setAlarm(summary.nextAlarmAt)
    }
    summary.finishedAt = now()
    summary.outcome = summary.lastError == null ? 'completed' : 'retry'
    summary.consecutiveFailures = summary.lastError == null ? 0 : previousFailures + 1
    await store.put(LAST_RUN_KEY, summary)
  }
}
