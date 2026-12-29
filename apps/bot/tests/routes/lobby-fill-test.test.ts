import type { Env } from '../../src/env.ts'
import { afterEach, expect, test } from 'bun:test'
import { createDb, seasons } from '@civup/db'
import { createDefaultGameSettingsAgreement } from '@civup/game'
import { CIVUP_ACTIVITY_USER_ID_HEADER, CIVUP_INTERNAL_SECRET_HEADER } from '@civup/utils'
import { getSessionRecord } from '../../src/session-runtime/session-do-client.ts'
import { createBotTestApp, createExecutionContextHarness } from '../helpers/app-harness.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestSessionNamespace } from '../helpers/session-runtime.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

test('test players fill a second lobby while the first lobby still has its test players', async () => {
  const { sqlite } = await createTestDatabase()
  const env = {
    DB: createSqliteD1Database(sqlite),
    KV: createTestKv(),
    CIVUP_SECRET: 'secret',
    ENABLE_DEBUG_LOBBY_FILL: '1',
  } as Env['Bindings']
  env.SessionDO = createTestSessionNamespace(env)
  const app = createBotTestApp()
  const context = createExecutionContextHarness()
  globalThis.fetch = (async () => {
    throw new Error('Optional delivery unavailable')
  }) as typeof fetch
  const request = (path: string, userId: string, body: unknown) =>
    app.request(
      path,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [CIVUP_INTERNAL_SECRET_HEADER]: 'secret',
          [CIVUP_ACTIVITY_USER_ID_HEADER]: userId,
        },
        body: JSON.stringify(body),
      },
      env,
      context.executionCtx,
    )
  try {
    const filled: string[][] = []
    for (const host of ['first-host', 'second-host']) {
      const created = await request('/api/sessions', host, { mode: '2v2', requestId: `request-${host}` })
      expect(created.status).toBe(201)
      const lobbyId = ((await created.json()) as any).session.sessionId as string
      const fill = await request('/api/lobby/2v2/fill-test', host, { userId: host, lobbyId })
      expect(fill.status).toBe(200)
      const lobby = (await fill.json()) as { addedCount: number; memberPlayerIds: string[] }
      expect(lobby.addedCount).toBe(3)
      filled.push(lobby.memberPlayerIds.filter(id => id.startsWith('bot:')))
    }
    expect(filled[0]!.some(id => filled[1]!.includes(id))).toBe(false)
  } finally {
    await context.flushBackgroundTasks()
    sqlite.close()
  }
})

test('a Ranked 2v2 lobby filled with test players starts with the Ranked values for four players', async () => {
  const { sqlite } = await createTestDatabase()
  const env = {
    DB: createSqliteD1Database(sqlite),
    KV: createTestKv(),
    CIVUP_SECRET: 'secret',
    ENABLE_DEBUG_LOBBY_FILL: '1',
  } as Env['Bindings']
  env.SessionDO = createTestSessionNamespace(env)
  await createDb(env.DB).insert(seasons).values({
    id: 'test-ranked-season',
    seasonNumber: 1,
    name: 'Season 1',
    startsAt: 0,
    active: true,
    ratingSystem: 'rp',
    isolatedRatingsEnabled: true,
    publicReadsEnabled: true,
  })
  const app = createBotTestApp()
  const context = createExecutionContextHarness()
  globalThis.fetch = (async () => {
    throw new Error('Optional delivery unavailable')
  }) as typeof fetch
  const request = (path: string, body: unknown) =>
    app.request(
      path,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [CIVUP_INTERNAL_SECRET_HEADER]: 'secret',
          [CIVUP_ACTIVITY_USER_ID_HEADER]: 'ranked-host',
        },
        body: JSON.stringify(body),
      },
      env,
      context.executionCtx,
    )
  try {
    const created = await request('/api/sessions', {
      mode: '2v2',
      requestId: 'request-ranked',
      gameSettings: createDefaultGameSettingsAgreement({ playType: 'ranked' }),
    })
    expect(created.status).toBe(201)
    const lobbyId = ((await created.json()) as any).session.sessionId as string
    expect((await request('/api/lobby/2v2/fill-test', { userId: 'ranked-host', lobbyId })).status).toBe(200)
    const started = await request('/api/lobby/2v2/start', { userId: 'ranked-host', lobbyId })
    expect(started.status).toBe(200)
    const record = await getSessionRecord(env.SessionDO, lobbyId)
    expect(record?.phase).toBe('draft')
    expect(record?.config.gameSettings).toMatchObject({
      playType: 'ranked',
      values: { mapSize: 'tiny', cityStateCount: 6, scoreVictory: true, scienceVictory: true, dominationVictory: true },
    })
  } finally {
    await context.flushBackgroundTasks()
    sqlite.close()
  }
})
