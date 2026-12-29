/**
 * Runs a recalculation plan against a database, step by step. The database is anything that can run an
 * atomic batch (Cloudflare D1 through the REST API, or a local SQLite copy in tests).
 *
 * Every write step is its own atomic batch, so nothing here is all-or-nothing across steps. A rerun is safe because
 * each step saves rows that its own read-only checks can recognise: finished steps are skipped, the rest run again.
 */
import type { CloudflareD1Statement } from '../../../scripts/cloudflare-client.ts'
import type { SeasonPolicyChange } from '../src/services/season/replay.ts'
import type { ReplaySqlTrigger } from './season-cancellation-sql.ts'
import type { RecalculationStep } from './season-recalculation-sql.ts'
import { createHash } from 'node:crypto'
import { CloudflareD1Error, describeCloudflareFailure, redactSecrets } from '../../../scripts/cloudflare-client.ts'
import { REPLAY_SQL_LIMITS } from './season-cancellation-sql.ts'

export interface BatchResult {
  results: Record<string, unknown>[]
  meta?: Record<string, unknown>
  success?: boolean
  errors?: readonly unknown[]
}

export interface RecalculationDatabase {
  /** One atomic batch. A failed statement rejects and saves nothing from the batch. */
  batch(statements: CloudflareD1Statement[]): Promise<BatchResult[]>
}

export interface RecalculationPlanCore {
  operationId: string
  seasonId: string
  generation: number
  createdAt: number
  triggers: ReplaySqlTrigger[]
  preflight: CloudflareD1Statement[][]
  steps: RecalculationStep[]
  opening?: { digest: string }
  /** Absent on the original combined rank plans. */
  ratingPolicy?: Exclude<SeasonPolicyChange['ratingPolicy'], 'combined'>
  protectedDigest?: string
}

export interface AuditSink {
  write(name: string, value: unknown): Promise<void>
}

export interface Usage {
  requests: number
  statements: number
  rowsRead: number
  rowsWritten: number
  durationMs: number
}
export const emptyUsage = (): Usage => ({ requests: 0, statements: 0, rowsRead: 0, rowsWritten: 0, durationMs: 0 })

const BATCH_STATEMENTS = 900
const BATCH_BYTES = 8_000_000
// The rehearsal's grouped reads stayed under 1 MB and about a second of SQL at this size.
const STEP_READ_LIMITS = { maxStatements: 16, maxBytes: 1_000_000 }
const bytes = (value: string) => new TextEncoder().encode(value).length

export function triggerGuard(triggers: readonly ReplaySqlTrigger[]): CloudflareD1Statement {
  return {
    sql: "SELECT CASE WHEN (SELECT count(*) FROM sqlite_master WHERE type='trigger')=? AND NOT EXISTS(SELECT 1 FROM json_each(?) expected WHERE NOT EXISTS(SELECT 1 FROM sqlite_master actual WHERE actual.type='trigger' AND actual.name=json_extract(expected.value,'$.name') AND actual.tbl_name=json_extract(expected.value,'$.tbl_name') AND actual.sql IS json_extract(expected.value,'$.sql'))) THEN 1 ELSE json_extract('Rating trigger definitions changed','$') END AS valid",
    params: [triggers.length, JSON.stringify(triggers)],
  }
}

/** The pause is on at the planned generation and nobody else holds a rating operation. */
export function maintenanceGuard(plan: Pick<RecalculationPlanCore, 'operationId' | 'generation'>, owned: boolean) {
  const lease = owned
    ? 'EXISTS(SELECT 1 FROM rating_mutation_leases WHERE id=? AND match_id=? AND generation=?) AND NOT EXISTS(SELECT 1 FROM rating_mutation_leases WHERE id<>?)'
    : 'NOT EXISTS(SELECT 1 FROM rating_mutation_leases)'
  return {
    sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM rating_maintenance WHERE id=1 AND state='paused' AND generation=?) AND ${lease} THEN 1 ELSE json_extract('Rating maintenance changed','$') END AS valid`,
    params: owned
      ? [plan.generation, plan.operationId, plan.operationId, plan.generation, plan.operationId]
      : [plan.generation],
  } satisfies CloudflareD1Statement
}

export function releaseStatements(
  plan: Pick<RecalculationPlanCore, 'operationId' | 'generation'>,
): CloudflareD1Statement[] {
  return [
    maintenanceGuard(plan, true),
    {
      sql: 'DELETE FROM rating_mutation_leases WHERE id=? AND match_id=? AND generation=?',
      params: [plan.operationId, plan.operationId, plan.generation],
    },
  ]
}

/** Read-only statements can be sent in as many requests as needed. */
export function splitStatements(
  statements: readonly CloudflareD1Statement[],
  { maxStatements = BATCH_STATEMENTS, maxBytes = BATCH_BYTES } = {},
): CloudflareD1Statement[][] {
  const batches: CloudflareD1Statement[][] = []
  let current: CloudflareD1Statement[] = []
  let size = 0
  for (const statement of statements) {
    const own = bytes(JSON.stringify(statement))
    if (current.length && (current.length >= maxStatements || size + own > maxBytes)) {
      batches.push(current)
      current = []
      size = 0
    }
    current.push(statement)
    size += own
  }
  if (current.length) batches.push(current)
  return batches
}

const fitsBatch = (batch: readonly CloudflareD1Statement[]) =>
  batch.length <= REPLAY_SQL_LIMITS.maxStatements && bytes(JSON.stringify({ batch })) <= REPLAY_SQL_LIMITS.maxBodyBytes

export function stepBatch(plan: RecalculationPlanCore, step: RecalculationStep): CloudflareD1Statement[] {
  const batch = [
    maintenanceGuard(plan, step.kind !== 'open'),
    triggerGuard(plan.triggers),
    ...step.guards,
    ...step.writes,
  ]
  if (!fitsBatch(batch)) throw new Error(`Step ${step.id} exceeds the database batch limits.`)
  return batch
}

/** Raises an error when a check finds a difference, which makes D1 undo the whole batch, like a failed guard. */
const enforcedCheck = (check: CloudflareD1Statement): CloudflareD1Statement => ({
  sql: `SELECT CASE WHEN (${check.sql})=0 THEN 0 ELSE json_extract('Recalculation check failed','$') END AS mismatches`,
  params: check.params,
})

/** The number of mismatching rows, or -1 when a check returned something unexpected. */
function countMismatches(results: readonly BatchResult[]) {
  let total = 0
  for (const result of results) {
    const value = result?.results?.[0]?.mismatches
    if (result?.results?.length !== 1 || typeof value !== 'number') return -1
    total += value
  }
  return total
}

export class RecalculationRunner {
  readonly usage = emptyUsage()
  private requestNumber = 0

  constructor(
    readonly db: RecalculationDatabase,
    readonly audit: AuditSink,
  ) {}

  async send(label: string, statements: CloudflareD1Statement[], stepIds?: readonly string[]): Promise<BatchResult[]> {
    const number = String(++this.requestNumber).padStart(4, '0')
    const body = JSON.stringify({ batch: statements })
    const request = {
      label,
      statements: statements.length,
      bodyBytes: bytes(body),
      sha256: createHash('sha256').update(body).digest('hex'),
      at: new Date().toISOString(),
      ...(stepIds ? { stepIds } : {}),
    }
    const started = performance.now()
    try {
      const results = await this.db.batch(statements)
      if (stepIds) {
        if (!Array.isArray(results) || results.length !== stepIds.length)
          throw new Error(`Expected ${stepIds.length} statement results; received ${results?.length ?? 'none'}.`)
        for (const [index, stepId] of stepIds.entries()) {
          const result = results[index]
          if (!Array.isArray(result?.results) || result.success === false || result.errors?.length)
            throw new Error(`Invalid or failed result for statement ${index + 1} of step ${stepId}.`)
        }
      }
      const metas = results.map(result => result.meta ?? {})
      const total = (key: string) =>
        metas.reduce((sum, meta) => sum + (typeof meta[key] === 'number' ? (meta[key] as number) : 0), 0)
      this.usage.requests++
      this.usage.statements += statements.length
      this.usage.rowsRead += total('rows_read')
      this.usage.rowsWritten += total('rows_written')
      this.usage.durationMs += performance.now() - started
      await this.audit.write(`${number}-${label}.json`, {
        request,
        outcome: 'ok',
        totals: {
          rowsRead: total('rows_read'),
          rowsWritten: total('rows_written'),
          durationMs: Math.round(performance.now() - started),
        },
        // Guards and checks return one small row each; the writes' metadata is what matters.
        responses: results.map(result => ({
          meta: result.meta ?? {},
          rows: result.results.length <= 1 ? result.results : result.results.length,
        })),
      })
      return results
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const failedSteps =
        stepIds && error instanceof CloudflareD1Error && error.results.length === stepIds.length
          ? [
              ...new Set(
                stepIds.filter((_, index) => {
                  const result = error.results[index]!
                  return !result.success || result.errors.length > 0
                }),
              ),
            ]
          : []
      const failure = stepIds
        ? new Error(
            `${label} failed (steps: ${(failedSteps.length ? failedSteps : [...new Set(stepIds)]).join(', ')}): ${message}`,
            { cause: error },
          )
        : error
      await this.audit.write(`${number}-${label}.json`, {
        request,
        outcome: 'failed',
        message: redactSecrets(failure instanceof Error ? failure.message : message),
        durationMs: Math.round(performance.now() - started),
        failure: describeCloudflareFailure(error),
      })
      throw failure
    }
  }

  async sendReadOnly(label: string, statements: readonly CloudflareD1Statement[]) {
    const results: BatchResult[] = []
    let part = 0
    for (const batch of splitStatements(statements)) results.push(...(await this.send(`${label}-${++part}`, batch)))
    return results
  }

  /** The number of mismatching rows, or -1 when a check returned something unexpected. */
  async mismatches(label: string, checks: readonly CloudflareD1Statement[]) {
    return countMismatches(await this.sendReadOnly(label, checks))
  }
}

async function* readStepResults(
  runner: RecalculationRunner,
  phase: 'start' | 'status' | 'final' | 'verify',
  steps: readonly RecalculationStep[],
  select: (step: RecalculationStep) => readonly CloudflareD1Statement[],
) {
  const entries = steps.flatMap(step => {
    const statements = select(step)
    return statements.map((statement, index) => ({ statement, step, last: index === statements.length - 1 }))
  })
  let offset = 0
  let part = 0
  for (const batch of splitStatements(
    entries.map(entry => entry.statement),
    STEP_READ_LIMITS,
  )) {
    const group = entries.slice(offset, offset + batch.length)
    const stepIds = group.map(entry => entry.step.id)
    const results = await runner.send(`${phase}-${++part}-${stepIds[0]}--${stepIds.at(-1)}`, batch, stepIds)
    offset += batch.length
    for (const [index, entry] of group.entries()) yield { ...entry, rows: results[index]!.results }
  }
}

async function* readStepMismatches(
  runner: RecalculationRunner,
  phase: 'status' | 'final' | 'verify',
  plan: RecalculationPlanCore,
) {
  let mismatches = 0
  for await (const { step, rows, last } of readStepResults(runner, phase, plan.steps, step => step.checks)) {
    const count = rows[0]?.mismatches
    if (rows.length !== 1 || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) mismatches = -1
    else if (mismatches >= 0) mismatches += count
    if (last) {
      yield { step, mismatches }
      mismatches = 0
    }
  }
}

export interface MaintenanceRead {
  state: string
  generation: number
  leases: Array<{ id: string; match_id: string; generation: number }>
}

export async function readMaintenance(db: RecalculationDatabase): Promise<MaintenanceRead> {
  const [state, leases] = await db.batch([
    { sql: 'SELECT state,generation FROM rating_maintenance WHERE id=1' },
    { sql: 'SELECT id,match_id,generation FROM rating_mutation_leases ORDER BY id' },
  ])
  const row = state?.results[0]
  if (!row || typeof row.state !== 'string' || !Number.isSafeInteger(row.generation))
    throw new Error('Could not read the rating pause state.')
  return {
    state: row.state,
    generation: row.generation as number,
    leases: (leases?.results ?? []) as MaintenanceRead['leases'],
  }
}

export interface StepStatus {
  id: string
  kind: string
  done: boolean
  mismatches: number
}

export class RecalculationInterrupted extends Error {}

function ownedLease(plan: RecalculationPlanCore, state: MaintenanceRead) {
  return state.leases.find(
    lease =>
      lease.id === plan.operationId && lease.match_id === plan.operationId && lease.generation === plan.generation,
  )
}

/** Reads which steps are saved. Never writes. */
export async function planStatus(runner: RecalculationRunner, plan: RecalculationPlanCore) {
  const state = await readMaintenance(runner.db)
  const steps: StepStatus[] = []
  for await (const { step, mismatches } of readStepMismatches(runner, 'status', plan)) {
    steps.push({ id: step.id, kind: step.kind, done: mismatches === 0, mismatches })
  }
  return {
    maintenance: { state: state.state, generation: state.generation },
    leases: state.leases.map(lease => lease.id),
    ownsLease: !!ownedLease(plan, state),
    steps,
    finished: steps.length > 0 && steps.every(step => step.done),
  }
}

/** Hash the saved rows that the recalculation must leave byte-for-byte intact, including checkpoint JSON. */
export async function protectedRatingDigest(
  seasonId: string,
  query: (sql: string, params: (string | number | null)[]) => Promise<Record<string, unknown>[]>,
  policy: 'shared-modes' | 'placement' = 'shared-modes',
) {
  const hash = createHash('sha256')
  const protectedModes =
    policy === 'placement' ? "mode NOT IN ('global','duel','duo','squad','ffa')" : "mode IN ('global','red-death')"
  const scoped = `season_id=? AND ${protectedModes}`
  const tables: [string, string, string][] = [
    ['season_rating_configurations', scoped, 'mode'],
    ['public_rating_seeds', scoped, 'player_id,mode'],
    ['season_rating_states', scoped, 'player_id,mode'],
    ['player_ratings', protectedModes, 'player_id,mode'],
    ['player_rating_events', scoped, 'public_sequence,match_id,player_id,mode'],
    ['season_rating_checkpoints', scoped, 'sequence,player_id,mode'],
  ]
  if (policy === 'placement') {
    tables.push(
      ['season_checkpoint_initializations', scoped, 'player_id,mode'],
      ['season_rank_proofs', scoped, 'player_id,mode'],
      [
        'match_participants',
        `match_id IN (SELECT match_id FROM player_rating_events WHERE ${scoped})`,
        'match_id,player_id',
      ],
      ['season_peak_mode_ranks', 'season_id=?', 'player_id,mode'],
    )
  } else {
    tables.push(
      ['season_peak_ranks', 'season_id=?', 'player_id'],
      ['season_peak_mode_ranks', 'season_id=?', 'player_id,mode'],
      ['season_peak_division_ranks', 'season_id=?', 'player_id'],
      ['division_rank_policies', '1', 'guild_id'],
      ['division_rank_states', '1', 'guild_id,player_id'],
      ['division_rank_sources', '1', 'player_id'],
    )
  }
  const pageSize = 2500
  for (const [table, where, order] of tables) {
    hash.update(table)
    for (let offset = 0; ; offset += pageSize) {
      const rows = await query(`SELECT * FROM ${table} WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`, [
        ...(where.includes('?') ? [seasonId] : []),
        pageSize,
        offset,
      ])
      for (const row of rows) hash.update(`${JSON.stringify(row, Object.keys(row).sort())}\n`)
      if (rows.length < pageSize) break
    }
  }
  return hash.digest('hex')
}

const protectedChanged = (plan: RecalculationPlanCore) =>
  plan.ratingPolicy === 'placement'
    ? 'Red Death ratings or saved mode peaks changed after preview.'
    : 'The overall or Red Death ratings, divisions, roles or peaks changed after preview.'

async function protectedRatingsChanged(runner: RecalculationRunner, plan: RecalculationPlanCore) {
  if (!plan.protectedDigest) return false
  const current = await protectedRatingDigest(
    plan.seasonId,
    async (sql, params) => {
      const [page] = await runner.send('protected', [{ sql, params }])
      return page!.results
    },
    plan.ratingPolicy === 'placement' ? 'placement' : 'shared-modes',
  )
  return current !== plan.protectedDigest
}

/** Reads the previous season's games now and hashes them like the plan did. */
export type OpeningDigest = () => Promise<string>

const OPENING_CHANGED = "The season's start or the previous season's games changed after this plan was made."

export async function openingChanged(plan: RecalculationPlanCore, digest: OpeningDigest | undefined) {
  if (!digest && plan.ratingPolicy === 'placement')
    throw new Error('Placement needs a check of the previous season’s games.')
  if (!digest) return false
  if (!plan.opening) throw new Error('This plan has no record of the previous season it opens from. Make a new plan.')
  return (await digest()) !== plan.opening.digest
}

export interface ApplyOptions {
  /** Refuses to write unless the previous season's games still hash as in the plan. */
  openingDigest?: OpeningDigest
  /** Tests only: stop (as if the tool crashed) after this many steps have been written. */
  stopAfterWrittenSteps?: number
  progress?: (message: string) => void
}

export interface ApplyOutcome {
  resumed: boolean
  writtenSteps: string[]
  skippedSteps: string[]
  released: boolean
  alreadyApplied?: boolean
}

/**
 * Applies the plan. Refuses unless rating writes are paused at the planned generation and no other
 * rating operation is running. Stops at the first failed guard or unexpected check.
 */
export async function applyPlan(
  runner: RecalculationRunner,
  plan: RecalculationPlanCore,
  options: ApplyOptions = {},
): Promise<ApplyOutcome> {
  const say = options.progress ?? (() => {})
  const state = await readMaintenance(runner.db)
  await runner.audit.write('maintenance-before.json', state)
  if (state.state !== 'paused' || state.generation !== plan.generation)
    throw new Error(
      'Rating writes must be paused at the pause this plan was made for. Pause them again and make a new plan.',
    )
  const owned = ownedLease(plan, state)
  if (state.leases.some(lease => lease !== owned))
    throw new Error('Another rating operation is unfinished. Review it before continuing.')
  const resumed = !!owned
  const open = plan.steps.find(step => step.kind === 'open')

  const switched = !resumed && open && (await runner.mismatches('before-open', open.checks)) === 0
  if (await protectedRatingsChanged(runner, plan)) throw new Error(protectedChanged(plan))
  if (await openingChanged(plan, options.openingDigest))
    throw new Error(
      resumed || switched
        ? `${OPENING_CHANGED} Steps of this plan are already saved. Keep rating writes paused and the lease held, and do not make a new plan.`
        : `${OPENING_CHANGED} Nothing was written. Make a new plan.`,
    )

  if (switched) {
    // The seasons are already on the new rules and nothing holds the lease: either this plan was finished, or not by us.
    const status = await planStatus(runner, plan)
    if (!status.finished)
      throw new Error(
        'The season already uses the new rules but this plan is not fully saved, and no lease is held. Review the database before continuing.',
      )
    await runner.audit.write('summary.json', { alreadyApplied: true, usage: runner.usage })
    return {
      resumed: false,
      writtenSteps: [],
      skippedSteps: plan.steps.filter(step => step.kind !== 'start').map(step => step.id),
      released: false,
      alreadyApplied: true,
    }
  }

  // Guards on data this operation never changes. They hold on every run.
  await runner.sendReadOnly('preflight', plan.preflight.flat())

  if (!resumed) {
    // Every guard on the unmodified data runs before the first write, so a stale plan stops here with nothing saved.
    for await (const { step, rows } of readStepResults(runner, 'start', plan.steps, step => [
      ...step.startGuards,
      ...step.guards,
    ])) {
      const values = Object.values(rows[0] ?? {})
      if (rows.length !== 1 || values.length !== 1 || values[0] !== 1)
        throw new Error(`A start guard returned an unexpected answer for step ${step.id}.`)
    }
  }

  const outcome: ApplyOutcome = { resumed, writtenSteps: [], skippedSteps: [], released: false }
  for (const step of plan.steps) {
    if (step.kind === 'start') continue
    const before = await runner.mismatches(`before-${step.id}`, step.checks)
    if (before === 0) {
      outcome.skippedSteps.push(step.id)
      continue
    }
    if (before < 0) throw new Error(`A saved-state check returned an unexpected answer for step ${step.id}.`)
    if (resumed && step.kind === 'open')
      throw new Error(
        'This recalculation holds its lease but its first step is not saved. Review the database before continuing.',
      )
    if (options.stopAfterWrittenSteps !== undefined && outcome.writtenSteps.length >= options.stopAfterWrittenSteps)
      throw new RecalculationInterrupted(`Stopped before step ${step.id}.`)
    say(`Writing ${step.id}`)
    const batch = stepBatch(plan, step)
    // The checks read the step's rows in the same atomic batch, right after its writes, which saves a request per step.
    // A check that finds a difference raises an error, so the database undoes the step's writes with it.
    const checked = [...batch, ...step.checks.map(enforcedCheck)]
    let after: number
    if (step.checks.length && fitsBatch(checked)) {
      try {
        const results = await runner.send(`write-${step.id}`, checked)
        after = results.length === checked.length ? countMismatches(results.slice(batch.length)) : -1
      } catch (error) {
        // Find out whether the step was saved before saying why the request failed.
        let saved: number
        try {
          saved = await runner.mismatches(`after-${step.id}`, step.checks)
        } catch {
          throw error
        }
        if (saved !== 0) {
          const guards = batch.slice(0, batch.length - step.writes.length)
          const guardsHold = await runner.sendReadOnly(`guards-${step.id}`, guards).then(
            () => true,
            () => false,
          )
          throw new Error(
            guardsHold
              ? `Step ${step.id} failed in the database after its guards passed: a write or one of its checks failed, so the database undid all of the step's writes. Keep rating writes paused and the lease held; this needs a repair or a restore.`
              : `The data step ${step.id} relies on changed after the plan was made, so none of its writes were saved. Keep rating writes paused and the lease held.`,
            { cause: error },
          )
        }
        // The step was saved and only the response was lost.
        after = 0
      }
    } else {
      await runner.send(`write-${step.id}`, batch)
      after = await runner.mismatches(`after-${step.id}`, step.checks)
    }
    if (after !== 0)
      throw new Error(`Step ${step.id} ran but the saved rows differ from the plan (${after} differences).`)
    outcome.writtenSteps.push(step.id)
  }

  // Check everything once more, then let go of the lease. Resuming the season stays blocked until this succeeds.
  for await (const { step, mismatches } of readStepMismatches(runner, 'final', plan)) {
    if (mismatches !== 0)
      throw new Error(`Final check failed for step ${step.id}. The lease is kept; rating writes stay paused.`)
  }
  if (await protectedRatingsChanged(runner, plan)) throw new Error(protectedChanged(plan))
  if (plan.ratingPolicy === 'placement' && (await openingChanged(plan, options.openingDigest)))
    throw new Error(`${OPENING_CHANGED} Keep rating writes paused and the lease held.`)
  await runner.send('release', releaseStatements(plan))
  outcome.released = true
  await runner.audit.write('summary.json', { ...outcome, usage: runner.usage })
  return outcome
}

/** Final read-only check of every step of the plan. */
export async function verifyPlanState(runner: RecalculationRunner, plan: RecalculationPlanCore) {
  const failures: Array<{ id: string; mismatches: number }> = []
  let checked = 0
  for await (const { step, mismatches } of readStepMismatches(runner, 'verify', plan)) {
    checked++
    if (mismatches !== 0) failures.push({ id: step.id, mismatches })
  }
  if (await protectedRatingsChanged(runner, plan)) failures.push({ id: 'protected-ratings', mismatches: 1 })
  return { checked, failures }
}

/** Why the pause does not show a finished recalculation: it must still be on at the planned pause, with no lease held. */
export function maintenanceProblems(plan: RecalculationPlanCore, state: MaintenanceRead): string[] {
  const problems: string[] = []
  if (state.state !== 'paused') problems.push('Rating writes are not paused.')
  else if (state.generation !== plan.generation)
    problems.push('Rating writes were paused again after this plan was made.')
  if (ownedLease(plan, state)) problems.push('The recalculation still holds its lease, so apply has not finished.')
  if (state.leases.some(lease => lease !== ownedLease(plan, state)))
    problems.push('Another rating operation holds a lease.')
  return problems
}

/** Verify: every step is saved, and the pause is still on at the planned pause with nothing holding a lease. */
export async function verifyRecalculation(
  runner: RecalculationRunner,
  plan: RecalculationPlanCore,
  options: { openingDigest?: OpeningDigest } = {},
) {
  const before = await readMaintenance(runner.db)
  const saved = await verifyPlanState(runner, plan)
  const inputProblems = (await openingChanged(plan, options.openingDigest)) ? [OPENING_CHANGED] : []
  const after = await readMaintenance(runner.db)
  const problems = [...new Set([...maintenanceProblems(plan, before), ...maintenanceProblems(plan, after)])]
  if (JSON.stringify(before) !== JSON.stringify(after)) problems.push('Rating maintenance changed during verify.')
  await runner.audit.write('maintenance.json', { before, after, problems })
  return {
    ...saved,
    maintenance: { state: after.state, generation: after.generation, leases: after.leases.map(lease => lease.id) },
    maintenanceProblems: problems,
    inputProblems,
  }
}
