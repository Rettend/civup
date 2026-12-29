import type { Env } from '../../src/env.ts'
import { afterEach, expect, spyOn, test } from 'bun:test'
import { CIVUP_ACTIVITY_USER_ID_HEADER, CIVUP_INTERNAL_SECRET_HEADER } from '@civup/utils'
import { setSystemChannel } from '../../src/services/system/channels.ts'
import { getSessionRecord } from '../../src/session-runtime/session-do-client.ts'
import { createBotTestApp, createExecutionContextHarness } from '../helpers/app-harness.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestSessionNamespace } from '../helpers/session-runtime.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

const server = '100000000000000001'

async function setup(postFails = false) {
  const { sqlite } = await createTestDatabase()
  const voice: { guildId: string | null; phase: string }[] = []
  const env = {
    DB: createSqliteD1Database(sqlite),
    KV: createTestKv(),
    CIVUP_SECRET: 'secret',
    DISCORD_TOKEN: 'token',
    ALLOWED_DISCORD_GUILD_ID: server,
    ENABLE_DEBUG_LOBBY_FILL: '1',
    MatchVoiceCoordinator: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (_url: string, init: RequestInit) => {
          const { event } = JSON.parse(String(init.body))
          voice.push({ guildId: event.input.guildId, phase: event.input.phase })
          return Response.json({ tracked: true, links: null, pollAt: null })
        },
      }),
    },
  } as unknown as Env['Bindings']
  const namespace = createTestSessionNamespace(env)
  env.SessionDO = namespace
  await setSystemChannel(env.KV, 'draft', 'lobby-channel')
  const posts: { url: string; body: any }[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if ((init?.method ?? 'GET') === 'POST' && /\/channels\/[^/]+\/messages$/.test(url)) {
      if (postFails) return new Response('unavailable', { status: 403 })
      posts.push({ url, body: JSON.parse(String(init?.body)) })
      return Response.json({ id: `message-${posts.length}` })
    }
    return Response.json({})
  }) as typeof fetch
  const app = createBotTestApp()
  const context = createExecutionContextHarness()
  const post = (path: string, userId: string, body: Record<string, unknown>) =>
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
  const create = (userId: string, body: Record<string, unknown>) => post('/api/sessions', userId, body)
  return { sqlite, namespace, posts, voice, post, create, ...context }
}

test('a public lobby made in the app is posted in the lobby channel with a Join button', async () => {
  const h = await setup()
  try {
    const response = await h.create('host', { mode: '2v2', requestId: 'public-lobby' })
    expect(response.status).toBe(201)
    const id = ((await response.json()) as any).session.sessionId as string
    expect(h.posts).toHaveLength(1)
    expect(h.posts[0]!.url).toEndWith('/channels/lobby-channel/messages')
    expect(JSON.stringify(h.posts[0]!.body.components)).toContain(`2v2:${id}`)
    const record = await getSessionRecord(h.namespace, id)
    expect(record).toMatchObject({
      guildId: null,
      projectionState: { channelId: 'lobby-channel', messageId: 'message-1' },
    })
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('a private app lobby posts a labelled Discord invite', async () => {
  const h = await setup()
  try {
    const response = await h.create('host', { mode: '2v2', requestId: 'closed-lobby', closed: true })
    expect(response.status).toBe(201)
    const id = ((await response.json()) as any).session.sessionId as string
    await h.flushBackgroundTasks()
    expect(h.posts).toHaveLength(1)
    expect(h.posts[0]!.body.embeds[0].title).toContain('PRIVATE LOBBY')
    expect(JSON.stringify(h.posts[0]!.body.components)).toContain(`2v2:${id}`)
    const record = await getSessionRecord(h.namespace, id)
    expect(record).toMatchObject({
      guildId: null,
      config: { closed: true },
      projectionState: { channelId: 'lobby-channel', messageId: 'message-1' },
    })
    expect((await h.create('host', { mode: '2v2', requestId: 'bad-access', closed: 'yes' })).status).toBe(400)
  } finally {
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})

test('an app lobby still gets voice channels when the Discord post fails', async () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  const h = await setup(true)
  try {
    const created = await h.create('host', { mode: '1v1', requestId: 'voice-lobby', closed: true })
    expect(created.status).toBe(201)
    const lobbyId = ((await created.json()) as any).session.sessionId as string
    for (const [action, body] of [
      ['config', { matchVoice: true }],
      ['fill-test', {}],
      ['start', {}],
    ] as const) {
      const response = await h.post(`/api/lobby/1v1/${action}`, 'host', { userId: 'host', lobbyId, ...body })
      expect([action, response.status, response.ok ? '' : await response.text()]).toEqual([action, 200, ''])
    }
    await h.flushBackgroundTasks()
    const record = await getSessionRecord(h.namespace, lobbyId)
    expect(record).toMatchObject({ phase: 'draft', projectionState: { channelId: null } })
    expect(h.voice.at(-1)).toEqual({ guildId: server, phase: 'draft' })
  } finally {
    warn.mockRestore()
    await h.flushBackgroundTasks()
    h.sqlite.close()
  }
})
