import type { Env } from '../../src/env.ts'
import type { Connection } from '../../src/session-runtime/socket-server.ts'
import { afterEach, expect, test } from 'bun:test'
import { and, eq, isNull } from 'drizzle-orm'
import {
  matches,
  matchParticipants,
  playerRatingEvents,
  seasons,
  sessionDirectory,
  sessionDirectoryMembers,
} from '@civup/db'
import { allLeaderIds, createDefaultGameSettingsAgreement } from '@civup/game'
import { CIVUP_ACTIVITY_USER_ID_HEADER, CIVUP_INTERNAL_SECRET_HEADER } from '@civup/utils'
import { createLobby } from '../../src/services/lobby/index.ts'
import { getStoredGameModeContext } from '../../src/services/match/draft-data.ts'
import { RANKED_OFF_SEASON_MESSAGE } from '../../src/services/season/index.ts'
import {
  getSessionRecord,
  runSessionDraftLifecycleCommand,
  runSessionOpenLobbyCommand,
  startSessionDraft,
} from '../../src/session-runtime/session-do-client.ts'
import { hashStandaloneIntent } from '../../src/session-runtime/standalone-admission.ts'
import { createBotTestApp, createExecutionContextHarness } from '../helpers/app-harness.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestSessionNamespace } from '../helpers/session-runtime.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

async function setup() {
  const { db, sqlite } = await createTestDatabase()
  const env = {
    DB: createSqliteD1Database(sqlite),
    KV: createTestKv(),
    CIVUP_SECRET: 'secret',
    DISCORD_TOKEN: 'token',
    ALLOWED_DISCORD_GUILD_ID: 'guild-context',
  } as Env['Bindings']
  const namespace = createTestSessionNamespace(env)
  env.SessionDO = namespace
  const app = createBotTestApp()
  const context = createExecutionContextHarness()
  const request = async (path: string, userId = 'host', body?: unknown, headers: HeadersInit = authHeaders(userId)) =>
    app.request(
      path,
      {
        method: body === undefined ? 'GET' : 'POST',
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      env,
      context.executionCtx,
    )
  const create = async (userId: string, requestId = 'request-one') => {
    const response = await request('/api/sessions', userId, { mode: '1v1', requestId })
    expect(response.status).toBe(201)
    return ((await response.json()) as any).session.sessionId as string
  }
  return { db, sqlite, env, namespace, request, create, ...context }
}

test('lobby creation is limited per host and resumes after the minute ends', async () => {
  const h = await setup()
  try {
    await h.create('host')
    const row = () =>
      h.sqlite.query("SELECT count FROM social_limits WHERE player_id='host' AND bucket='lobby-create'").get()
    expect(row()).toEqual({ count: 1 })
    h.sqlite.run("UPDATE social_limits SET count=19 WHERE player_id='host' AND bucket='lobby-create'")
    await h.create('host', 'request-two')
    const blocked = await h.request('/api/sessions', 'host', { mode: '1v1', requestId: 'request-three' })
    expect(blocked.status).toBe(429)
    expect(await blocked.json()).toEqual({ error: 'Wait a moment before doing that again.' })
    await h.create('other')
    h.sqlite.run("UPDATE social_limits SET resets_at=0 WHERE player_id='host' AND bucket='lobby-create'")
    await h.create('host', 'request-three')
    expect(row()).toEqual({ count: 1 })
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('standalone HTTP creation, joining, seats, settings, real draft and host report retain one canonical session', async () => {
  const h = await setup()
  const network: string[] = []
  globalThis.fetch = (async input => {
    network.push(String(input))
    throw new Error('Optional delivery unavailable')
  }) as typeof fetch
  try {
    const id = await h.create('host')
    const initial = await getSessionRecord(h.namespace, id)
    expect(initial).toMatchObject({
      guildId: null,
      channelId: null,
      hostId: 'host',
      projectionState: { channelId: null, messageId: null },
      config: { gameSettings: { playType: 'normal', preset: { id: 'ppl' }, values: { hutFrequencyMultiplier: 1.75 } } },
    })
    expect((await h.request('/api/sessions', 'host', { mode: '1v1', requestId: 'request-one' })).status).toBe(200)
    expect(await h.db.select().from(sessionDirectory)).toHaveLength(1)
    const join = () => h.request(`/api/sessions/${id}/join`, 'guest', {})
    expect((await join()).status).toBe(200)
    expect((await join()).status).toBe(200)
    expect((await getSessionRecord(h.namespace, id))?.roster.participants).toHaveLength(2)
    expect(
      (
        await h.request('/api/lobby/1v1/place', 'guest', {
          userId: 'guest',
          lobbyId: id,
          playerId: 'host',
          targetSlot: 1,
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await h.request('/api/lobby/1v1/place', 'host', {
          userId: 'host',
          lobbyId: id,
          playerId: 'host',
          targetSlot: 1,
        })
      ).status,
    ).toBe(200)
    const gameSettings = {
      schemaVersion: 1,
      policyVersion: 1,
      revision: 2,
      playType: 'normal',
      ruleset: 'standard',
      values: { speed: 'marathon', barbarians: true },
    }
    expect(
      (
        await h.request('/api/lobby/1v1/config', 'guest', {
          userId: 'guest',
          lobbyId: id,
          gameSettings,
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await h.request('/api/lobby/1v1/config', 'host', {
          userId: 'host',
          lobbyId: id,
          hiddenDraft: true,
          gameSettings,
          pickTimerSeconds: 30,
        })
      ).status,
    ).toBe(200)
    const start = await h.request('/api/lobby/1v1/start', 'host', { userId: 'host', lobbyId: id })
    expect(start.status).toBe(200)
    expect(await start.json()).toMatchObject({ matchId: id, sessionAccessToken: null })
    expect((await h.request('/api/lobby/1v1/start', 'host', { userId: 'host', lobbyId: id })).status).toBe(200)
    const waitingLobby = await h.create('waiting-host')
    expect((await h.request(`/api/sessions/${waitingLobby}/join`, 'guest', {})).status).toBe(409)
    expect((await h.request('/api/sessions', 'guest', { mode: '1v1', requestId: 'request-blocked' })).status).toBe(409)
    const room = h.namespace.__getRoom(id)
    const outsiderSocket = connection()
    await room.onConnect(outsiderSocket.socket, {
      request: new Request(`https://test/parties/session/${id}`, { headers: authHeaders('outsider') }),
    })
    await room.onMessage(outsiderSocket.socket, JSON.stringify({ type: 'start' }))
    expect(outsiderSocket.messages.at(-1)?.type).toBe('error')
    expect((await getSessionRecord(h.namespace, id))?.phase).toBe('draft')
    const hostSocket = connection()
    await room.onConnect(hostSocket.socket, {
      request: new Request(`https://test/parties/session/${id}`, { headers: authHeaders('host') }),
    })
    expect(hostSocket.closed).toBe(false)
    await room.onMessage(hostSocket.socket, JSON.stringify({ type: 'start' }))
    // Hidden drafts intentionally finish with manual leader assignments; no forged lifecycle event is used.
    const active = await getSessionRecord(h.namespace, id)
    expect(active?.phase).toBe('active')
    expect(active?.config.gameSettings).toEqual(gameSettings)
    expect((await h.db.select().from(matches).where(eq(matches.id, id)))[0]?.status).toBe('active')
    expect((await h.request(`/api/sessions/${id}/join`, 'outsider', {})).status).toBe(409)
    const reportBody = {
      reporterId: 'host',
      placements: 'host',
      leaderAssignments: { host: allLeaderIds[0], guest: allLeaderIds[1] },
    }
    expect((await h.request(`/api/match/${id}/report`, 'outsider', reportBody)).status).toBe(403)
    const reported = await h.request(`/api/match/${id}/report`, 'host', reportBody)
    expect(reported.status).toBe(200)
    expect(await reported.json()).toMatchObject({ ok: true, match: { status: 'completed' } })
    await h.flushBackgroundTasks()
    expect((await h.request(`/api/match/${id}/report`, 'host', reportBody)).status).toBe(200)
    await h.flushBackgroundTasks()
    expect((await getSessionRecord(h.namespace, id))?.phase).toBe('reported')
    expect(await h.db.select().from(matchParticipants)).toHaveLength(2)
    expect(await h.db.select().from(playerRatingEvents)).toHaveLength(0)
    expect(network).toEqual([])
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('creation transfers an open host with other players, but never removes a player from a draft', async () => {
  const h = await setup()
  try {
    const source = await h.create('host')
    expect((await h.request(`/api/sessions/${source}/join`, 'guest', {})).status).toBe(200)
    const target = await h.create('host', 'request-next')
    expect(await getSessionRecord(h.namespace, source)).toMatchObject({
      hostId: 'guest',
      phase: 'open',
      roster: { slots: [null, 'guest'] },
    })
    expect(await liveAdmissionIds(h, 'host')).toEqual([target])
    expect((await h.request(`/api/sessions/${target}/join`, 'other', {})).status).toBe(200)
    await startSessionDraft(h.namespace, target, { hostId: 'host' })
    expect((await h.request('/api/sessions', 'host', { mode: 'ffa', requestId: 'request-draft' })).status).toBe(409)
    expect((await getSessionRecord(h.namespace, target))?.roster.participants.map(p => p.playerId)).toContain('host')
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('creation retries compare immutable original intent even after settings, mode, and host change', async () => {
  const h = await setup()
  try {
    const gameSettings = {
      schemaVersion: 1,
      policyVersion: 1,
      revision: 1,
      playType: 'normal',
      ruleset: 'standard',
      values: { speed: 'standard', barbarians: true },
    }
    const body = { mode: '1v1', requestId: 'request-intent', gameSettings }
    const created = await h.request('/api/sessions', 'host', body)
    const id = ((await created.json()) as any).session.sessionId
    expect(created.status).toBe(201)
    await runSessionOpenLobbyCommand(h.namespace, id, {
      type: 'set-draft-config',
      draftConfig: { gameSettings: { ...gameSettings, revision: 2, values: { speed: 'marathon' } } } as any,
    })
    expect((await h.request(`/api/sessions/${id}/join`, 'guest', {})).status).toBe(200)
    expect(
      (
        await h.request('/api/lobby/1v1/transfer-host', 'host', {
          userId: 'host',
          lobbyId: id,
          targetPlayerId: 'guest',
        })
      ).status,
    ).toBe(200)
    await runSessionOpenLobbyCommand(h.namespace, id, {
      type: 'change-mode',
      mode: 'ffa',
      slots: ['host', 'guest', null, null, null, null],
      draftConfig: (await getSessionRecord(h.namespace, id))!.config,
      minRole: null,
      maxRole: null,
    })
    expect(await getSessionRecord(h.namespace, id)).toMatchObject({ mode: 'ffa', hostId: 'guest' })
    const retry = await h.request('/api/sessions', 'host', {
      gameSettings: { ...gameSettings, values: { barbarians: true, speed: 'standard' } },
      requestId: body.requestId,
      mode: '1v1',
    })
    expect(retry.status).toBe(200)
    expect(await retry.json()).toMatchObject({ idempotent: true, session: { sessionId: id } })
    expect(
      (
        await h.request('/api/sessions', 'host', {
          ...body,
          gameSettings: { ...gameSettings, values: { speed: 'quick' } },
        })
      ).status,
    ).toBe(409)
    expect((await h.request('/api/sessions', 'host', { ...body, mode: 'ffa' })).status).toBe(409)
    expect(await liveAdmissionIds(h, 'host')).toEqual([id])
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('bounded IDs and authenticated roster ignore neither path tricks nor impersonation fields', async () => {
  const h = await setup()
  try {
    for (const requestId of ['../request', 'x'.repeat(81), 'short', 'request/other'])
      expect((await h.request('/api/sessions', 'host', { mode: '1v1', requestId })).status).toBe(400)
    expect(
      (await h.request('/api/sessions', 'host', { mode: '1v1', requestId: 'request-forged', hostId: 'victim' })).status,
    ).toBe(400)
    const id = await h.create('host')
    expect((await h.request(`/api/sessions/${id}/join`, 'guest', { playerId: 'victim' })).status).toBe(400)
    expect((await h.request(`/api/sessions/${'x'.repeat(129)}`)).status).toBe(404)
    expect((await h.request('/api/sessions/bad%3Fid/join', 'guest', {})).status).toBe(404)
    expect((await getSessionRecord(h.namespace, id))?.roster.participants.map(p => p.playerId)).toEqual(['host'])
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('concurrent creation and joins serialize a player and capacity checks use the canonical target', async () => {
  const h = await setup()
  try {
    const [a, b] = await Promise.all([
      h.request('/api/sessions', 'host', { mode: '1v1', requestId: 'request-race-a' }),
      h.request('/api/sessions', 'host', { mode: '1v1', requestId: 'request-race-b' }),
    ])
    expect(a.status).toBe(201)
    expect(b.status).toBe(201)
    const target = ((await b.json()) as any).session.sessionId
    const joins = await Promise.all(['one', 'two'].map(player => h.request(`/api/sessions/${target}/join`, player, {})))
    expect(joins.map(r => r.status).sort()).toEqual([200, 409])
    expect((await getSessionRecord(h.namespace, target))?.roster.participants).toHaveLength(2)
    expect(await liveAdmissionIds(h, 'host')).toEqual([target])
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('a durable admission resumes after target projection succeeds but canonical storage fails and both owners restart', async () => {
  const h = await setup()
  try {
    const source = await h.create('host')
    const requestId = 'request-restart'
    const target = await hashStandaloneIntent(['standalone-session', 'host', requestId])
    const room = h.namespace.__getRoom(target) as any
    const storage = room.ctx.storage as DurableObjectStorage
    const put = storage.put.bind(storage)
    let fail = true
    storage.put = (async (key: string, value: unknown) => {
      if (key === 'session-record' && fail) {
        fail = false
        throw new Error('Synthetic interrupted canonical write')
      }
      return put(key, value)
    }) as typeof storage.put
    expect((await h.request('/api/sessions', 'host', { mode: '1v1', requestId })).status).toBe(503)
    expect(await liveAdmissionIds(h, 'host')).toEqual([target])
    expect(await storage.get('session-commit-intent')).toBeDefined()
    expect(await storage.get('session-record')).toBeUndefined()
    expect((await h.request('/api/sessions', 'host', { mode: 'ffa', requestId })).status).toBe(409)
    const owner = `admission-${await hashStandaloneIntent('host')}`
    h.namespace.__evictRoom(target)
    h.namespace.__evictRoom(owner)
    await h.namespace.__getRoom(owner).onAlarm()
    expect((await getSessionRecord(h.namespace, target))?.hostId).toBe('host')
    expect((await getSessionRecord(h.namespace, source))?.phase).toBe('cancelled')
    expect((await h.request('/api/sessions', 'host', { mode: '1v1', requestId })).status).toBe(200)
    expect(await liveAdmissionIds(h, 'host')).toEqual([target])
    expect(await storage.get('session-commit-intent')).toBeUndefined()
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('a target rejection restores only the moving player and never overwrites a concurrent admission', async () => {
  const h = await setup()
  try {
    const source = await h.create('moving')
    const target = await h.create('host')
    const concurrent = await h.create('third')
    const room = h.namespace.__getRoom(target)
    const original = room.onRequest.bind(room)
    let intercept = true
    room.onRequest = async request => {
      if (
        intercept &&
        new URL(request.url).pathname === '/commands/standalone-target' &&
        ((await request.clone().json()) as any).type === 'accept'
      ) {
        intercept = false
        await runSessionOpenLobbyCommand(h.namespace, concurrent, {
          type: 'set-roster',
          memberPlayerIds: ['third', 'moving'],
          slots: ['third', 'moving'],
        })
        return Response.json({ error: 'This lobby is full.' }, { status: 409 })
      }
      return original(request)
    }
    expect((await h.request(`/api/sessions/${target}/join`, 'moving', {})).status).toBe(409)
    expect(await liveAdmissionIds(h, 'moving')).toEqual([concurrent])
    expect((await getSessionRecord(h.namespace, source))?.phase).toBe('cancelled')
    expect((await getSessionRecord(h.namespace, concurrent))?.roster.participants.map(p => p.playerId)).toContain(
      'moving',
    )
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('a rejected target restores a solo source and the player can immediately create again', async () => {
  const h = await setup()
  try {
    const source = await h.create('moving')
    const target = await h.create('host')
    const room = h.namespace.__getRoom(target)
    const original = room.onRequest.bind(room)
    let intercept = true
    room.onRequest = async request => {
      if (
        intercept &&
        new URL(request.url).pathname === '/commands/standalone-target' &&
        ((await request.clone().json()) as any).type === 'accept'
      ) {
        intercept = false
        await runSessionOpenLobbyCommand(h.namespace, target, {
          type: 'set-roster',
          memberPlayerIds: ['host', 'racer'],
          slots: ['host', 'racer'],
        })
      }
      return original(request)
    }
    expect((await h.request(`/api/sessions/${target}/join`, 'moving', {})).status).toBe(409)
    expect(await getSessionRecord(h.namespace, source)).toMatchObject({
      phase: 'open',
      hostId: 'moving',
      roster: { slots: ['moving', null] },
    })
    expect(await liveAdmissionIds(h, 'moving')).toEqual([source])
    const replacement = await h.create('moving', 'request-after-rejection')
    expect(await liveAdmissionIds(h, 'moving')).toEqual([replacement])
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('an ambiguous D1 response retains a durable create intent rather than abandoning its claim', async () => {
  const h = await setup()
  try {
    const requestId = 'request-d1-retry'
    const target = await hashStandaloneIntent(['standalone-session', 'host', requestId])
    const batch = h.env.DB.batch.bind(h.env.DB)
    let fail = true
    h.env.DB.batch = (async statements => {
      const result = await batch(statements)
      if (fail) {
        fail = false
        throw new Error('Synthetic lost D1 acknowledgement')
      }
      return result
    }) as D1Database['batch']
    expect((await h.request('/api/sessions', 'host', { mode: '1v1', requestId })).status).toBe(503)
    expect(await liveAdmissionIds(h, 'host')).toEqual([target])
    const owner = `admission-${await hashStandaloneIntent('host')}`
    h.namespace.__evictRoom(owner)
    h.namespace.__evictRoom(target)
    await h.namespace.__getRoom(owner).onAlarm()
    expect((await h.request('/api/sessions', 'host', { mode: '1v1', requestId })).status).toBe(200)
    expect(await liveAdmissionIds(h, 'host')).toEqual([target])
    expect((await getSessionRecord(h.namespace, target))?.roster.participants.map(p => p.playerId)).toEqual(['host'])
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('an accepted join is not rolled back when its acknowledgement is lost and the draft starts', async () => {
  const h = await setup()
  try {
    const source = await h.create('moving')
    const target = await h.create('host')
    const room = h.namespace.__getRoom(target)
    const original = room.onRequest.bind(room)
    let intercept = true
    room.onRequest = async request => {
      if (
        intercept &&
        new URL(request.url).pathname === '/commands/standalone-target' &&
        ((await request.clone().json()) as any).type === 'accept'
      ) {
        intercept = false
        const response = await original(request)
        expect(response.status).toBe(200)
        await startSessionDraft(h.namespace, target, { hostId: 'host' })
        throw new Error('Synthetic lost join acknowledgement after draft start')
      }
      return original(request)
    }
    expect((await h.request(`/api/sessions/${target}/join`, 'moving', {})).status).toBe(503)
    const owner = `admission-${await hashStandaloneIntent('moving')}`
    h.namespace.__evictRoom(owner)
    h.namespace.__evictRoom(target)
    await h.namespace.__getRoom(owner).onAlarm()
    const accepted = await getSessionRecord(h.namespace, target)
    expect(accepted?.phase).toBe('draft')
    expect(accepted?.roster.participants.map(p => p.playerId)).toContain('moving')
    expect(accepted?.admissionAcceptances).toEqual({})
    expect((await getSessionRecord(h.namespace, source))?.phase).toBe('cancelled')
    expect(await liveAdmissionIds(h, 'moving')).toEqual([target])
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('rollback survives a source write interruption and merges only its player into a changed source', async () => {
  const h = await setup()
  try {
    const created = await h.request('/api/sessions', 'owner', { mode: 'ffa', requestId: 'request-source' })
    const source = ((await created.json()) as any).session.sessionId as string
    await h.request(`/api/sessions/${source}/join`, 'moving', {})
    const target = await h.create('host')
    const room = h.namespace.__getRoom(target)
    const original = room.onRequest.bind(room)
    let intercept = true
    room.onRequest = async request => {
      if (
        intercept &&
        new URL(request.url).pathname === '/commands/standalone-target' &&
        ((await request.clone().json()) as any).type === 'accept'
      ) {
        intercept = false
        await runSessionOpenLobbyCommand(h.namespace, source, {
          type: 'set-roster',
          memberPlayerIds: ['owner', 'newcomer'],
          slots: ['owner', 'newcomer', null, null, null, null],
        })
        const storage = (h.namespace.__getRoom(source) as any).ctx.storage as DurableObjectStorage
        const put = storage.put.bind(storage)
        let fail = true
        storage.put = (async (key: string, value: unknown) => {
          if (key === 'session-record' && fail) {
            fail = false
            throw new Error('Synthetic interrupted restoration')
          }
          return put(key, value)
        }) as typeof storage.put
        return Response.json({ error: 'This lobby is full.' }, { status: 409 })
      }
      return original(request)
    }
    expect((await h.request(`/api/sessions/${target}/join`, 'moving', {})).status).toBe(503)
    const owner = `admission-${await hashStandaloneIntent('moving')}`
    h.namespace.__evictRoom(owner)
    h.namespace.__evictRoom(source)
    await h.namespace.__getRoom(owner).onAlarm()
    expect((await getSessionRecord(h.namespace, source))?.roster.participants.map(p => p.playerId)).toEqual([
      'owner',
      'newcomer',
      'moving',
    ])
    expect(await liveAdmissionIds(h, 'moving')).toEqual([source])
    expect((await getSessionRecord(h.namespace, target))?.roster.participants.map(p => p.playerId)).toEqual(['host'])
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('a draft start that wins the source queue prevents transfer without changing either roster', async () => {
  const h = await setup()
  try {
    const source = await h.create('host')
    await h.request(`/api/sessions/${source}/join`, 'guest', {})
    const target = await h.create('other')
    const room = h.namespace.__getRoom(source)
    const original = room.onRequest.bind(room)
    let intercept = true
    room.onRequest = async request => {
      if (
        intercept &&
        new URL(request.url).pathname === '/commands/standalone-target' &&
        ((await request.clone().json()) as any).type === 'leave'
      ) {
        intercept = false
        await startSessionDraft(h.namespace, source, { hostId: 'host' })
      }
      return original(request)
    }
    expect((await h.request(`/api/sessions/${target}/join`, 'guest', {})).status).toBe(409)
    expect((await getSessionRecord(h.namespace, source))?.phase).toBe('draft')
    expect((await getSessionRecord(h.namespace, source))?.roster.participants.map(p => p.playerId)).toContain('guest')
    expect((await getSessionRecord(h.namespace, target))?.roster.participants.map(p => p.playerId)).toEqual(['other'])
    expect(await liveAdmissionIds(h, 'guest')).toEqual([source])
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('swap and active canonical sessions release admission even when the directory still says draft', async () => {
  const h = await setup()
  try {
    const source = await h.create('host')
    await h.request(`/api/sessions/${source}/join`, 'guest', {})
    await startSessionDraft(h.namespace, source, { hostId: 'host' })
    await runSessionDraftLifecycleCommand(h.namespace, source, { type: 'draft-completed', opensSwapWindow: true })
    for (const [player, requestId, phase] of [
      ['host', 'request-after-swap', 'swap'],
      ['guest', 'request-after-active', 'active'],
    ] as const) {
      if (phase === 'active') await runSessionDraftLifecycleCommand(h.namespace, source, { type: 'draft-finalized' })
      await h.db.update(sessionDirectory).set({ phase: 'draft' }).where(eq(sessionDirectory.sessionId, source))
      await h.db
        .update(sessionDirectoryMembers)
        .set({ leftAt: null })
        .where(and(eq(sessionDirectoryMembers.sessionId, source), eq(sessionDirectoryMembers.playerId, player)))
      const id = await h.create(player, requestId)
      expect(await liveAdmissionIds(h, player)).toEqual([id])
      expect((await getSessionRecord(h.namespace, source))?.phase).toBe(phase)
    }
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

async function liveAdmissionIds(h: Awaited<ReturnType<typeof setup>>, playerId: string) {
  return (
    await h.db
      .select()
      .from(sessionDirectoryMembers)
      .where(and(eq(sessionDirectoryMembers.playerId, playerId), isNull(sessionDirectoryMembers.leftAt)))
  ).map(row => row.sessionId)
}

test('standalone discovery is bounded, private lobbies stay listed and joinable, and forged actors are rejected', async () => {
  const h = await setup()
  try {
    const one = await h.create('host')
    const two = await h.create('other')
    const first = await h.request('/api/sessions?limit=1')
    const page = (await first.json()) as any
    expect(page.sessions).toHaveLength(1)
    expect(page.nextCursor).toBeString()
    const next = (await (await h.request(`/api/sessions?limit=1&cursor=${page.nextCursor}`)).json()) as any
    expect(next.sessions).toHaveLength(1)
    expect(next.sessions[0].sessionId).not.toBe(page.sessions[0].sessionId)
    expect(next.nextCursor).toBeNull()
    expect((await h.request('/api/sessions?limit=1000')).status).toBe(400)
    expect((await h.request('/api/sessions?cursor=bad')).status).toBe(400)
    expect(
      (await h.request('/api/sessions', 'host', { mode: '1v1', requestId: 'request-spoof', userId: 'other' })).status,
    ).toBe(403)
    expect((await h.request(`/api/sessions/${one}/join`, 'other', { userId: 'host' })).status).toBe(403)
    expect(
      (
        await h.request(
          '/api/sessions',
          'host',
          { mode: '1v1', requestId: 'request-spoof' },
          { 'Content-Type': 'application/json' },
        )
      ).status,
    ).toBe(401)
    const room = h.namespace.__getRoom(one)
    const unauthenticated = connection()
    await room.onConnect(unauthenticated.socket, {
      request: new Request(`https://test/parties/session/${one}?userId=host`),
    })
    expect(unauthenticated.closed).toBe(true)
    const observer = connection()
    await room.onConnect(observer.socket, {
      request: new Request(`https://test/parties/session/${one}`, { headers: authHeaders('observer') }),
    })
    expect(observer.closed).toBe(false)
    h.namespace.__replaceWebSockets(one, [observer.socket])
    await h.request('/api/lobby/1v1/config', 'host', { userId: 'host', lobbyId: one, closed: true })
    expect(observer.closed).toBe(false)
    expect((await h.request(`/api/sessions/${one}`, 'observer')).status).toBe(200)
    expect((await h.request(`/api/sessions/${one}/join`, 'observer', {})).status).toBe(200)
    expect((await getSessionRecord(h.namespace, one))?.roster.slots).toContain('observer')
    const reconnected = connection()
    await room.onConnect(reconnected.socket, {
      request: new Request(`https://test/parties/session/${one}`, { headers: authHeaders('observer') }),
    })
    expect(reconnected.closed).toBe(false)
    const listed = (await (await h.request('/api/sessions')).json()) as any
    expect(listed.sessions).toContainEqual(expect.objectContaining({ sessionId: one, closed: true }))
    expect(listed.sessions).toContainEqual(expect.objectContaining({ sessionId: two, closed: false }))
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('public matches admit spectators during draft, swaps and after the draft', async () => {
  const h = await setup()
  try {
    const id = await h.create('host')
    await h.request(`/api/sessions/${id}/join`, 'guest', {})
    await startSessionDraft(h.namespace, id, { hostId: 'host' })
    for (const phase of ['draft', 'swap', 'active']) {
      if (phase === 'swap')
        await runSessionDraftLifecycleCommand(h.namespace, id, { type: 'draft-completed', opensSwapWindow: true })
      if (phase === 'active') await runSessionDraftLifecycleCommand(h.namespace, id, { type: 'draft-finalized' })
      expect((await h.request(`/api/public/statistics/matches/${id}`, 'observer')).status).toBe(404)
      const selected = (await (await h.request(`/api/sessions/${id}`, 'observer')).json()) as any
      expect(selected.session.phase).toBe(phase)
      const observer = connection()
      await h.namespace.__getRoom(id).onConnect(observer.socket, {
        request: new Request(`https://test${selected.socketPath}`, { headers: authHeaders('observer') }),
      })
      expect(observer.closed).toBe(false)
      const page = (await (await h.request('/api/sessions?running=1', 'observer')).json()) as any
      expect(page.running[0]).toMatchObject({ sessionId: id, phase, participantCount: 2 })
      expect(page.running[0].gameSettings).toEqual({ playType: 'normal', ruleset: 'standard' })
      expect(Object.keys(page.running[0].players[0]).sort()).toEqual([
        'avatarUrl',
        'displayName',
        'playerId',
        'slotIndex',
      ])
    }
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('one running query skips corrupt rows and can fail without losing open lobbies', async () => {
  const h = await setup()
  try {
    await h.create('host')
    const [row] = await h.db.select().from(sessionDirectory)
    await h.db.insert(sessionDirectory).values([
      { ...row!, phase: 'draft', sessionId: 'broken', rosterJson: '{' },
      { ...row!, phase: 'swap', sessionId: 'bad-config', configJson: '{' },
      { ...row!, phase: 'active', sessionId: 'valid' },
    ])
    const prepare = h.env.DB.prepare.bind(h.env.DB)
    let reads = 0
    h.env.DB.prepare = query => {
      if (query.includes('session_directory') && ++reads === 4) throw new Error('Running query failed')
      return prepare(query)
    }
    const list = async () => (await (await h.request('/api/sessions?running=1')).json()) as any
    const page = await list()
    expect(reads).toBe(2)
    expect(page.running.map((entry: any) => entry.sessionId)).toEqual(['valid'])
    const fallback = await list()
    expect(fallback.running).toBeUndefined()
    expect(fallback.sessions).toEqual(page.sessions)
    expect(fallback.sessions).toHaveLength(1)
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('running discovery is opt-in, public, grouped by phase and filtered alongside open lobbies', async () => {
  const h = await setup()
  try {
    for (const [phase, mode, updatedAt, closed] of [
      ['open', '4v4', Date.now(), false],
      ['open', '1v1', Date.now(), false],
      ['draft', '5v5', 1, false],
      ['swap', '6v6', 2, false],
      ['active', '4v4', 3, false],
      ['active', '1v1', 4, false],
      ['draft', '4v4', 5, true],
    ] as const) {
      const id = await h.create(`host-${phase}-${mode}`)
      await h.db
        .update(sessionDirectory)
        .set({
          phase,
          mode,
          updatedAt,
          configJson: JSON.stringify({
            closed,
            redDeath: phase === 'swap',
            gameSettings: phase === 'draft' ? { ruleset: 'red-death', playType: 'normal', values: {} } : undefined,
          }),
        })
        .where(eq(sessionDirectory.sessionId, id))
    }
    const list = async (query: string) => (await (await h.request(`/api/sessions?${query}`)).json()) as any
    const page = await list('limit=1')
    expect(page.running).toBeUndefined()
    expect((await list(`running=1&cursor=${page.nextCursor}`)).running).toBeUndefined()
    expect((await h.request('/api/sessions?mode=4v4,bad')).status).toBe(400)
    const group = await list('running=1&mode=4v4,5v5,6v6')
    expect(group.sessions.map((entry: any) => entry.mode)).toEqual(['4v4'])
    expect(group.running.map((entry: any) => entry.mode)).toEqual(['4v4', '5v5', '4v4', '6v6'])
    expect(group.running.map((entry: any) => entry.gameSettings)).toEqual([
      { ruleset: 'red-death', playType: 'normal' },
      { ruleset: 'red-death', playType: 'normal' },
      { ruleset: 'standard' },
      { ruleset: 'red-death' },
    ])
    expect((await list('mode=1v1&running=1')).running).toHaveLength(1)
    const [sample] = await h.db.select().from(sessionDirectory).where(eq(sessionDirectory.phase, 'active'))
    await h.db.insert(sessionDirectory).values(
      Array.from({ length: 51 }, (_, index) => ({
        ...sample!,
        sessionId: `completed-${index}`,
        updatedAt: 100 + index,
      })),
    )
    const bounded = await list('running=1')
    expect(bounded.running).toHaveLength(50)
    expect(bounded.running[0].phase).toBe('draft')
    expect(bounded.running[1].phase).toBe('draft')
    expect(bounded.running[2].sessionId).toBe('completed-50')
    expect(bounded.running[49].sessionId).toBe('completed-3')
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('discovery lists each seated player with their public fields only', async () => {
  const h = await setup()
  try {
    const id = await h.create('host')
    const roster = {
      slots: ['host', null],
      participants: [
        {
          playerId: 'host',
          displayName: 'Host One',
          avatarUrl: 'https://example.test/host.png',
          joinedAt: 12_345,
          partyIds: ['friend-one'],
          slotIndex: 0,
        },
      ],
    }
    await h.db
      .update(sessionDirectory)
      .set({ rosterJson: JSON.stringify(roster) })
      .where(eq(sessionDirectory.sessionId, id))
    const listed = (await (await h.request('/api/sessions')).json()) as any
    expect(listed.sessions[0].players).toEqual([
      { playerId: 'host', displayName: 'Host One', avatarUrl: 'https://example.test/host.png', slotIndex: 0 },
    ])
    expect(JSON.stringify(listed)).not.toContain('friend-one')
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('a Discord lobby created without settings starts as a Ranked lobby with the PPL preset', async () => {
  const h = await setup()
  const lobby = await createLobby(h.env.KV, {
    mode: '1v1',
    guildId: 'guild-context',
    hostId: 'guild-host',
    channelId: 'channel',
    messageId: 'message',
    sessionNamespace: h.namespace,
    queueEntries: [{ playerId: 'guild-host', displayName: 'Guild Host', avatarUrl: null, joinedAt: Date.now() }],
  })
  expect(lobby.draftConfig.gameSettings).toMatchObject({
    playType: 'ranked',
    preset: { id: 'ppl' },
    values: { hutFrequencyMultiplier: 1.75, settlerCapture: 'sent-home' },
  })
  expect(
    getStoredGameModeContext('1v1', JSON.stringify({ gameSettings: lobby.draftConfig.gameSettings }))?.ranked,
  ).toBe(true)
  expect((await getSessionRecord(h.namespace, lobby.id))?.config.gameSettings?.preset?.id).toBe('ppl')
})

test('Ranked lobbies can only be created while a season is running, and discovery says whether Ranked is available', async () => {
  const h = await setup()
  try {
    const ranked = { ...createDefaultGameSettingsAgreement(), playType: 'ranked' }
    expect(((await (await h.request('/api/sessions')).json()) as any).rankedAvailable).toBe(false)
    const blocked = await h.request('/api/sessions', 'host', {
      mode: '1v1',
      requestId: 'request-ranked-off',
      gameSettings: ranked,
    })
    expect(blocked.status).toBe(409)
    expect(await blocked.json()).toEqual({ error: RANKED_OFF_SEASON_MESSAGE })
    // Normal lobbies are always allowed.
    expect((await h.request('/api/sessions', 'host', { mode: '1v1', requestId: 'request-normal-off' })).status).toBe(
      201,
    )

    await h.db.insert(seasons).values({
      id: 'running',
      seasonNumber: 1,
      name: 'Season 1',
      startsAt: 0,
      active: true,
      ratingSystem: 'rp',
      isolatedRatingsEnabled: true,
      publicReadsEnabled: true,
    })
    expect(((await (await h.request('/api/sessions')).json()) as any).rankedAvailable).toBe(true)
    const created = await h.request('/api/sessions', 'other', {
      mode: '1v1',
      requestId: 'request-ranked-on',
      gameSettings: ranked,
    })
    expect(created.status).toBe(201)
    expect(((await created.json()) as any).session.gameSettings.playType).toBe('ranked')
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('joining transfers open membership and optional Discord delivery failure does not undo existing guild mutations', async () => {
  const h = await setup()
  let deliveries = 0
  globalThis.fetch = (async () => {
    deliveries++
    throw new Error('Discord is unavailable')
  }) as typeof fetch
  try {
    const source = await h.create('guest')
    const target = await h.create('host')
    expect((await h.request(`/api/sessions/${target}/join`, 'guest', {})).status).toBe(200)
    expect((await getSessionRecord(h.namespace, source))?.phase).toBe('cancelled')
    expect((await getSessionRecord(h.namespace, target))?.roster.participants.map(member => member.playerId)).toContain(
      'guest',
    )
    const guildLobby = await createLobby(h.env.KV, {
      mode: '1v1',
      guildId: 'guild-context',
      hostId: 'guild-host',
      channelId: 'channel',
      messageId: 'message',
      sessionNamespace: h.namespace,
      gameSettings: {
        schemaVersion: 1,
        policyVersion: 1,
        revision: 1,
        playType: 'normal',
        ruleset: 'standard',
        values: {},
      },
      queueEntries: [{ playerId: 'guild-host', displayName: 'Guild Host', avatarUrl: null, joinedAt: Date.now() }],
    })
    expect(
      (
        await h.request('/api/lobby/1v1/config', 'guild-host', {
          userId: 'guild-host',
          lobbyId: guildLobby.id,
          pickTimerSeconds: 45,
          hiddenDraft: true,
        })
      ).status,
    ).toBe(200)
    await h.flushBackgroundTasks()
    expect((await getSessionRecord(h.namespace, guildLobby.id))?.config.pickTimerSeconds).toBe(45)
    expect(
      (
        await h.request('/api/lobby/1v1/place', 'guild-guest', {
          userId: 'guild-guest',
          lobbyId: guildLobby.id,
          targetSlot: 1,
        })
      ).status,
    ).toBe(200)
    const start = await h.request('/api/lobby/1v1/start', 'guild-host', {
      userId: 'guild-host',
      lobbyId: guildLobby.id,
    })
    expect(start.status).toBe(200)
    const { sessionAccessToken } = (await start.json()) as any
    const room = h.namespace.__getRoom(guildLobby.id)
    const socket = connection()
    await room.onConnect(socket.socket, {
      request: new Request(`https://test/parties/session/${guildLobby.id}?accessToken=${sessionAccessToken}`, {
        headers: authHeaders('guild-host'),
      }),
    })
    await room.onMessage(socket.socket, JSON.stringify({ type: 'start' }))
    expect((await getSessionRecord(h.namespace, guildLobby.id))?.phase).toBe('active')
    const result = await h.request(`/api/match/${guildLobby.id}/report`, 'guild-host', {
      reporterId: 'guild-host',
      placements: 'guild-host',
      leaderAssignments: { 'guild-host': allLeaderIds[0], 'guild-guest': allLeaderIds[1] },
    })
    expect(result.status).toBe(200)
    await h.flushBackgroundTasks()
    expect((await getSessionRecord(h.namespace, guildLobby.id))?.phase).toBe('reported')
    expect(deliveries).toBeGreaterThan(0)
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

function authHeaders(userId: string): HeadersInit {
  return {
    'Content-Type': 'application/json',
    [CIVUP_INTERNAL_SECRET_HEADER]: 'secret',
    [CIVUP_ACTIVITY_USER_ID_HEADER]: userId,
    'x-civup-activity-display-name': userId,
  }
}

function connection() {
  let closed = false
  const messages: any[] = []
  const socket = {
    readyState: 1,
    state: null,
    id: crypto.randomUUID(),
    setState(state: unknown) {
      this.state = state as null
      return state
    },
    send(message: string) {
      messages.push(JSON.parse(message))
    },
    close() {
      closed = true
    },
  } as unknown as Connection
  return {
    socket,
    messages,
    get closed() {
      return closed
    },
  }
}
