import type { SeasonLifecycleEnv } from './lifecycle.ts'
import type { Database } from '@civup/db'
import { retryPendingSeasonEndFollowUp, runSeasonFinalization } from './lifecycle.ts'
import { runScheduledSeasonStart } from './start.ts'

export interface SeasonLifecycleTick {
  endFollowUp: boolean
  finalization: Awaited<ReturnType<typeof runSeasonFinalization>>['status']
  started: boolean
}

/**
 * The hourly season check. Each step is independent and safe to repeat, so a failure in one never
 * blocks the others and the next hour simply tries again.
 */
export async function runSeasonLifecycleTick(
  db: Database,
  env: SeasonLifecycleEnv,
  now = Date.now(),
): Promise<SeasonLifecycleTick> {
  const attempt = async <T>(label: string, task: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await task()
    } catch (error) {
      console.error(`[season-lifecycle] ${label} failed:`, error)
      return fallback
    }
  }
  const endFollowUp = await attempt('Season end follow-up', () => retryPendingSeasonEndFollowUp(db, env), false)
  const finalization = await attempt('Season finalization', () => runSeasonFinalization(db, env, now), {
    status: 'none' as const,
  })
  const start = await attempt('Scheduled season start', () => runScheduledSeasonStart(db, env.kv, now), null)
  return { endFollowUp, finalization: finalization.status, started: start?.started != null }
}
