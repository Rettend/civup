import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createDb, divisionRankPolicies, divisionRankStates, playerRatings, players, seasons } from '@civup/db'
import { OVERALL_RANK_POLICY_VERSION, resolveOverallRank } from '@civup/rating'
import {
  DIVISION_MEMBER_SCAN_INTERVAL_MS,
  DIVISION_MEMBER_SCAN_PAGE_DELAY_MS,
  reconcileDivisionMembers,
} from '../../src/services/ranked/division-member-reconciliation.ts'
import {
  divisionRankContinuation,
  publishPendingDivisionPlayers,
} from '../../src/services/ranked/division-projection.ts'
import {
  calculateDueDivisionRanks,
  divisionRankStatus,
  getDivisionRankPolicy,
  maintainDivisionRanks,
} from '../../src/services/ranked/division-rank-runtime.ts'
import { diffDivisionMemberRoles } from '../../src/services/ranked/division-role-diff.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const now = 1_800_000_000_000
const rankRole = '100000000000000001'
const wrongRole = '100000000000000002'
const unrankedRole = '100000000000000003'
const preparation = {
  version: 1 as const,
  guildId: 'guild',
  sourceRoleIds: [wrongRole],
  unrankedRoleId: unrankedRole,
  roleIdsByMinimum: { 900: rankRole },
  status: 'prepared' as const,
  pendingCreate: null,
}

async function fixture() {
  const { sqlite } = await createTestDatabase()
  const d1 = createSqliteD1Database(sqlite)
  const db = createDb(d1)
  const kv = createTestKv()
  await db.insert(seasons).values({
    id: 'season',
    seasonNumber: 1,
    name: 'Season',
    startsAt: 0,
    active: true,
    ratingSystem: 'rp',
    publicReadsEnabled: true,
  })
  await db.insert(divisionRankPolicies).values({
    guildId: 'guild',
    seasonId: 'season',
    version: OVERALL_RANK_POLICY_VERSION,
    phase: 'active',
    configJson: JSON.stringify({ preparation }),
    memberScanComplete: true,
    updatedAt: now,
  })
  const policy = () => getDivisionRankPolicy(db, 'guild').then(value => value!)
  async function add(
    id: string,
    options: { ranked?: boolean; pending?: boolean; retryAt?: number; nextCheckAt?: number | null } = {},
  ) {
    const ranked = options.ranked ?? true
    await db.insert(players).values({ id, displayName: id, createdAt: 0 })
    const result = resolveOverallRank({
      modes: ranked ? [{ mode: 'duel', rating: 900, effectiveGames: 20, proof: null }] : [],
    })
    await db.insert(divisionRankStates).values({
      guildId: 'guild',
      playerId: id,
      sourceRevision: 0,
      resultJson: JSON.stringify({ ...result, playerId: id }),
      desiredRoleId: ranked ? rankRole : unrankedRole,
      appliedRoleId: ranked ? rankRole : null,
      pending: options.pending ?? false,
      retryAt: options.retryAt ?? 0,
      nextCheckAt: options.nextCheckAt === undefined ? null : options.nextCheckAt,
    })
  }
  return { sqlite, d1, db, kv, policy, add }
}

test('shared diff detects missing, wrong and duplicate managed roles and restores Unranked only for saved states', () => {
  const assignment = { desiredRoleId: rankRole, appliedRoleId: rankRole, ranked: true, pending: false }
  expect(diffDivisionMemberRoles({ preparation, roleIds: ['unrelated'], assignment })).toMatchObject({
    drifted: true,
    addRoleIds: [rankRole],
    removeRoleIds: [],
  })
  expect(diffDivisionMemberRoles({ preparation, roleIds: [wrongRole, unrankedRole], assignment })).toMatchObject({
    drifted: true,
    addRoleIds: [rankRole],
    removeRoleIds: [wrongRole, unrankedRole],
  })
  expect(diffDivisionMemberRoles({ preparation, roleIds: [rankRole, wrongRole], assignment })).toMatchObject({
    drifted: true,
    addRoleIds: [],
    removeRoleIds: [wrongRole],
  })
  expect(diffDivisionMemberRoles({ preparation, roleIds: [rankRole, 'unrelated'], assignment }).drifted).toBe(false)
  // A delivery attempted while the player was away clears the saved role; rejoining with no roles is still drift.
  expect(
    diffDivisionMemberRoles({ preparation, roleIds: [], assignment: { ...assignment, appliedRoleId: null } }),
  ).toMatchObject({ drifted: true, addRoleIds: [rankRole], removeRoleIds: [] })
  const unranked = { desiredRoleId: unrankedRole, appliedRoleId: unrankedRole, ranked: false, pending: false }
  for (const roleIds of [[], [unrankedRole], ['unrelated']])
    expect(diffDivisionMemberRoles({ preparation, roleIds, assignment: null }).inScope).toBe(false)
  // A member who left and rejoined, or lost Unranked by hand, gets it back.
  for (const roleIds of [[], ['unrelated']])
    expect(diffDivisionMemberRoles({ preparation, roleIds, assignment: unranked })).toMatchObject({
      inScope: true,
      drifted: true,
      addRoleIds: [unrankedRole],
      removeRoleIds: [],
    })
  expect(diffDivisionMemberRoles({ preparation, roleIds: [unrankedRole], assignment: unranked }).drifted).toBe(false)
  expect(
    diffDivisionMemberRoles({ preparation, roleIds: [unrankedRole, wrongRole], assignment: unranked }),
  ).toMatchObject({ drifted: true, addRoleIds: [], removeRoleIds: [wrongRole] })
  expect(diffDivisionMemberRoles({ preparation, roleIds: [wrongRole], assignment: null })).toMatchObject({
    inScope: true,
    needsCalculation: true,
    drifted: true,
    addRoleIds: [],
    removeRoleIds: [],
  })
})

test('one bounded daily scan queues actual drift and discovers only unknown rank holders, retaining retries and preparation state', async () => {
  const f = await fixture()
  const originalFetch = globalThis.fetch
  try {
    for (const id of ['missing', 'wrong', 'duplicate', 'correct']) await f.add(id)
    await f.add('retry', { pending: true, retryAt: now + 300_000 })
    await f.add('ordinary', { ranked: false })
    await f.add('ordinary-kept', { ranked: false })
    const page = [
      ['missing', []],
      ['wrong', [wrongRole]],
      ['duplicate', [rankRole, wrongRole]],
      ['correct', [rankRole]],
      ['retry', []],
      ['ordinary', []],
      ['ordinary-kept', [unrankedRole]],
      ['unknown', []],
      ['unknown-unranked', [unrankedRole]],
      ['unknown-rank', [wrongRole]],
    ].map(([id, roles]) => ({ user: { id }, roles }))
    page.push({ user: { id: 'bot', bot: true } as { id: string }, roles: [wrongRole] })
    let requests = 0
    globalThis.fetch = (async () => {
      requests++
      return Response.json(page)
    }) as typeof fetch
    expect(await reconcileDivisionMembers(f.db, 'token', await f.policy(), now)).toEqual({ scanned: 11, queued: 6 })
    const states = new Map((await f.db.select().from(divisionRankStates)).map(row => [row.playerId, row]))
    for (const id of ['missing', 'wrong', 'duplicate', 'retry', 'unknown-rank', 'ordinary'])
      expect(states.get(id)?.pending).toBe(true)
    expect(states.get('retry')?.retryAt).toBe(now + 300_000)
    expect(states.get('ordinary-kept')?.pending).toBe(false)
    expect(states.get('correct')?.pending).toBe(false)
    for (const id of ['unknown', 'unknown-unranked', 'bot']) expect(states.has(id)).toBe(false)
    expect(states.get('unknown-rank')?.nextCheckAt).toBe(0)
    expect(await f.policy()).toMatchObject({
      memberScanComplete: true,
      memberCursor: null,
      nextMemberScanAt: now + DIVISION_MEMBER_SCAN_INTERVAL_MS,
    })
    await reconcileDivisionMembers(f.db, 'token', await f.policy(), now + 1000)
    expect(requests).toBe(1)
    await f.db.update(divisionRankStates).set({ pending: false, nextCheckAt: null })
    expect(await divisionRankContinuation(f.db, 'guild', now)).toEqual({
      ready: false,
      nextAlarmAt: null,
      blocked: null,
    })
  } finally {
    globalThis.fetch = originalFetch
    f.sqlite.close()
  }
})

test('scan paging and failed-page backoff are bounded and stale invocations cannot restart the scan', async () => {
  const f = await fixture()
  const originalFetch = globalThis.fetch
  const originalError = console.error
  try {
    const stale = await f.policy()
    const urls: string[] = []
    globalThis.fetch = (async (url: string | URL | Request) => {
      urls.push(String(url))
      if (urls.length > 1) throw new Error('Fixture transport failure')
      return Response.json(Array.from({ length: 1000 }, (_, index) => ({ user: { id: String(index + 1) }, roles: [] })))
    }) as typeof fetch
    console.error = () => {}
    await reconcileDivisionMembers(f.db, 'token', stale, now)
    expect(await f.policy()).toMatchObject({
      memberCursor: '1000',
      nextMemberScanAt: now + DIVISION_MEMBER_SCAN_PAGE_DELAY_MS,
      memberScanComplete: true,
    })
    await reconcileDivisionMembers(f.db, 'token', stale, now + 1)
    expect(urls).toHaveLength(1)
    expect(await divisionRankContinuation(f.db, 'guild', now)).toEqual({
      ready: false,
      nextAlarmAt: now + DIVISION_MEMBER_SCAN_PAGE_DELAY_MS,
      blocked: null,
    })
    expect(
      await reconcileDivisionMembers(f.db, 'token', await f.policy(), now + DIVISION_MEMBER_SCAN_PAGE_DELAY_MS),
    ).toMatchObject({ failed: true })
    expect(urls[1]).toContain('after=1000')
    expect(await f.policy()).toMatchObject({
      memberCursor: '1000',
      nextMemberScanAt: now + DIVISION_MEMBER_SCAN_PAGE_DELAY_MS + 300_000,
    })
    expect(await divisionRankContinuation(f.db, 'guild', now)).toEqual({
      ready: false,
      nextAlarmAt: now + DIVISION_MEMBER_SCAN_PAGE_DELAY_MS + 300_000,
      blocked: null,
    })
  } finally {
    globalThis.fetch = originalFetch
    console.error = originalError
    f.sqlite.close()
  }
})

test('200 members with unqueued role drift drain across bounded delivery batches without repeated guild scans', async () => {
  const f = await fixture()
  const originalFetch = globalThis.fetch
  try {
    const memberships = new Map<string, string[]>()
    for (let index = 0; index < 200; index++) {
      const id = `player-${String(index).padStart(3, '0')}`
      await f.add(id)
      memberships.set(id, ['unrelated', ...[[], [wrongRole], [rankRole, unrankedRole]][index % 3]!])
    }
    let pages = 0
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url)
      if (path.includes('/members?')) {
        pages++
        return Response.json([...memberships].map(([id, roles]) => ({ user: { id }, roles: [...roles] })))
      }
      const match = path.match(/\/members\/([^/]+)(?:\/roles\/(\d+))?$/)!
      const roles = memberships.get(match[1]!)!
      if (!match[2]) return Response.json({ roles: [...roles] })
      if (init?.method === 'PUT') roles.push(match[2])
      else roles.splice(roles.indexOf(match[2]), 1)
      return new Response(null, { status: 204 })
    }) as typeof fetch
    expect(await maintainDivisionRanks(f.db, f.kv, 'token', await f.policy(), now)).toMatchObject({
      attempted: 16,
      applied: 16,
      scanned: 200,
      queued: 200,
    })
    for (let batch = 1; batch < 13; batch++) {
      const at = now + batch * 60_000
      expect(await divisionRankContinuation(f.db, 'guild', at - 60_000)).toEqual({
        ready: true,
        nextAlarmAt: at,
        blocked: null,
      })
      // Recreate the DB client between passes; progress must come from saved rows.
      const db = createDb(f.d1)
      const expected = Math.min(16, 200 - batch * 16)
      expect(await maintainDivisionRanks(db, f.kv, 'token', await f.policy(), at)).toMatchObject({
        attempted: expected,
        applied: expected,
        scanned: 0,
      })
    }
    expect(await maintainDivisionRanks(f.db, f.kv, 'token', await f.policy(), now + 13 * 60_000)).toMatchObject({
      attempted: 0,
    })
    expect(pages).toBe(1)
    for (const roles of memberships.values()) expect(roles).toEqual(['unrelated', rankRole])
    for (const state of await f.db.select().from(divisionRankStates)) expect(state.pending).toBe(false)
    expect(await divisionRankContinuation(f.db, 'guild', now + 13 * 60_000)).toEqual({
      ready: false,
      nextAlarmAt: null,
      blocked: null,
    })
  } finally {
    globalThis.fetch = originalFetch
    f.sqlite.close()
  }
})

test('calculation keeps previously queued drift and drift queued concurrently, even when applied and desired roles match', async () => {
  const f = await fixture()
  try {
    for (const id of ['already', 'concurrent']) {
      await f.add(id, { pending: id === 'already', nextCheckAt: 0 })
      await f.db.insert(playerRatings).values({ playerId: id, mode: 'duel', publicRating: 900, effectiveGames: 20 })
    }
    const batch = f.d1.batch.bind(f.d1)
    f.d1.batch = (async (statements: D1PreparedStatement[]) => {
      f.sqlite.exec(
        `update division_rank_states set pending = 1, retry_at = ${now + 300_000}, last_error = 'delivery failed' where player_id = 'concurrent'`,
      )
      return batch(statements)
    }) as D1Database['batch']
    expect(await calculateDueDivisionRanks(f.db, await f.policy(), now)).toEqual({ calculated: 2, blocked: null })
    for (const row of await f.db.select().from(divisionRankStates)) {
      expect(row.desiredRoleId).toBe(rankRole)
      expect(row.appliedRoleId).toBe(rankRole)
      expect(row.pending).toBe(true)
      if (row.playerId === 'concurrent')
        expect(row).toMatchObject({ retryAt: now + 300_000, lastError: 'delivery failed' })
    }
  } finally {
    f.sqlite.close()
  }
})

test('scan does not replace newer calculation or retry state committed during its batch', async () => {
  const f = await fixture()
  const originalFetch = globalThis.fetch
  try {
    await f.add('racing')
    globalThis.fetch = (async () => Response.json([{ user: { id: 'racing' }, roles: [] }])) as typeof fetch
    const batch = f.d1.batch.bind(f.d1)
    f.d1.batch = (async (statements: D1PreparedStatement[]) => {
      f.sqlite.exec(`update division_rank_states set desired_role_id = '${wrongRole}', source_revision = 4,
        next_check_at = 0, retry_at = ${now + 300_000}, last_error = 'new failure' where player_id = 'racing'`)
      return batch(statements)
    }) as D1Database['batch']
    await reconcileDivisionMembers(f.db, 'token', await f.policy(), now)
    expect((await f.db.select().from(divisionRankStates))[0]).toMatchObject({
      pending: true,
      desiredRoleId: wrongRole,
      sourceRevision: 4,
      nextCheckAt: 0,
      retryAt: now + 300_000,
      lastError: 'new failure',
    })
  } finally {
    globalThis.fetch = originalFetch
    f.sqlite.close()
  }
})

test('maintenance repairs drift, backs off failed members fairly, and finds a returning ranked member', async () => {
  const f = await fixture()
  const originalFetch = globalThis.fetch
  try {
    for (const id of ['a-failing', 'b-repair', 'c-returning']) await f.add(id, { pending: true })
    const memberships = new Map<string, string[]>([
      ['a-failing', []],
      ['b-repair', [wrongRole]],
    ])
    const lookups: string[] = []
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url)
      if (path.includes('/members?'))
        return Response.json([...memberships].map(([id, roles]) => ({ user: { id }, roles: [...roles] })))
      const match = path.match(/\/members\/([^/]+)(?:\/roles\/(\d+))?$/)!
      const id = match[1]!
      const roles = memberships.get(id)
      if (!match[2]) {
        lookups.push(id)
        if (!roles) return Response.json({ code: 10007, message: 'Unknown Member' }, { status: 404 })
        return Response.json({ roles: [...roles] })
      }
      if (id === 'a-failing') return Response.json({ code: 50013, message: 'Missing Permissions' }, { status: 403 })
      if (init?.method === 'PUT') roles!.push(match[2])
      else roles!.splice(roles!.indexOf(match[2]), 1)
      return new Response(null, { status: 204 })
    }) as typeof fetch
    expect(await maintainDivisionRanks(f.db, f.kv, 'token', await f.policy(), now, 1)).toMatchObject({
      attempted: 1,
      applied: 0,
    })
    expect(await maintainDivisionRanks(f.db, f.kv, 'token', await f.policy(), now + 1, 1)).toMatchObject({
      attempted: 1,
      applied: 1,
    })
    expect(memberships.get('b-repair')).toEqual([rankRole])
    await maintainDivisionRanks(f.db, f.kv, 'token', await f.policy(), now + 2, 1)
    expect(
      (await f.db.select().from(divisionRankStates).where(eq(divisionRankStates.playerId, 'c-returning')))[0],
    ).toMatchObject({ pending: false, appliedRoleId: null })
    memberships.set('c-returning', ['unrelated'])
    await maintainDivisionRanks(f.db, f.kv, 'token', await f.policy(), now + DIVISION_MEMBER_SCAN_INTERVAL_MS)
    expect(memberships.get('c-returning')).toEqual(['unrelated', rankRole])
    expect(lookups).toContain('c-returning')
  } finally {
    globalThis.fetch = originalFetch
    f.sqlite.close()
  }
})

test('publishing a stale applied-role snapshot does not clear newer projection work', async () => {
  const f = await fixture()
  try {
    await f.add('player')
    await f.db.update(divisionRankStates).set({ projectionPending: true })
    const put = f.kv.put.bind(f.kv)
    f.kv.put = (async (...args: Parameters<KVNamespace['put']>) => {
      await f.db.update(divisionRankStates).set({ appliedRoleId: wrongRole, projectionPending: true })
      return put(...args)
    }) as KVNamespace['put']
    await publishPendingDivisionPlayers(f.db, f.kv, 'guild')
    expect((await f.db.select().from(divisionRankStates))[0]?.projectionPending).toBe(true)
  } finally {
    f.sqlite.close()
  }
})

test('delivery excludes unfinished queued rows from its budget and rechecks source revisions after Discord reads', async () => {
  const f = await fixture()
  const originalFetch = globalThis.fetch
  try {
    await f.add('a-unready', { pending: true, nextCheckAt: 0, retryAt: now + 300_000 })
    await f.add('b-stale', { pending: true })
    await f.db.update(divisionRankPolicies).set({ nextMemberScanAt: now + DIVISION_MEMBER_SCAN_INTERVAL_MS })
    const requests: string[] = []
    globalThis.fetch = (async (url: string | URL | Request) => {
      requests.push(String(url))
      if (!String(url).endsWith('/members/b-stale')) throw new Error('Unfinished rows must not consume delivery work')
      f.sqlite.exec("insert into division_rank_sources(player_id, revision) values('b-stale', 1)")
      f.sqlite.exec("update division_rank_states set next_check_at = 0 where player_id = 'b-stale'")
      return Response.json({ roles: [] })
    }) as typeof fetch
    expect(await maintainDivisionRanks(f.db, f.kv, 'token', await f.policy(), now, 1)).toMatchObject({
      attempted: 1,
      applied: 0,
    })
    expect(requests).toHaveLength(1)
    const stale = (await f.db.select().from(divisionRankStates).where(eq(divisionRankStates.playerId, 'b-stale')))[0]!
    expect(stale).toMatchObject({ pending: true, nextCheckAt: 0, sourceRevision: 0 })
    // Future retries wait for the next hourly tick, not a per-player alarm.
    await f.db
      .update(divisionRankStates)
      .set({ retryAt: now + 300_000 })
      .where(eq(divisionRankStates.playerId, 'b-stale'))
    expect(await divisionRankContinuation(f.db, 'guild', now)).toEqual({
      ready: false,
      nextAlarmAt: null,
      blocked: null,
    })
  } finally {
    globalThis.fetch = originalFetch
    f.sqlite.close()
  }
})

test('a source invalidation during role delivery cannot acknowledge the old assignment', async () => {
  const f = await fixture()
  const originalFetch = globalThis.fetch
  try {
    await f.add('player', { pending: true })
    await f.db.update(divisionRankPolicies).set({ nextMemberScanAt: now + DIVISION_MEMBER_SCAN_INTERVAL_MS })
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        f.sqlite.exec("insert into division_rank_sources(player_id, revision) values('player', 1)")
        f.sqlite.exec("update division_rank_states set next_check_at = 0 where player_id = 'player'")
        return new Response(null, { status: 204 })
      }
      return Response.json({ roles: [] })
    }) as typeof fetch
    await maintainDivisionRanks(f.db, f.kv, 'token', await f.policy(), now, 1)
    expect((await f.db.select().from(divisionRankStates))[0]).toMatchObject({
      pending: true,
      nextCheckAt: 0,
      sourceRevision: 0,
    })
  } finally {
    globalThis.fetch = originalFetch
    f.sqlite.close()
  }
})

test('status reports writer blockers and their oldest timestamp without changing leases or queue state', async () => {
  const f = await fixture()
  try {
    await f.add('player', { pending: true })
    f.sqlite.exec(`insert into rating_mutation_leases(id, match_id, generation, created_at) values
      ('new-writer', 'new-match', 0, ${now}), ('old-writer', 'old-match', 0, ${now - 600_000})`)
    const changes = f.sqlite.query('select total_changes() as n').get()
    expect(await divisionRankStatus(f.db, 'guild')).toMatchObject({
      pendingRoles: 1,
      ratingWriters: 2,
      oldestRatingWriterAt: now - 600_000,
      blocked: 'rating-writers',
    })
    expect(f.sqlite.query('select total_changes() as n').get()).toEqual(changes)
    f.sqlite.exec("update rating_maintenance set state = 'paused'")
    expect(await divisionRankStatus(f.db, 'guild')).toMatchObject({
      ratingWriters: 2,
      blocked: 'maintenance-or-season',
    })
    f.sqlite.exec("update rating_maintenance set state = 'open'")
    f.sqlite.exec('delete from rating_mutation_leases')
    expect(await divisionRankStatus(f.db, 'guild')).toMatchObject({
      ratingWriters: 0,
      oldestRatingWriterAt: null,
      blocked: null,
    })
  } finally {
    f.sqlite.close()
  }
})

test('a member with a saved Unranked state who rejoined without the role gets Unranked back on delivery', async () => {
  const f = await fixture()
  const originalFetch = globalThis.fetch
  try {
    await f.add('rejoined', { ranked: false })
    await f.db.update(divisionRankStates).set({ appliedRoleId: unrankedRole })
    const roles: string[] = ['unrelated']
    const writes: string[] = []
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url)
      if (path.includes('/members?')) return Response.json([{ user: { id: 'rejoined' }, roles: [...roles] }])
      const match = path.match(/\/members\/([^/]+)(?:\/roles\/(\d+))?$/)!
      if (!match[2]) return Response.json({ roles: [...roles] })
      writes.push(`${init?.method} ${match[2]}`)
      if (init?.method === 'PUT') roles.push(match[2])
      return new Response(null, { status: 204 })
    }) as typeof fetch
    expect(await maintainDivisionRanks(f.db, f.kv, 'token', await f.policy(), now)).toMatchObject({
      scanned: 1,
      queued: 1,
      applied: 1,
    })
    expect(writes).toEqual([`PUT ${unrankedRole}`])
    const [state] = await f.db.select().from(divisionRankStates)
    expect(state).toMatchObject({ pending: false, appliedRoleId: unrankedRole })
  } finally {
    globalThis.fetch = originalFetch
    f.sqlite.close()
  }
})
