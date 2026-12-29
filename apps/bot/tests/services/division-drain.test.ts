import type { CurrentRankAssignment } from '../../src/services/ranked/role-sync.ts'
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createDb, divisionRankPolicies, divisionRankStates, matches, playerRatings, players, seasons } from '@civup/db'
import { OVERALL_RANK_POLICY_VERSION, PUBLIC_RATING_BANDS, resolveOverallRank } from '@civup/rating'
import {
  createDivisionDrainBudget,
  DIVISION_DRAIN_MAX_WORK,
  DIVISION_DRAIN_TIME_BUDGET_MS,
  drainDivisionRanks,
} from '../../src/services/ranked/division-drain.ts'
import { divisionPlayerProjectionKey, divisionRankContinuation } from '../../src/services/ranked/division-projection.ts'
import { getDivisionRankPolicy, maintainDivisionRanks } from '../../src/services/ranked/division-rank-runtime.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const now = 1_800_000_000_000
const roleId = '100000000000000001'
const unrankedRoleId = '100000000000000002'

async function fixture() {
  const { sqlite } = await createTestDatabase()
  const d1 = createSqliteD1Database(sqlite)
  const queries: string[] = []
  const prepare = d1.prepare.bind(d1)
  d1.prepare = (statement: string) => {
    queries.push(statement)
    return prepare(statement)
  }
  const db = createDb(d1)
  const kv = createTestKv()
  const writes: { key: string; assignment: CurrentRankAssignment }[] = []
  const put = kv.put.bind(kv)
  kv.put = (async (key: string, value: string) => {
    writes.push({ key, assignment: JSON.parse(value) })
    await put(key, value)
  }) as KVNamespace['put']
  await db.insert(seasons).values({
    id: 'season',
    seasonNumber: 1,
    name: 'Season',
    startsAt: 0,
    active: true,
    ratingSystem: 'rp',
    publicReadsEnabled: true,
  })
  const addPolicy = (guildId = 'guild') =>
    db.insert(divisionRankPolicies).values({
      guildId,
      seasonId: 'season',
      version: OVERALL_RANK_POLICY_VERSION,
      phase: 'active',
      updatedAt: now,
      memberScanComplete: true,
      nextMemberScanAt: now + 86_400_000,
      configJson: JSON.stringify({
        preparation: {
          sourceRoleIds: [],
          unrankedRoleId,
          roleIdsByMinimum: Object.fromEntries(PUBLIC_RATING_BANDS.map(band => [band.minimum, roleId])),
        },
      }),
    })
  await addPolicy()
  const policy = (guildId = 'guild') => getDivisionRankPolicy(db, guildId).then(value => value!)
  async function add(id: string, overrides: Partial<typeof divisionRankStates.$inferInsert> = {}) {
    await db.insert(players).values({ id, displayName: id, createdAt: 0 })
    const result = resolveOverallRank({
      modes: [{ mode: 'duel', rating: 900, effectiveGames: 20, proof: null }],
    })
    await db.insert(divisionRankStates).values({
      guildId: 'guild',
      playerId: id,
      sourceRevision: 0,
      resultJson: JSON.stringify({ ...result, playerId: id }),
      desiredRoleId: roleId,
      appliedRoleId: null,
      pending: true,
      pendingSince: now - 1000,
      nextCheckAt: null,
      ...overrides,
    })
    // Simulate already-aged historical work after the database stamps insertion.
    if (overrides.pendingSince !== undefined) {
      await db
        .update(divisionRankStates)
        .set({ pendingSince: overrides.pendingSince })
        .where(eq(divisionRankStates.playerId, id))
    }
  }
  const fetched: string[] = []
  const originalFetch = globalThis.fetch
  function discord(options: { fail?: string; afterRole?: () => void } = {}) {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const path = String(input)
      const id = path.match(/\/members\/([^/]+)/)?.[1]
      if (!id) throw new Error(`Unexpected Discord request: ${path}`)
      if (path.includes('/roles/')) {
        options.afterRole?.()
        return new Response(null, { status: 204 })
      }
      fetched.push(id)
      if (id === options.fail) return Response.json({ message: 'Missing permissions', code: 50013 }, { status: 403 })
      return Response.json({ roles: [] })
    }) as typeof fetch
  }
  return {
    sqlite,
    d1,
    queries,
    db,
    kv,
    writes,
    policy,
    addPolicy,
    add,
    fetched,
    discord,
    close() {
      globalThis.fetch = originalFetch
      sqlite.close()
    },
  }
}

test('shared budget defaults use one fixed deadline and work allowance', () => {
  const clock = () => now
  expect(createDivisionDrainBudget({ now: clock })).toEqual({
    now: clock,
    deadlineAt: now + DIVISION_DRAIN_TIME_BUDGET_MS,
    remainingWork: DIVISION_DRAIN_MAX_WORK,
  })
  expect(createDivisionDrainBudget({ now: clock, timeBudgetMs: 1000, maxWork: 5 })).toEqual({
    now: clock,
    deadlineAt: now + 1000,
    remainingWork: 5,
  })
})

test('two forty-player guilds cannot each spend the shared invocation work allowance', async () => {
  const f = await fixture()
  try {
    await f.addPolicy('second')
    for (let i = 0; i < 40; i++) {
      await f.add(`first-${i}`)
      await f.add(`second-${i}`, { guildId: 'second' })
    }
    f.discord()
    const budget = createDivisionDrainBudget({ now: () => now })
    expect(await drainDivisionRanks(f.db, f.kv, 'token', await f.policy(), { budget })).toMatchObject({
      attempted: 32,
      published: 32,
      workUsed: 64,
      ready: true,
      nextAlarmAt: now + 60_000,
    })
    expect(budget.remainingWork).toBe(0)
    const secondPolicy = await f.policy('second')
    f.queries.length = 0
    expect(await drainDivisionRanks(f.db, f.kv, 'token', secondPolicy, { budget })).toMatchObject({
      attempted: 0,
      published: 0,
      passes: 0,
      workUsed: 0,
      ready: true,
      nextAlarmAt: now + 60_000,
    })
    expect(f.queries).toHaveLength(1)
    expect(f.fetched).toHaveLength(32)
  } finally {
    f.close()
  }
})

test('local guild shares consume rather than replenish shared work and allow only a bounded pass overshoot', async () => {
  const f = await fixture()
  try {
    await f.addPolicy('second')
    for (let i = 0; i < 40; i++) {
      await f.add(`first-${i}`)
      await f.add(`second-${i}`, { guildId: 'second' })
    }
    f.discord()
    const budget = createDivisionDrainBudget({ now: () => now })
    const first = await drainDivisionRanks(f.db, f.kv, 'token', await f.policy(), { budget, maxWork: 1 })
    expect(first).toMatchObject({ attempted: 16, published: 16, workUsed: 32, passes: 1, ready: true })
    expect(budget.remainingWork).toBe(32)
    const second = await drainDivisionRanks(f.db, f.kv, 'token', await f.policy('second'), { budget, maxWork: 32 })
    expect(second).toMatchObject({ attempted: 16, published: 16, workUsed: 32, passes: 1, ready: true })
    expect(first.workUsed + second.workUsed).toBe(DIVISION_DRAIN_MAX_WORK)
    expect(budget.remainingWork).toBe(0)
  } finally {
    f.close()
  }
})

test('guilds share the original elapsed deadline while a local time limit may shorten one guild share', async () => {
  const f = await fixture()
  let clock = now
  try {
    await f.addPolicy('second')
    for (let i = 0; i < 3; i++) {
      await f.add(`first-${i}`)
      await f.add(`second-${i}`, { guildId: 'second' })
    }
    f.discord({
      afterRole: () => {
        clock += 15_000
      },
    })
    const budget = createDivisionDrainBudget({ now: () => clock })
    expect(
      await drainDivisionRanks(f.db, f.kv, 'token', await f.policy(), { budget, timeBudgetMs: 10_000 }),
    ).toMatchObject({ attempted: 1, published: 1, workUsed: 2, ready: true })
    expect(clock).toBe(now + 15_000)
    expect(budget.deadlineAt).toBe(now + 20_000)
    expect(await drainDivisionRanks(f.db, f.kv, 'token', await f.policy('second'), { budget })).toMatchObject({
      attempted: 1,
      published: 1,
      workUsed: 2,
      ready: true,
      nextAlarmAt: now + 90_000,
    })
    expect(clock).toBe(now + 30_000)
    expect(budget.remainingWork).toBe(60)
    expect(await drainDivisionRanks(f.db, f.kv, 'token', await f.policy('second'), { budget })).toMatchObject({
      attempted: 0,
      passes: 0,
      workUsed: 0,
      ready: true,
      nextAlarmAt: now + 90_000,
    })
    expect(budget.deadlineAt).toBe(now + 20_000)
  } finally {
    f.close()
  }
})

test('one drain delivers more than sixteen players and publishes each latest assignment once', async () => {
  const f = await fixture()
  try {
    for (let i = 0; i < 31; i++) await f.add(`player-${i.toString().padStart(2, '0')}`, { projectionPending: true })
    f.discord()
    const result = await drainDivisionRanks(f.db, f.kv, 'token', await f.policy(), { now: () => now })
    expect(result).toMatchObject({
      calculated: 0,
      attempted: 31,
      applied: 31,
      published: 31,
      passes: 2,
      ready: false,
      nextAlarmAt: null,
    })
    expect(f.fetched).toHaveLength(31)
    expect(f.writes).toHaveLength(31)
    expect(new Set(f.writes.map(write => write.key)).size).toBe(31)
    expect(f.writes.every(write => write.assignment.appliedRoleId === roleId)).toBe(true)
    expect((await f.db.select().from(divisionRankStates)).every(row => !row.pending && !row.projectionPending)).toBe(
      true,
    )
  } finally {
    f.close()
  }
})

test('pass and request-work budgets yield an overflow continuation rather than capping the queue', async () => {
  const f = await fixture()
  try {
    for (let i = 0; i < 40; i++) await f.add(`player-${i.toString().padStart(2, '0')}`)
    f.discord()
    expect(
      await drainDivisionRanks(f.db, f.kv, 'token', await f.policy(), { now: () => now, maxPasses: 1 }),
    ).toMatchObject({ applied: 16, passes: 1, ready: true, nextAlarmAt: now + 60_000 })
    expect(
      await drainDivisionRanks(f.db, f.kv, 'token', await f.policy(), { now: () => now, maxWork: 1 }),
    ).toMatchObject({ applied: 16, passes: 1, ready: true, nextAlarmAt: now + 60_000 })
    expect(await drainDivisionRanks(f.db, f.kv, 'token', await f.policy(), { now: () => now })).toMatchObject({
      applied: 8,
      passes: 1,
      ready: false,
      nextAlarmAt: null,
    })
  } finally {
    f.close()
  }
})

test('reverse age and player order publishes only latest deliveries while retaining failed and deferred updates', async () => {
  const f = await fixture()
  try {
    for (let i = 0; i < 31; i++) {
      await f.add(`player-${i.toString().padStart(2, '0')}`, {
        pendingSince: now - (i + 1) * 1000,
        projectionPending: true,
      })
    }
    await f.add('deferred', { retryAt: now + 300_000, projectionPending: true })
    f.discord({ fail: 'player-30' })
    expect(await drainDivisionRanks(f.db, f.kv, 'token', await f.policy(), { now: () => now })).toMatchObject({
      attempted: 31,
      applied: 30,
      published: 32,
      passes: 2,
      ready: false,
      nextAlarmAt: null,
    })
    expect(f.fetched.slice(0, 3)).toEqual(['player-30', 'player-29', 'player-28'])
    expect(f.writes).toHaveLength(32)
    expect(new Set(f.writes.map(write => write.key)).size).toBe(32)
    for (const write of f.writes) {
      const deferred = write.key.endsWith(':deferred') || write.key.endsWith(':player-30')
      expect(write.assignment.appliedRoleId).toBe(deferred ? null : roleId)
    }
    expect((await f.db.select().from(divisionRankStates)).every(row => !row.projectionPending)).toBe(true)
  } finally {
    f.close()
  }
})

test('a final continuation read is reused when the last pass exhausts its budget', async () => {
  const f = await fixture()
  try {
    await f.add('first')
    await f.add('second')
    f.discord()
    const policy = await f.policy()
    f.queries.length = 0
    expect(
      await drainDivisionRanks(f.db, f.kv, 'token', policy, { now: () => now, limit: 1, maxPasses: 1 }),
    ).toMatchObject({ passes: 1, applied: 1, ready: true, nextAlarmAt: now + 60_000 })
    expect(f.queries.filter(query => query.includes('and projection_pending = 1)'))).toHaveLength(2)
  } finally {
    f.close()
  }
})

test('elapsed budget is checked between player deliveries and the completed player is still published', async () => {
  const f = await fixture()
  let clock = now
  try {
    for (let i = 0; i < 4; i++) await f.add(`player-${i}`)
    f.discord({
      afterRole: () => {
        clock += 20_000
      },
    })
    const result = await drainDivisionRanks(f.db, f.kv, 'token', await f.policy(), { now: () => clock })
    expect(result).toMatchObject({
      attempted: 1,
      applied: 1,
      published: 1,
      passes: 1,
      ready: true,
      nextAlarmAt: clock + 60_000,
    })
    expect(f.writes[0]!.assignment.appliedRoleId).toBe(roleId)
  } finally {
    f.close()
  }
})

test('future-only calculation and retry dates wait for the next hourly run', async () => {
  const f = await fixture()
  try {
    await f.add('calculation', { pending: false, nextCheckAt: now + 120_000 })
    await f.add('retry', { retryAt: now + 300_000 })
    f.discord()
    const policy = await f.policy()
    f.queries.length = 0
    expect(await drainDivisionRanks(f.db, f.kv, 'token', policy, { now: () => now })).toMatchObject({
      calculated: 0,
      attempted: 0,
      published: 0,
      passes: 0,
      ready: false,
      nextAlarmAt: null,
    })
    expect(f.fetched).toEqual([])
    expect(f.queries).toHaveLength(1)
  } finally {
    f.close()
  }
})

test('unfinished member pages retain their existing deadline but completed daily scans do not set alarms', async () => {
  const f = await fixture()
  try {
    await f.db.update(divisionRankPolicies).set({ memberCursor: 'last-member', nextMemberScanAt: now + 45_000 })
    expect(await divisionRankContinuation(f.db, 'guild', now)).toEqual({
      ready: false,
      nextAlarmAt: now + 45_000,
      blocked: null,
    })
    const policy = await f.policy()
    f.queries.length = 0
    expect(await drainDivisionRanks(f.db, f.kv, 'token', policy, { now: () => now })).toMatchObject({
      passes: 0,
      nextAlarmAt: now + 45_000,
    })
    expect(f.queries).toHaveLength(1)
    await f.db.update(divisionRankPolicies).set({ memberCursor: null })
    expect(await divisionRankContinuation(f.db, 'guild', now)).toEqual({
      ready: false,
      nextAlarmAt: null,
      blocked: null,
    })
  } finally {
    f.close()
  }
})

test('older eligible failures are delivered first and do not prevent other players from succeeding', async () => {
  const f = await fixture()
  try {
    await f.add('z-old', { pendingSince: now - 20_000, retryAt: now - 1, projectionPending: true })
    await f.add('a-new', { pendingSince: now - 1000, retryAt: 0 })
    f.discord({ fail: 'z-old' })
    expect(await drainDivisionRanks(f.db, f.kv, 'token', await f.policy(), { now: () => now })).toMatchObject({
      attempted: 2,
      applied: 1,
      published: 2,
      ready: false,
      nextAlarmAt: null,
    })
    expect(f.fetched).toEqual(['z-old', 'a-new'])
    const [old] = await f.db.select().from(divisionRankStates).where(eq(divisionRankStates.playerId, 'z-old'))
    expect(old).toMatchObject({ pending: true, pendingSince: now - 20_000, retryAt: now + 300_000 })
    await f.add('a-newer', { pendingSince: now + 1000 })
    f.discord()
    await drainDivisionRanks(f.db, f.kv, 'token', await f.policy(), { now: () => now + 300_000 })
    expect(f.fetched.slice(2)).toEqual(['z-old', 'a-newer'])
  } finally {
    f.close()
  }
})

test('a new calculation is published once even when Discord delivery fails', async () => {
  const f = await fixture()
  try {
    await f.add('player', { nextCheckAt: 0, desiredRoleId: unrankedRoleId, projectionPending: true })
    await f.db
      .insert(playerRatings)
      .values({ playerId: 'player', mode: 'duel', publicRating: 1200, effectiveGames: 100 })
    f.discord({ fail: 'player' })
    const result = await drainDivisionRanks(f.db, f.kv, 'token', await f.policy(), { now: () => now })
    expect(result).toMatchObject({ calculated: 1, attempted: 1, applied: 0, published: 1, ready: false })
    const [state] = await f.db.select().from(divisionRankStates)
    expect(state!.desiredRoleId).toBe(roleId)
    const assignment = (await f.kv.get(divisionPlayerProjectionKey('guild', 'player'), 'json')) as CurrentRankAssignment
    expect(assignment.divisionMinimum).toBe(JSON.parse(state!.resultJson!).band.minimum)
    expect(assignment.divisionMinimum).toBeGreaterThan(900)
    expect(assignment.appliedRoleId).toBeNull()
    expect(f.writes).toHaveLength(1)
  } finally {
    f.close()
  }
})

test('paused maintenance and rating writers return blocked without rapid continuation', async () => {
  const f = await fixture()
  try {
    await f.add('player')
    f.sqlite.exec("update rating_maintenance set state = 'paused'")
    expect(await drainDivisionRanks(f.db, f.kv, 'token', await f.policy(), { now: () => now })).toMatchObject({
      blocked: 'maintenance-or-season',
      attempted: 0,
      nextAlarmAt: null,
    })
    f.sqlite.exec("update rating_maintenance set state = 'open'")
    await f.db
      .insert(matches)
      .values({ id: 'match', seasonId: 'season', gameMode: '1v1', createdAt: now, status: 'completed' })
    f.sqlite.exec(
      "insert into rating_mutation_leases(id, match_id, generation, created_at) values('writer', 'match', 0, 0)",
    )
    expect(await divisionRankContinuation(f.db, 'guild', now)).toEqual({
      ready: false,
      blocked: 'rating-writers',
      nextAlarmAt: null,
    })
  } finally {
    f.close()
  }
})

test('a rating writer gets a recovery pass but leaves cache publication pending', async () => {
  const f = await fixture()
  try {
    await f.add('player', { projectionPending: true })
    await f.db
      .insert(matches)
      .values({ id: 'match', seasonId: 'season', gameMode: '1v1', createdAt: now, status: 'completed' })
    f.sqlite.exec(
      "insert into rating_mutation_leases(id, match_id, generation, created_at) values('writer', 'match', 0, 0)",
    )
    f.discord()
    const budget = createDivisionDrainBudget({ now: () => now, maxWork: 2 })
    expect(await drainDivisionRanks(f.db, f.kv, 'token', await f.policy(), { budget })).toMatchObject({
      calculated: 0,
      attempted: 0,
      published: 0,
      passes: 1,
      workUsed: 1,
      blocked: 'rating-writers',
      nextAlarmAt: null,
    })
    expect(budget.remainingWork).toBe(1)
    expect(f.fetched).toEqual([])
    expect(f.writes).toHaveLength(0)
    expect(f.queries.some(query => query.includes('select distinct l.match_id'))).toBe(true)
    expect((await f.db.select().from(divisionRankStates))[0]!.projectionPending).toBe(true)
  } finally {
    f.close()
  }
})

test('a calculation source change leaves cache publication debt untouched', async () => {
  const f = await fixture()
  try {
    await f.add('player', { nextCheckAt: 0, projectionPending: true })
    await f.db.insert(matches).values({
      id: 'match',
      seasonId: 'season',
      gameMode: '1v1',
      createdAt: now,
      status: 'completed',
    })
    const batch = f.d1.batch.bind(f.d1)
    let inject = true
    f.d1.batch = (async (statements: D1PreparedStatement[]) => {
      if (inject) {
        inject = false
        f.sqlite.exec(
          "insert into rating_mutation_leases(id, match_id, generation, created_at) values('writer', 'match', 0, 0)",
        )
      }
      return batch(statements)
    }) as D1Database['batch']
    f.discord()
    expect(await drainDivisionRanks(f.db, f.kv, 'token', await f.policy(), { now: () => now })).toMatchObject({
      calculated: 0,
      attempted: 0,
      published: 0,
      blocked: 'source-changed',
      nextAlarmAt: null,
    })
    expect(f.writes).toHaveLength(0)
    expect((await f.db.select().from(divisionRankStates))[0]!.projectionPending).toBe(true)
  } finally {
    f.close()
  }
})

test('a stale delivery snapshot still publishes calculation updates after its freshness guard rejects delivery', async () => {
  const f = await fixture()
  try {
    await f.add('player', { projectionPending: true })
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () => {
      await f.db.update(divisionRankStates).set({ nextCheckAt: 0 }).where(eq(divisionRankStates.playerId, 'player'))
      return Response.json({ roles: [] })
    }) as typeof fetch
    try {
      expect(await maintainDivisionRanks(f.db, f.kv, 'token', await f.policy(), now)).toMatchObject({
        attempted: 1,
        applied: 0,
        published: 1,
      })
      expect(f.writes[0]!.assignment.appliedRoleId).toBeNull()
    } finally {
      globalThis.fetch = originalFetch
    }
  } finally {
    f.close()
  }
})
