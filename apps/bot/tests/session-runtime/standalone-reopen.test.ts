import type { Env } from '../../src/env.ts'
import { expect, test } from 'bun:test'
import { CIVUP_ACTIVITY_USER_ID_HEADER, CIVUP_INTERNAL_SECRET_HEADER } from '@civup/utils'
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

async function setup() {
  const { sqlite } = await createTestDatabase()
  const env = { DB: createSqliteD1Database(sqlite), KV: createTestKv(), CIVUP_SECRET: 'secret' } as Env['Bindings']
  const namespace = createTestSessionNamespace(env)
  env.SessionDO = namespace
  const app = createBotTestApp()
  const context = createExecutionContextHarness()
  const request = (path: string, userId: string, body: unknown) =>
    app.request(
      path,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [CIVUP_INTERNAL_SECRET_HEADER]: 'secret',
          [CIVUP_ACTIVITY_USER_ID_HEADER]: userId,
          'x-civup-activity-display-name': userId,
        },
        body: JSON.stringify(body),
      },
      env,
      context.executionCtx,
    )
  const create = async (userId: string) => {
    const response = await request('/api/sessions', userId, { mode: '1v1', requestId: 'request-original' })
    expect(response.status).toBe(201)
    return ((await response.json()) as any).session.sessionId as string
  }
  return { sqlite, namespace, request, create, ...context }
}

test('creation fingerprint survives a real draft start and revert', async () => {
  const h = await setup()
  try {
    const id = await h.create('host')
    await h.request(`/api/sessions/${id}/join`, 'guest', {})
    await startSessionDraft(h.namespace, id, { hostId: 'host' })
    await runSessionDraftLifecycleCommand(h.namespace, id, { type: 'draft-cancelled', reason: 'revert' })
    expect((await getSessionRecord(h.namespace, id))?.phase).toBe('open')
    const replay = await h.request('/api/sessions', 'host', { mode: '1v1', requestId: 'request-original' })
    expect(replay.status).toBe(200)
    expect(await replay.json()).toMatchObject({ session: { sessionId: id }, idempotent: true })
    expect((await h.request('/api/sessions', 'host', { mode: 'ffa', requestId: 'request-original' })).status).toBe(409)
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('accepted join receipt survives a draft revert and a later host seat change', async () => {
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
        await runSessionDraftLifecycleCommand(h.namespace, target, { type: 'draft-cancelled', reason: 'revert' })
        await runSessionOpenLobbyCommand(h.namespace, target, { type: 'set-slots', slots: ['moving', 'host'] })
        throw new Error('Synthetic lost acknowledgement across draft revert')
      }
      return original(request)
    }
    expect((await h.request(`/api/sessions/${target}/join`, 'moving', { targetSlot: 1 })).status).toBe(503)
    const owner = `admission-${await hashStandaloneIntent('moving')}`
    h.namespace.__evictRoom(owner)
    h.namespace.__evictRoom(target)
    const retry = await h.request(`/api/sessions/${target}/join`, 'moving', { targetSlot: 1 })
    expect(retry.status).toBe(200)
    expect((await getSessionRecord(h.namespace, target))?.roster.slots).toEqual(['moving', 'host'])
    expect((await getSessionRecord(h.namespace, source))?.phase).toBe('cancelled')
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('accepted recovery returns the private lobby without seating a removed player again', async () => {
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
        await runSessionOpenLobbyCommand(h.namespace, target, {
          type: 'set-roster',
          memberPlayerIds: ['host'],
          slots: ['host', null],
        })
        await runSessionOpenLobbyCommand(h.namespace, target, {
          type: 'set-draft-config',
          draftConfig: { ...(await getSessionRecord(h.namespace, target))!.config, closed: true },
        })
        throw new Error('Synthetic lost acknowledgement after roster change')
      }
      return original(request)
    }
    expect((await h.request(`/api/sessions/${target}/join`, 'moving', {})).status).toBe(503)
    h.namespace.__evictRoom(target)
    h.namespace.__evictRoom(`admission-${await hashStandaloneIntent('moving')}`)
    const retry = await h.request(`/api/sessions/${target}/join`, 'moving', {})
    expect(retry.status).toBe(200)
    expect(await retry.json()).toMatchObject({ session: { sessionId: target, closed: true } })
    expect((await getSessionRecord(h.namespace, source))?.phase).toBe('cancelled')
    expect(await getSessionRecord(h.namespace, target)).toMatchObject({
      admissionAcceptances: {},
      roster: { slots: ['host', null] },
    })
    expect(
      (await h.request('/api/sessions', 'moving', { mode: '1v1', requestId: 'request-after-access' })).status,
    ).toBe(201)
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})
