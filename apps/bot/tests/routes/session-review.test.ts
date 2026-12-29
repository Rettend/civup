import type { Env } from '../../src/env.ts'
import { expect, test } from 'bun:test'
import { CIVUP_ACTIVITY_USER_ID_HEADER, CIVUP_INTERNAL_SECRET_HEADER } from '@civup/utils'
import { getSessionRecord, runSessionOpenLobbyCommand } from '../../src/session-runtime/session-do-client.ts'
import { hashStandaloneIntent, requestStandaloneAdmission } from '../../src/session-runtime/standalone-admission.ts'
import { createBotTestApp, createExecutionContextHarness } from '../helpers/app-harness.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestSessionNamespace } from '../helpers/session-runtime.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

async function setup() {
  const { sqlite } = await createTestDatabase()
  const env = { DB: createSqliteD1Database(sqlite), KV: createTestKv(), CIVUP_SECRET: 'secret' } as Env['Bindings']
  const namespace = createTestSessionNamespace(env)
  env.SessionDO = namespace
  const context = createExecutionContextHarness()
  const app = createBotTestApp()
  const request = (path: string, actor: string, body?: unknown) =>
    app.request(
      path,
      {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          'Content-Type': 'application/json',
          [CIVUP_INTERNAL_SECRET_HEADER]: 'secret',
          [CIVUP_ACTIVITY_USER_ID_HEADER]: actor,
          'x-civup-activity-display-name': actor,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      env,
      context.executionCtx,
    )
  const create = async (actor: string, requestId = 'request-original') => {
    const response = await request('/api/sessions', actor, { mode: '1v1', requestId })
    expect(response.status).toBe(201)
    return ((await response.json()) as any).session.sessionId as string
  }
  const storage = (owner: string): DurableObjectStorage => (namespace.__getRoom(owner) as any).ctx.storage
  const coordinatorCalls: string[] = []
  const get = namespace.get.bind(namespace)
  namespace.get = ((id: DurableObjectId) => {
    const stub = get(id)
    return {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init)
        if (String(id).startsWith('admission-') && new URL(req.url).pathname !== '/commands/standalone-admission') {
          coordinatorCalls.push(`${id}:${new URL(req.url).pathname}`)
          return Response.json({ error: 'Synthetic intercepted coordinator callback' }, { status: 503 })
        }
        return stub.fetch(req)
      },
    } as DurableObjectStub
  }) as typeof namespace.get
  return {
    env,
    namespace,
    request,
    create,
    storage,
    coordinatorCalls,
    async close() {
      await context.flushBackgroundTasks()
      sqlite.close()
    },
  }
}

test('reserved self and cross-coordinator join targets never dispatch or poison the next creation', async () => {
  const h = await setup()
  try {
    const a = `admission-${await hashStandaloneIntent('first')}`
    const b = `admission-${await hashStandaloneIntent('second')}`
    for (const [actor, target] of [
      ['first', a],
      ['first', b],
      ['second', a],
    ]) {
      expect((await h.request(`/api/sessions/${target}/join`, actor!, {})).status).toBe(404)
      expect((await h.request(`/api/sessions/${target}`, actor!)).status).toBe(404)
    }
    const response = await requestStandaloneAdmission(h.namespace, {
      actor: { userId: 'first', displayName: 'First', avatarUrl: null },
      sessionId: a,
    })
    expect(response.status).toBe(404)
    expect(h.coordinatorCalls).toEqual([])
    expect(await h.storage(a).get('standalone-admission-operation')).toBeUndefined()
    h.namespace.__evictRoom(a)
    expect(await h.create('first')).toBeString()
  } finally {
    await h.close()
  }
})

test('persisted self and cross-coordinator cycles are rejected on alarms and restart without callbacks', async () => {
  const h = await setup()
  try {
    const a = `admission-${await hashStandaloneIntent('first')}`
    const b = `admission-${await hashStandaloneIntent('second')}`
    for (const [actor, owner, target] of [
      ['first', a, b],
      ['second', b, a],
    ]) {
      await h
        .storage(owner!)
        .put('standalone-admission-operation', {
          id: crypto.randomUUID(),
          stage: 'locate',
          input: { actor: { userId: actor, displayName: actor, avatarUrl: null }, sessionId: target },
        })
      await h.storage(owner!).setAlarm(Date.now())
      h.namespace.__evictRoom(owner!)
    }
    await Promise.all([h.namespace.__getRoom(a).onAlarm(), h.namespace.__getRoom(b).onAlarm()])
    expect(h.coordinatorCalls).toEqual([])
    expect(await h.storage(a).get('standalone-admission-operation')).toBeUndefined()
    expect(await h.storage(b).get('standalone-admission-operation')).toBeUndefined()
    await h
      .storage(a)
      .put('standalone-admission-operation', {
        id: crypto.randomUUID(),
        stage: 'locate',
        input: { actor: { userId: 'first', displayName: 'First', avatarUrl: null }, sessionId: a },
      })
    h.namespace.__evictRoom(a)
    expect(await h.create('first', 'request-after-self')).toBeString()
    expect(await h.create('second', 'request-after-cycle')).toBeString()
    expect(h.coordinatorCalls).toEqual([])
  } finally {
    await h.close()
  }
})

test('recovery of an old invalid target restores a valid source through its ownership receipt', async () => {
  const h = await setup()
  try {
    const source = await h.create('moving')
    const original = (await getSessionRecord(h.namespace, source))!
    const operationId = crypto.randomUUID()
    expect(
      (
        await h.namespace
          .__getRoom(source)
          .fetch(
            new Request('https://session.local/commands/standalone-target', {
              method: 'POST',
              body: JSON.stringify({
                type: 'leave',
                playerId: 'moving',
                operationId,
                expectedVersion: original.version,
              }),
            }),
          )
      ).status,
    ).toBe(200)
    const owner = `admission-${await hashStandaloneIntent('moving')}`
    await h
      .storage(owner)
      .put('standalone-admission-operation', {
        id: operationId,
        stage: 'accept',
        source: { id: source, version: original.version },
        input: { actor: { userId: 'moving', displayName: 'Moving', avatarUrl: null }, sessionId: owner },
      })
    h.namespace.__evictRoom(owner)
    await h.namespace.__getRoom(owner).onAlarm()
    expect(await getSessionRecord(h.namespace, source)).toMatchObject({
      phase: 'open',
      roster: { slots: ['moving', null] },
      admissionTransfers: {},
    })
    expect(h.coordinatorCalls).toEqual([])
    expect(await h.storage(owner).get('standalone-admission-operation')).toBeUndefined()
    expect(await h.create('moving', 'request-after-repair')).not.toBe(source)
  } finally {
    await h.close()
  }
})

test('creation replay returns only its immutable original result after ownership and private settings change', async () => {
  const h = await setup()
  try {
    const body = { mode: '1v1', requestId: 'request-original' }
    const created = await h.request('/api/sessions', 'creator', body)
    expect(created.status).toBe(201)
    const original = ((await created.json()) as any).session
    const id = original.sessionId
    expect((await h.request(`/api/sessions/${id}/join`, 'next-host', {})).status).toBe(200)
    await runSessionOpenLobbyCommand(h.namespace, id, { type: 'set-host', hostId: 'next-host' })
    await runSessionOpenLobbyCommand(h.namespace, id, {
      type: 'set-roster',
      memberPlayerIds: ['next-host'],
      slots: [null, 'next-host'],
    })
    const current = (await getSessionRecord(h.namespace, id))!
    await runSessionOpenLobbyCommand(h.namespace, id, {
      type: 'set-draft-config',
      draftConfig: {
        ...current.config,
        closed: true,
        gameSettings: { ...current.config.gameSettings!, revision: 2, values: { speed: 'marathon' } },
      },
    })
    expect((await h.request(`/api/sessions/${id}`, 'creator')).status).toBe(200)
    h.namespace.__evictRoom(id)
    h.namespace.__evictRoom(`admission-${await hashStandaloneIntent('creator')}`)
    const replay = await h.request('/api/sessions', 'creator', body)
    expect(replay.status).toBe(200)
    expect(await replay.json()).toEqual({ session: original, idempotent: true })
    const spectator = await h.request(`/api/sessions/${id}`, 'creator')
    expect(spectator.status).toBe(200)
    expect(await spectator.json()).toMatchObject({ session: { hostId: 'next-host', closed: true } })
    const authorized = await h.request(`/api/sessions/${id}`, 'next-host')
    expect(await authorized.json()).toMatchObject({
      session: { hostId: 'next-host', closed: true, gameSettings: { values: { speed: 'marathon' } } },
    })
    expect((await h.request('/api/sessions', 'creator', { ...body, mode: 'ffa' })).status).toBe(409)
  } finally {
    await h.close()
  }
})
