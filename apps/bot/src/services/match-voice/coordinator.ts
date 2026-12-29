import type { MatchVoiceDrainReport, MatchVoiceEnv, MatchVoiceInput, MatchVoiceSyncResult } from './index.ts'
import { MatchVoiceAbandonedError } from './discord-calls.ts'
import {
  continueAfterRecheck,
  drainMatchVoiceRound,
  dueMatchVoicePolls,
  isMatchVoiceDrained,
  nextMatchVoiceWork,
  pollMatchVoice,
  readEventSeq,
  readMatchVoiceStatus,
  matchVoiceEpochStart,
  readSyncResult,
  recheckGrants,
  releaseBorrowedHolds,
  releaseIdlePreparedVoice,
  resumeMatchVoice,
  runMatchVoiceMaintenance,
  saveEventSeq,
  syncMatchVoice,
} from './index.ts'
import { dropVoiceSnapshot } from './snapshot.ts'

/**
 * Everything a server's match voice coordinator is asked to do. `sync` carries a session's current state: draft
 * start (players, teams, epoch, voice setting), lobby reopened or scrapped, match reported or cancelled, voice
 * turned off. `seq` grows with every event from the session, so a repeated or older event is ignored.
 */
export type MatchVoiceEvent =
  | { type: 'sync'; seq?: number; input: MatchVoiceInput }
  | { type: 'maintain' }
  | { type: 'drain' }
  | { type: 'resume' }
  | { type: 'status' }

export interface MatchVoiceCoordinatorDeps {
  clock: () => number
  sleep: (ms: number) => Promise<void>
  /** Sets or clears the one alarm that runs the next due work. */
  setAlarm: (at: number | null) => Promise<void>
  /** How long one operation may run before it is stopped. */
  operationDeadlineMs?: number
}

/** A coordinator that stops during an operation resumes from the D1 rows when this alarm fires. */
const RESUME_ALARM_MS = 60_000
/** How often finished matches and pending unmutes are checked while any are waiting. */
const UPKEEP_MS = 5 * 60_000
/** Stopped after this long, so one stuck operation never holds up the server's other voice work. */
const OPERATION_DEADLINE_MS = 2 * 60_000
/** Alarms never come sooner than this, so work that keeps failing cannot spin. */
const MIN_ALARM_GAP_MS = 5_000
/** A drain waits this long at most for late-write checks before it reports what is left. */
const DRAIN_WAIT_MS = 5 * 60_000

type Results = MatchVoiceSyncResult | MatchVoiceDrainReport | { ok: true }

/** Database calls of one operation and the time spent waiting for them. */
export interface DatabaseStats {
  calls: number
  ms: number
}

/** Sync events slower than this are logged in any phase; draft starts always are. */
const SLOW_SYNC_MS = 2_000

/**
 * Blocks every database call once the signal is aborted, so an operation the coordinator gave up on stops at its
 * next step and cannot overlap the operations after it.
 */
export function guardDatabase(db: D1Database, signal: AbortSignal, stats?: DatabaseStats): D1Database {
  const check = () => {
    if (signal.aborted) throw new MatchVoiceAbandonedError()
  }
  const timed = <T>(call: () => Promise<T>): Promise<T> => {
    if (!stats) return call()
    const started = performance.now()
    stats.calls++
    return call().finally(() => {
      stats.ms += performance.now() - started
    })
  }
  const originals = new WeakMap<object, D1PreparedStatement>()
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, property) {
        if (property === 'bind') return (...values: unknown[]) => wrap(target.bind(...values))
        const value = Reflect.get(target, property, target) as unknown
        if (typeof value !== 'function') return value
        if (property === 'first' || property === 'run' || property === 'all' || property === 'raw') {
          return (...args: unknown[]) => {
            check()
            return timed(() => (value as (...a: unknown[]) => Promise<unknown>).apply(target, args))
          }
        }
        return (value as (...a: unknown[]) => unknown).bind(target)
      },
    })
    originals.set(proxy, statement)
    return proxy
  }
  return new Proxy(db, {
    get(target, property) {
      if (property === 'prepare')
        return (query: string) => {
          check()
          return wrap(target.prepare(query))
        }
      if (property === 'batch')
        return (statements: D1PreparedStatement[]) => {
          check()
          return timed(() => target.batch(statements.map(statement => originals.get(statement) ?? statement)))
        }
      const value = Reflect.get(target, property, target) as unknown
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
    },
  })
}

/**
 * The only code that changes match voice for one Discord server. Each event and alarm runs on its own, start
 * to finish including every Discord call, before the next one starts. A Durable Object's input gate does not
 * stop other requests while an outgoing fetch is awaited, so the order is kept here.
 */
export class MatchVoiceCoordinatorCore {
  private chain: Promise<unknown> = Promise.resolve()
  private upkeepAt: number
  private readonly env: MatchVoiceEnv & { clock: () => number }

  constructor(
    env: MatchVoiceEnv,
    readonly guildId: string,
    private readonly deps: MatchVoiceCoordinatorDeps,
  ) {
    this.env = { ...env, clock: deps.clock }
    this.upkeepAt = deps.clock() + UPKEEP_MS
  }

  handle(event: MatchVoiceEvent): Promise<Results> {
    if (event.type === 'drain') return this.drain()
    const received = performance.now()
    const receivedAt = this.deps.clock()
    return this.serial(async env => {
      switch (event.type) {
        case 'sync':
          return this.timedSync(env, event.input, event.seq, received, receivedAt)
        case 'maintain':
          this.upkeepAt = this.deps.clock() + UPKEEP_MS
          await runMatchVoiceMaintenance(env, this.guildId, this.deps.clock())
          return { ok: true }
        case 'resume':
          await resumeMatchVoice(env.DB, this.guildId)
          await this.tick(env)
          return readMatchVoiceStatus(env.DB, this.guildId)
        case 'status':
          return readMatchVoiceStatus(env.DB, this.guildId)
      }
    })
  }

  alarm(): Promise<void> {
    return this.serial(env => this.tick(env))
  }

  /** Resolves once every operation queued so far has finished. */
  settled(): Promise<void> {
    return this.chain.then(() => {})
  }

  private serial<T>(operation: (env: MatchVoiceEnv & { stats: DatabaseStats }) => Promise<T>): Promise<T> {
    const run = this.chain.then(async () => {
      await this.deps.setAlarm(this.deps.clock() + RESUME_ALARM_MS)
      const controller = new AbortController()
      const stats: DatabaseStats = { calls: 0, ms: 0 }
      const env = {
        ...this.env,
        DB: guardDatabase(this.env.DB, controller.signal, stats),
        signal: controller.signal,
        stats,
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new MatchVoiceAbandonedError())
        }, this.deps.operationDeadlineMs ?? OPERATION_DEADLINE_MS)
      })
      const work = operation(env)
      work.catch(() => {})
      try {
        return await Promise.race([work, deadline])
      } catch (error) {
        if (controller.signal.aborted) {
          console.error('[match-voice] stopped voice work that took too long', { guildId: this.guildId })
          // A move may have been sent without an answer, so who sits where is no longer known.
          await dropVoiceSnapshot(this.env.DB, this.guildId)
        }
        throw error
      } finally {
        clearTimeout(timer)
        await this.schedule().catch(error => console.error('[match-voice] could not schedule voice work', error))
      }
    })
    this.chain = run.catch(() => {})
    return run
  }

  private async timedSync(
    env: MatchVoiceEnv & { stats: DatabaseStats },
    input: MatchVoiceInput,
    seq: number | undefined,
    received: number,
    receivedAt: number,
  ): Promise<MatchVoiceSyncResult> {
    const started = performance.now()
    const result = await this.sync(env, input, seq)
    const ms = Math.round(performance.now() - started)
    if (input.phase === 'draft' || ms >= SLOW_SYNC_MS) {
      const startAt = input.phase === 'draft' ? matchVoiceEpochStart(input.epoch) : null
      console.log('[match-voice] voice event handled', {
        sessionId: input.sessionId,
        phase: input.phase,
        ...(startAt != null ? { sinceStartMs: receivedAt - startAt } : {}),
        queuedMs: Math.round(started - received),
        ms,
        dbCalls: env.stats.calls,
        dbMs: Math.round(env.stats.ms),
      })
    }
    return result
  }

  private async sync(
    env: MatchVoiceEnv,
    input: MatchVoiceInput,
    seq: number | undefined,
  ): Promise<MatchVoiceSyncResult> {
    if (input.guildId !== this.guildId) return { tracked: false, links: null, pollAt: null }
    const applied = await readEventSeq(env.DB, input.sessionId)
    if (seq != null && applied != null && seq <= applied) return readSyncResult(env, input.sessionId)
    const result = await syncMatchVoice(env, input, this.deps.clock())
    // Kept even for a session without match voice, so an older draft event that arrives late is still ignored.
    if (seq != null) await saveEventSeq(env.DB, this.guildId, input.sessionId, seq, this.deps.clock())
    return result
  }

  private async tick(env: MatchVoiceEnv) {
    const db = env.DB
    await releaseIdlePreparedVoice(env, this.guildId, this.deps.clock())
    if (await isMatchVoiceDrained(db, this.guildId)) await releaseBorrowedHolds(env, this.guildId, this.deps.clock())
    else
      for (const sessionId of await dueMatchVoicePolls(db, this.guildId, this.deps.clock()))
        await pollMatchVoice(env, sessionId, this.deps.clock())
    for (const sessionId of await recheckGrants(env, this.guildId, this.deps.clock()))
      await continueAfterRecheck(env, sessionId, this.deps.clock())
    if (this.deps.clock() >= this.upkeepAt) {
      this.upkeepAt = this.deps.clock() + UPKEEP_MS
      await runMatchVoiceMaintenance(env, this.guildId, this.deps.clock())
    }
  }

  /**
   * Runs drain passes until nothing is left on borrowed War channels, waiting between passes for the checks of
   * writes that may still land. Other voice work runs while it waits. Reports what is left when it stops.
   */
  private async drain(): Promise<MatchVoiceDrainReport> {
    const started = this.deps.clock()
    let releaseRetried = false
    for (;;) {
      const { nextCheckAt, ...report } = await this.serial(env => drainMatchVoiceRound(env, this.guildId))
      if (!report.borrowedGrants && !report.borrowedHolds) return report
      if (!report.borrowedGrants && !releaseRetried) {
        releaseRetried = true
        continue
      }
      if (nextCheckAt == null || nextCheckAt - started > DRAIN_WAIT_MS) {
        if (report.borrowedGrants)
          report.problems.push(
            `${report.borrowedGrants} permission grants on War channels are not confirmed removed yet.${
              nextCheckAt == null ? '' : ` The next check is at ${new Date(nextCheckAt).toISOString()}.`
            }`,
          )
        return report
      }
      await this.deps.sleep(Math.max(0, nextCheckAt - this.deps.clock()))
    }
  }

  private async schedule() {
    const next = await nextMatchVoiceWork(this.env.DB, this.guildId, this.upkeepAt)
    await this.deps.setAlarm(next == null ? null : Math.max(next, this.deps.clock() + MIN_ALARM_GAP_MS))
  }
}
