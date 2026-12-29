import type { BatchResult, RecalculationPlanCore } from '../../scripts/season-recalculation-apply.ts'
import type { RecalculationPlan } from '../../scripts/season-recalculation-plan.ts'
import type { Database } from '@civup/db'
import type { Database as SqliteDatabase } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import { matches } from '@civup/db'
import { CloudflareD1Error } from '../../../../scripts/cloudflare-client.ts'
import { recalculationOptions } from '../../scripts/recalculate-season.ts'
import {
  assertSeasonRecalculationCompactionTriggers,
  compactSeasonCancellationSql,
  REPLAY_SQL_LIMITS,
} from '../../scripts/season-cancellation-sql.ts'
import {
  applyPlan,
  planStatus,
  RecalculationInterrupted,
  RecalculationRunner,
  splitStatements,
  verifyPlanState,
  verifyRecalculation,
} from '../../scripts/season-recalculation-apply.ts'
import {
  createRecalculationPlan,
  currentOpeningDigest,
  planDigest,
  readPlanFile,
  renderSummary,
  writePlanFile,
} from '../../scripts/season-recalculation-plan.ts'
import {
  classify,
  DIVISION_STATE_COLUMNS,
  rowsCheck,
  splitDivisionRatingGuard,
} from '../../scripts/season-recalculation-sql.ts'
import {
  checkSeasonReplay,
  prepareSeasonPolicyChangeStatements,
  prepareSeasonReplay,
} from '../../src/services/season/replay.ts'
import {
  cloneDatabase,
  diffSnapshots,
  localRecalculationDb,
  memoryAudit,
  planSource,
  snapshotTables,
} from '../helpers/local-recalculation.ts'
import {
  buildSyntheticSeason,
  cachedSyntheticSeason,
  logMemory,
  reportSyntheticDuel,
  SYNTHETIC_PREVIOUS_SEASON_ID,
  SYNTHETIC_SEASON_ID,
  syntheticPlayerId,
} from '../helpers/synthetic-season.ts'

const NOW = 9_000_000_000
const TARGET = { name: 'test', accountId: 'account-a', databaseId: 'database-a', guildId: 'guild-synthetic' }
type Season = Awaited<ReturnType<typeof buildSyntheticSeason>>

function pause(sqlite: SqliteDatabase) {
  sqlite.run("update rating_maintenance set state='paused', generation=generation+1")
  return sqlite.query('select state, generation from rating_maintenance where id=1').get() as {
    state: string
    generation: number
  }
}

async function planFor(season: Season, chunk?: Parameters<typeof createRecalculationPlan>[0]['chunk']) {
  const maintenance = pause(season.sqlite)
  const made = await createRecalculationPlan({
    source: planSource(season.db as never, season.sqlite),
    seasonId: SYNTHETIC_SEASON_ID,
    now: NOW,
    target: TARGET,
    maintenance,
    usage: () => ({ requests: 0, rowsRead: 0, rowsWritten: 0 }),
    chunk,
    keepOriginal: true,
  })
  return { plan: made.plan, roleDetails: made.roleDetails, original: made.statements!, maintenance }
}

function runnerOn(sqlite: SqliteDatabase) {
  const audit = memoryAudit()
  return { audit, runner: new RecalculationRunner(localRecalculationDb(sqlite), audit) }
}

async function applyDirect(sqlite: SqliteDatabase, original: Array<{ sql: string; params: unknown[] }>) {
  await localRecalculationDb(sqlite).batch(original as never)
}

/** Every statement of the plan, as the database sees it, with the size of the largest one. */
function statementSizes(plan: RecalculationPlan) {
  const all = [
    ...plan.preflight.flat(),
    ...plan.steps.flatMap(step => [...step.startGuards, ...step.guards, ...step.writes, ...step.checks]),
  ]
  const encoder = new TextEncoder()
  let sqlBytes = 0
  let parameters = 0
  let binding = 0
  let whole = 0
  for (const statement of all) {
    const params = statement.params ?? []
    sqlBytes = Math.max(sqlBytes, encoder.encode(statement.sql).length)
    parameters = Math.max(parameters, params.length)
    for (const value of params) if (typeof value === 'string') binding = Math.max(binding, encoder.encode(value).length)
    whole = Math.max(
      whole,
      encoder.encode(statement.sql).length + encoder.encode(JSON.stringify(statement.params)).length,
    )
  }
  return { statements: all.length, sqlBytes, parameters, binding, whole }
}

const volatile = { rating_mutation_leases: ['created_at'] }
const same = (a: SqliteDatabase, b: SqliteDatabase) =>
  diffSnapshots(snapshotTables(a, volatile), snapshotTables(b, volatile))

describe('batched recalculation reads', () => {
  const plan: RecalculationPlanCore = {
    operationId: 'recalculation-test',
    seasonId: 'season-test',
    generation: 1,
    createdAt: NOW,
    triggers: [],
    preflight: [],
    steps: [
      { id: 'without-checks', kind: 'start', startGuards: [], guards: [], writes: [], checks: [] },
      ...[15, 3, 1, 1].map((count, index) => ({
        id: `check-${index + 1}`,
        kind: 'ratings' as const,
        startGuards: [],
        guards: [],
        writes: [],
        checks: Array.from({ length: count }, (_, n) => ({
          sql: 'SELECT ? AS mismatches',
          params: [index === 0 ? 0 : index === 2 ? 99 : n + 1],
        })),
      })),
    ],
  }

  test('status and verify keep step totals across batches and flag malformed counts', async () => {
    const audit = memoryAudit()
    const runner = new RecalculationRunner(
      {
        async batch(statements) {
          return statements.map(({ sql, params }): BatchResult => {
            if (sql.includes('rating_maintenance')) return { results: [{ state: 'paused', generation: 1 }] }
            if (sql.includes('rating_mutation_leases')) return { results: [] }
            const value = params?.[0]
            return { results: [{ mismatches: value === 99 ? '99' : value }] }
          })
        },
      },
      audit,
    )

    const status = await planStatus(runner, plan)
    expect(status.steps.map(({ id, mismatches, done }) => [id, mismatches, done])).toEqual([
      ['check-1', 0, true],
      ['check-2', 6, false],
      ['check-3', -1, false],
      ['check-4', 1, false],
    ])
    expect(status.finished).toBe(false)
    expect(await verifyPlanState(runner, plan)).toEqual({
      checked: 4,
      failures: [
        { id: 'check-2', mismatches: 6 },
        { id: 'check-3', mismatches: -1 },
        { id: 'check-4', mismatches: 1 },
      ],
    })
    expect(runner.usage.requests).toBe(4)
    expect(audit.files.get('0001-status-1-check-1--check-2.json')).toMatchObject({
      request: { stepIds: [...Array.from({ length: 15 }, () => 'check-1'), 'check-2'] },
    })
    expect(audit.files.get('0004-verify-2-check-2--check-4.json')).toMatchObject({
      request: { stepIds: ['check-2', 'check-2', 'check-3', 'check-4'] },
    })
  })

  test('a short response cannot make any step in its batch pass', async () => {
    const audit = memoryAudit()
    const runner = new RecalculationRunner(
      {
        async batch(statements) {
          return statements.slice(1).map(() => ({ results: [{ mismatches: 0 }] }))
        },
      },
      audit,
    )

    await expect(verifyPlanState(runner, plan)).rejects.toThrow('Expected 16 statement results; received 15.')
    expect(audit.files.get('0001-verify-1-check-1--check-2.json')).toMatchObject({
      outcome: 'failed',
      message: expect.stringContaining('steps: check-1, check-2'),
    })
    expect(audit.files.size).toBe(1)
  })

  test('a failed D1 statement is attributed to its step when results are positional', async () => {
    const audit = memoryAudit()
    const runner = new RecalculationRunner(
      {
        async batch(statements) {
          throw new CloudflareD1Error(
            'D1 batch',
            statements.map((_, index) => ({ success: index !== 15, results: [], meta: {}, errors: [] })),
            [{ code: 7500, message: 'D1_ERROR: database is locked' }],
            {
              stdout: '',
              stderr: 'request failed\nCLOUDFLARE_API_TOKEN=abcdef123456 Authorization: Bearer abcdef123456',
              exitCode: 1,
              signal: 'SIGTERM',
              elapsedMs: 4321.4,
            },
            null,
          )
        },
      },
      audit,
    )

    await expect(verifyPlanState(runner, plan)).rejects.toThrow('(steps: check-2)')
    const file = audit.files.get('0001-verify-1-check-1--check-2.json')
    expect(file).toMatchObject({
      outcome: 'failed',
      message: expect.stringContaining('(steps: check-2)'),
      durationMs: expect.any(Number),
      failure: {
        operation: 'D1 batch',
        exitCode: 1,
        signal: 'SIGTERM',
        commandMs: 4321,
        d1Errors: [{ code: 7500, message: 'D1_ERROR: database is locked' }],
        statementErrors: [{ statement: 16, errors: [] }],
      },
    })
    expect(JSON.stringify(file)).not.toContain('abcdef123456')
    expect(JSON.stringify(file)).toContain('request failed')
  })

  test('a mismatching final check names the step and stops before releasing the lease', async () => {
    const audit = memoryAudit()
    const runner = new RecalculationRunner(
      {
        async batch(statements) {
          return statements.map(({ sql }, index) => {
            if (sql.includes('rating_maintenance')) return { results: [{ state: 'paused', generation: 1 }] }
            if (sql.includes('rating_mutation_leases'))
              return { results: [{ id: plan.operationId, match_id: plan.operationId, generation: 1 }] }
            expect(sql).toBe('SELECT ? AS mismatches')
            return { results: [{ mismatches: statements.length === 2 ? index : 0 }] }
          })
        },
      },
      audit,
    )

    await expect(applyPlan(runner, { ...plan, steps: plan.steps.slice(-2) })).rejects.toThrow(
      'Final check failed for step check-4. The lease is kept;',
    )
    expect([...audit.files.keys()]).toEqual([
      'maintenance-before.json',
      '0001-before-check-3-1.json',
      '0002-before-check-4-1.json',
      '0003-final-1-check-3--check-4.json',
    ])
  })
})

describe('recalculation of a small season', () => {
  let season: Season
  beforeAll(async () => {
    season = await buildSyntheticSeason({
      duel: 60,
      duo: 40,
      squad: 30,
      ffa: 8,
      redDeath: 4,
      players: 120,
      seeded: 70,
      idle: 8,
      divisions: true,
    })
  }, 120_000)
  afterAll(() => season.close())

  test('every statement of the replay is recognised, and each step fits the database limits', async () => {
    const { plan, original } = await planFor(season)
    const recognised = Object.values(plan.counts.statementsByKind).reduce((sum, count) => sum + count, 0)
    expect(recognised).toBe(original.length)
    expect(plan.counts.originalStatements).toBe(original.length)
    expect(plan.steps.map(step => step.kind)).toEqual(
      expect.arrayContaining(['start', 'open', 'seeds', 'events', 'ratings', 'divisions', 'projection']),
    )
    for (const step of plan.steps) {
      expect(step.guards.length + step.writes.length + 4).toBeLessThanOrEqual(999)
      expect(Buffer.byteLength(JSON.stringify([...step.guards, ...step.writes]))).toBeLessThan(9_000_000)
    }
    expect(plan.counts.writeStatements + plan.counts.guardStatements).toBeLessThan(original.length / 3)
  }, 120_000)

  test('the steps leave the database exactly as the replay itself does', async () => {
    const { plan, original } = await planFor(season, { events: 150, chains: 100, seeds: 50, players: 40 })
    const direct = cloneDatabase(season.sqlite)
    const stepped = cloneDatabase(season.sqlite)
    await applyDirect(direct.sqlite, original)
    const { runner, audit } = runnerOn(stepped.sqlite)
    const outcome = await applyPlan(runner, plan)
    expect(outcome.released).toBe(true)
    expect(outcome.writtenSteps.length).toBe(plan.steps.filter(step => step.kind !== 'start').length)
    expect(same(direct.sqlite, stepped.sqlite)).toEqual([])
    // Each step's checks run in its own write request.
    const requests = [...audit.files.keys()]
    expect(requests.filter(name => name.includes('-after-'))).toEqual([])
    expect(requests.filter(name => name.includes('-write-')).length).toBe(outcome.writtenSteps.length)
    expect(stepped.sqlite.query('select count(*) as n from rating_mutation_leases').get()).toEqual({ n: 0 })
    // The whole season now uses the combined rank: the shared rating overall, and the same engine runs separately for each ranked mode.
    const configs = stepped.sqlite
      .query('select mode, rating_policy, public_rating_offset from season_rating_configurations')
      .all() as Array<{ mode: string; rating_policy: string; public_rating_offset: number }>
    expect(configs.length).toBe(6)
    for (const config of configs) {
      const policy = config.mode === 'red-death' ? 'rp-v3' : 'shared-v1'
      expect(config.rating_policy).toBe(policy)
      expect(config.public_rating_offset).toBe(0)
    }
    // Every seed and every season rating now carries its exact engine state.
    expect(
      stepped.sqlite
        .query("select count(*) as n from public_rating_seeds where engine_state is null and mode != 'red-death'")
        .get(),
    ).toEqual({ n: 0 })
    expect(
      stepped.sqlite
        .query("select count(*) as n from season_rating_states where engine_state is null and mode != 'red-death'")
        .get(),
    ).toEqual({ n: 0 })
    // Red Death games keep only their own rating history.
    expect(
      stepped.sqlite
        .query(
          "select count(*) as n from season_rating_checkpoints c join matches m on m.id = c.match_id where c.mode = 'global' and m.draft_data like '%redDeath%'",
        )
        .get(),
    ).toEqual({ n: 0 })
    expect(
      stepped.sqlite
        .query(
          "select count(*) as n from player_rating_events e join matches m on m.id = e.match_id where e.mode = 'global' and m.draft_data like '%redDeath%'",
        )
        .get(),
    ).toEqual({ n: 0 })
    expect(stepped.sqlite.query('select count(*) as n from season_rank_proofs').get()).toEqual(
      direct.sqlite.query('select count(*) as n from season_rank_proofs').get(),
    )
    // The season's own replay recalculates every game and only succeeds when it reproduces what is saved.
    await prepareSeasonReplay(stepped.db, SYNTHETIC_SEASON_ID, undefined, NOW)
    // The tool's verify runs the same replay, keeping only SQL text.
    expect(await checkSeasonReplay(stepped.db, SYNTHETIC_SEASON_ID, NOW)).toBeGreaterThan(0)
    const verified = await verifyPlanState(runner, plan)
    expect(verified.failures).toEqual([])
    expect(runner.usage.rowsWritten).toBeGreaterThan(0)
  }, 120_000)

  test('a stopped apply is finished by running it again', async () => {
    const { plan, original } = await planFor(season, { events: 150, chains: 100, seeds: 50, players: 40 })
    const direct = cloneDatabase(season.sqlite)
    const stepped = cloneDatabase(season.sqlite)
    await applyDirect(direct.sqlite, original)
    const first = runnerOn(stepped.sqlite)
    await expect(applyPlan(first.runner, plan, { stopAfterWrittenSteps: 7 })).rejects.toBeInstanceOf(
      RecalculationInterrupted,
    )
    const half = await planStatus(first.runner, plan)
    expect(half.finished).toBe(false)
    expect(half.ownsLease).toBe(true)
    expect(half.steps.filter(step => step.done).length).toBe(7)
    // Resuming is blocked while the lease is held.
    expect(stepped.sqlite.query('select count(*) as n from rating_mutation_leases').get()).toEqual({ n: 1 })
    const second = runnerOn(stepped.sqlite)
    const outcome = await applyPlan(second.runner, plan)
    expect(outcome.resumed).toBe(true)
    expect(outcome.skippedSteps.length).toBe(7)
    expect(outcome.writtenSteps.length + 7).toBe(plan.steps.filter(step => step.kind !== 'start').length)
    expect(same(direct.sqlite, stepped.sqlite)).toEqual([])
    // Running a finished plan again changes nothing.
    const third = runnerOn(stepped.sqlite)
    const again = await applyPlan(third.runner, plan)
    expect(again.alreadyApplied).toBe(true)
    expect(again.writtenSteps).toEqual([])
    expect(same(direct.sqlite, stepped.sqlite)).toEqual([])
  }, 180_000)

  test('a write whose own checks disagree with the plan stops apply and keeps the lease', async () => {
    const { plan } = await planFor(season, { events: 150, chains: 100, seeds: 50, players: 40 })
    const stepped = cloneDatabase(season.sqlite)
    const local = localRecalculationDb(stepped.sqlite)
    const writes = new Set(plan.steps.map(step => JSON.stringify(step.writes[0])))
    let written = 0
    const db = {
      async batch(statements: Parameters<typeof local.batch>[0]) {
        const results = await local.batch(statements)
        // The third written step reports a difference in its last check.
        if (statements.some(statement => writes.has(JSON.stringify(statement))) && ++written === 3)
          results[results.length - 1] = { ...results.at(-1)!, results: [{ mismatches: 1 }] }
        return results
      },
    }
    const runner = new RecalculationRunner(db, memoryAudit())
    await expect(applyPlan(runner, plan)).rejects.toThrow('saved rows differ from the plan (1 differences)')
    expect(stepped.sqlite.query('select count(*) as n from rating_mutation_leases').get()).toEqual({ n: 1 })
    const status = await planStatus(runnerOn(stepped.sqlite).runner, plan)
    expect(status.steps.filter(step => step.done).length).toBe(3)
  }, 120_000)

  test('players whose only games this season are Red Death finish apply and verify', async () => {
    const copy = cloneDatabase(season.sqlite)
    const played = new Set(
      (
        copy.sqlite
          .query('select distinct player_id from player_rating_events where season_id=?')
          .all(SYNTHETIC_SEASON_ID) as Array<{
          player_id: string
        }>
      ).map(row => row.player_id),
    )
    const idle = (
      copy.sqlite.query('select player_id from division_rank_states order by player_id').all() as Array<{
        player_id: string
      }>
    )
      .map(row => row.player_id)
      .filter(id => !played.has(id))
      .slice(0, 2)
    expect(idle.length).toBe(2)
    copy.sqlite.run("update rating_maintenance set state='open'")
    await reportSyntheticDuel(copy as never, 'match-red-death-only', idle[0]!, idle[1]!, 900_000, true)
    await (copy.db as never as Database)
      .update(matches)
      .set({ status: 'completed', completedAt: 900_001 })
      .where(eq(matches.id, 'match-red-death-only'))
    // The overall events this game wrote under the old rules are what the recalculation removes.
    expect(
      copy.sqlite
        .query("select count(*) as n from player_rating_events where match_id='match-red-death-only' and mode='global'")
        .get(),
    ).toEqual({ n: 2 })
    const divisions = () =>
      copy.sqlite
        .query(
          `select player_id, next_check_at, ${DIVISION_STATE_COLUMNS.filter(c => c !== 'next_check_at').join(', ')} from division_rank_states where player_id in (?, ?) order by player_id`,
        )
        .all(idle[0]!, idle[1]!) as Array<Record<string, unknown>>
    copy.sqlite.run('update division_rank_states set next_check_at=? where player_id in (?, ?)', [
      123_456,
      idle[0]!,
      idle[1]!,
    ])
    const before = divisions()
    const { plan } = await planFor(copy as never, { events: 150, chains: 100, seeds: 50, players: 40 })
    const outcome = await applyPlan(runnerOn(copy.sqlite).runner, plan)
    expect(outcome.released).toBe(true)
    const verified = await verifyRecalculation(runnerOn(copy.sqlite).runner, plan)
    expect(verified.failures).toEqual([])
    expect(verified.maintenanceProblems).toEqual([])
    // Their divisions and roles stay; only the next check moves up, because their overall history changed.
    expect(divisions()).toEqual(before.map(row => ({ ...row, next_check_at: 0 })))
    expect(
      copy.sqlite
        .query("select count(*) as n from player_rating_events where match_id='match-red-death-only' and mode='global'")
        .get(),
    ).toEqual({ n: 0 })
  }, 180_000)

  test('preview needs settings for all six scopes, and verify checks all six after the switch', async () => {
    // Scope settings cannot be deleted, so the damage is made with the trigger set aside.
    const dropRedDeath = (sqlite: SqliteDatabase) => {
      const triggers = sqlite
        .query(
          "select name, sql from sqlite_master where type='trigger' and tbl_name='season_rating_configurations' and sql like '%DELETE%'",
        )
        .all() as Array<{ name: string; sql: string }>
      for (const trigger of triggers) sqlite.run(`drop trigger ${trigger.name}`)
      sqlite.run("delete from season_rating_configurations where season_id=? and mode='red-death'", [
        SYNTHETIC_SEASON_ID,
      ])
      for (const trigger of triggers) sqlite.run(trigger.sql)
    }
    const missing = cloneDatabase(season.sqlite)
    dropRedDeath(missing.sqlite)
    await expect(planFor(missing as never)).rejects.toThrow(
      'This season needs rating settings for overall, every mode and Red Death before it can change.',
    )

    const { plan } = await planFor(season, { events: 150, chains: 100, seeds: 50, players: 40 })
    const applied = cloneDatabase(season.sqlite)
    await applyPlan(runnerOn(applied.sqlite).runner, plan)
    expect((await verifyPlanState(runnerOn(applied.sqlite).runner, plan)).failures).toEqual([])
    // Red Death keeps its settings, so no step writes them; the check still covers them.
    dropRedDeath(applied.sqlite)
    expect((await verifyPlanState(runnerOn(applied.sqlite).runner, plan)).failures.map(failure => failure.id)).toEqual([
      'open',
    ])
  }, 180_000)

  test("a step whose checks fail in the database saves none of that step's writes", async () => {
    const { plan } = await planFor(season, { events: 150, chains: 100, seeds: 50, players: 40 })
    const written = plan.steps.filter(step => step.kind !== 'start')
    const broken = structuredClone(plan)
    const target = broken.steps.find(step => step.id === written[3]!.id)!
    // A check the database itself reports as failing, the way a real difference would.
    target.checks = [...target.checks, { sql: 'SELECT 1 AS mismatches', params: [] }]
    const failed = cloneDatabase(season.sqlite)
    await expect(applyPlan(runnerOn(failed.sqlite).runner, broken)).rejects.toThrow(
      `Step ${target.id} failed in the database after its guards passed: a write or one of its checks failed, so the database undid all of the step's writes.`,
    )
    const stopped = cloneDatabase(season.sqlite)
    await expect(applyPlan(runnerOn(stopped.sqlite).runner, plan, { stopAfterWrittenSteps: 3 })).rejects.toThrow(
      RecalculationInterrupted,
    )
    expect(same(failed.sqlite, stopped.sqlite)).toEqual([])

    // When the step is saved and only the response is lost, apply notices and carries on.
    const lost = cloneDatabase(season.sqlite)
    const local = localRecalculationDb(lost.sqlite)
    const writes = new Set(plan.steps.map(step => JSON.stringify(step.writes[0])))
    let sent = 0
    const db = {
      async batch(statements: Parameters<typeof local.batch>[0]) {
        const results = await local.batch(statements)
        if (statements.some(statement => writes.has(JSON.stringify(statement))) && ++sent === 4)
          throw new Error('The connection closed before the response arrived.')
        return results
      },
    }
    const outcome = await applyPlan(new RecalculationRunner(db, memoryAudit()), plan)
    expect(outcome.released).toBe(true)
    expect((await verifyPlanState(runnerOn(lost.sqlite).runner, plan)).failures).toEqual([])
  }, 180_000)

  test('a game reported after the plan was made stops apply before anything is written', async () => {
    const { plan } = await planFor(season, { events: 150, chains: 100, seeds: 50, players: 40 })
    const copy = cloneDatabase(season.sqlite)
    // The game is reported while rating writes are open, the way it could happen between preview and pause.
    copy.sqlite.run("update rating_maintenance set state='open'")
    await reportSyntheticDuel(copy as never, 'match-late', syntheticPlayerId(1), syntheticPlayerId(2))
    copy.sqlite.run("update rating_maintenance set state='paused'")
    const before = snapshotTables(copy.sqlite)
    const { runner } = runnerOn(copy.sqlite)
    await expect(applyPlan(runner, plan)).rejects.toThrow()
    expect(diffSnapshots(before, snapshotTables(copy.sqlite))).toEqual([])
  }, 120_000)

  test('apply refuses unless rating writes are paused at the planned pause, and while another operation runs', async () => {
    const { plan } = await planFor(season, { events: 150, chains: 100, seeds: 50, players: 40 })
    const open = cloneDatabase(season.sqlite)
    open.sqlite.run("update rating_maintenance set state='open'")
    await expect(applyPlan(runnerOn(open.sqlite).runner, plan)).rejects.toThrow('paused')
    const newer = cloneDatabase(season.sqlite)
    newer.sqlite.run('update rating_maintenance set generation=generation+1')
    await expect(applyPlan(runnerOn(newer.sqlite).runner, plan)).rejects.toThrow('paused')
    const busy = cloneDatabase(season.sqlite)
    busy.sqlite.run(
      `insert into rating_mutation_leases(id, match_id, generation, created_at) values ('other', 'other', ${plan.generation}, 1)`,
    )
    const before = snapshotTables(busy.sqlite)
    await expect(applyPlan(runnerOn(busy.sqlite).runner, plan)).rejects.toThrow('Another rating operation')
    expect(diffSnapshots(before, snapshotTables(busy.sqlite))).toEqual([])
  })

  test('a rating that changes after the first steps stops apply, keeps the lease and can be fixed', async () => {
    const { plan, original } = await planFor(season, { events: 150, chains: 100, seeds: 50, players: 40 })
    const direct = cloneDatabase(season.sqlite)
    const stepped = cloneDatabase(season.sqlite)
    await applyDirect(direct.sqlite, original)
    const first = runnerOn(stepped.sqlite)
    await expect(applyPlan(first.runner, plan, { stopAfterWrittenSteps: 6 })).rejects.toBeInstanceOf(
      RecalculationInterrupted,
    )
    const target = stepped.sqlite
      .query('select player_id, mode, mu from player_ratings where games_played > 0 order by player_id limit 1')
      .get() as { player_id: string; mode: string; mu: number }
    stepped.sqlite
      .query('update player_ratings set mu = mu + 1 where player_id = ? and mode = ?')
      .run(target.player_id, target.mode)
    const second = runnerOn(stepped.sqlite)
    await expect(applyPlan(second.runner, plan)).rejects.toThrow()
    expect(stepped.sqlite.query('select count(*) as n from rating_mutation_leases').get()).toEqual({ n: 1 })
    // Apply stops at the step that rewrites the changed rating, and nothing from that step was saved.
    const failing = plan.steps
      .filter(step => step.kind !== 'start')
      .findIndex(step => step.kind === 'ratings' && JSON.stringify(step.guards).includes(target.player_id))
    expect(failing).toBeGreaterThan(6)
    const saved = (await planStatus(second.runner, plan)).steps.filter(step => step.done).length
    expect(saved).toBe(failing)
    stepped.sqlite
      .query('update player_ratings set mu = mu - 1 where player_id = ? and mode = ?')
      .run(target.player_id, target.mode)
    const outcome = await applyPlan(runnerOn(stepped.sqlite).runner, plan)
    expect(outcome.released).toBe(true)
    expect(same(direct.sqlite, stepped.sqlite)).toEqual([])
  }, 180_000)

  test('verify notices a rating that differs from the plan', async () => {
    const { plan } = await planFor(season, { events: 150, chains: 100, seeds: 50, players: 40 })
    const stepped = cloneDatabase(season.sqlite)
    const { runner } = runnerOn(stepped.sqlite)
    await applyPlan(runner, plan)
    stepped.sqlite.run(
      'update season_rating_states set mu = mu + 0.5 where rowid = (select rowid from season_rating_states where season_games > 0 limit 1)',
    )
    const verified = await verifyPlanState(runner, plan)
    // The rating step, and the check that live ratings equal the season's.
    expect(verified.failures.map(failure => failure.id)).toEqual(['start-totals', expect.stringMatching(/^ratings-/)])
    await expect(prepareSeasonReplay(stepped.db, SYNTHETIC_SEASON_ID, undefined, NOW)).rejects.toThrow(
      'did not reproduce',
    )
    await expect(checkSeasonReplay(stepped.db, SYNTHETIC_SEASON_ID, NOW)).rejects.toThrow('did not reproduce')
  }, 120_000)

  test('verify fails while the recalculation holds its lease or rating writes are not paused at the planned pause', async () => {
    const { plan } = await planFor(season, { events: 150, chains: 100, seeds: 50, players: 40 })
    const stepped = cloneDatabase(season.sqlite)
    await expect(applyPlan(runnerOn(stepped.sqlite).runner, plan, { stopAfterWrittenSteps: 3 })).rejects.toBeInstanceOf(
      RecalculationInterrupted,
    )
    const held = await verifyRecalculation(runnerOn(stepped.sqlite).runner, plan)
    expect(held.maintenanceProblems).toEqual([expect.stringContaining('still holds its lease')])
    await applyPlan(runnerOn(stepped.sqlite).runner, plan)
    const done = await verifyRecalculation(runnerOn(stepped.sqlite).runner, plan)
    expect(done.failures).toEqual([])
    expect(done.maintenanceProblems).toEqual([])
    // Every step saved, but the lease was never released: the step checks alone pass.
    stepped.sqlite
      .query('insert into rating_mutation_leases(id, match_id, generation, created_at) values (?, ?, ?, 1)')
      .run(plan.operationId, plan.operationId, plan.generation)
    expect((await verifyPlanState(runnerOn(stepped.sqlite).runner, plan)).failures).toEqual([])
    expect((await verifyRecalculation(runnerOn(stepped.sqlite).runner, plan)).maintenanceProblems).toEqual([
      'The recalculation still holds its lease, so apply has not finished.',
    ])
    stepped.sqlite.query('delete from rating_mutation_leases where id=?').run(plan.operationId)
    stepped.sqlite.run(
      `insert into rating_mutation_leases(id, match_id, generation, created_at) values ('other', 'other', ${plan.generation}, 1)`,
    )
    expect((await verifyRecalculation(runnerOn(stepped.sqlite).runner, plan)).maintenanceProblems).toEqual([
      'Another rating operation holds a lease.',
    ])
    stepped.sqlite.run("delete from rating_mutation_leases where id='other'")
    stepped.sqlite.run("update rating_maintenance set state='open'")
    expect((await verifyRecalculation(runnerOn(stepped.sqlite).runner, plan)).maintenanceProblems).toEqual([
      'Rating writes are not paused.',
    ])
    stepped.sqlite.run("update rating_maintenance set state='paused', generation=generation+1")
    expect((await verifyRecalculation(runnerOn(stepped.sqlite).runner, plan)).maintenanceProblems).toEqual([
      'Rating writes were paused again after this plan was made.',
    ])
  }, 180_000)

  test('verify notices lost checkpoints, lowered peaks, cleared role flags and changes outside the replayed rows', async () => {
    const { plan, original } = await planFor(season, { events: 150, chains: 100, seeds: 50, players: 40 })
    const applied = cloneDatabase(season.sqlite)
    const savedPeaks = new Map(
      (
        applied.sqlite
          .query('select player_id, minimum from season_peak_division_ranks where season_id=?')
          .all(SYNTHETIC_SEASON_ID) as Array<{ player_id: string; minimum: number }>
      ).map(row => [row.player_id, row.minimum]),
    )
    await applyPlan(runnerOn(applied.sqlite).runner, plan)
    const failing = async (tamper: (sqlite: SqliteDatabase) => void) => {
      const copy = cloneDatabase(applied.sqlite)
      tamper(copy.sqlite)
      return (await verifyPlanState(runnerOn(copy.sqlite).runner, plan)).failures.map(failure =>
        failure.id.replace(/-\d+$/, ''),
      )
    }
    expect(await failing(() => {})).toEqual([])

    // A checkpoint saved under another game.
    expect(
      await failing(sqlite =>
        sqlite.run(
          "update season_rating_checkpoints set match_id='match-other' where rowid=(select rowid from season_rating_checkpoints where season_id=? order by rowid limit 1)",
          [SYNTHETIC_SEASON_ID],
        ),
      ),
    ).toEqual(['events'])

    // A saved peak higher than the rebuilt one, lowered to the rebuilt one.
    const lowered = original
      .filter(query => query.sql.startsWith('insert into "season_peak_division_ranks"'))
      .map(query => ({ player: query.params[1] as string, rebuilt: query.params[2] as number }))
      .find(peak => (savedPeaks.get(peak.player) ?? -1) > peak.rebuilt)!
    expect(lowered).toBeDefined()
    expect(
      await failing(sqlite =>
        sqlite.run('update season_peak_division_ranks set minimum=? where season_id=? and player_id=?', [
          lowered.rebuilt,
          SYNTHETIC_SEASON_ID,
          lowered.player,
        ]),
      ),
    ).toEqual(['start-totals', 'divisions'])

    // A role change that still has to be delivered.
    const written = new Set(
      original
        .filter(query => query.sql.startsWith('insert into "division_rank_states"'))
        .map(query => query.params[1] as string),
    )
    const pending = applied.sqlite
      .query('select player_id from division_rank_states where pending=1 order by player_id')
      .all() as Array<{ player_id: string }>
    const waiting = pending.find(row => written.has(row.player_id))!
    expect(
      await failing(sqlite =>
        sqlite.run('update division_rank_states set pending=0 where player_id=?', [waiting.player_id]),
      ),
    ).toEqual(['divisions'])

    // A player the recalculation does not touch.
    const idle = (
      applied.sqlite.query('select player_id from division_rank_states').all() as Array<{ player_id: string }>
    )
      .map(row => row.player_id)
      .find(id => !written.has(id))!
    expect(idle).toBeDefined()
    expect(
      await failing(sqlite =>
        sqlite.run("update division_rank_states set desired_role_id='role-other' where player_id=?", [idle]),
      ),
    ).toEqual(['start-totals'])

    // Rows that the replayed steps never mention.
    expect(
      await failing(sqlite =>
        sqlite.run(
          'delete from season_rank_proofs where rowid=(select rowid from season_rank_proofs where season_id=? limit 1)',
          [SYNTHETIC_SEASON_ID],
        ),
      ),
    ).toEqual(['start-totals'])
    expect(
      await failing(sqlite =>
        sqlite.run(
          'insert into player_rating_events(match_id, player_id, mode, game_mode, rating_before_mu, rating_before_sigma, rating_after_mu, rating_after_sigma, games_delta, wins_delta, match_created_at, season_id) select e.match_id, (select id from players where id not in (select player_id from player_rating_events where match_id=e.match_id) order by id limit 1), e.mode, e.game_mode, e.rating_before_mu, e.rating_before_sigma, e.rating_after_mu, e.rating_after_sigma, e.games_delta, e.wins_delta, e.match_created_at, e.season_id from player_rating_events e where e.season_id=? limit 1',
          [SYNTHETIC_SEASON_ID],
        ),
      ),
    ).toEqual(['start-totals'])
    expect(
      await failing(sqlite =>
        sqlite.run(
          'delete from player_ratings where rowid=(select l.rowid from player_ratings l join season_rating_states s on s.player_id=l.player_id and s.mode=l.mode where s.season_id=? limit 1)',
          [SYNTHETIC_SEASON_ID],
        ),
      ),
    ).toEqual(['start-totals', 'ratings'])

    // The same checks stop apply before its first write when the saved data changed after the plan was made.
    for (const tamper of [
      (sqlite: SqliteDatabase) =>
        sqlite.run(
          'delete from season_rank_proofs where rowid=(select rowid from season_rank_proofs where season_id=? limit 1)',
          [SYNTHETIC_SEASON_ID],
        ),
      (sqlite: SqliteDatabase) =>
        sqlite.run("update division_rank_states set desired_role_id='role-other' where player_id=?", [idle]),
      (sqlite: SqliteDatabase) =>
        sqlite.run('update division_rank_states set pending=1-pending where player_id=?', [waiting.player_id]),
      (sqlite: SqliteDatabase) =>
        sqlite.run('update season_peak_division_ranks set minimum=minimum+100 where season_id=? and player_id=?', [
          SYNTHETIC_SEASON_ID,
          lowered.player,
        ]),
    ]) {
      const copy = cloneDatabase(season.sqlite)
      tamper(copy.sqlite)
      const before = snapshotTables(copy.sqlite)
      await expect(applyPlan(runnerOn(copy.sqlite).runner, plan)).rejects.toThrow('start-totals')
      expect(diffSnapshots(before, snapshotTables(copy.sqlite))).toEqual([])
    }
  }, 300_000)

  test("apply and verify refuse when the season's start or the previous season's games change after the plan was made", async () => {
    const { plan } = await planFor(season, { events: 150, chains: 100, seeds: 50, players: 40 })
    expect(plan.opening.rounds).toBeGreaterThan(0)
    const changeOpening = (sqlite: SqliteDatabase) =>
      sqlite.run(
        "update matches set completed_at=completed_at+1 where id=(select id from matches where season_id=? and status='completed' order by completed_at, id limit 1)",
        [SYNTHETIC_PREVIOUS_SEASON_ID],
      )
    const copy = cloneDatabase(season.sqlite)
    const digest = () => currentOpeningDigest(copy.db as never, plan.seasonId, plan.opening)
    expect(await digest()).toBe(plan.opening.digest)
    changeOpening(copy.sqlite)
    const before = snapshotTables(copy.sqlite)
    await expect(applyPlan(runnerOn(copy.sqlite).runner, plan, { openingDigest: digest })).rejects.toThrow(
      "the previous season's games changed after this plan was made. Nothing was written. Make a new plan.",
    )
    expect(diffSnapshots(before, snapshotTables(copy.sqlite))).toEqual([])

    // The season's start decides which previous-season games count, so moving it is refused the same way.
    const moved = cloneDatabase(season.sqlite)
    const movedDigest = () => currentOpeningDigest(moved.db as never, plan.seasonId, plan.opening)
    moved.sqlite.run('update seasons set starts_at=starts_at+1 where id=?', [SYNTHETIC_SEASON_ID])
    const unmoved = snapshotTables(moved.sqlite)
    await expect(applyPlan(runnerOn(moved.sqlite).runner, plan, { openingDigest: movedDigest })).rejects.toThrow(
      "The season's start or the previous season's games changed",
    )
    expect(diffSnapshots(unmoved, snapshotTables(moved.sqlite))).toEqual([])

    // Once steps are saved, apply no longer suggests a new plan.
    const partial = cloneDatabase(season.sqlite)
    const partialDigest = () => currentOpeningDigest(partial.db as never, plan.seasonId, plan.opening)
    await expect(
      applyPlan(runnerOn(partial.sqlite).runner, plan, { openingDigest: partialDigest, stopAfterWrittenSteps: 2 }),
    ).rejects.toThrow(RecalculationInterrupted)
    changeOpening(partial.sqlite)
    await expect(applyPlan(runnerOn(partial.sqlite).runner, plan, { openingDigest: partialDigest })).rejects.toThrow(
      'Steps of this plan are already saved. Keep rating writes paused and the lease held, and do not make a new plan.',
    )

    const applied = cloneDatabase(season.sqlite)
    const appliedDigest = () => currentOpeningDigest(applied.db as never, plan.seasonId, plan.opening)
    await applyPlan(runnerOn(applied.sqlite).runner, plan, { openingDigest: appliedDigest })
    const verify = () => verifyRecalculation(runnerOn(applied.sqlite).runner, plan, { openingDigest: appliedDigest })
    expect((await verify()).inputProblems).toEqual([])
    const shifted = cloneDatabase(applied.sqlite)
    shifted.sqlite.run('update seasons set starts_at=starts_at+1 where id=?', [SYNTHETIC_SEASON_ID])
    expect(
      (
        await verifyRecalculation(runnerOn(shifted.sqlite).runner, plan, {
          openingDigest: () => currentOpeningDigest(shifted.db as never, plan.seasonId, plan.opening),
        })
      ).inputProblems,
    ).toEqual(["The season's start or the previous season's games changed after this plan was made."])
    changeOpening(applied.sqlite)
    expect((await verify()).inputProblems).toEqual([
      "The season's start or the previous season's games changed after this plan was made.",
    ])
  }, 180_000)

  test('the summary names the numbers the bot owner needs, and no players', async () => {
    const { plan } = await planFor(season)
    const text = renderSummary(plan)
    for (const scope of ['duel', 'duo', 'squad', 'global']) expect(text).toContain(`| ${scope} |`)
    expect(text).toContain('Rows the apply will write')
    expect(text).toContain('Discord roles')
    expect(text).not.toContain('player-0')
    expect(plan.roleChanges[0]!.playersRecalculated).toBeGreaterThan(0)
  })

  test('a plan file keeps its digest, and a changed plan is refused', async () => {
    const { plan } = await planFor(season)
    const directory = await mkdtemp(join(tmpdir(), 'recalculation-plan-'))
    try {
      const path = join(directory, 'plan.json')
      await writePlanFile(path, plan)
      const loaded = await readPlanFile(path)
      expect(loaded.digest).toBe(plan.digest)
      const { digest: _digest, ...content } = loaded
      expect(planDigest(content)).toBe(plan.digest)
      const changed = JSON.parse(await readFile(path, 'utf8')) as RecalculationPlan
      changed.steps.find(step => step.writes.length)!.writes[0]!.params = ['changed']
      await writeFile(path, JSON.stringify(changed))
      await expect(readPlanFile(path)).rejects.toThrow('invalid or has changed')
      const renamed = JSON.parse(await readFile(join(directory, 'plan.json'), 'utf8')) as RecalculationPlan
      renamed.operationId = 'season-recalculation:1:other'
      await writeFile(path, JSON.stringify(renamed))
      await expect(readPlanFile(path)).rejects.toThrow('invalid or has changed')
      // Where the plan was made is part of its digest, so a local plan cannot be passed off as a remote one.
      await writePlanFile(path, { ...plan, storage: 'local' })
      await expect(readPlanFile(path)).rejects.toThrow('invalid or has changed')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('the reviewed trigger list accepts the migrated database and rejects an edited trigger', async () => {
    const triggers = season.sqlite
      .query("select name, tbl_name, sql from sqlite_master where type='trigger'")
      .all() as Array<{ name: string; tbl_name: string; sql: string }>
    assertSeasonRecalculationCompactionTriggers(triggers)
    const edited = triggers.map(trigger =>
      trigger.name === 'public_rating_seeds_immutable_update'
        ? { ...trigger, sql: trigger.sql.replace('Opening rating seeds', 'Opening seeds') }
        : trigger,
    )
    expect(() => assertSeasonRecalculationCompactionTriggers(edited)).toThrow('triggers do not match')
    expect(() =>
      assertSeasonRecalculationCompactionTriggers(
        triggers.filter(trigger => trigger.name !== 'public_rating_seeds_immutable_delete'),
      ),
    ).toThrow('triggers do not match')
  })
})

describe('compaction of the recalculation shapes', () => {
  test('seed guards and updates, event deletes and checkpoints are packed without changing their meaning', async () => {
    const season = await buildSyntheticSeason({ duel: 30, duo: 20, squad: 10, players: 60, seeded: 40, idle: 4 })
    try {
      const { original } = await planFor(season)
      const of = (kind: string) => original.filter(query => classify(query) === kind)
      const seedGuards = of('seedGuard')
      const seedUpdates = of('seedUpdate')
      const deletes = of('eventDelete')
      const checkpoints = of('checkpoint')
      expect(seedGuards.length).toBeGreaterThan(40)
      expect(deletes.length).toBeGreaterThan(1)
      expect(checkpoints.length).toBeGreaterThan(1)
      for (const group of [seedGuards, seedUpdates, deletes, checkpoints]) {
        const packed = compactSeasonCancellationSql(group)
        expect(packed.fitsLimits).toBe(true)
        expect(packed.queries.length).toBe(1)
      }
      // Joined deletes and checkpoints carry exactly the original rows, in order.
      const joinedDeletes = compactSeasonCancellationSql(deletes).queries[0]!
      expect(JSON.parse(joinedDeletes.params[0] as string)).toEqual(
        deletes.flatMap(query => JSON.parse(query.params[0] as string)),
      )
      // An event delete looks events up by key; a full scan per key read billions of rows on a real season.
      for (const query of [deletes[0]!, joinedDeletes]) {
        const plan = season.sqlite.query(`explain query plan ${query.sql}`).all(...(query.params as string[])) as {
          detail: string
        }[]
        expect(plan.map(row => row.detail).join(' | ')).toMatch(/^SEARCH player_rating_events USING .*INDEX/)
      }
      const joinedCheckpoints = compactSeasonCancellationSql(checkpoints).queries[0]!
      expect(JSON.parse(joinedCheckpoints.params[3] as string)).toEqual(
        checkpoints.flatMap(query => JSON.parse(query.params[3] as string)),
      )
      // Checkpoints with different settings are never joined.
      const other = {
        sql: checkpoints[0]!.sql,
        params: [
          ...checkpoints[0]!.params.slice(0, 2),
          1 - (checkpoints[0]!.params[2] as number),
          ...checkpoints[0]!.params.slice(3),
        ],
      }
      expect(compactSeasonCancellationSql([checkpoints[0]!, other]).queries.length).toBe(2)
      // The same seed twice, or a seed value that is not a number, keeps the original statements.
      expect(compactSeasonCancellationSql([seedUpdates[0]!, seedUpdates[0]!]).queries.length).toBe(2)
      const broken = { sql: seedUpdates[1]!.sql, params: ['x', ...seedUpdates[1]!.params.slice(1)] }
      expect(compactSeasonCancellationSql([seedUpdates[0]!, broken]).queries.length).toBe(2)
    } finally {
      season.close()
    }
  }, 120_000)

  test('a statement the tool does not know stops the plan instead of being guessed at', () => {
    expect(() => classify({ sql: 'drop table player_rating_events', params: [] })).toThrow(
      'does not know how to apply safely',
    )
    expect(() => classify({ sql: 'update "players" set "display_name" = ?', params: ['x'] })).toThrow('does not know')
  })

  test('expected rows are compared in several statements when there are many', async () => {
    const season = await buildSyntheticSeason({ duel: 5, duo: 0, squad: 0, players: 12, seeded: 6, idle: 0 })
    try {
      const rows = (
        season.sqlite
          .query('select season_id, player_id, mode, mu from season_rating_states order by player_id, mode')
          .all() as Array<Record<string, unknown>>
      ).map(row => [row.season_id, row.player_id, row.mode, row.mu])
      const checks = rowsCheck('season_rating_states', ['season_id', 'player_id', 'mode', 'mu'], rows)
      expect(checks.length).toBe(1)
      const { runner } = runnerOn(season.sqlite)
      expect(await runner.mismatches('exact', checks)).toBe(0)
      const wrong = rows.map((row, index) => (index === 3 ? [row[0], row[1], row[2], 12345] : row))
      expect(
        await runner.mismatches(
          'wrong',
          rowsCheck('season_rating_states', ['season_id', 'player_id', 'mode', 'mu'], wrong),
        ),
      ).toBe(1)
      const many = Array.from({ length: 20_000 }, (_, index) => [
        `season-${index}`,
        `player-${index}`,
        'duel',
        1.5 + index,
      ])
      expect(rowsCheck('season_rating_states', ['season_id', 'player_id', 'mode', 'mu'], many).length).toBeGreaterThan(
        1,
      )
      expect(splitStatements(Array.from({ length: 2000 }, () => ({ sql: 'select 1' }))).length).toBe(3)
    } finally {
      season.close()
    }
  }, 120_000)

  test('a rating guard over thousands of players is split into guards of a few players', () => {
    const players = Array.from({ length: 3550 }, (_, index) => `player-${String(index).padStart(5, '0')}`)
    const rows = players.flatMap(player =>
      ['duel', 'duo', 'squad', 'global'].map(mode => ({
        playerId: player,
        mode,
        rating: 1000.123456789012,
        decay: null,
        games: 12,
      })),
    )
    const guard = {
      sql: 'select 1 /* rating guard */',
      params: [JSON.stringify(players), rows.length, JSON.stringify(rows)],
    }
    expect(Buffer.byteLength(JSON.stringify(guard.params))).toBeGreaterThan(1_000_000)
    const parts = splitDivisionRatingGuard(guard)
    expect(parts.length).toBe(Math.ceil(3550 / 200))
    expect(parts.every(part => part.sql === guard.sql)).toBe(true)
    expect(parts.flatMap(part => JSON.parse(part.params[0] as string))).toEqual(players)
    expect(parts.flatMap(part => JSON.parse(part.params[2] as string))).toEqual(rows)
    for (const part of parts) {
      expect(part.params[1]).toBe((JSON.parse(part.params[2] as string) as unknown[]).length)
      expect(Buffer.byteLength(JSON.stringify(part.params))).toBeLessThan(100_000)
    }
    expect(
      splitDivisionRatingGuard({
        sql: guard.sql,
        params: [JSON.stringify(players.slice(0, 5)), 20, JSON.stringify(rows.slice(0, 20))],
      }).length,
    ).toBe(1)
    expect(() =>
      splitDivisionRatingGuard({ sql: guard.sql, params: [JSON.stringify(players), 1, JSON.stringify(rows)] }),
    ).toThrow('unexpected rating guard')
    expect(() => splitDivisionRatingGuard({ sql: guard.sql, params: ['x'] })).toThrow('unexpected rating guard')
  })

  test('options are strict', () => {
    expect(recalculationOptions(['--plan', 'a.json', '--execute']).execute).toBe(true)
    expect(() => recalculationOptions(['--plan'])).toThrow('Use preview')
    expect(() => recalculationOptions(['--plan', 'a', '--plan', 'b'])).toThrow('Use preview')
    expect(() => recalculationOptions(['--unknown', 'a'])).toThrow('Use preview')
    expect(recalculationOptions(['--plan', 'a.json']).storage).toEqual({ location: 'remote' })
    expect(recalculationOptions(['--plan', 'a.json', '--local', 'copy']).storage).toEqual({
      location: 'local',
      persistenceDirectory: resolve('copy'),
    })
    expect(() => recalculationOptions(['--plan', 'a.json', '--local'])).toThrow('Use preview')
  })
})

describe('moving the modes of a combined-rank season back to their own RP', () => {
  let season: Season
  beforeAll(async () => {
    season = await buildSyntheticSeason({
      duel: 40,
      duo: 24,
      squad: 12,
      ffa: 6,
      redDeath: 2,
      players: 80,
      seeded: 50,
      idle: 5,
      divisions: true,
      openingRule: true,
    })
    // The earlier switch, which also moved every mode to hybrid-v1.
    pause(season.sqlite)
    const hybrid = await prepareSeasonPolicyChangeStatements(
      season.db as unknown as Database,
      SYNTHETIC_SEASON_ID,
      { ratingPolicy: 'combined', hybridModes: true },
      NOW,
    )
    await applyDirect(season.sqlite, hybrid.queries)
    season.sqlite.run("update rating_maintenance set state='open', generation=generation+1")
  }, 180_000)
  afterAll(() => season.close())

  const overall = (sqlite: SqliteDatabase) =>
    [
      "select * from season_rating_states where mode in ('global', 'red-death') order by player_id, mode",
      "select * from player_rating_events where mode in ('global', 'red-death') order by match_id, player_id, mode",
      "select * from season_rating_checkpoints where mode in ('global', 'red-death') order by player_id, mode, sequence",
      "select * from public_rating_seeds where mode in ('global', 'red-death') order by player_id, mode",
      "select * from player_ratings where mode in ('global', 'red-death') order by player_id, mode",
      'select * from division_rank_states order by guild_id, player_id',
      'select * from season_peak_division_ranks order by player_id',
      'select * from season_peak_ranks order by player_id',
    ].map(query => sqlite.query(query).all())

  test('steps match the replay, keep the overall rating and roles, and verify', async () => {
    const before = overall(season.sqlite)
    const maintenance = pause(season.sqlite)
    const made = await createRecalculationPlan({
      source: planSource(season.db as never, season.sqlite),
      seasonId: SYNTHETIC_SEASON_ID,
      now: NOW,
      target: TARGET,
      maintenance,
      usage: () => ({ requests: 0, rowsRead: 0, rowsWritten: 0 }),
      chunk: { events: 150, chains: 100, seeds: 50, players: 40 },
      keepOriginal: true,
      ratingPolicy: 'independent-modes',
    })
    const { plan } = made
    expect(plan.ratingPolicy).toBe('independent-modes')
    expect(plan.opening).toBeUndefined()
    expect(plan.roleChanges.every(guild => guild.playersRecalculated === 0 && guild.roleChanges === 0)).toBe(true)
    expect(renderSummary(plan)).toContain('The overall rating, Discord roles and Red Death do not change.')
    const recognised = Object.values(plan.counts.statementsByKind).reduce((sum, count) => sum + count, 0)
    expect(recognised).toBe(made.statements!.length)

    const direct = cloneDatabase(season.sqlite)
    const stepped = cloneDatabase(season.sqlite)
    try {
      await applyDirect(direct.sqlite, made.statements!)
      const { runner } = runnerOn(stepped.sqlite)
      const outcome = await applyPlan(runner, plan)
      expect(outcome.released).toBe(true)
      expect(same(direct.sqlite, stepped.sqlite)).toEqual([])
      expect(
        stepped.sqlite.query('select mode, rating_policy from season_rating_configurations order by mode').all(),
      ).toEqual([
        { mode: 'duel', rating_policy: 'rp-v3' },
        { mode: 'duo', rating_policy: 'rp-v3' },
        { mode: 'ffa', rating_policy: 'rp-v3' },
        { mode: 'global', rating_policy: 'shared-v1' },
        { mode: 'red-death', rating_policy: 'rp-v3' },
        { mode: 'squad', rating_policy: 'rp-v3' },
      ])
      // The overall rating, Red Death, divisions and peaks are exactly as they were; only lease bookkeeping may differ.
      const after = overall(stepped.sqlite)
      after.forEach((rows, index) => expect(rows).toEqual(before[index]!))
      expect(await checkSeasonReplay(stepped.db, SYNTHETIC_SEASON_ID, NOW)).toBeGreaterThan(0)
      const verified = await verifyPlanState(runner, plan)
      expect(verified.failures).toEqual([])
      // Once the modes are back on rp-v3, the change cannot be planned again.
      await expect(
        createRecalculationPlan({
          source: planSource(stepped.db as never, stepped.sqlite),
          seasonId: SYNTHETIC_SEASON_ID,
          now: NOW + 1,
          target: TARGET,
          maintenance,
          usage: () => ({ requests: 0, rowsRead: 0, rowsWritten: 0 }),
          ratingPolicy: 'independent-modes',
        }),
      ).rejects.toThrow()
    } finally {
      direct.sqlite.close()
      stepped.sqlite.close()
      season.sqlite.run("update rating_maintenance set state='open', generation=generation+1")
    }
  }, 300_000)

  test('a mode-only switch replays the previous season and preserves every overall and Red Death row', async () => {
    const copy = cloneDatabase(season.sqlite)
    try {
      const maintenance = pause(copy.sqlite)
      const db = copy.db as unknown as Database
      const old = await prepareSeasonPolicyChangeStatements(
        db,
        SYNTHETIC_SEASON_ID,
        { ratingPolicy: 'independent-modes' },
        NOW,
      )
      await applyDirect(copy.sqlite, old.queries)
      const before = overall(copy.sqlite)
      const { plan, statements } = await createRecalculationPlan({
        source: planSource(db, copy.sqlite),
        seasonId: SYNTHETIC_SEASON_ID,
        now: NOW + 1,
        target: TARGET,
        maintenance,
        usage: () => ({ requests: 0, rowsRead: 0, rowsWritten: 0 }),
        chunk: { events: 150, chains: 100, seeds: 50, players: 40 },
        keepOriginal: true,
        ratingPolicy: 'shared-modes',
      })
      expect(plan.ratingPolicy).toBe('shared-modes')
      expect(plan.opening!.rounds).toBeGreaterThan(0)
      expect(plan.roleChanges.every(guild => guild.playersRecalculated === 0 && guild.roleChanges === 0)).toBe(true)
      const direct = cloneDatabase(copy.sqlite)
      try {
        await applyDirect(direct.sqlite, statements!)
        const { runner } = runnerOn(copy.sqlite)
        await expect(applyPlan(runner, plan, { openingDigest: async () => 'different' })).rejects.toThrow()
        expect((await applyPlan(runner, plan, { openingDigest: async () => plan.opening!.digest })).released).toBe(true)
        expect(same(direct.sqlite, copy.sqlite)).toEqual([])
        expect(overall(copy.sqlite)).toEqual(before)
        expect((await verifyPlanState(runner, plan)).failures).toEqual([])
        expect(await checkSeasonReplay(db, SYNTHETIC_SEASON_ID, NOW + 2)).toBeGreaterThan(0)
        await expect(applyPlan(runner, plan, { openingDigest: async () => 'different' })).rejects.toThrow(
          'previous season',
        )
        copy.sqlite.run("update season_rating_checkpoints set summary=summary || ' ' where mode='global'")
        expect((await verifyPlanState(runner, plan)).failures).toContainEqual({
          id: 'protected-ratings',
          mismatches: 1,
        })
        await expect(applyPlan(runner, plan)).rejects.toThrow('changed after preview')
      } finally {
        direct.sqlite.close()
      }
    } finally {
      copy.sqlite.close()
    }
  }, 300_000)

  test('placement rebuilds all five ratings and previews roles while guarding Red Death and mode peaks', async () => {
    const { db, sqlite } = cloneDatabase(season.sqlite)
    try {
      const maintenance = pause(sqlite)
      const independent = await prepareSeasonPolicyChangeStatements(
        db,
        SYNTHETIC_SEASON_ID,
        { ratingPolicy: 'independent-modes' },
        NOW,
      )
      await applyDirect(sqlite, independent.queries)
      sqlite.run(`insert or ignore into season_peak_mode_ranks(season_id,player_id,mode,rating,achieved_at)
        select season_id,player_id,mode,900,1 from season_rating_states where mode in ('duel','red-death')`)
      const { plan, statements, roleDetails } = await createRecalculationPlan({
        source: planSource(db, sqlite),
        seasonId: SYNTHETIC_SEASON_ID,
        now: NOW + 1,
        target: TARGET,
        maintenance,
        usage: () => ({ requests: 0, rowsRead: 0, rowsWritten: 0 }),
        chunk: { events: 150, chains: 100, seeds: 50, players: 40 },
        keepOriginal: true,
        ratingPolicy: 'placement',
      })
      const empty = cloneDatabase(sqlite)
      try {
        empty.sqlite.run('UPDATE matches SET completed_at=? WHERE season_id=?', [NOW + 1, SYNTHETIC_PREVIOUS_SEASON_ID])
        await expect(
          prepareSeasonPolicyChangeStatements(empty.db, SYNTHETIC_SEASON_ID, { ratingPolicy: 'placement' }, NOW + 1),
        ).rejects.toThrow('previous season’s games do not match')
        // Placement converts only Season 8 to Season 9.
        for (const [id, number] of [
          [SYNTHETIC_SEASON_ID, 10],
          [SYNTHETIC_PREVIOUS_SEASON_ID, 9],
        ] as const) {
          const renumbered = cloneDatabase(sqlite)
          try {
            renumbered.sqlite.run('UPDATE seasons SET season_number=? WHERE id=?', [number, id])
            await expect(
              prepareSeasonPolicyChangeStatements(
                renumbered.db,
                SYNTHETIC_SEASON_ID,
                { ratingPolicy: 'placement' },
                NOW,
              ),
            ).rejects.toThrow('Placement can only open Season 9 from Season 8.')
          } finally {
            renumbered.sqlite.close()
          }
        }
      } finally {
        empty.sqlite.close()
      }
      expect(plan.ratingPolicy).toBe('placement')
      expect(plan.opening!.rounds).toBeGreaterThan(0)
      expect(plan.protectedDigest).toBeTruthy()
      expect(roleDetails.length).toBeGreaterThan(0)
      expect(plan.roleChanges[0]!.playersRecalculated).toBe(roleDetails.length)
      expect(plan.roleChanges[0]!.roleChanges).toBe(
        roleDetails.filter(row => row.currentRoleId !== row.newRoleId).length,
      )
      expect(renderSummary(plan)).toContain('Discord roles follow the new overall rating.')
      const { runner } = runnerOn(sqlite)
      const openingDigest = () => currentOpeningDigest(db, plan.seasonId, plan.opening)
      await expect(applyPlan(runner, plan)).rejects.toThrow('needs a check')
      await expect(applyPlan(runner, plan, { openingDigest: async () => 'different' })).rejects.toThrow(
        'Nothing was written',
      )
      sqlite.run("update season_peak_mode_ranks set rating=rating+1 where mode='duel'")
      await expect(applyPlan(runner, plan, { openingDigest })).rejects.toThrow('changed after preview')
      sqlite.run("update season_peak_mode_ranks set rating=rating-1 where mode='duel'")
      const direct = cloneDatabase(sqlite)
      try {
        await applyDirect(direct.sqlite, statements!)
        await expect(applyPlan(runner, plan, { openingDigest, stopAfterWrittenSteps: 2 })).rejects.toThrow(
          RecalculationInterrupted,
        )
        await expect(applyPlan(runner, plan, { openingDigest: async () => 'different' })).rejects.toThrow('lease held')
        let checks = 0
        await expect(
          applyPlan(runner, plan, { openingDigest: async () => (++checks === 1 ? openingDigest() : 'changed') }),
        ).rejects.toThrow('lease held')
        expect((await applyPlan(runner, plan, { openingDigest })).released).toBe(true)
        expect(same(direct.sqlite, sqlite)).toEqual([])
      } finally {
        direct.sqlite.close()
      }
      expect(sqlite.query('select mode,rating_policy from season_rating_configurations order by mode').all()).toEqual(
        ['duel', 'duo', 'ffa', 'global', 'red-death', 'squad'].map(mode => ({
          mode,
          rating_policy: mode === 'red-death' ? 'rp-v3' : 'placement-v1',
        })),
      )
      const verified = await verifyRecalculation(runner, plan, { openingDigest })
      expect(verified.failures).toEqual([])
      expect(verified.inputProblems).toEqual([])
      expect(verified.maintenanceProblems).toEqual([])
      expect(await checkSeasonReplay(db, SYNTHETIC_SEASON_ID, NOW + 2)).toBeGreaterThan(0)
      sqlite.run("update season_rating_checkpoints set summary=summary || ' ' where mode='red-death'")
      expect((await verifyPlanState(runner, plan)).failures).toContainEqual({ id: 'protected-ratings', mismatches: 1 })
    } finally {
      sqlite.close()
    }
  }, 300_000)

  test('preview accepts only known changes', () => {
    expect(recalculationOptions(['--change', 'placement']).change).toBe('placement')
    expect(recalculationOptions(['--change', 'shared-modes']).change).toBe('shared-modes')
    expect(recalculationOptions(['--season', 's', '--change', 'independent-modes']).change).toBe('independent-modes')
    expect(recalculationOptions(['--season', 's']).change).toBe('combined')
    expect(() => recalculationOptions(['--season', 's', '--change', 'hybrid'])).toThrow('Use preview')
  })
})
/**
 * A season big enough to need several guards over the players and many compacted steps, but small enough for a shared machine:
 * about 470 players with a division, 500 games and 5,000 rating events: more than 400 players, so the rating guard needs three or more parts. The same checks run on the full-size season when it is asked for.
 */
async function largeSeasonRun(
  options: Parameters<typeof cachedSyntheticSeason>[0],
  expected: { matches: number; divisions: number; seeds: number; originalStatements: number },
) {
  let clock = performance.now()
  logMemory('start')
  const season = await cachedSyntheticSeason(options)
  logMemory('season ready')
  const report: Record<string, unknown> = { buildOrLoadSeconds: Math.round((performance.now() - clock) / 100) / 10 }
  try {
    expect(season.matches).toBe(expected.matches)
    const modes = season.sqlite
      .query('select game_mode, count(*) as n from matches group by game_mode order by game_mode')
      .all()
    report.games = modes
    report.events = season.events
    const idle = season.sqlite
      .query(
        'select count(distinct player_id) as n from public_rating_seeds where player_id not in (select player_id from match_participants)',
      )
      .get() as { n: number }
    report.seededPlayersWhoNeverPlayed = idle.n
    expect(idle.n).toBeGreaterThanOrEqual(options.idle)
    const divisions = (season.sqlite.query('select count(*) as n from division_rank_states').get() as { n: number }).n
    const seedRows = (season.sqlite.query('select count(*) as n from public_rating_seeds').get() as { n: number }).n
    report.divisionStates = divisions
    report.seedRows = seedRows
    expect(divisions).toBeGreaterThanOrEqual(expected.divisions)
    expect(seedRows).toBeGreaterThanOrEqual(expected.seeds)

    logMemory('before plan')
    clock = performance.now()
    const planned = await planFor(season)
    const plan = planned.plan
    let original = planned.original
    Bun.gc(true)
    logMemory('plan made')
    report.planSeconds = Math.round((performance.now() - clock) / 100) / 10
    report.originalStatements = original.length
    report.steps = plan.steps.length
    report.counts = { ...plan.counts, statementsByKind: undefined }
    report.statementsInPlan = plan.counts.writeStatements + plan.counts.guardStatements + plan.counts.checkStatements
    report.planBodyMegabytes = Math.round(plan.counts.bodyBytes / 100_000) / 10
    report.peaks = plan.peaks
    expect(original.length).toBeGreaterThan(expected.originalStatements)

    // Every statement of the plan is within the database limits, including the rating guard that names every player.
    const largestOriginal = Math.max(
      ...original.map(query => Buffer.byteLength(query.sql) + Buffer.byteLength(JSON.stringify(query.params))),
    )
    report.largestOriginalStatementBytes = largestOriginal
    const sizes = statementSizes(plan)
    report.largestPlanStatement = sizes
    expect(sizes.sqlBytes).toBeLessThanOrEqual(REPLAY_SQL_LIMITS.maxSqlBytes)
    expect(sizes.parameters).toBeLessThanOrEqual(REPLAY_SQL_LIMITS.maxParameters)
    expect(sizes.binding).toBeLessThanOrEqual(REPLAY_SQL_LIMITS.maxBindingBytes)
    // The combined rank reads only the player's overall rating, so no guard over every mode row is needed.
    const ratingGuards = plan.steps
      .flatMap(step => step.startGuards)
      .filter(statement => statement.sql.includes('(select count(*) from player_ratings where player_id in'))
    expect(ratingGuards.length).toBe(0)

    // The replay applied statement by statement, then released before the second database is made.
    logMemory('before direct apply')
    let direct: ReturnType<typeof cloneDatabase> | null = cloneDatabase(season.sqlite)
    clock = performance.now()
    await applyDirect(direct.sqlite, original)
    report.directApplySeconds = Math.round((performance.now() - clock) / 100) / 10
    logMemory('direct applied')
    const expectedState = snapshotTables(direct.sqlite, volatile)
    logMemory('direct snapshot')
    direct.sqlite.close()
    direct = null
    original = []
    Bun.gc(true)

    logMemory('after release')
    const stepped = cloneDatabase(season.sqlite)
    const { runner } = runnerOn(stepped.sqlite)
    clock = performance.now()
    const outcome = await applyPlan(runner, plan)
    logMemory('stepped applied')
    report.stepApplySeconds = Math.round((performance.now() - clock) / 100) / 10
    report.requests = runner.usage.requests
    report.rowsWrittenLocally = runner.usage.rowsWritten
    report.stepsWritten = outcome.writtenSteps.length
    expect(outcome.released).toBe(true)
    expect(diffSnapshots(expectedState, snapshotTables(stepped.sqlite, volatile))).toEqual([])

    clock = performance.now()
    await checkSeasonReplay(stepped.db, SYNTHETIC_SEASON_ID, NOW)
    logMemory('replay control')
    report.replayControlSeconds = Math.round((performance.now() - clock) / 100) / 10
    const verified = await verifyPlanState(runner, plan)
    expect(verified.failures).toEqual([])
    report.verifiedSteps = verified.checked
    // A rerun of the finished plan writes nothing.
    const rerun = runnerOn(stepped.sqlite)
    expect((await applyPlan(rerun.runner, plan)).alreadyApplied).toBe(true)
    expect(rerun.runner.usage.rowsWritten).toBe(0)
    stepped.sqlite.close()
    console.log(`LARGE-RUN ${JSON.stringify(report)}`)
    console.log(`LARGE-SUMMARY\n${renderSummary(plan)}`)
  } finally {
    season.close()
  }
}

describe('recalculation of a larger season', () => {
  test('500 games, 470 players with a division and about 5,000 rating events', async () => {
    await largeSeasonRun(
      { duel: 180, duo: 160, squad: 160, players: 450, seeded: 300, idle: 20, divisions: true },
      { matches: 500, divisions: 450, seeds: 1100, originalStatements: 5000 },
    )
  }, 600_000)

  // Opt-in with CIVUP_FULL_SEASON_TEST=1. An earlier version of this run used about 13 GB, so use a machine with room and watch its memory.
  test.skipIf(!process.env.CIVUP_FULL_SEASON_TEST)(
    '5,000 games, 3,550 players with a division and 50,000 rating events',
    async () => {
      await largeSeasonRun(
        { duel: 2000, duo: 1500, squad: 1500, players: 3450, seeded: 2400, idle: 100, divisions: true },
        { matches: 5000, divisions: 3400, seeds: 9900, originalStatements: 50_000 },
      )
    },
    3_600_000,
  )
})
