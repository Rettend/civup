import { afterEach, expect, setSystemTime, spyOn, test } from 'bun:test'
import { PARTYSERVER_NAMESPACE_HEADER, PARTYSERVER_ROOM_HEADER } from '@civup/utils'
import { DEFAULT_DRAFT_CONFIG } from '../../src/services/lobby/normalize.ts'
import { SessionDO } from '../../src/session-runtime/session-do.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createFakeDurableObjectState, createFakeSessionWebSocket } from '../helpers/session-runtime.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const GUILD = '100000000000000001'

afterEach(() => {
  setSystemTime()
})

async function setup() {
  const { sqlite } = await createTestDatabase()
  const state = createFakeDurableObjectState()
  const events: { phase: string; prepare?: boolean }[] = []
  /** Voice events sent and records saved, in the order they happened. */
  const order: string[] = []
  const faults = { draftCommit: false }
  const put = state.storage.put.bind(state.storage) as (key: string, value: unknown) => Promise<void>
  state.storage.put = (async (key: string, value: unknown) => {
    const phase = (value as { phase?: string; record?: { phase?: string } } | undefined)?.record?.phase
    if (key === 'session-commit-intent' && phase === 'draft' && faults.draftCommit) throw new Error('storage is down')
    if (key === 'session-record') order.push(`saved ${(value as { phase: string }).phase}`)
    return put(key, value)
  }) as typeof state.storage.put
  const coordinator = {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: async (_url: string, init: RequestInit) => {
        const { event } = JSON.parse(String(init.body))
        events.push(event.input)
        order.push(`voice ${event.input.phase}`)
        return Response.json({ tracked: true, links: null, pollAt: null })
      },
    }),
  }
  const env = {
    DB: createSqliteD1Database(sqlite),
    KV: createTestKv(),
    CIVUP_SECRET: 'secret',
    MatchVoiceCoordinator: coordinator,
  }
  const room = new SessionDO(state, env as unknown as Cloudflare.Env)
  const request = (path: string, body?: unknown, playerId = 'host') =>
    new Request(`https://session.local${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        [PARTYSERVER_ROOM_HEADER]: 'session-1',
        [PARTYSERVER_NAMESPACE_HEADER]: 'session',
        'X-CivUp-Internal-Secret': 'secret',
        'X-CivUp-Activity-User-Id': playerId,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const command = (path: string, body: unknown) => room.fetch(request(path, body))
  const settled = () =>
    (room as unknown as { discordMatchVoice: { settled(): Promise<void> } }).discordMatchVoice.settled()
  const created = await command('/commands/create-from-lobby', {
    lobby: {
      id: 'session-1',
      mode: '1v1',
      status: 'open',
      guildId: GUILD,
      hostId: 'host',
      channelId: null,
      messageId: null,
      matchId: null,
      steamLobbyLink: null,
      minRole: null,
      maxRole: null,
      lastArrange: null,
      lastActivityAt: 1,
      memberPlayerIds: ['host', 'guest'],
      slots: ['host', 'guest'],
      draftConfig: { ...DEFAULT_DRAFT_CONFIG, mapVoteEnabled: false, matchVoice: true },
      createdAt: 1,
      updatedAt: 1,
      revision: 1,
    },
    queueEntries: ['host', 'guest'].map((playerId, index) => ({
      playerId,
      displayName: `Player ${index + 1}`,
      avatarUrl: null,
      joinedAt: 10 + index,
    })),
  })
  expect(created.status).toBe(200)
  const connect = async (playerId: string) => {
    const socket = createFakeSessionWebSocket({
      id: crypto.randomUUID(),
      sessionId: 'session-1',
      playerId: null,
      kind: null,
      connectedAt: Date.now(),
    })
    state.acceptWebSocket(socket.connection)
    const connection = [...room.getConnections()].find(value => value === socket.connection)!
    await room.onConnect(connection, { request: request('/', undefined, playerId) })
    return connection
  }
  return { room, events, order, faults, command, connect, settled }
}

test('a lobby that could start prepares voice once, Ready sends nothing, and Start sends its draft event once, before saving it', async () => {
  const log = spyOn(console, 'log').mockImplementation(() => {})
  try {
    const h = await setup()
    const host = await h.connect('host')
    await h.settled()
    expect(h.events.at(-1)).toMatchObject({ phase: 'open', prepare: true })
    const before = h.events.length

    await h.room.onMessage(host, JSON.stringify({ type: 'lobby-ready', ready: true }))
    await h.settled()
    expect(h.events).toHaveLength(before)

    expect((await h.command('/commands/start-draft', { hostId: 'host' })).status).toBe(200)
    await h.settled()
    const drafts = h.events.filter(event => event.phase === 'draft')
    expect(drafts).toHaveLength(1)
    expect(drafts[0]).not.toHaveProperty('prepare')
    const started = log.mock.calls.find(call => call[0] === '[session-do] draft started')?.[1] as
      | { voiceSentMs: number | null }
      | undefined
    expect(started?.voiceSentMs).toBeNumber()
    expect(h.order.indexOf('voice draft')).toBeGreaterThan(-1)
    expect(h.order.indexOf('voice draft')).toBeLessThan(h.order.indexOf('saved draft'))
  } finally {
    log.mockRestore()
  }
})

test('a Start that could not be saved sends the open lobby again after its draft event', async () => {
  const log = spyOn(console, 'log').mockImplementation(() => {})
  const error = spyOn(console, 'error').mockImplementation(() => {})
  try {
    const h = await setup()
    await h.connect('host')
    await h.settled()
    h.faults.draftCommit = true
    expect((await h.command('/commands/start-draft', { hostId: 'host' })).status).toBe(500)
    await h.settled()
    const phases = h.events.map(event => event.phase)
    expect(phases.slice(phases.indexOf('draft'))).toEqual(['draft', 'open'])
    expect(h.events.at(-1)).toMatchObject({ phase: 'open', prepare: true })
    expect(h.order).not.toContain('saved draft')
  } finally {
    log.mockRestore()
    error.mockRestore()
  }
})
