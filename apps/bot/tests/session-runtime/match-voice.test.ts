import type { MatchVoiceState } from '../../src/session-runtime/match-voice.ts'
import type { SessionRecord } from '../../src/session-runtime/session-record.ts'
import type { VoiceSessionDescriptor, VoiceSessionView } from '@civup/session'
import { afterEach, expect, test } from 'bun:test'
import { CIVUP_INTERNAL_SECRET_HEADER } from '@civup/utils'
import { createAccountAdapter } from '../../src/services/account/adapter.ts'
import { DEFAULT_DRAFT_CONFIG } from '../../src/services/lobby/normalize.ts'
import { syncSocialProfile } from '../../src/services/social/profiles.ts'
import { MATCH_VOICE_KEY } from '../../src/session-runtime/match-voice.ts'
import { SessionDO } from '../../src/session-runtime/session-do.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createFakeDurableObjectState, createFakeSessionWebSocket } from '../helpers/session-runtime.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const originalFetch = globalThis.fetch
const held = new Set<() => void>(),
  running = new Set<Promise<unknown>>()
function gate() {
  let resolve!: () => void
  let released = false
  const promise = new Promise<void>(done => {
    resolve = done
  })
  const release = () => {
    released = true
    held.delete(release)
    resolve()
  }
  held.add(release)
  return {
    promise,
    release,
    get released() {
      return released
    },
  }
}
function track<T>(promise: Promise<T>) {
  running.add(promise)
  void promise.then(
    () => running.delete(promise),
    () => running.delete(promise),
  )
  return promise
}
afterEach(async () => {
  for (const release of held) release()
  await Promise.allSettled(running)
  globalThis.fetch = originalFetch
})
const host = '100000000000000001',
  player = '100000000000000002',
  spectator = '100000000000000003'
function record(): SessionRecord {
  return {
    id: 'synthetic-match',
    phase: 'open',
    version: 1,
    hostId: host,
    guildId: null,
    channelId: null,
    mode: '2v2',
    matchId: null,
    config: { ...DEFAULT_DRAFT_CONFIG, minRole: null, maxRole: null },
    roster: {
      participants: [host, player].map((playerId, slotIndex) => ({
        playerId,
        displayName: 'Player',
        avatarUrl: null,
        joinedAt: 1,
        slotIndex,
      })),
      slots: [host, player, null, null],
    },
    lastArrange: null,
    projectionState: { channelId: null, messageId: null, steamLobbyLink: null },
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: 1,
    closedAt: null,
  }
}
async function setup(extra = {}) {
  const state = createFakeDurableObjectState(),
    source = record()
  await state.storage.put('session-record', source)
  const room = new SessionDO(state, {
    CIVUP_SECRET: 'synthetic-secret',
    DISCORD_TOKEN: 'synthetic-bot',
    ...extra,
  } as never)
  const attempts = new Map<string, string>()
  const call = async (id: string, action: string, body: unknown = {}, actorExtras = {}): Promise<Response> => {
    if (action === 'admit' && !(body as { attemptId?: string }).attemptId) {
      const response = await call(id, 'descriptor')
      if (!response.ok) return response
      const descriptor = (await response.json()) as VoiceSessionDescriptor
      const attemptId = attempts.get(id) ?? crypto.randomUUID()
      attempts.set(id, attemptId)
      body = { ...(body as object), attemptId, expectedGeneration: descriptor.admissionGeneration }
    }
    return room.fetch(
      new Request('https://session.internal/voice', {
        method: 'POST',
        headers: { [CIVUP_INTERNAL_SECRET_HEADER]: 'synthetic-secret' },
        body: JSON.stringify({
          actor: { playerId: id, accountId: `account-${id}`, discordId: id, displayName: 'Player', ...actorExtras },
          action,
          body,
        }),
      }),
    )
  }
  const view = async (id = host) => (await (await call(id, 'view')).json()) as VoiceSessionView
  const native = async () =>
    call(host, 'venue', {
      requestId: crypto.randomUUID(),
      expectedRevision: (await view()).revision,
      venue: { kind: 'native' },
    })
  return { state, room, source, call, view, native }
}
function discord(
  options: { failMember?: string; failMemberAt?: number; uncertainCreate?: boolean; failRemoval?: boolean } = {},
) {
  const calls: { method: string; path: string }[] = []
  let created = 0
  let memberships = 0
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input)),
      method = init?.method ?? 'GET'
    expect(url.origin).toBe('https://discord.com')
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bot synthetic-bot')
    calls.push({ method, path: url.pathname })
    if (method === 'POST' && url.pathname === '/api/v10/lobbies') {
      created++
      if (options.uncertainCreate) throw new Error('Lost synthetic response')
      return Response.json({ id: `20000000000000000${created}`, members: [] })
    }
    if (method === 'PUT' && /\/members\//.test(url.pathname)) {
      memberships++
      return Response.json({
        id:
          memberships >= (options.failMemberAt ?? 1) && options.failMember
            ? options.failMember
            : url.pathname.split('/').at(-1),
      })
    }
    if (method === 'DELETE') return new Response(null, { status: options.failRemoval ? 503 : 204 })
    throw new Error('Unexpected synthetic Discord request')
  }) as typeof fetch
  return { calls, options }
}

test('public spectators receive real room permission without roster admission; browser views/socket state remain sanitized and personalized', async () => {
  const { state, source, room, call, view, native } = await setup()
  const http = discord()
  expect(
    (
      await call(
        player,
        'venue',
        { requestId: 'attempt-change', expectedRevision: 0, venue: { kind: 'native' } },
        { role: 'moderator' },
      )
    ).status,
  ).toBe(400)
  expect(
    (await call(player, 'venue', { requestId: 'attempt-change', expectedRevision: 0, venue: { kind: 'native' } }))
      .status,
  ).toBe(403)
  expect((await native()).status).toBe(200)
  const admitted = await call(spectator, 'admit', { requestId: 'spectator-join' })
  expect(admitted.status).toBe(200)
  const descriptor = (await admitted.json()) as VoiceSessionDescriptor
  expect(descriptor.admission).toBe('admitted')
  expect(descriptor.rooms.map(room => room.key)).toEqual(['all', 'team:0', 'team:1'])
  expect(descriptor.members).toMatchObject([{ playerId: spectator, role: 'spectator' }])
  expect((await state.storage.get<SessionRecord>('session-record'))!.roster).toEqual(source.roster)
  expect((await view(spectator)).canManage).toBe(false)
  expect((await view(host)).canManage).toBe(true)
  expect(JSON.stringify(await view(spectator))).not.toContain('lobbyId')
  const before = http.calls.length
  expect((await call(spectator, 'admit', { requestId: 'spectator-retry' })).status).toBe(200)
  expect(http.calls.length).toBe(before)
  const socket = createFakeSessionWebSocket()
  await room.onConnect(
    Object.assign(socket.connection, {
      id: 'spectator-socket',
      state: null,
      setState(value: unknown) {
        this.state = value
      },
    }) as never,
    {
      request: new Request('https://session.internal', {
        headers: { [CIVUP_INTERNAL_SECRET_HEADER]: 'synthetic-secret', 'X-CivUp-Activity-User-Id': spectator },
      }),
    },
  )
  const voice = socket.messages.find((message: any) => message.type === 'voice-state') as any
  expect(voice.voice.canManage).toBe(false)
  expect(JSON.stringify(voice)).not.toContain('discordId')
})

test('private lobbies admit spectators and reject forged identities and room IDs', async () => {
  const { state, source, call, native } = await setup()
  discord()
  source.config.closed = true
  await state.storage.put('session-record', source)
  expect((await native()).status).toBe(200)
  expect((await call(spectator, 'admit', { requestId: 'private-spectator' })).status).toBe(200)
  expect((await call(host, 'admit', { requestId: 'forged-join', discordId: spectator })).status).toBe(400)
  expect(
    (
      await call(host, 'venue', {
        requestId: 'forged-room',
        expectedRevision: ((await (await call(host, 'view')).json()) as VoiceSessionView).revision,
        venue: { kind: 'external', rooms: [{ key: 'team:9', url: 'https://discord.com/channels/1/2' }] },
      })
    ).status,
  ).toBe(400)
})

test('removal is denied durably before failed remote cleanup and survives a new SessionDO instance', async () => {
  const { state, call, native } = await setup()
  const http = discord({ failRemoval: true })
  await native()
  await call(spectator, 'admit', { requestId: 'spectator-join' })
  expect(
    (await call(player, 'moderate', { requestId: 'player-removal', targetPlayerId: host, reason: 'Not permitted' }))
      .status,
  ).toBe(403)
  expect(
    (
      await call(player, 'moderate', {
        requestId: 'spectator-removal',
        targetPlayerId: spectator,
        reason: 'Disrupting the conversation',
      })
    ).status,
  ).toBe(200)
  const stored = (await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!
  expect(stored.denied[spectator]).toBeDefined()
  expect(stored.cleanup).toHaveLength(3)
  const reloaded = new SessionDO(state, { CIVUP_SECRET: 'synthetic-secret', DISCORD_TOKEN: 'synthetic-bot' } as never)
  await reloaded.onAlarm()
  expect((await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!.cleanup).toHaveLength(3)
  const denied = await reloaded.fetch(
    new Request('https://session.internal/voice', {
      method: 'POST',
      headers: { [CIVUP_INTERNAL_SECRET_HEADER]: 'synthetic-secret' },
      body: JSON.stringify({
        actor: { playerId: spectator, accountId: `account-${spectator}`, discordId: spectator },
        action: 'admit',
        body: {
          requestId: 'readmission-attempt',
          attemptId: crypto.randomUUID(),
          expectedGeneration: ((await (await call(spectator, 'descriptor')).json()) as VoiceSessionDescriptor)
            .admissionGeneration,
        },
      }),
    }),
  )
  expect(denied.status).toBe(403)
  expect(await denied.json()).toMatchObject({ code: 'voice_removed' })
  http.options.failRemoval = false
  const pending = (await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!
  for (const item of pending.cleanup) item.nextRetryAt = 0
  await state.storage.put(MATCH_VOICE_KEY, pending)
  await new SessionDO(state, { CIVUP_SECRET: 'synthetic-secret', DISCORD_TOKEN: 'synthetic-bot' } as never).onAlarm()
  expect((await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!.cleanup).toHaveLength(0)
})

test('partial grants are not usable and uncertain creation never blindly duplicates a lobby', async () => {
  const { state, call, native } = await setup()
  const http = discord({ failMember: '100000000000000009', failMemberAt: 2 })
  await native()
  expect((await call(host, 'admit', { requestId: 'partial-admission' })).status).toBe(409)
  const descriptor = (await (await call(host, 'descriptor')).json()) as VoiceSessionDescriptor
  expect(descriptor.admission).toBe('none')
  expect(descriptor.rooms).toEqual([])
  expect((await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!.cleanup).toHaveLength(2)
  const next = await setup()
  const uncertain = discord({ uncertainCreate: true })
  await next.native()
  expect((await next.call(host, 'admit', { requestId: 'uncertain-create' })).status).toBe(409)
  expect((await next.call(host, 'admit', { requestId: 'uncertain-retry' })).status).toBe(409)
  expect(uncertain.calls.filter(call => call.method === 'POST')).toHaveLength(1)
  expect(http.calls.filter(call => call.method === 'PUT')).toHaveLength(2)
})

test('draft placement is a shared seat-derived epoch, persists through play, and resets only for a new draft; venue changes revoke native grants', async () => {
  const { state, source, call, view, native } = await setup()
  discord()
  await native()
  await call(host, 'admit', { requestId: 'host-admission' })
  const drafting = { ...source, phase: 'draft', matchId: source.id, frozenAt: 100 } as SessionRecord
  await state.storage.put('session-record', drafting)
  const first = await view()
  expect(first.placement?.roomsByPlayerId).toEqual({ [host]: 'team:0', [player]: 'team:0' })
  expect(JSON.stringify(first)).not.toContain('myTeamRoom')
  await state.storage.put('session-record', { ...drafting, phase: 'active' })
  expect((await view()).placement?.epoch).toBe(first.placement?.epoch)
  await state.storage.put('session-record', { ...source })
  expect((await view()).placement).toBeNull()
  await state.storage.put('session-record', { ...drafting, frozenAt: 200 })
  expect((await view()).placement?.epoch).not.toBe(first.placement?.epoch)
  const current = await view()
  expect(
    (
      await call(host, 'venue', {
        requestId: 'external-venue',
        expectedRevision: current.revision,
        venue: {
          kind: 'external',
          rooms: current.roomKeys.map(key => ({ key, url: 'https://discord.com/channels/1/2' })),
        },
      })
    ).status,
  ).toBe(200)
  const descriptor = (await (await call(host, 'descriptor')).json()) as VoiceSessionDescriptor
  expect(descriptor.rooms).toEqual([])
  expect(descriptor.admission).toBe('none')
  expect(descriptor.cleanupPending).toBe(true)
})

test('terminal transition commits without contacting Discord and leaves durable cleanup independent of publication', async () => {
  const { sqlite } = await createTestDatabase()
  const { state, source, room, call, native } = await setup({ DB: createSqliteD1Database(sqlite), KV: createTestKv() })
  for (const id of [host, player])
    sqlite.prepare('INSERT INTO players(id, display_name, created_at) VALUES (?,?,?)').run(id, 'Player', 1)
  sqlite
    .prepare('INSERT INTO matches(id, game_mode, status, created_at) VALUES (?,?,?,?)')
    .run(source.id, source.mode, 'completed', 1)
  try {
    const http = discord({ failRemoval: true })
    await native()
    await call(host, 'admit', { requestId: 'host-admission' })
    const before = http.calls.length
    await state.storage.put('session-record', { ...source, phase: 'active', matchId: source.id, frozenAt: 50 })
    const reported = await room.fetch(
      new Request('https://session.internal/commands/session-lifecycle', {
        method: 'POST',
        body: JSON.stringify({ type: 'mark-reported', matchId: source.id, at: 200 }),
      }),
    )
    expect(reported.status).toBe(200)
    expect((await state.storage.get<SessionRecord>('session-record'))!.phase).toBe('reported')
    expect(http.calls.length).toBe(before)
    expect((await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!.cleanup).toHaveLength(3)
    expect((await call(host, 'admit', { requestId: 'terminal-rejoin' })).status).toBe(409)
  } finally {
    sqlite.close()
  }
})

test('voice cleanup retries even while terminal publication is unavailable', async () => {
  const { state, source, room, call, native } = await setup()
  const http = discord({ failRemoval: true })
  await native()
  await call(host, 'admit', { requestId: 'host-admission' })
  await state.storage.put('session-record', { ...source, phase: 'active', matchId: source.id, frozenAt: 50 })
  const response = await room.fetch(
    new Request('https://session.internal/commands/session-lifecycle', {
      method: 'POST',
      body: JSON.stringify({ type: 'mark-reported', matchId: source.id, at: 200 }),
    }),
  )
  expect(response.status).toBe(503) // Existing publication correctly requires D1.
  const before = http.calls.length
  await room.onAlarm()
  expect(http.calls.slice(before).filter(call => call.method === 'DELETE')).toHaveLength(3)
  expect((await state.storage.get<SessionRecord>('session-record'))!.phase).toBe('reported')
  expect((await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!.cleanup).toHaveLength(3)
})

test('cancellation before delayed admission persists, while stale cancellation cannot remove a newer accepted attempt', async () => {
  const { state, call, native } = await setup(),
    http = discord()
  await native()
  const initial = (await (await call(host, 'descriptor')).json()) as VoiceSessionDescriptor
  const attemptA = {
    requestId: 'admission-attempt-a',
    attemptId: 'native-attempt-a',
    expectedGeneration: initial.admissionGeneration,
  }
  expect(
    (await call(host, 'leave', { attemptId: attemptA.attemptId, expectedGeneration: attemptA.expectedGeneration }))
      .status,
  ).toBe(200)
  const reloaded = new SessionDO(state, { CIVUP_SECRET: 'synthetic-secret', DISCORD_TOKEN: 'synthetic-bot' } as never)
  const delayed = await reloaded.fetch(
    new Request('https://session.internal/voice', {
      method: 'POST',
      headers: { [CIVUP_INTERNAL_SECRET_HEADER]: 'synthetic-secret' },
      body: JSON.stringify({
        actor: { playerId: host, accountId: `account-${host}`, discordId: host },
        action: 'admit',
        body: attemptA,
      }),
    }),
  )
  expect(delayed.status).toBe(409)
  expect((await call(host, 'admit', attemptA)).status).toBe(409)
  expect(http.calls).toHaveLength(0)
  const next = (await (await call(host, 'descriptor')).json()) as VoiceSessionDescriptor
  const attemptB = {
    requestId: 'admission-attempt-b',
    attemptId: 'native-attempt-b',
    expectedGeneration: next.admissionGeneration,
  }
  expect((await call(host, 'admit', attemptB)).status).toBe(200)
  const before = http.calls.length
  const stale = await call(host, 'leave', {
    attemptId: attemptA.attemptId,
    expectedGeneration: attemptA.expectedGeneration,
  })
  expect(stale.status).toBe(200)
  expect(await stale.json()).toMatchObject({ admission: 'admitted', admissionAttemptId: attemptB.attemptId })
  expect((await call(host, 'admit', attemptB)).status).toBe(200)
  expect((await call(host, 'admit', attemptA)).status).toBe(409)
  expect(http.calls.length).toBe(before)
  const prepared = (await (await call(host, 'descriptor')).json()) as VoiceSessionDescriptor
  const attemptC = {
    requestId: 'admission-attempt-c',
    attemptId: 'native-attempt-c',
    expectedGeneration: prepared.admissionGeneration,
  }
  expect(
    (await call(host, 'leave', { attemptId: attemptC.attemptId, expectedGeneration: attemptC.expectedGeneration }))
      .status,
  ).toBe(200)
  expect((await call(host, 'admit', attemptC)).status).toBe(409)
  expect(await (await call(host, 'descriptor')).json()).toMatchObject({
    admission: 'admitted',
    admissionAttemptId: attemptB.attemptId,
  })
  expect(http.calls.length).toBe(before)
})

test('saving the current voice arrangement does not revoke admissions or replace its rooms', async () => {
  const { call, view, native } = await setup(),
    http = discord()
  await native()
  const admitted = (await (await call(host, 'admit', { requestId: 'host-admission' })).json()) as VoiceSessionDescriptor
  const before = http.calls.length
  expect((await native()).status).toBe(200)
  expect(await (await call(host, 'descriptor')).json()).toMatchObject({ admission: 'admitted', rooms: admitted.rooms })
  expect((await view()).cleanupPending).toBe(false)
  expect(http.calls.length).toBe(before)
})

test('changing from Duel to teams revokes the old room set before admitting the new team rooms', async () => {
  const { state, source, call, native } = await setup()
  source.mode = '1v1'
  await state.storage.put('session-record', source)
  const http = discord()
  await native()
  const admitted = (await (await call(host, 'admit', { requestId: 'duel-admission' })).json()) as VoiceSessionDescriptor
  expect(admitted.rooms.map(room => room.key)).toEqual(['all'])
  const before = http.calls.length
  await state.storage.put('session-record', { ...source, mode: '2v2' })
  const changed = (await (await call(host, 'descriptor')).json()) as VoiceSessionDescriptor
  expect(changed.roomKeys).toEqual(['all', 'team:0', 'team:1'])
  expect(changed.admission).toBe('none')
  expect(changed.rooms).toEqual([])
  expect(changed.cleanupPending).toBe(true)
  expect(changed.admissionGeneration).not.toBe(admitted.admissionGeneration)
  expect(http.calls.length).toBe(before)
})

test('a transient voice-state write failure after a committed mode change schedules reconciliation without failing the match command', async () => {
  const { state, source, room, call, native } = await setup()
  const http = discord()
  await native()
  expect((await call(spectator, 'admit', { requestId: 'spectator-admission' })).status).toBe(200)
  const before = http.calls.length
  const originalPut = state.storage.put.bind(state.storage)
  let fail = true
  state.storage.put = (async (key: string, value: unknown) => {
    if (key === MATCH_VOICE_KEY && fail) {
      fail = false
      throw new Error('Synthetic voice persistence outage')
    }
    return originalPut(key, value)
  }) as typeof state.storage.put
  try {
    const response = await room.fetch(
      new Request('https://session.internal/commands/open-lobby', {
        method: 'POST',
        body: JSON.stringify({
          type: 'change-mode',
          mode: '1v1',
          draftConfig: source.config,
          minRole: null,
          maxRole: null,
          slots: [host, player],
        }),
      }),
    )
    expect(response.status).toBe(200)
    expect((await state.storage.get<SessionRecord>('session-record'))!.mode).toBe('1v1')
    expect(http.calls.length).toBe(before)
    expect(await state.storage.getAlarm()).toBeGreaterThan(0)
    await new SessionDO(state, { CIVUP_SECRET: 'synthetic-secret', DISCORD_TOKEN: 'synthetic-bot' } as never).onAlarm()
    const stored = (await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!
    expect(stored.admissions[spectator]).toBeUndefined()
    expect(http.calls.slice(before).filter(call => call.method === 'DELETE')).toHaveLength(3)
  } finally {
    state.storage.put = originalPut
  }
})

test('changing the label preserves voice admission for spectators and former players', async () => {
  const { state, source, room, call, native } = await setup()
  discord()
  await native()
  const first = (await (await call(spectator, 'descriptor')).json()) as VoiceSessionDescriptor
  const original = {
    requestId: 'spectator-admission',
    attemptId: 'native-spectator-attempt',
    expectedGeneration: first.admissionGeneration,
  }
  expect((await call(spectator, 'admit', original)).status).toBe(200)
  expect((await call(player, 'admit', { requestId: 'player-admission' })).status).toBe(200)
  const spectatorSocket = createFakeSessionWebSocket({
    id: 'spectator-socket',
    sessionId: source.id,
    playerId: spectator,
    kind: 'draft',
    connectedAt: 1,
  })
  Object.assign(spectatorSocket.connection, { id: 'spectator-socket', state: { playerId: spectator } })
  state.acceptWebSocket(spectatorSocket.connection)
  const mutate = (input: unknown) =>
    room.fetch(
      new Request('https://session.internal/commands/open-lobby', { method: 'POST', body: JSON.stringify(input) }),
    )
  expect((await mutate({ type: 'set-member-player-ids', memberPlayerIds: [host] })).status).toBe(200)
  const publicDescriptor = (await (await call(player, 'descriptor')).json()) as VoiceSessionDescriptor
  const before = (await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!
  expect(publicDescriptor.admission).toBe('admitted')
  expect(publicDescriptor.members.find(member => member.playerId === player)?.role).toBe('spectator')
  expect((await mutate({ type: 'set-draft-config', draftConfig: { ...source.config, closed: true } })).status).toBe(200)
  const stored = (await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!
  expect(stored.admissions[player]).toBeDefined()
  expect(stored.admissions[spectator]).toBeDefined()
  expect(stored.cleanup).toHaveLength(0)
  expect(stored.attempts[spectator]).toEqual(before.attempts[spectator])
  expect(spectatorSocket.messages.findLast((message: any) => message.type === 'voice-state')).toMatchObject({
    type: 'voice-state',
    voice: { removed: false, canJoin: true, venue: { kind: 'native' } },
  })
  expect((await call(spectator, 'admit', original)).status).toBe(200)
})

test('a crashed membership PUT leaves a durable intended grant and earliest-alarm recovery; cancellation compensates unknown permissions', async () => {
  const { state, source, call, native } = await setup()
  const requests: string[] = []
  const blocked = gate()
  let putStarted: (() => void) | undefined
  const observedPut = new Promise<void>(resolve => {
    putStarted = resolve
  })
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    requests.push(`${init?.method} ${url}`)
    if (init?.method === 'POST') return Response.json({ id: '200000000000000001' })
    if (init?.method === 'PUT') {
      putStarted!()
      await blocked.promise
      return Response.json({ id: host })
    }
    return new Response(null, { status: 204 })
  }) as typeof fetch
  await native()
  const initial = (await (await call(host, 'descriptor')).json()) as VoiceSessionDescriptor
  const input = {
    requestId: 'journaled-admission',
    attemptId: 'journaled-native-attempt',
    expectedGeneration: initial.admissionGeneration,
  }
  const pending = track(call(host, 'admit', input))
  await observedPut
  const journal = structuredClone((await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!)
  expect(journal.admissions[host]!.grants).toEqual(['200000000000000001'])
  expect(journal.admissions[host]!.uncertain).toEqual(['200000000000000001'])
  expect(await state.storage.getAlarm()).toBeGreaterThan(0)
  // Copy only durable state into a replacement context: no old actor continuation survives eviction.
  const recoveredState = createFakeDurableObjectState()
  await recoveredState.storage.put('session-record', source)
  await recoveredState.storage.put(MATCH_VOICE_KEY, journal)
  const recovered = new SessionDO(recoveredState, {
    CIVUP_SECRET: 'synthetic-secret',
    DISCORD_TOKEN: 'synthetic-bot',
  } as never)
  const cancelled = await recovered.fetch(
    new Request('https://session.internal/voice', {
      method: 'POST',
      headers: { [CIVUP_INTERNAL_SECRET_HEADER]: 'synthetic-secret' },
      body: JSON.stringify({
        actor: { playerId: host, accountId: `account-${host}`, discordId: host },
        action: 'leave',
        body: { attemptId: input.attemptId, expectedGeneration: input.expectedGeneration },
      }),
    }),
  )
  expect(cancelled.status).toBe(200)
  expect((await recoveredState.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!.cleanup).toHaveLength(1)
  await recovered.onAlarm()
  // Recovery retires/deletes the lobby itself; time alone never settles the unknown membership PUT.
  expect((await recoveredState.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!.cleanup).toHaveLength(0)
  expect((await recoveredState.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!.rooms).toEqual([])
  expect(requests.some(request => request.startsWith('DELETE '))).toBe(true)
  const alarmState = createFakeDurableObjectState()
  const overdueJournal = structuredClone(journal)
  overdueJournal.admissions[host]!.pendingAt = 0
  await alarmState.storage.put('session-record', source)
  await alarmState.storage.put(MATCH_VOICE_KEY, overdueJournal)
  const alarmRecovered = new SessionDO(alarmState, {
    CIVUP_SECRET: 'synthetic-secret',
    DISCORD_TOKEN: 'synthetic-bot',
  } as never)
  await alarmRecovered.onAlarm()
  const afterAlarm = (await alarmState.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!
  expect(afterAlarm.admissions[host]).toBeUndefined()
  expect(afterAlarm.cleanup).toHaveLength(0)
  expect(afterAlarm.attempts[host]!.current).toBeNull()
  expect(afterAlarm.attempts[host]!.generation).not.toBe(input.expectedGeneration)
  blocked.release()
  await pending // Finish the abandoned, isolated test context; it cannot overwrite recovered storage.
})

test('venue authority rechecks the current app moderator role rather than supplied role or a prior successful request', async () => {
  const { sqlite } = await createTestDatabase()
  const db = createSqliteD1Database(sqlite),
    adapter = createAccountAdapter(db)
  const user = await adapter.createUser({ name: 'Moderator' })
  await adapter.linkAccount({ userId: user.id, provider: 'discord', providerAccountId: spectator })
  sqlite.prepare('UPDATE auth_users SET role=? WHERE id=?').run('moderator', user.id)
  const { call, view } = await setup({ DB: db })
  try {
    const before = await view(spectator)
    expect(before.canManage).toBe(true)
    expect(
      (
        await call(spectator, 'venue', {
          requestId: 'moderator-venue-change',
          expectedRevision: before.revision,
          venue: { kind: 'native' },
        })
      ).status,
    ).toBe(200)
    sqlite.prepare('UPDATE auth_users SET role=? WHERE id=?').run('user', user.id)
    const after = await view(spectator)
    expect(after.canManage).toBe(false)
    expect(
      (
        await call(spectator, 'venue', {
          requestId: 'former-moderator-change',
          expectedRevision: after.revision,
          venue: { kind: 'disabled' },
        })
      ).status,
    ).toBe(403)
  } finally {
    sqlite.close()
  }
})

test('remote Retry-After blocks repeated creation attempts without sleeping inside the session queue', async () => {
  const { call, native } = await setup()
  let requests = 0
  globalThis.fetch = (async () => {
    requests++
    return Response.json({ retry_after: 120 }, { status: 429 })
  }) as typeof fetch
  await native()
  const first = await call(host, 'admit', { requestId: 'rate-limited-admission' })
  expect(first.status).toBe(429)
  expect(Number(first.headers.get('Retry-After'))).toBeGreaterThan(100)
  expect((await call(host, 'admit', { requestId: 'rate-limited-retry' })).status).toBe(429)
  expect(requests).toBe(1)
  // Ordinary match reads remain immediately available; no retry delay holds the queue.
  expect((await call(host, 'view')).status).toBe(200)
})

function operationModel(
  options: {
    holdCreate?: boolean
    holdGrant?: boolean
    holdSecondGrant?: boolean
    holdDelete?: boolean
    loseGrant?: boolean
  } = {},
) {
  const entered = gate(),
    release = gate()
  const secondEntered = gate(),
    secondRelease = gate()
  const lobbies = new Map<string, Set<string>>(),
    deleted = new Set<string>(),
    calls: string[] = []
  let created = 0,
    grantHeld = false,
    deleteHeld = false
  let lateApply: (() => boolean) | undefined
  let grantCount = 0
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname,
      method = init?.method ?? 'GET'
    calls.push(`${method} ${path}`)
    if (method === 'POST' && path === '/api/v10/lobbies') {
      const id = (200000000000000000n + BigInt(++created)).toString()
      lobbies.set(id, new Set())
      if (created === 1 && options.holdCreate) {
        entered.release()
        await release.promise
      }
      return Response.json({ id })
    }
    const match = path.match(/\/lobbies\/([^/]+)(?:\/members\/([^/]+))?$/)
    if (!match) throw new Error('Unexpected synthetic lobby request')
    const lobbyId = match[1]!,
      discordId = match[2]
    if (method === 'PUT' && discordId) {
      const grantNumber = ++grantCount
      const apply = () => {
        const members = lobbies.get(lobbyId)
        if (!members) return false
        members.add(discordId)
        return true
      }
      if (!grantHeld && (options.holdGrant || options.loseGrant)) {
        grantHeld = true
        lateApply = apply
        entered.release()
        if (options.loseGrant) throw new Error('Synthetic lost PUT response; server operation is unresolved')
        await release.promise
      }
      if (grantNumber === 2 && options.holdSecondGrant) {
        secondEntered.release()
        await secondRelease.promise
      }
      apply()
      // Even a late successful response must not restore superseded authority.
      return Response.json({ id: discordId })
    }
    if (method === 'DELETE') {
      if (!deleteHeld && options.holdDelete) {
        deleteHeld = true
        entered.release()
        await release.promise
      }
      if (discordId) lobbies.get(lobbyId)?.delete(discordId)
      else {
        lobbies.delete(lobbyId)
        deleted.add(lobbyId)
      }
      return new Response(null, { status: 204 })
    }
    throw new Error('Unexpected synthetic lobby operation')
  }) as typeof fetch
  return {
    entered,
    release,
    secondEntered,
    secondRelease,
    lobbies,
    deleted,
    calls,
    applyUnresolvedGrant: () => lateApply!(),
  }
}

test.each(['replay', 'restart', 'capacity'] as const)(
  'committed chat removal recovers voice revocation through %s without blocking chat delivery',
  async recovery => {
    const { sqlite } = await createTestDatabase(),
      db = createSqliteD1Database(sqlite)
    const env = { DB: db, CIVUP_SECRET: 'synthetic-secret', DISCORD_TOKEN: 'synthetic-bot' }
    const { state, source, room, call, native } = await setup({ DB: db })
    const http = discord()
    try {
      for (const id of [host, spectator]) {
        sqlite.run('INSERT INTO players(id,display_name,created_at) VALUES (?,?,0)', [id, 'Player'])
        await syncSocialProfile(db, { playerId: id, username: 'player', displayName: 'Player', avatarUrl: null })
      }
      await native()
      expect((await call(spectator, 'admit', { requestId: 'chat-removed-admission' })).status).toBe(200)
      const sockets = [host, spectator].map(id =>
        createFakeSessionWebSocket({ id, sessionId: source.id, playerId: id, kind: 'draft', connectedAt: 1 }),
      )
      for (const socket of sockets) state.acceptWebSocket(socket.connection)
      let active = room
      if (recovery === 'capacity') {
        const stored = (await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!
        stored.denied = Object.fromEntries(
          Array.from({ length: 128 }, (_, index) => [
            (100000000000010000n + BigInt(index)).toString(),
            { actor: host, reason: 'Synthetic denial', at: 1 },
          ]),
        )
        await state.storage.put(MATCH_VOICE_KEY, stored)
        active = new SessionDO(state, env as never)
      }
      const originalPut = state.storage.put.bind(state.storage)
      let fail = recovery !== 'capacity'
      state.storage.put = (async (key: string, value: unknown) => {
        if (key === MATCH_VOICE_KEY && fail) {
          fail = false
          throw new Error('Synthetic optional voice write failure')
        }
        return originalPut(key, value)
      }) as typeof state.storage.put
      const command = {
        type: 'chat-moderate',
        sequence: 1,
        action: 'remove',
        targetId: spectator,
        reason: 'Removed spectator',
      }
      const remove = () =>
        active.fetch(
          new Request('https://session.internal/social/chat', {
            method: 'POST',
            headers: { [CIVUP_INTERNAL_SECRET_HEADER]: 'synthetic-secret', 'X-CivUp-Activity-User-Id': host },
            body: JSON.stringify(command),
          }),
        )
      expect((await remove()).status).toBe(200)
      expect(sockets[1]!.closed?.code).toBe(4403)
      expect(
        sockets[0]!.messages.some(
          (message: any) => message.type === 'chat-moderated' && message.targetId === spectator,
        ),
      ).toBe(true)
      if (recovery !== 'capacity') {
        expect((await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!.admissions[spectator]?.ready).toBe(true)
        expect(await state.storage.getAlarm()).toBeGreaterThan(0)
      }
      if (recovery === 'replay')
        expect(await (await remove()).json()).toMatchObject({ type: 'chat-ack', alreadyApplied: true })
      active = new SessionDO(state, env as never)
      await active.onAlarm()
      const stored = (await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!
      expect(stored.admissions[spectator]).toBeUndefined()
      expect(stored.cleanup).toEqual([])
      expect(http.calls.filter(request => request.method === 'DELETE')).toHaveLength(3)
      if (recovery === 'capacity') expect(Object.keys(stored.denied)).toHaveLength(128)
      expect(new TextEncoder().encode(JSON.stringify(stored)).length).toBeLessThan(100_000)
      const descriptor = await active.fetch(
        new Request('https://session.internal/voice', {
          method: 'POST',
          headers: { [CIVUP_INTERNAL_SECRET_HEADER]: 'synthetic-secret' },
          body: JSON.stringify({
            actor: { playerId: spectator, accountId: `account-${spectator}`, discordId: spectator },
            action: 'descriptor',
            body: {},
          }),
        }),
      )
      expect(await descriptor.json()).toMatchObject({ admission: 'denied', removed: true, canJoin: false, rooms: [] })
      state.storage.put = originalPut
    } finally {
      sqlite.close()
    }
  },
)

test.each(['grant', 'cleanup'] as const)(
  'label changes complete while provider %s is held outside the canonical queue',
  async boundary => {
    const { state, source, room, call, native } = await setup()
    const http = operationModel({ holdGrant: boundary === 'grant', holdDelete: boundary === 'cleanup' })
    await native()
    let work: Promise<unknown>
    if (boundary === 'grant') work = track(call(spectator, 'admit', { requestId: 'held-admission' }))
    else {
      const descriptor = (await (
        await call(spectator, 'admit', { requestId: 'settled-admission' })
      ).json()) as VoiceSessionDescriptor
      expect(
        (
          await call(spectator, 'leave', {
            attemptId: descriptor.admissionAttemptId,
            expectedGeneration: descriptor.admissionGeneration,
          })
        ).status,
      ).toBe(200)
      work = track(room.onAlarm())
    }
    await http.entered.promise
    // Both paths share this actual canonical mutation, not a timing constant or a second queue model.
    const changed = await room.fetch(
      new Request('https://session.internal/commands/open-lobby', {
        method: 'POST',
        body: JSON.stringify({ type: 'set-draft-config', draftConfig: { ...source.config, closed: true } }),
      }),
    )
    expect(changed.status).toBe(200)
    expect((await state.storage.get<SessionRecord>('session-record'))!.config.closed).toBe(true)
    expect(http.release.released).toBe(false)
    http.release.release()
    await work
    const stored = (await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!
    expect(Boolean(stored.admissions[spectator])).toBe(boundary === 'grant')
  },
)

test('a failed final ready write cannot publish admission or retain the ready fast path after cleanup', async () => {
  const { state, room, call, native } = await setup(),
    http = operationModel()
  await native()
  const initial = (await (await call(host, 'descriptor')).json()) as VoiceSessionDescriptor
  const input = {
    requestId: 'final-ready-attempt',
    attemptId: 'final-ready-native-attempt',
    expectedGeneration: initial.admissionGeneration,
  }
  const originalPut = state.storage.put.bind(state.storage)
  let failed = false
  state.storage.put = (async (key: string, value: unknown) => {
    if (
      key === MATCH_VOICE_KEY &&
      !failed &&
      Object.values((value as MatchVoiceState).admissions).some(member => member.ready)
    ) {
      failed = true
      throw new Error('Synthetic final admission write failure')
    }
    return originalPut(key, value)
  }) as typeof state.storage.put
  expect((await call(host, 'admit', input)).status).toBe(503)
  expect(failed).toBe(true)
  expect(await (await call(host, 'descriptor')).json()).toMatchObject({
    admission: 'none',
    rooms: [],
    cleanupPending: true,
  })
  const before = http.calls.filter(request => request.startsWith('PUT ')).length
  expect((await call(host, 'admit', input)).status).toBe(409)
  expect(http.calls.filter(request => request.startsWith('PUT '))).toHaveLength(before)
  await room.onAlarm()
  expect(await (await call(host, 'descriptor')).json()).toMatchObject({ admission: 'none', rooms: [] })
  const fresh = (await (await call(host, 'descriptor')).json()) as VoiceSessionDescriptor
  const retried = await call(host, 'admit', {
    requestId: 'new-ready-attempt',
    attemptId: 'new-ready-native-attempt',
    expectedGeneration: fresh.admissionGeneration,
  })
  expect(retried.status).toBe(200)
  expect(await retried.json()).toMatchObject({ admission: 'admitted' })
  const stored = (await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!.admissions[host]!
  expect(stored.ready).toBe(true)
  expect(stored.grants).toHaveLength(3)
  expect(stored.uncertain).toEqual([])
  state.storage.put = originalPut
})

test('an unresolved PUT applied after cleanup cannot recreate a retired lobby or return active authority', async () => {
  const { state, room, call, native } = await setup(),
    http = operationModel({ loseGrant: true })
  await native()
  expect((await call(player, 'admit', { requestId: 'unresolved-admission' })).status).toBe(409)
  const oldLobby = [...http.lobbies.keys()][0]!
  expect(
    (
      await call(host, 'moderate', {
        requestId: 'deny-unresolved-member',
        targetPlayerId: player,
        reason: 'Removed from voice',
      })
    ).status,
  ).toBe(200)
  expect((await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!.cleanup).toMatchObject([
    { lobbyId: oldLobby, discordId: null },
  ])
  await room.onAlarm()
  expect(http.deleted.has(oldLobby)).toBe(true)
  expect(http.applyUnresolvedGrant()).toBe(false)
  expect(http.lobbies.has(oldLobby)).toBe(false)
  expect((await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!.cleanup).toEqual([])
  expect(await (await call(player, 'descriptor')).json()).toMatchObject({ admission: 'denied', rooms: [] })
})

test.each([false, true])(
  'late retired A preserves B while B is still joining (completion write failure: %s)',
  async failCompletion => {
    const { state, room, call, native } = await setup(),
      http = operationModel({ holdGrant: true, holdSecondGrant: true })
    await native()
    const initial = (await (await call(host, 'descriptor')).json()) as VoiceSessionDescriptor
    const attemptA = {
      requestId: 'inflight-admission-a',
      attemptId: 'inflight-native-a',
      expectedGeneration: initial.admissionGeneration,
    }
    const first = track(call(host, 'admit', attemptA))
    await http.entered.promise
    const oldLobby = [...http.lobbies.keys()][0]!
    expect(
      (await call(host, 'leave', { attemptId: attemptA.attemptId, expectedGeneration: attemptA.expectedGeneration }))
        .status,
    ).toBe(200)
    await room.onAlarm()
    expect(http.deleted.has(oldLobby)).toBe(true)
    const fresh = (await (await call(host, 'descriptor')).json()) as VoiceSessionDescriptor
    const attemptB = {
      requestId: 'inflight-admission-b',
      attemptId: 'inflight-native-b',
      expectedGeneration: fresh.admissionGeneration,
    }
    const joining = track(call(host, 'admit', attemptB))
    await http.secondEntered.promise
    const reservation = (await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!.operation!
    expect(reservation.kind).toBe('grant')
    expect(http.secondRelease.released).toBe(false)
    const originalPut = state.storage.put.bind(state.storage)
    let failed = false
    state.storage.put = (async (key: string, value: unknown) => {
      if (key === MATCH_VOICE_KEY && failCompletion && !failed) {
        failed = true
        throw new Error('Synthetic late completion persistence failure')
      }
      return originalPut(key, value)
    }) as typeof state.storage.put
    http.release.release()
    expect((await first).status).toBe(failCompletion ? 503 : 409)
    const afterLate = (await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!
    expect(afterLate.cleanup).toEqual([])
    expect(afterLate.operation).toEqual(reservation)
    expect(afterLate.admissions[host]!.ready).toBe(false)
    expect(failed).toBe(failCompletion)
    state.storage.put = originalPut
    http.secondRelease.release()
    const second = await joining
    expect(second.status).toBe(200)
    const admitted = (await second.json()) as VoiceSessionDescriptor
    expect(admitted.admission).toBe('admitted')
    expect(admitted.rooms.some(room => room.lobbyId === oldLobby)).toBe(false)
    const after = (await (await call(host, 'descriptor')).json()) as VoiceSessionDescriptor
    expect(after.admission).toBe('admitted')
    expect(after.admissionAttemptId).toBe(attemptB.attemptId)
    expect(after.rooms).toEqual(admitted.rooms)
    expect((await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!.admissions[host]!.grants).toEqual(
      admitted.rooms.map(room => room.lobbyId),
    )
    expect(http.lobbies.has(oldLobby)).toBe(false)
  },
)

test('cancelling an unstarted attempt fences its POST without cancelling another in-flight active admission', async () => {
  const { call, native } = await setup(),
    http = operationModel({ holdGrant: true })
  await native()
  const initial = (await (await call(host, 'descriptor')).json()) as VoiceSessionDescriptor
  const active = {
    requestId: 'active-admission-a',
    attemptId: 'active-native-a',
    expectedGeneration: initial.admissionGeneration,
  }
  const pending = track(call(host, 'admit', active))
  await http.entered.promise
  const prepared = (await (await call(host, 'descriptor')).json()) as VoiceSessionDescriptor
  const cancelled = {
    requestId: 'unstarted-admission-b',
    attemptId: 'unstarted-native-b',
    expectedGeneration: prepared.admissionGeneration,
  }
  expect(
    (await call(host, 'leave', { attemptId: cancelled.attemptId, expectedGeneration: cancelled.expectedGeneration }))
      .status,
  ).toBe(200)
  expect((await call(host, 'admit', cancelled)).status).toBe(409)
  http.release.release()
  expect((await pending).status).toBe(200)
  expect(await (await call(host, 'descriptor')).json()).toMatchObject({
    admission: 'admitted',
    admissionAttemptId: active.attemptId,
  })
})

test('a late CREATE still journals its previously unknown lobby after venue retirement', async () => {
  const { state, room, call, view, native } = await setup(),
    http = operationModel({ holdCreate: true })
  await native()
  const joining = track(call(host, 'admit', { requestId: 'late-created-admission' }))
  await http.entered.promise
  const oldLobby = [...http.lobbies.keys()][0]!
  expect((await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!.rooms.some(room => room.id === oldLobby)).toBe(
    false,
  )
  expect(
    (
      await call(host, 'venue', {
        requestId: 'retire-pending-create',
        expectedRevision: (await view()).revision,
        venue: { kind: 'disabled' },
      })
    ).status,
  ).toBe(200)
  expect((await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!.cleanup).toEqual([])
  http.release.release()
  expect((await joining).status).toBe(409)
  expect((await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!.cleanup).toMatchObject([
    { lobbyId: oldLobby, discordId: null },
  ])
  expect(await (await call(host, 'descriptor')).json()).toMatchObject({ admission: 'none', rooms: [] })
  await room.onAlarm()
  expect(http.deleted.has(oldLobby)).toBe(true)
  expect((await state.storage.get<MatchVoiceState>(MATCH_VOICE_KEY))!.cleanup).toEqual([])
})
