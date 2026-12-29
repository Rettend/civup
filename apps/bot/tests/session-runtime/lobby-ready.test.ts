import type { SessionRecord } from '../../src/session-runtime/session-record.ts'
import type { SessionServerMessage } from '@civup/session'
import { afterEach, expect, setSystemTime, test } from 'bun:test'
import { PARTYSERVER_NAMESPACE_HEADER, PARTYSERVER_ROOM_HEADER } from '@civup/utils'
import { DEFAULT_DRAFT_CONFIG } from '../../src/services/lobby/normalize.ts'
import { SessionDO } from '../../src/session-runtime/session-do.ts'
import { carrySessionReadyPlayers, setSessionPlayerReady } from '../../src/session-runtime/session-record.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createFakeDurableObjectState, createFakeSessionWebSocket } from '../helpers/session-runtime.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const draftConfig = { ...DEFAULT_DRAFT_CONFIG, mapVoteEnabled: false }

afterEach(() => {
  setSystemTime()
})

/** Moves past the pause the server requires between one player's ready changes. */
function waitForReadyCooldown() {
  setSystemTime(new Date(Date.now() + 1_000))
}

async function setup() {
  const { sqlite } = await createTestDatabase()
  const state = createFakeDurableObjectState()
  const env = { DB: createSqliteD1Database(sqlite), KV: createTestKv(), CIVUP_SECRET: 'secret' }
  let room = new SessionDO(state, env as Cloudflare.Env)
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
  const created = await command('/commands/create-from-lobby', {
    lobby: {
      id: 'session-1',
      mode: '1v1',
      status: 'open',
      guildId: null,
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
      draftConfig,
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
    return { ...socket, connection, messages: socket.messages as SessionServerMessage[] }
  }
  const ready = (socket: { connection: Parameters<SessionDO['onMessage']>[0] }, value: boolean) =>
    room.onMessage(socket.connection, JSON.stringify({ type: 'lobby-ready', ready: value }))
  const openLobby = (body: Record<string, unknown>) => command('/commands/open-lobby', body)
  const record = async () => (await state.storage.get<SessionRecord>('session-record'))!
  const restart = () => {
    room = new SessionDO(state, env as Cloudflare.Env)
  }
  return {
    get room() {
      return room
    },
    sqlite,
    command,
    connect,
    ready,
    openLobby,
    record,
    restart,
  }
}

function readyLists(socket: { messages: SessionServerMessage[] }) {
  return socket.messages.flatMap(message => (message.type === 'lobby-ready' ? [message.readyPlayerIds] : []))
}

function lastLobbyReady(socket: { messages: SessionServerMessage[] }) {
  return socket.messages.findLast(message => message.type === 'lobby')?.readyPlayerIds
}

test('a seated player marks ready and every lobby socket gets only the ready list', async () => {
  const h = await setup()
  try {
    const host = await h.connect('host')
    const guest = await h.connect('guest')
    expect(lastLobbyReady(host)).toEqual([])
    const version = (await h.record()).version
    const sentBefore = guest.messages.length

    await h.ready(guest, true)
    expect(readyLists(host)).toEqual([['guest']])
    expect(guest.messages.slice(sentBefore)).toEqual([
      { type: 'lobby-ready', lobbyId: 'session-1', readyPlayerIds: ['guest'], readyVersion: 1 },
    ])
    expect(await h.record()).toMatchObject({ version, readyPlayerIds: ['guest'] })

    await h.ready(host, true)
    waitForReadyCooldown()
    await h.ready(guest, false)
    expect(readyLists(host).at(-1)).toEqual(['host'])
    expect((await h.record()).version).toBe(version)
  } finally {
    h.sqlite.close()
  }
})

test('ready marks survive reconnects and a restarted session', async () => {
  const h = await setup()
  try {
    await h.ready(await h.connect('host'), true)
    expect(lastLobbyReady(await h.connect('guest'))).toEqual(['host'])
    h.restart()
    expect(lastLobbyReady(await h.connect('guest'))).toEqual(['host'])
  } finally {
    h.sqlite.close()
  }
})

test('players without a seat cannot mark ready, and malformed messages change nothing', async () => {
  const h = await setup()
  try {
    const host = await h.connect('host')
    const spectator = await h.connect('spectator')
    await h.ready(spectator, true)
    await h.room.onMessage(host.connection, JSON.stringify({ type: 'lobby-ready', ready: 'yes' }))
    expect(spectator.messages.at(-1)).toMatchObject({ rejected: true })
    expect(readyLists(spectator)).toEqual([[]])
    expect(readyLists(host)).toEqual([[]])
    await h.room.onMessage(
      host.connection,
      JSON.stringify({ type: 'lobby-ready', mode: '6v6', ready: true, requestId: 7 }),
    )
    expect(host.messages.at(-1)).toMatchObject({ rejected: true, requestId: 7 })
    expect((await h.record()).readyPlayerIds).toBeUndefined()
  } finally {
    h.sqlite.close()
  }
})

test('the session rejects an invalid ban count and keeps zero bans on restart', async () => {
  const h = await setup()
  try {
    const update = (banCount: number) =>
      h.openLobby({ type: 'set-draft-config', draftConfig: { ...draftConfig, banCount } })
    expect((await update(7)).status).toBe(400)
    expect((await h.record()).config.banCount).toBe(3)
    expect((await update(0)).status).toBe(200)
    h.restart()
    expect((await h.record()).config.banCount).toBe(0)
  } finally {
    h.sqlite.close()
  }
})

test('changing the session mode moves a default ban count to the new mode default and keeps a chosen count', async () => {
  const h = await setup()
  try {
    const changeMode = async (mode: '1v1' | 'ffa', banCount: number | undefined) => {
      const current = await h.record()
      const { banCount: _banCount, ...config } = { ...draftConfig, ...current.config }
      return h.openLobby({
        type: 'change-mode',
        mode,
        draftConfig: banCount === undefined ? config : { ...config, banCount },
        slots: mode === 'ffa' ? ['host', 'guest', null, null, null, null, null, null] : ['host', 'guest'],
        minRole: null,
        maxRole: null,
      })
    }
    expect((await h.record()).config.banCount).toBe(3)
    expect((await changeMode('ffa', 3)).status).toBe(200)
    expect((await h.record()).config.banCount).toBe(2)
    expect((await changeMode('1v1', undefined)).status).toBe(200)
    expect((await h.record()).config.banCount).toBe(3)
    expect((await changeMode('ffa', undefined)).status).toBe(200)
    expect((await h.record()).config.banCount).toBe(2)
    expect((await changeMode('1v1', 4)).status).toBe(200)
    expect((await h.record()).config.banCount).toBe(4)
    expect((await changeMode('ffa', 4)).status).toBe(200)
    expect((await h.record()).config.banCount).toBe(4)
  } finally {
    h.sqlite.close()
  }
})
test('settings and seat swaps preserve readiness until a player leaves', async () => {
  const h = await setup()
  try {
    const host = await h.connect('host')
    const guest = await h.connect('guest')
    await h.ready(host, true)
    await h.ready(guest, true)

    expect(
      (await h.openLobby({ type: 'set-draft-config', draftConfig: { ...draftConfig, blindBans: false } })).status,
    ).toBe(200)
    expect((await h.record()).readyPlayerIds).toEqual(['host', 'guest'])
    expect(lastLobbyReady(guest)).toEqual(['host', 'guest'])

    expect((await h.openLobby({ type: 'set-slots', slots: ['guest', 'host'] })).status).toBe(200)
    expect(await h.record()).toMatchObject({ readyPlayerIds: ['host', 'guest'], readyVersion: 2 })
    expect(lastLobbyReady(host)).toEqual(['host', 'guest'])
    expect(
      (await h.openLobby({ type: 'set-roster', memberPlayerIds: ['host'], slots: [null, 'host'], lastActivityAt: 2 }))
        .status,
    ).toBe(200)
    expect((await h.record()).readyPlayerIds).toEqual(['host'])
    expect(lastLobbyReady(host)).toEqual(['host'])
    expect((await h.record()).readyVersion).toBe(3)
  } finally {
    h.sqlite.close()
  }
})

test('starting the draft ignores ready messages and a scrapped draft reopens with nobody ready', async () => {
  const h = await setup()
  try {
    const host = await h.connect('host')
    await h.ready(host, true)
    expect((await h.command('/commands/start-draft', { hostId: 'host' })).status).toBe(200)
    expect((await h.record()).readyPlayerIds).toBeUndefined()

    const before = host.messages.length
    await h.ready(host, true)
    expect(host.messages.slice(before).some(message => message.type === 'lobby-ready')).toBe(false)
    await h.room.onMessage(host.connection, JSON.stringify({ type: 'lobby-ready', ready: true, requestId: 4 }))
    expect(host.messages.at(-1)).toMatchObject({ requestId: 4, rejected: true })

    await h.room.onMessage(host.connection, JSON.stringify({ type: 'start' }))
    await h.room.onMessage(host.connection, JSON.stringify({ type: 'cancel', reason: 'revert' }))
    const reopened = await h.record()
    expect(reopened.phase).toBe('open')
    expect(reopened.readyPlayerIds).toBeUndefined()
    expect(lastLobbyReady(host)).toEqual([])
  } finally {
    h.sqlite.close()
  }
})

test('a player changing ready again within a second is ignored and only they get the current list', async () => {
  const h = await setup()
  try {
    setSystemTime(new Date(10_000))
    const host = await h.connect('host')
    const guest = await h.connect('guest')
    const change = (ready: boolean, requestId: number) =>
      h.room.onMessage(guest.connection, JSON.stringify({ type: 'lobby-ready', ready, requestId }))
    await change(true, 1)
    expect(guest.messages.at(-1)).toMatchObject({ requestId: 1, readyVersion: 1 })
    expect(host.messages.at(-1)).not.toHaveProperty('requestId')
    const before = host.messages.length
    await change(true, 2)
    expect(guest.messages.at(-1)).toMatchObject({ requestId: 2, readyVersion: 1 })
    expect(guest.messages.at(-1)).not.toHaveProperty('retryAfterMs')
    expect(host.messages).toHaveLength(before)

    setSystemTime(new Date(10_999))
    const hostMessages = host.messages.length
    await change(false, 3)
    expect(host.messages).toHaveLength(hostMessages)
    expect(guest.messages.at(-1)).toMatchObject({ requestId: 3, retryAfterMs: 1, readyPlayerIds: ['guest'] })
    expect((await h.record()).readyPlayerIds).toEqual(['guest'])

    await h.ready(host, true)
    expect((await h.record()).readyPlayerIds).toEqual(['guest', 'host'])

    setSystemTime(new Date(11_000))
    await h.ready(guest, false)
    expect((await h.record()).readyPlayerIds).toEqual(['host'])
    expect(readyLists(host).at(-1)).toEqual(['host'])
  } finally {
    h.sqlite.close()
  }
})

test('a game mode change clears ready marks', async () => {
  const h = await setup()
  try {
    const base = await h.record()
    for (const [from, to] of [
      ['1v1', '2v2'],
      ['2v2', '3v3'],
    ] as const) {
      const before = { ...base, mode: from, readyPlayerIds: ['host', 'guest'] } as SessionRecord
      expect(carrySessionReadyPlayers(before, { ...before }).readyPlayerIds).toEqual(['host', 'guest'])
      expect(carrySessionReadyPlayers(before, { ...before, mode: to }).readyPlayerIds).toBeUndefined()
    }
  } finally {
    h.sqlite.close()
  }
})

test('a move to an empty seat keeps the latest ready mark even when the move started first', async () => {
  const h = await setup()
  try {
    const open = await h.record()
    const ready = setSessionPlayerReady(open, 'guest', true)!
    expect(ready.readyPlayerIds).toEqual(['guest'])
    expect(setSessionPlayerReady(ready, 'guest', true)).toBe(ready)
    expect(setSessionPlayerReady(open, 'spectator', true)).toBeNull()
    expect(setSessionPlayerReady({ ...open, phase: 'cancelled' } as SessionRecord, 'guest', true)).toBeNull()

    const moved = { ...open, roster: { ...open.roster, slots: [open.roster.slots[1]!, null] } } as SessionRecord
    expect(carrySessionReadyPlayers(ready, moved)).toMatchObject({ readyPlayerIds: ['guest'], readyVersion: 1 })
    expect(carrySessionReadyPlayers(ready, { ...open, version: open.version + 1 }).readyPlayerIds).toEqual(['guest'])
    expect(carrySessionReadyPlayers(null, ready).readyPlayerIds).toBeUndefined()
  } finally {
    h.sqlite.close()
  }
})

function lastModChecks(socket: { messages: SessionServerMessage[] }) {
  for (let i = socket.messages.length - 1; i >= 0; i--) {
    const message = socket.messages[i]!
    if (message.type === 'mod-checks') return message.checks
    if (message.type === 'lobby' && message.modChecks) return message.modChecks
  }
  return undefined
}

test('seated players share their mod check with the lobby until their socket closes', async () => {
  const h = await setup()
  try {
    const host = await h.connect('host')
    const guest = await h.connect('guest')
    const spectator = await h.connect('spectator')
    expect(lastModChecks(host)).toEqual({})

    await h.room.onMessage(guest.connection, JSON.stringify({ type: 'mod-check', report: { items: ['bbg-version'] } }))
    await h.room.onMessage(spectator.connection, JSON.stringify({ type: 'mod-check', report: { items: [] } }))
    expect(lastModChecks(host)).toEqual({ guest: { status: 'problem', items: ['bbg-version'] } })
    expect(lastModChecks(await h.connect('host'))).toEqual({ guest: { status: 'problem', items: ['bbg-version'] } })

    await h.room.onClose(guest.connection)
    expect(lastModChecks(host)).toEqual({})
  } finally {
    h.sqlite.close()
  }
})
