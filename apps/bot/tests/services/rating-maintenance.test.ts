import { expect, spyOn, test } from 'bun:test'
import { createDb } from '@civup/db'
import {
  acquireRatingMutation,
  changeRatingMaintenanceState,
  markRatingMutationUncertain,
  releaseRatingMutation,
  runUnbufferedRatingMutation,
  withinRatingMutation,
} from '../../src/services/season/maintenance.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase } from '../helpers/test-env.ts'

test('the reporting pause refuses new writes and waits for admitted writes before reopening', async () => {
  const { db, sqlite } = await createTestDatabase()
  try {
    const writer = await acquireRatingMutation(db, 'already-running')
    expect(writer).not.toBeNull()
    await changeRatingMaintenanceState(db, 0, 'paused')
    expect(await acquireRatingMutation(db, 'new-report')).toBeNull()
    expect(await runUnbufferedRatingMutation(db, 'correction', async () => 'must not execute')).toEqual({
      error: 'Ratings are being updated. Try again later today.',
    })
    expect(
      await withinRatingMutation(writer!.id, () =>
        runUnbufferedRatingMutation(db, 'nested-replay', async () => 'finished'),
      ),
    ).toBe('finished')
    await expect(changeRatingMaintenanceState(db, 1, 'open')).rejects.toThrow()
    await releaseRatingMutation(db, writer!.id)
    await changeRatingMaintenanceState(db, 1, 'open')
    await expect(changeRatingMaintenanceState(db, 1, 'paused')).rejects.toThrow()
    await runUnbufferedRatingMutation(db, 'unconfirmed-report', async () => {
      markRatingMutationUncertain()
      return { error: 'The report service caught an uncertain database response.' }
    })
    await changeRatingMaintenanceState(db, 2, 'paused')
    await expect(changeRatingMaintenanceState(db, 3, 'open')).rejects.toThrow()
  } finally {
    sqlite.close()
  }
})

test.each(['before commit', 'after commit'])(
  'a confirmed task retries only its own cleanup after a failure %s',
  async failure => {
    const { sqlite } = await createTestDatabase()
    const binding = createSqliteD1Database(sqlite)
    const db = createDb(binding)
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    try {
      sqlite.exec("INSERT INTO rating_mutation_leases VALUES('unrelated','other',0,0)")
      const prepare = binding.prepare.bind(binding)
      let deletes = 0
      spyOn(binding, 'prepare').mockImplementation(query => {
        if (query.startsWith('delete from "rating_mutation_leases"') && ++deletes === 1) {
          if (failure === 'before commit') throw new Error('Transient cleanup failure')
          const statement = prepare(query)
          const bind = statement.bind.bind(statement)
          spyOn(statement, 'bind').mockImplementation((...values) => {
            const bound = bind(...values)
            const run = bound.run.bind(bound)
            spyOn(bound, 'run').mockImplementation(async () => {
              await run()
              throw new Error('Cleanup committed but response was lost')
            })
            return bound
          })
          return statement
        }
        return prepare(query)
      })
      let calls = 0
      expect(
        await runUnbufferedRatingMutation(db, 'finished', async () => {
          calls++
          return 'saved'
        }),
      ).toBe('saved')
      expect(calls).toBe(1)
      expect(deletes).toBe(2)
      expect(sqlite.query('SELECT id FROM rating_mutation_leases').all()).toEqual([{ id: 'unrelated' }])
    } finally {
      errors.mockRestore()
      sqlite.close()
    }
  },
)

test('task exceptions and nested uncertain writes still retain the admitted lease', async () => {
  const { db, sqlite } = await createTestDatabase()
  const errors = spyOn(console, 'error').mockImplementation(() => {})
  try {
    await expect(
      runUnbufferedRatingMutation(db, 'failed', async () => {
        throw new Error('Task failed')
      }),
    ).rejects.toThrow('Task failed')
    expect(
      await runUnbufferedRatingMutation(db, 'uncertain', async () => {
        await runUnbufferedRatingMutation(db, 'nested', async () => markRatingMutationUncertain())
        return 'returned'
      }),
    ).toBe('returned')
    expect(sqlite.query('SELECT match_id FROM rating_mutation_leases ORDER BY match_id').all()).toEqual([
      { match_id: 'failed' },
      { match_id: 'uncertain' },
    ])
  } finally {
    errors.mockRestore()
    sqlite.close()
  }
})

test('repeated cleanup failures keep the lease for guarded recovery', async () => {
  const { sqlite } = await createTestDatabase()
  const binding = createSqliteD1Database(sqlite)
  const db = createDb(binding)
  const errors = spyOn(console, 'error').mockImplementation(() => {})
  try {
    const prepare = binding.prepare.bind(binding)
    spyOn(binding, 'prepare').mockImplementation(query => {
      if (query.startsWith('delete from "rating_mutation_leases"')) throw new Error('Cleanup unavailable')
      return prepare(query)
    })
    await expect(runUnbufferedRatingMutation(db, 'finished', async () => 'saved')).rejects.toThrow(
      'Cleanup unavailable',
    )
    expect(sqlite.query('SELECT match_id FROM rating_mutation_leases').all()).toEqual([{ match_id: 'finished' }])
  } finally {
    errors.mockRestore()
    sqlite.close()
  }
})
