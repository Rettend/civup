import type { Env } from '../../../src/env.ts'
import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { registerSocialRoutes } from '../../../src/routes/social.ts'
import { createSqliteD1Database } from '../../helpers/d1.ts'
import { createTestDatabase } from '../../helpers/test-env.ts'
import { trackSqlite } from '../../helpers/tracked-sqlite.ts'
import { CLIENT_ACTIVITY_SCENARIO, clientActivityUsage } from './client-activity.ts'

test('retention is socket time, independent of foreground event counts', () => {
  const base = clientActivityUsage(4, 2)
  const longer = clientActivityUsage(4, 2, { ...CLIENT_ACTIVITY_SCENARIO, selectedRetentionMinutes: 480 })
  expect(base.socketSeconds).toBe(4 * 240 * 60)
  expect(longer.socketSeconds).toBe(base.socketSeconds * 2)
  expect(longer.usage).toEqual(base.usage)
  expect(base.recordReads).toBe(240)
  expect(base.ticks).toBe(480)
  expect(clientActivityUsage(4, 2, { ...CLIENT_ACTIVITY_SCENARIO, foregroundMinutes: 0 }).ticks).toBe(0)
  const native = clientActivityUsage(4, 2, { ...CLIENT_ACTIVITY_SCENARIO, transport: 'native' })
  expect(native.usage.activityWorkerRequests).toBe(0)
  expect(native.usage.botWorkerRequests).toBe(base.usage.botWorkerRequests)
  expect(native.usage.d1RowsRead).toBe(base.usage.d1RowsRead)
  expect(() => clientActivityUsage(1, 2)).toThrow()
  expect(() => clientActivityUsage(1, 1, { ...CLIENT_ACTIVITY_SCENARIO, foregroundMinutes: 241 })).toThrow()
})

test('declared foreground counts match warm-profile empty-inbox HTTP routes over two ticks', async () => {
  const { sqlite } = await createTestDatabase()
  const db = createSqliteD1Database(sqlite)
  const id = '100000000000000001'
  sqlite.run('INSERT INTO players(id,display_name,created_at) VALUES (?,?,0)', [id, 'Player'])
  sqlite.run('INSERT INTO social_profiles(player_id,display_name) VALUES (?,?)', [id, 'Player'])
  const tracker = trackSqlite(sqlite)
  let recordReads = 0
  const app = new Hono<Env>()
  app.use('*', async (c, next) => {
    c.set('accountIdentity', {
      userId: id,
      displayName: 'Player',
      avatarUrl: null,
      guildId: null,
      guildPermissions: null,
    })
    await next()
  })
  registerSocialRoutes(app)
  const env = {
    DB: db,
    SessionDO: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async () => {
          recordReads++
          return Response.json({
            record: {
              id: 'room',
              phase: 'active',
              hostId: id,
              config: {},
              roster: { participants: [{ playerId: id }] },
            },
          })
        },
      }),
    },
  } as unknown as Env['Bindings']
  const originalNow = Date.now
  try {
    for (let tick = 0; tick < 2; tick++) {
      Date.now = () => 1_700_000_000_000 + tick * 60_000
      expect(
        (
          await app.request(
            'https://bot.test/api/social/presence',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ foreground: true, sessionId: 'room' }),
            },
            env,
          )
        ).status,
      ).toBe(200)
      expect((await app.request('https://bot.test/api/social/inbox/counts', {}, env)).status).toBe(200)
    }
    const modeled = clientActivityUsage(1, 1, { ...CLIENT_ACTIVITY_SCENARIO, foregroundMinutes: 2 })
    expect(recordReads).toBe(modeled.recordReads)
    expect(tracker.counts.rowsRead).toBe(modeled.usage.d1RowsRead)
    expect(tracker.counts.rowsWritten).toBe(modeled.usage.d1RowsWritten)
  } finally {
    Date.now = originalNow
    tracker.restore()
    sqlite.close()
  }
})
