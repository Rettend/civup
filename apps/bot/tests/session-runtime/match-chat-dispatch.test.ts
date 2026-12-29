import type { Connection } from '../../src/session-runtime/socket-server.ts'
import { expect, test } from 'bun:test'
import { CIVUP_ACTIVITY_USER_ID_HEADER, CIVUP_INTERNAL_SECRET_HEADER } from '@civup/utils'
import { DEFAULT_DRAFT_CONFIG } from '../../src/services/lobby/normalize.ts'
import { syncSocialProfile } from '../../src/services/social/profiles.ts'
import { setSocialControl } from '../../src/services/social/relationships.ts'
import { SessionDO } from '../../src/session-runtime/session-do.ts'
import { buildOpenSessionRecordFromLobby } from '../../src/session-runtime/session-record.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createFakeDurableObjectState, createFakeSessionWebSocket } from '../helpers/session-runtime.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

test('private lobby HTTP/socket chat derives its actor from verified transport, never broadcasts private draft state or grants guild-admin moderation', async () => {
  const { sqlite } = await createTestDatabase()
  try {
    const host = '100000000000000001',
      participant = '100000000000000002',
      spectator = '100000000000000003'
    const db = createSqliteD1Database(sqlite)
    for (const id of [host, participant, spectator]) {
      sqlite.run('INSERT INTO players(id,display_name,created_at) VALUES (?, ?, 0)', [id, id])
      await syncSocialProfile(db, { playerId: id, username: 'player', displayName: 'Player', avatarUrl: null })
    }
    const state = createFakeDurableObjectState()
    const sockets = [host, participant, spectator].map(playerId =>
      createFakeSessionWebSocket({ id: playerId, sessionId: 'session', playerId, kind: 'draft', connectedAt: 0 }),
    )
    for (const socket of sockets) state.acceptWebSocket(socket.connection)
    await setSocialControl(db, participant, spectator, { muted: true })
    await state.storage.put('session-record', {
      id: 'session',
      hostId: host,
      phase: 'draft',
      config: { closed: true, hiddenDraft: true },
      roster: { participants: [{ playerId: host }, { playerId: participant }], slots: [host, participant] },
      privateDraftIntent: 'never disclose hidden choices',
    })
    const room = new SessionDO(state, { DB: db, CIVUP_SECRET: 'synthetic-secret' } as any)
    const call = (command: unknown, secret = 'synthetic-secret') =>
      room.onRequest(
        new Request('https://session.internal/social/chat', {
          method: 'POST',
          headers: {
            [CIVUP_INTERNAL_SECRET_HEADER]: secret,
            [CIVUP_ACTIVITY_USER_ID_HEADER]: spectator,
            'X-CivUp-Activity-Guild-Permissions': '8',
          },
          body: JSON.stringify(command),
        }),
      )
    expect((await call({ type: 'chat-read' }, 'forged')).status).toBe(401)
    expect((await call({ type: 'chat-send', sequence: 1, text: 'Hello', playerId: host })).status).toBe(200)
    expect(sockets[0]!.messages).toHaveLength(1)
    expect(sockets[1]!.messages).toHaveLength(0)
    expect(sockets[2]!.messages).toHaveLength(1)
    expect(sockets[0]!.messages[0]).toMatchObject({
      type: 'chat-message',
      message: { player: { playerId: spectator } },
    })
    expect(JSON.stringify(sockets.flatMap(socket => socket.messages))).not.toMatch(
      /privateDraftIntent|hidden choices|previews|civPool/,
    )
    const history = (await (await call({ type: 'chat-read' })).json()) as any
    expect(history.messages[0].player.playerId).toBe(spectator)
    expect(JSON.stringify(history)).not.toMatch(/privateDraftIntent|hidden choices|previews|civPool/)
    expect(
      (
        await call({
          type: 'chat-moderate',
          sequence: 2,
          action: 'remove',
          targetId: participant,
          reason: 'Not permitted',
        })
      ).status,
    ).toBe(403)
    const frames: unknown[] = []
    const connection = {
      state: { playerId: spectator },
      readyState: 1,
      send: (value: string) => frames.push(JSON.parse(value)),
    } as unknown as Connection
    await room.onMessage(connection, JSON.stringify({ type: 'chat-read' }))
    expect(frames).toHaveLength(1)
    expect(frames[0]).toMatchObject({ type: 'chat-history', sessionId: 'session' })
    expect(JSON.stringify(frames)).not.toContain('privateDraftIntent')
    const anonymous = {
      state: null,
      readyState: 1,
      send: (value: string) => frames.push(JSON.parse(value)),
    } as unknown as Connection
    await room.onMessage(anonymous, JSON.stringify({ type: 'chat-send', sequence: 1, text: 'Not admitted' }))
    expect(frames.at(-1)).toMatchObject({ type: 'chat-error' })
    expect(
      (
        await room.onRequest(
          new Request('https://session.internal/social/chat', {
            method: 'POST',
            headers: { [CIVUP_INTERNAL_SECRET_HEADER]: 'synthetic-secret', [CIVUP_ACTIVITY_USER_ID_HEADER]: host },
            body: JSON.stringify({
              type: 'chat-moderate',
              sequence: 1,
              action: 'remove',
              targetId: spectator,
              reason: 'Removed spectator',
            }),
          }),
        )
      ).status,
    ).toBe(200)
    expect(sockets[2]!.closed?.code).toBe(4403)
    let closedCode = 0
    const reconnect = {
      readyState: 1,
      close: (code: number) => {
        closedCode = code
      },
      send: () => {},
    } as unknown as Connection
    await room.onConnect(reconnect, {
      request: new Request('https://session.internal/parties/session/session', {
        headers: { [CIVUP_INTERNAL_SECRET_HEADER]: 'synthetic-secret', [CIVUP_ACTIVITY_USER_ID_HEADER]: spectator },
      }),
    })
    expect(closedCode).toBe(4403)
  } finally {
    sqlite.close()
  }
})

test('an existing chat-removed participant socket closes when the public lobby roster makes them a spectator', async () => {
  const { sqlite } = await createTestDatabase()
  try {
    const host = '100000000000000001',
      participant = '100000000000000002',
      spectator = '100000000000000003'
    const db = createSqliteD1Database(sqlite),
      state = createFakeDurableObjectState()
    for (const id of [host, participant, spectator]) {
      sqlite.run('INSERT INTO players(id,display_name,created_at) VALUES (?,?,0)', [id, 'Player'])
      await syncSocialProfile(db, { playerId: id, username: 'player', displayName: 'Player', avatarUrl: null })
    }
    const lobby = {
      id: 'transition',
      mode: '1v1',
      status: 'open',
      guildId: null,
      hostId: host,
      channelId: null,
      messageId: null,
      matchId: null,
      steamLobbyLink: null,
      minRole: null,
      maxRole: null,
      lastArrange: null,
      lastActivityAt: 1,
      memberPlayerIds: [host, participant],
      slots: [host, participant],
      draftConfig: { ...DEFAULT_DRAFT_CONFIG, closed: false },
      createdAt: 1,
      updatedAt: 1,
      revision: 1,
    }
    await state.storage.put('session-record', buildOpenSessionRecordFromLobby(lobby as any))
    const sockets = [host, participant, spectator].map(playerId =>
      createFakeSessionWebSocket({
        id: playerId,
        sessionId: 'transition',
        playerId,
        kind: 'open-lobby',
        connectedAt: 0,
      }),
    )
    for (const socket of sockets) state.acceptWebSocket(socket.connection)
    const room = new SessionDO(state, { DB: db, KV: createTestKv(), CIVUP_SECRET: 'synthetic-secret' } as any)
    const command = (path: string, body: unknown) =>
      room.onRequest(
        new Request(`https://session.internal${path}`, {
          method: 'POST',
          headers: { [CIVUP_INTERNAL_SECRET_HEADER]: 'synthetic-secret', [CIVUP_ACTIVITY_USER_ID_HEADER]: host },
          body: JSON.stringify(body),
        }),
      )
    expect(
      (
        await command('/social/chat', {
          type: 'chat-moderate',
          sequence: 1,
          action: 'remove',
          targetId: participant,
          reason: 'Chat removal only',
        })
      ).status,
    ).toBe(200)
    expect(sockets[1]!.closed).toBeNull()
    expect(
      (await command('/commands/open-lobby', { type: 'set-last-activity-at', lastActivityAt: 2, now: 2 })).status,
    ).toBe(200)
    expect(sockets[1]!.closed).toBeNull()
    const prior = sockets[1]!.messages.length
    expect(
      (
        await command('/commands/open-lobby', {
          type: 'set-roster',
          memberPlayerIds: [host],
          slots: [host, null],
          now: 3,
        })
      ).status,
    ).toBe(200)
    expect(sockets[1]!.closed?.code).toBe(4403)
    expect(sockets[1]!.messages).toHaveLength(prior)
    expect(sockets[0]!.closed).toBeNull()
    expect(sockets[2]!.closed).toBeNull()
    expect(
      (await command('/commands/open-lobby', { type: 'set-last-activity-at', lastActivityAt: 4, now: 4 })).status,
    ).toBe(200)
    expect(sockets[1]!.messages).toHaveLength(prior)
    expect(sockets[2]!.messages.length).toBeGreaterThan(0)
  } finally {
    sqlite.close()
  }
})
