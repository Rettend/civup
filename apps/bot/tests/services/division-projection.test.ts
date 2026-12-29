import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createDb, divisionRankPolicies, divisionRankStates, players, seasons } from '@civup/db'
import { OVERALL_RANK_POLICY_VERSION, resolveOverallRank } from '@civup/rating'
import {
  divisionAssignment,
  divisionPlayerProjectionKey,
  publishPendingDivisionPlayers,
} from '../../src/services/ranked/division-projection.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const now = 1_800_000_000_000
const checkpoint = () => new Promise<void>(resolve => setImmediate(resolve))

async function fixture(playerCount: number) {
  const { sqlite } = await createTestDatabase()
  const d1 = createSqliteD1Database(sqlite)
  const db = createDb(d1)
  const kv = createTestKv()
  const controls = Array.from({ length: playerCount }, (_, index) => ({
    id: `player-${index}`,
    writeStarted: Promise.withResolvers<void>(),
    write: Promise.withResolvers<void>(),
    clearStarted: Promise.withResolvers<void>(),
    clear: Promise.withResolvers<void>(),
    clearFinished: Promise.withResolvers<void>(),
  }))
  const events: string[] = []
  let active = 0
  let maxActive = 0
  let gated = true
  await db.insert(seasons).values({ id: 'season', seasonNumber: 1, name: 'Season', startsAt: 0 })
  await db.insert(divisionRankPolicies).values({
    guildId: 'guild',
    seasonId: 'season',
    version: OVERALL_RANK_POLICY_VERSION,
    phase: 'active',
    configJson: '{}',
    updatedAt: now,
  })
  const rank = resolveOverallRank({
    modes: [{ mode: 'duel', rating: 900, effectiveGames: 20, proof: null }],
  })
  for (const { id } of controls) {
    await db.insert(players).values({ id, displayName: id, createdAt: 0 })
    await db.insert(divisionRankStates).values({
      guildId: 'guild',
      playerId: id,
      resultJson: JSON.stringify(rank),
      appliedRoleId: null,
      projectionPending: true,
    })
  }
  const put = kv.put.bind(kv)
  kv.put = (async (key: string, value: string) => {
    const control = controls.find(item => key === divisionPlayerProjectionKey('guild', item.id))!
    events.push(`write-start:${control.id}`)
    active++
    maxActive = Math.max(maxActive, active)
    control.writeStarted.resolve()
    try {
      if (gated) await control.write.promise
      await put(key, value)
      events.push(`write-success:${control.id}`)
    } catch (error) {
      active--
      throw error
    }
  }) as KVNamespace['put']
  const prepare = d1.prepare.bind(d1)
  d1.prepare = (query: string) => {
    const statement = prepare(query)
    if (!query.startsWith('update "division_rank_states" set "projection_pending"')) return statement
    const bind = statement.bind.bind(statement)
    statement.bind = (...values: unknown[]) => {
      const bound = bind(...values)
      const run = bound.run.bind(bound)
      bound.run = async () => {
        const control = controls.find(item => item.id === values[2])!
        events.push(`clear-start:${control.id}`)
        control.clearStarted.resolve()
        try {
          if (gated) await control.clear.promise
          const result = await run()
          events.push(`clear-success:${control.id}`)
          return result
        } finally {
          active--
          control.clearFinished.resolve()
        }
      }
      return bound
    }
    return statement
  }
  const runs: Promise<unknown>[] = []
  function start(limit = 40) {
    let settled = false
    const promise = publishPendingDivisionPlayers(db, kv, 'guild', limit).then(
      count => {
        settled = true
        return { count, error: null }
      },
      (error: unknown) => {
        settled = true
        return { count: null, error }
      },
    )
    runs.push(promise)
    return {
      promise,
      get settled() {
        return settled
      },
    }
  }
  const states = () => db.select().from(divisionRankStates).orderBy(divisionRankStates.playerId)
  const releaseAll = () => {
    gated = false
    for (const control of controls) {
      control.write.resolve()
      control.clear.resolve()
    }
  }
  return {
    db,
    kv,
    controls,
    events,
    start,
    states,
    releaseAll,
    active: () => active,
    maxActive: () => maxActive,
    async close() {
      releaseAll()
      await Promise.all(runs)
      sqlite.close()
    },
  }
}

test('four player publications run in parallel, keeping their slots through the guarded clear and respecting the limit', async () => {
  const f = await fixture(9)
  try {
    const run = f.start(8)
    await Promise.all(f.controls.slice(0, 4).map(control => control.writeStarted.promise))
    expect(f.active()).toBe(4)
    expect(f.events).toEqual(f.controls.slice(0, 4).map(control => `write-start:${control.id}`))
    expect((await f.states()).every(row => row.projectionPending)).toBe(true)

    const first = f.controls[0]!
    first.write.resolve()
    await first.clearStarted.promise
    expect((await f.states())[0]!.projectionPending).toBe(true)
    expect(await f.kv.get(divisionPlayerProjectionKey('guild', first.id))).not.toBeNull()
    expect(f.events).not.toContain('write-start:player-4')
    first.clear.resolve()
    await f.controls[4]!.writeStarted.promise
    expect((await f.states())[0]!.projectionPending).toBe(false)
    expect(f.active()).toBe(4)

    f.releaseAll()
    expect(await run.promise).toEqual({ count: 8, error: null })
    expect(f.maxActive()).toBe(4)
    expect(f.active()).toBe(0)
    expect(f.events).not.toContain('write-start:player-8')
    const rows = await f.states()
    expect(rows.map(row => row.projectionPending)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      true,
    ])
    for (const row of rows.slice(0, 8)) {
      const written = f.events.indexOf(`write-success:${row.playerId}`)
      const clearing = f.events.indexOf(`clear-start:${row.playerId}`)
      expect(written).toBeGreaterThan(-1)
      expect(clearing).toBeGreaterThan(written)
      expect(await f.kv.get(divisionPlayerProjectionKey('guild', row.playerId), 'json')).toEqual(
        divisionAssignment(row),
      )
    }
  } finally {
    await f.close()
  }
})

test.each(['write', 'clear'] as const)(
  '%s failure awaits other writes and clears, preserves pending work, and retries',
  async stage => {
    const f = await fixture(6)
    try {
      const run = f.start()
      await Promise.all(f.controls.slice(0, 4).map(control => control.writeStarted.promise))
      const failed = f.controls[0]!
      const error = new Error(`${stage} interrupted`)
      if (stage === 'clear') {
        failed.write.resolve()
        await failed.clearStarted.promise
      }
      failed[stage].reject(error)
      // Yield one event-loop turn, not elapsed time, so all rejection reactions run.
      await checkpoint()
      expect(run.settled).toBe(false)
      expect((await f.states())[0]!.projectionPending).toBe(true)
      if (stage === 'write') expect(f.events).not.toContain(`clear-start:${failed.id}`)

      const successful = f.controls[1]!
      successful.write.resolve()
      successful.clear.resolve()
      await successful.clearFinished.promise
      await checkpoint()
      expect(run.settled).toBe(false)
      expect(f.events).not.toContain('write-start:player-4')

      // All remaining KV writes can finish, but an outstanding D1 clear still owns its slot.
      for (const control of f.controls.slice(2, 4)) control.write.resolve()
      await Promise.all(f.controls.slice(2, 4).map(control => control.clearStarted.promise))
      f.controls[3]!.clear.resolve()
      await f.controls[3]!.clearFinished.promise
      await checkpoint()
      expect(run.settled).toBe(false)
      f.controls[2]!.clear.resolve()
      const outcome = await run.promise
      expect(outcome.count).toBeNull()
      if (stage === 'write') expect(outcome.error).toBe(error)
      else expect(outcome.error).toMatchObject({ cause: error })
      expect(f.active()).toBe(0)
      expect((await f.states()).map(row => row.projectionPending)).toEqual([true, false, false, false, true, true])
      expect(await f.kv.get(divisionPlayerProjectionKey('guild', failed.id))).toBe(
        stage === 'write' ? null : JSON.stringify(divisionAssignment((await f.states())[0]!)),
      )

      f.releaseAll()
      const beforeRetry = f.events.length
      expect(await f.start().promise).toEqual({ count: 3, error: null })
      expect(f.events.slice(beforeRetry).filter(event => event.startsWith('write-start:'))).toEqual([
        'write-start:player-0',
        'write-start:player-4',
        'write-start:player-5',
      ])
      expect((await f.states()).every(row => !row.projectionPending)).toBe(true)
      expect(f.active()).toBe(0)
    } finally {
      await f.close()
    }
  },
)

test.each(['resultJson', 'appliedRoleId'] as const)(
  'a concurrent %s change keeps the newer projection pending',
  async field => {
    const f = await fixture(1)
    try {
      const [before] = await f.states()
      const run = f.start()
      const control = f.controls[0]!
      await control.writeStarted.promise
      const change =
        field === 'resultJson'
          ? { resultJson: JSON.stringify({ ...JSON.parse(before!.resultJson!), overallRating: 1000 }) }
          : { appliedRoleId: 'updated-role' }
      await f.db.update(divisionRankStates).set(change).where(eq(divisionRankStates.playerId, control.id))
      control.write.resolve()
      await control.clearStarted.promise
      control.clear.resolve()
      expect(await run.promise).toEqual({ count: 1, error: null })
      const [after] = await f.states()
      expect(after!.projectionPending).toBe(true)
      expect(after![field]).toBe(change[field])
      expect(await f.kv.get(divisionPlayerProjectionKey('guild', control.id), 'json')).toEqual(
        divisionAssignment(before!),
      )

      f.releaseAll()
      expect(await f.start().promise).toEqual({ count: 1, error: null })
      expect((await f.states())[0]!.projectionPending).toBe(false)
      expect(await f.kv.get(divisionPlayerProjectionKey('guild', control.id), 'json')).toEqual(
        divisionAssignment(after!),
      )
    } finally {
      await f.close()
    }
  },
)

test('an empty publication batch returns zero without starting work', async () => {
  const f = await fixture(0)
  try {
    expect(await f.start().promise).toEqual({ count: 0, error: null })
    expect(f.events).toEqual([])
  } finally {
    await f.close()
  }
})
