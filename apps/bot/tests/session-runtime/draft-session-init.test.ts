import type { SessionServerMessage } from '@civup/session'
import { expect, spyOn, test } from 'bun:test'
import { PARTYSERVER_NAMESPACE_HEADER, PARTYSERVER_ROOM_HEADER } from '@civup/utils'
import { setActivityFeatures } from '../../src/services/activity/features.ts'
import { DEFAULT_DRAFT_CONFIG } from '../../src/services/lobby/normalize.ts'
import { SessionDO } from '../../src/session-runtime/session-do.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createFakeDurableObjectState, createFakeSessionWebSocket } from '../helpers/session-runtime.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

async function setup() {
  const { sqlite } = await createTestDatabase()
  const state = createFakeDurableObjectState()
  const env = { DB: createSqliteD1Database(sqlite), KV: createTestKv(), CIVUP_SECRET: 'secret' }
  const room = new SessionDO(state, env as Cloudflare.Env)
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
      draftConfig: { ...DEFAULT_DRAFT_CONFIG, blindBans: true, mapVoteEnabled: false },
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
  const start = () => command('/commands/start-draft', { hostId: 'host' })
  return { room, state, sqlite, kv: env.KV, command, connect, start }
}

function inits(socket: { messages: SessionServerMessage[] }) {
  return socket.messages.filter(message => message.type === 'init')
}

test.each(['failure', 'abort'])('setup %s drains queued frames locally and closes both ends', async cause => {
  const controller = new AbortController()
  const state = createFakeDurableObjectState()
  const room = new SessionDO(state, {} as Cloudflare.Env)
  const socket = createFakeSessionWebSocket()
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocketPair')
  const peer = { accept() {}, close(_code: number) {} }
  const accept = spyOn(peer, 'accept')
  const close = spyOn(peer, 'close')
  try {
    Object.defineProperty(globalThis, 'WebSocketPair', {
      configurable: true,
      value: class {
        0 = peer
        1 = socket.connection
      },
    })
    room.onConnect = async connection => {
      connection.send('{}')
      if (cause === 'failure') throw new Error('test failure')
      await Promise.resolve()
      controller.abort(new Error('test abort'))
      connection.send('{}')
    }
    const request = new Request('https://session.local/parties/session/test', {
      headers: { Upgrade: 'websocket' },
      signal: controller.signal,
    })
    await expect(room.fetch(request)).rejects.toThrow(`test ${cause}`)
    expect(accept).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledWith(1011)
    expect(socket.messages).toEqual(cause === 'failure' ? [{}] : [{}, {}])
    expect(socket.closed?.code).toBe(1011)
  } finally {
    if (original) Object.defineProperty(globalThis, 'WebSocketPair', original)
    else Reflect.deleteProperty(globalThis, 'WebSocketPair')
  }
})

test.each([false, true])('drafts keep their saved scouting setting (%s) after a deployment change', async enabled => {
  const h = await setup()
  const scouting = (socket: { messages: SessionServerMessage[] }) =>
    socket.messages.findLast(message => message.type === 'session-state')?.snapshot.session.scoutingEnabled
  try {
    if (enabled) await setActivityFeatures(h.kv, true)
    const host = await h.connect('host')
    expect((await h.start()).status).toBe(200)
    expect(scouting(host)).toBe(enabled)
    await setActivityFeatures(h.kv, !enabled)
    expect((await h.start()).status).toBe(200)
    expect(scouting(await h.connect('guest'))).toBe(enabled)
    const record = await h.state.storage.get<{ scoutingEnabled: boolean }>('session-record')
    expect(record?.scoutingEnabled).toBe(enabled)
  } finally {
    h.sqlite.close()
  }
})

test('a draft started before the feature switch has scouting off after the upgrade', async () => {
  const h = await setup()
  try {
    expect((await h.start()).status).toBe(200)
    const record = (await h.state.storage.get<Record<string, unknown>>('session-record'))!
    const { scoutingEnabled: _scoutingEnabled, ...oldRecord } = record
    await h.state.storage.put('session-record', oldRecord)
    await setActivityFeatures(h.kv, true)
    const guest = await h.connect('guest')
    expect(guest.messages.findLast(message => message.type === 'session-state')?.snapshot.session.scoutingEnabled).toBe(
      false,
    )
  } finally {
    h.sqlite.close()
  }
})

test('existing lobby sockets receive personalized draft init and can start without reconnecting', async () => {
  const h = await setup()
  try {
    const host = await h.connect('host')
    const guest = await h.connect('guest')
    const spectator = await h.connect('spectator')
    expect(inits(host)).toHaveLength(0)
    expect((await h.start()).status).toBe(200)

    for (const [socket, playerId] of [
      [host, 'host'],
      [guest, 'guest'],
    ] as const) {
      expect(inits(socket)).toHaveLength(1)
      const init = inits(socket)[0]!
      expect(init.state.status).toBe('waiting')
      expect(init.state.seats[init.seatIndex!]?.playerId).toBe(playerId)
      expect(init.hostId).toBe('host')
    }
    expect(inits(spectator)).toHaveLength(1)
    expect(inits(spectator)[0]!.seatIndex).toBeNull()
    await h.room.onMessage(host.connection, JSON.stringify({ type: 'start' }))
    expect(host.messages.some(message => message.type === 'update' && message.state.status === 'active')).toBe(true)
    expect(h.state.getWebSockets()).toHaveLength(3)

    // Hydrated attachments, not just this operation's connection objects, keep
    // retries from reinitializing clients and clearing their current selection.
    expect((await h.start()).status).toBe(200)
    expect(inits(host)).toHaveLength(1)
    expect(inits(guest)).toHaveLength(1)
    expect(inits(spectator)).toHaveLength(1)
  } finally {
    h.sqlite.close()
  }
})

test('a failed preparation only initializes existing sockets after a successful retry', async () => {
  const h = await setup()
  const put = h.state.storage.put.bind(h.state.storage)
  let failed = false
  const failure = spyOn(h.state.storage, 'put').mockImplementation(async (key: any, value: any) => {
    if (key === 'session-record' && value.phase === 'draft' && value.draftStartSync === null && !failed) {
      failed = true
      throw new Error('Synthetic preparation acknowledgement failure')
    }
    return put(key, value)
  })
  try {
    const host = await h.connect('host')
    expect((await h.start()).status).toBe(503)
    expect(failed).toBe(true)
    expect(inits(host)).toHaveLength(0)
    const response = await h.start()
    expect(response.status).toBe(200)
    const result = (await response.json()) as { seats: { playerId: string }[] }
    expect(inits(host)).toHaveLength(1)
    expect(inits(host)[0]!.state.seats.map(seat => seat.playerId)).toEqual(result.seats.map(seat => seat.playerId))
    expect((await h.start()).status).toBe(200)
    expect(inits(host)).toHaveLength(1)
  } finally {
    failure.mockRestore()
    h.sqlite.close()
  }
})

test('private draft initialization gives former players the spectator view', async () => {
  const h = await setup()
  try {
    const guest = await h.connect('guest')
    const spectator = await h.connect('spectator')
    expect(
      (
        await h.command('/commands/open-lobby', {
          type: 'set-roster',
          memberPlayerIds: ['host', 'spectator'],
          slots: ['host', 'spectator'],
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await h.command('/commands/open-lobby', {
          type: 'set-draft-config',
          draftConfig: { ...DEFAULT_DRAFT_CONFIG, closed: true, mapVoteEnabled: false },
        })
      ).status,
    ).toBe(200)
    expect((await h.start()).status).toBe(200)
    expect(inits(guest)[0]!.seatIndex).toBeNull()
    const init = inits(spectator)[0]!
    expect(init.seatIndex).not.toBeNull()
    expect(init.state.seats[init.seatIndex!]?.playerId).toBe('spectator')
  } finally {
    h.sqlite.close()
  }
})

test('starting a fresh draft after a revert sends the new waiting state to reopened lobby sockets', async () => {
  const h = await setup()
  try {
    const originalHost = await h.connect('host')
    expect((await h.start()).status).toBe(200)
    await h.room.onMessage(originalHost.connection, JSON.stringify({ type: 'start' }))
    await h.room.onMessage(originalHost.connection, JSON.stringify({ type: 'cancel', reason: 'revert' }))
    await setActivityFeatures(h.kv, true)

    const host = await h.connect('host')
    expect(inits(host)).toHaveLength(0)
    const started = await h.start()
    expect(started.status).toBe(200)
    expect(((await started.json()) as { record: { scoutingEnabled: boolean } }).record.scoutingEnabled).toBe(false)
    expect(inits(host)).toHaveLength(1)
    expect(inits(host)[0]!.state.status).toBe('waiting')
    expect(inits(host)[0]!.state.seats[inits(host)[0]!.seatIndex!]?.playerId).toBe('host')
    await h.room.onMessage(host.connection, JSON.stringify({ type: 'start' }))
    expect(host.messages.some(message => message.type === 'update' && message.state.status === 'active')).toBe(true)
  } finally {
    h.sqlite.close()
  }
})

test('reopening and resuming a blind draft initializes lobby sockets without leaking the other players choices', async () => {
  const h = await setup()
  try {
    const originalHost = await h.connect('host')
    const originalGuest = await h.connect('guest')
    expect((await h.start()).status).toBe(200)
    await h.room.onMessage(originalHost.connection, JSON.stringify({ type: 'start' }))
    const active = originalHost.messages.findLast(message => message.type === 'update')!
    if (active.type !== 'update') throw new Error('Expected active draft')
    const hostSeat = inits(originalHost)[0]!.seatIndex!
    const bans = active.state.availableCivIds.slice(0, active.state.steps[0]!.count)
    const guestBans = active.state.availableCivIds.slice(bans.length, bans.length * 2)
    await h.room.onMessage(
      originalGuest.connection,
      JSON.stringify({ type: 'preview', action: 'ban', civIds: guestBans }),
    )
    await h.room.onMessage(
      originalGuest.connection,
      JSON.stringify({ type: 'preview', action: 'pick', civIds: [bans[0]] }),
    )
    expect(originalGuest.messages.at(-1)?.type).toBe('error')
    expect(originalHost.messages.filter(message => message.type === 'preview')).toHaveLength(0)
    await h.room.onMessage(originalHost.connection, JSON.stringify({ type: 'ban', civIds: bans }))
    const guestPreviewCount = originalGuest.messages.filter(message => message.type === 'preview').length
    await h.room.onMessage(
      originalHost.connection,
      JSON.stringify({ type: 'preview', action: 'pick', civIds: [guestBans[0]] }),
    )
    expect(originalHost.messages.at(-1)?.type).toBe('preview')
    expect(originalGuest.messages.filter(message => message.type === 'preview')).toHaveLength(guestPreviewCount)
    await h.room.onMessage(originalHost.connection, JSON.stringify({ type: 'cancel', reason: 'revert' }))
    expect(originalHost.messages.some(message => message.type === 'lobby' && message.snapshot?.status === 'open')).toBe(
      true,
    )

    const host = await h.connect('host')
    const guest = await h.connect('guest')
    const spectator = await h.connect('spectator')
    expect(inits(host)).toHaveLength(0)
    const response = await h.command('/commands/repeat-draft', { hostId: 'host' })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ kind: 'resume' })

    expect(inits(host)).toHaveLength(1)
    expect(inits(guest)).toHaveLength(1)
    expect(inits(spectator)).toHaveLength(1)
    expect(inits(host)[0]!.state.status).toBe('active')
    expect(inits(host)[0]!.seatIndex).toBe(hostSeat)
    expect(inits(host)[0]!.state.submissions[hostSeat]).toEqual(bans)
    expect(inits(guest)[0]!.state.submissions[hostSeat]).toEqual(bans.map(() => '__blind__'))
    expect(inits(spectator)[0]!.state.submissions[hostSeat]).toEqual(bans.map(() => '__blind__'))
    const guestSeat = inits(guest)[0]!.seatIndex!
    expect(inits(guest)[0]!.previews.bans[guestSeat]).toEqual(guestBans)
    expect(inits(guest)[0]!.previews.picks).toEqual({})
    expect(inits(host)[0]!.previews.picks).toEqual({ [hostSeat]: [guestBans[0]!] })
    expect(inits(spectator)[0]!.previews.picks).toEqual({})
    expect(inits(host)[0]!.previews.bans[guestSeat]).toBeUndefined()
    expect(inits(spectator)[0]!.previews.bans[guestSeat]).toBeUndefined()
    expect(inits(spectator)[0]!.seatIndex).toBeNull()
  } finally {
    h.sqlite.close()
  }
})

test('repeats the newest matching draft when players share several matches', async () => {
  const source = await setup()
  const h = await setup()
  try {
    const socket = await source.connect('host')
    expect((await source.start()).status).toBe(200)
    await source.room.onMessage(socket.connection, JSON.stringify({ type: 'start' }))
    const active = socket.messages.findLast(message => message.type === 'update')!
    if (active.type !== 'update') throw new Error('Expected active draft')
    const draftData = JSON.stringify({ state: { ...active.state, status: 'complete' }, leaderDataVersion: 'live' })

    for (const id of ['host', 'guest', 'other'])
      h.sqlite.run('INSERT INTO players (id, display_name, created_at) VALUES (?, ?, 1)', [id, id])
    const addMatch = (
      id: string,
      createdAt: number,
      players = ['host', 'guest'],
      mode = '1v1',
      status = 'completed',
    ) => {
      h.sqlite.run('INSERT INTO matches (id, game_mode, status, draft_data, created_at) VALUES (?, ?, ?, ?, ?)', [
        id,
        mode,
        status,
        draftData,
        createdAt,
      ])
      for (const player of players)
        h.sqlite.run('INSERT INTO match_participants (match_id, player_id) VALUES (?, ?)', [id, player])
    }
    const repeatable = async () => {
      // A new room has nothing cached, so every call runs the lookup again.
      const room = new SessionDO(h.state, {
        DB: createSqliteD1Database(h.sqlite),
        KV: h.kv,
        CIVUP_SECRET: 'secret',
      } as Cloudflare.Env)
      const response = await room.fetch(
        new Request('https://session.local/repeat-draft', {
          headers: {
            [PARTYSERVER_ROOM_HEADER]: 'session-1',
            [PARTYSERVER_NAMESPACE_HEADER]: 'session',
            'X-CivUp-Internal-Secret': 'secret',
          },
        }),
      )
      return ((await response.json()) as { repeatDraft: { matchId: string } | null }).repeatDraft?.matchId ?? null
    }

    addMatch('older', 10)
    addMatch('tie-b', 20)
    addMatch('tie-a', 20)
    addMatch('other-mode', 30, ['host', 'guest'], '2v2')
    addMatch('cancelled', 31, ['host', 'guest'], '1v1', 'cancelled')
    addMatch('other-players', 32, ['other'])
    expect(await repeatable()).toBe('tie-b')

    // The window is 120 participant rows: 58 newer matches and 'other-mode' leave room for one tied match.
    for (let index = 0; index < 58; index++) addMatch(`newer-${index}`, 100 + index, ['host', 'guest'], '2v2')
    expect(await repeatable()).toBe('tie-b')
    addMatch('newest-other-mode', 200, ['host', 'guest'], '2v2')
    expect(await repeatable()).toBeNull()
  } finally {
    source.sqlite.close()
    h.sqlite.close()
  }
})
