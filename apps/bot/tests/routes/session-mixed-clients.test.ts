import type { Env } from '../../src/env.ts'
import type { Connection } from '../../src/session-runtime/socket-server.ts'
import type { CompetitiveTier } from '@civup/game'
import { afterEach, expect, test } from 'bun:test'
import { SESSION_COOKIE_NAME } from '@rttnd/gau/core'
import { and, eq, isNull } from 'drizzle-orm'
import {
  divisionRankPolicies,
  divisionRankSources,
  divisionRankStates,
  playerRatings,
  players,
  seasons,
  sessionDirectoryMembers,
  tournamentMatches,
  tournamentPlayers,
  tournaments,
} from '@civup/db'
import { allLeaderIds } from '@civup/game'
import { CIVUP_ACTIVITY_USER_ID_HEADER, CIVUP_INTERNAL_SECRET_HEADER, createSessionAccessToken } from '@civup/utils'
import { bridgeAccountSocketRequest } from '../../src/routes/account.ts'
import { createAccountAdapter } from '../../src/services/account/adapter.ts'
import { createAccountAuth } from '../../src/services/account/auth.ts'
import { createLobby } from '../../src/services/lobby/index.ts'
import { currentRankAssignmentsKey } from '../../src/services/ranked/role-sync.ts'
import { getRankedRoleConfig } from '../../src/services/ranked/roles.ts'
import { createTournamentMatchLink } from '../../src/services/tournament/index.ts'
import { ROOM_RECORD_KEY } from '../../src/session-runtime/draft-room-domain.ts'
import {
  getSessionRecord,
  runSessionOpenLobbyCommand,
  runSessionProjectionCommand,
  startSessionDraft,
} from '../../src/session-runtime/session-do-client.ts'
import { hashStandaloneIntent } from '../../src/session-runtime/standalone-admission.ts'
import { createBotTestApp, createExecutionContextHarness } from '../helpers/app-harness.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { setRankProof } from '../helpers/rank-proof.ts'
import { createTestSessionNamespace } from '../helpers/session-runtime.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const ids = [
  '100000000000000001',
  '100000000000000002',
  '100000000000000003',
  '100000000000000004',
  '100000000000000005',
] as const
const guild = 'match-context'
const origin = 'https://app.example'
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
    ALLOWED_DISCORD_GUILD_ID: 'other-context',
    DISCORD_APPLICATION_ID: 'application',
    DISCORD_CLIENT_SECRET: 'synthetic-provider-secret',
    ACCOUNT_AUTH_SECRET: 'synthetic-account-secret-used-only-for-tests',
    ACCOUNT_APP_ONLY: 'false',
    ACCOUNT_PUBLIC_ORIGIN: origin,
    ACCOUNT_TRUSTED_ORIGINS: 'http://tauri.localhost',
  } as Env['Bindings']
  const namespace = createTestSessionNamespace(env)
  env.SessionDO = namespace
  const adapter = createAccountAdapter(env.DB)
  const auth = createAccountAuth(env)!.auth
  const tokens = new Map<string, string>()
  for (const id of ids) {
    const user = await adapter.createUser({ name: `Player ${id.slice(-1)}` })
    await adapter.linkAccount({ userId: user.id, provider: 'discord', providerAccountId: id })
    tokens.set(id, await auth.createSession(user.id))
  }
  const headers = (id: string, transport: 'web' | 'desktop' | 'activity' = 'web'): HeadersInit => ({
    'Content-Type': 'application/json',
    ...(transport === 'web'
      ? { Cookie: `${SESSION_COOKIE_NAME}=${tokens.get(id)}`, Origin: origin }
      : transport === 'desktop'
        ? { Authorization: `Bearer ${tokens.get(id)}`, Origin: 'http://tauri.localhost' }
        : {
            [CIVUP_INTERNAL_SECRET_HEADER]: 'secret',
            [CIVUP_ACTIVITY_USER_ID_HEADER]: id,
            'x-civup-activity-display-name': `Player ${id.slice(-1)}`,
          }),
  })
  const app = createBotTestApp()
  const context = createExecutionContextHarness()
  const request = (path: string, id: string, body?: unknown, transport: 'web' | 'desktop' | 'activity' = 'web') =>
    app.request(
      `${origin}${path}`,
      {
        method: body === undefined ? 'GET' : 'POST',
        headers: headers(id, transport),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      env,
      context.executionCtx,
    )
  const createGuild = async (mode: '1v1' | 'ffa' = '1v1') =>
    createLobby(env.KV, {
      mode,
      guildId: guild,
      hostId: ids[0],
      channelId: 'match-channel',
      sessionNamespace: namespace,
      gameSettings: {
        schemaVersion: 1,
        policyVersion: 1,
        revision: 1,
        playType: 'normal',
        ruleset: 'standard',
        values: {},
      },
      queueEntries: [{ playerId: ids[0], displayName: 'Host', avatarUrl: null, joinedAt: Date.now() }],
    })
  let network = 0
  const networkCalls: string[] = []
  globalThis.fetch = (async input => {
    network++
    networkCalls.push(String(input instanceof Request ? input.url : input))
    throw new Error('Synthetic unavailable optional Discord delivery')
  }) as typeof fetch
  const socketRequest = async (
    id: string,
    sessionId: string,
    transport: 'web' | 'desktop' | 'activity' = 'desktop',
  ) => {
    const requestHeaders = new Headers(headers(id, transport))
    requestHeaders.set('Upgrade', 'websocket')
    const raw = new Request(`${origin}/parties/session/${sessionId}`, { headers: requestHeaders })
    const bridged = await bridgeAccountSocketRequest(raw, env)
    expect(bridged instanceof Response).toBe(false)
    return (bridged as Request) ?? raw
  }
  return {
    db,
    env,
    namespace,
    request,
    createGuild,
    socketRequest,
    network: () => network,
    networkCalls,
    async close() {
      await context.flushBackgroundTasks()
      sqlite.close()
    },
  }
}

function connection() {
  let closed: number | null = null
  const messages: any[] = []
  const socket = {
    id: crypto.randomUUID(),
    readyState: 1,
    state: null,
    setState(state: unknown) {
      this.state = state as null
      return state
    },
    send(message: string) {
      messages.push(JSON.parse(message))
    },
    close(code: number) {
      closed = code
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

test('browser, desktop and Activity share a guild-backed session without server membership or a room token', async () => {
  const h = await setup()
  try {
    const lobby = await h.createGuild()
    for (const transport of ['web', 'desktop', 'activity'] as const) {
      const read = await h.request(`/api/sessions/${lobby.id}`, ids[1], undefined, transport)
      expect(read.status).toBe(200)
      expect(await read.json()).toMatchObject({
        session: { sessionId: lobby.id, hostId: ids[0] },
        lobby: { id: lobby.id },
        socketPath: `/parties/session/${lobby.id}`,
        sessionAccessToken: null,
      })
    }
    const listed = (await (await h.request('/api/sessions', ids[1])).json()) as any
    expect(listed.sessions.map((row: any) => row.sessionId)).toContain(lobby.id)
    const publicObserver = connection()
    await h.namespace
      .__getRoom(lobby.id)
      .onConnect(publicObserver.socket, { request: await h.socketRequest(ids[2], lobby.id, 'activity') })
    expect(publicObserver.closed).toBeNull()
    expect(publicObserver.messages.some(message => message.type === 'lobby')).toBe(true)
    h.namespace.__replaceWebSockets(lobby.id, [publicObserver.socket])
    const created = await h.request('/api/sessions', ids[1], { mode: '1v1', requestId: 'request-source' })
    const source = ((await created.json()) as any).session.sessionId
    const joined = await h.request(`/api/sessions/${lobby.id}/join`, ids[1], {}, 'desktop')
    expect(joined.status).toBe(200)
    expect(await joined.json()).toMatchObject({
      session: { sessionId: lobby.id },
      socketPath: `/parties/session/${lobby.id}`,
      sessionAccessToken: null,
    })
    expect((await getSessionRecord(h.namespace, source))?.phase).toBe('cancelled')
    await runSessionOpenLobbyCommand(h.namespace, lobby.id, { type: 'set-host', hostId: ids[1] })
    expect(
      (await h.request('/api/lobby/1v1/config', ids[0], { userId: ids[0], lobbyId: lobby.id, hiddenDraft: true }))
        .status,
    ).toBe(403)
    expect(
      (
        await h.request(
          '/api/lobby/1v1/config',
          ids[1],
          { userId: ids[1], lobbyId: lobby.id, hiddenDraft: true, closed: true },
          'desktop',
        )
      ).status,
    ).toBe(200)
    expect(publicObserver.closed).toBeNull()
    expect((await h.request(`/api/sessions/${lobby.id}`, ids[2], undefined, 'activity')).status).toBe(200)
    const outsider = connection()
    await h.namespace
      .__getRoom(lobby.id)
      .onConnect(outsider.socket, { request: await h.socketRequest(ids[2], lobby.id) })
    expect(outsider.closed).toBeNull()
    const anonymous = connection()
    await h.namespace
      .__getRoom(lobby.id)
      .onConnect(anonymous.socket, { request: new Request(`${origin}/parties/session/${lobby.id}?userId=${ids[1]}`) })
    expect(anonymous.closed).toBe(4401)
    await startSessionDraft(h.namespace, lobby.id, { hostId: ids[1] })
    const host = connection()
    const room = h.namespace.__getRoom(lobby.id)
    await room.onConnect(host.socket, { request: await h.socketRequest(ids[1], lobby.id) })
    expect(host.closed).toBeNull()
    await room.onMessage(host.socket, JSON.stringify({ type: 'start' }))
    expect((await getSessionRecord(h.namespace, lobby.id))?.phase).toBe('active')
    expect(
      await h.db
        .select()
        .from(sessionDirectoryMembers)
        .where(and(eq(sessionDirectoryMembers.sessionId, lobby.id), isNull(sessionDirectoryMembers.leftAt))),
    ).toHaveLength(0)
    expect((await h.request(`/api/sessions/${lobby.id}`, ids[0], undefined, 'activity')).status).toBe(200)
    expect((await h.request(`/api/sessions/${lobby.id}`, ids[2])).status).toBe(200)
    await ((room as any).ctx.storage as DurableObjectStorage).delete(ROOM_RECORD_KEY)
    h.namespace.__evictRoom(lobby.id)
    const restored = connection()
    await h.namespace
      .__getRoom(lobby.id)
      .onConnect(restored.socket, { request: await h.socketRequest(ids[0], lobby.id, 'web') })
    expect(restored.messages.some(message => message.type === 'init')).toBe(true)
    expect(restored.closed).toBeNull()
    expect(
      restored.messages.some(
        message => message.type === 'session-state' && message.snapshot.session.phase === 'active',
      ),
    ).toBe(true)
    const legacyToken = await createSessionAccessToken('secret', {
      userId: ids[2],
      sessionId: lobby.id,
      channelId: 'match-channel',
    })
    const observerWithToken = connection()
    await h.namespace.__getRoom(lobby.id).onConnect(observerWithToken.socket, {
      request: await h.socketRequest(ids[2], `${lobby.id}?accessToken=${encodeURIComponent(legacyToken)}`, 'activity'),
    })
    expect(observerWithToken.closed).toBeNull()
    expect(observerWithToken.messages).toContainEqual(expect.objectContaining({ type: 'init', seatIndex: null }))
    const report = await h.request(
      `/api/match/${lobby.id}/report`,
      ids[1],
      {
        reporterId: ids[1],
        placements: ids[1],
        leaderAssignments: { [ids[0]]: allLeaderIds[0], [ids[1]]: allLeaderIds[1] },
      },
      'desktop',
    )
    expect(report.status).toBe(200)
    expect((await getSessionRecord(h.namespace, lobby.id))?.phase).toBe('reported')
    expect(h.network()).toBeGreaterThan(0)
    expect(h.networkCalls.every(url => url.includes('/channels/match-channel/messages'))).toBe(true)
  } finally {
    await h.close()
  }
})

test('standalone joins and transfers edit an existing lobby message without depending on Discord', async () => {
  const h = await setup()
  try {
    const lobby = await h.createGuild('ffa')
    const created = await h.request('/api/sessions', ids[3], { mode: 'ffa', requestId: 'message-test-target' })
    const { session: target } = await created.json<{ session: { sessionId: string } }>()
    h.env.DISCORD_TOKEN = 'synthetic-bot-token'
    await runSessionProjectionCommand(h.namespace, lobby.id, {
      type: 'set-message',
      channelId: 'match-channel',
      messageId: 'lobby-message',
    })
    const edits: { url: string; method: string | undefined; payload: string }[] = []
    let failEdit = false
    globalThis.fetch = (async (input, init) => {
      edits.push({ url: String(input), method: init?.method, payload: String(init?.body) })
      return new Response(null, { status: failEdit ? 403 : 204 })
    }) as typeof fetch

    expect((await h.request(`/api/sessions/${lobby.id}/join`, ids[1], {}, 'desktop')).status).toBe(200)
    expect(edits).toHaveLength(1)
    expect(edits[0]).toMatchObject({
      url: 'https://discord.com/api/v10/channels/match-channel/messages/lobby-message',
      method: 'PATCH',
    })
    expect(edits[0]?.payload).toContain(ids[1])

    failEdit = true
    expect((await h.request(`/api/sessions/${lobby.id}/join`, ids[2], {}, 'web')).status).toBe(200)
    expect(edits).toHaveLength(2)
    expect((await getSessionRecord(h.namespace, lobby.id))?.roster.slots).toContain(ids[2])

    failEdit = false
    for (const id of [ids[1], ids[2], ids[0]]) {
      expect((await h.request(`/api/sessions/${target.sessionId}/join`, id, {})).status).toBe(200)
    }
    expect(edits).toHaveLength(5)
    expect(edits[2]?.payload).not.toContain(ids[1])
    expect(edits[2]?.payload).toContain(ids[2])
    expect(JSON.parse(edits[4]!.payload)).toMatchObject({
      embeds: [{ title: expect.stringContaining('LOBBY CANCELLED') }],
      components: [],
    })
    expect((await getSessionRecord(h.namespace, lobby.id))?.phase).toBe('cancelled')
  } finally {
    await h.close()
  }
})

test('a forged directory row cannot grant a seat in a full private lobby', async () => {
  const h = await setup()
  try {
    const lobby = await h.createGuild()
    expect((await h.request(`/api/sessions/${lobby.id}/join`, ids[1], {}, 'activity')).status).toBe(200)
    await runSessionOpenLobbyCommand(h.namespace, lobby.id, {
      type: 'set-draft-config',
      draftConfig: { ...(await getSessionRecord(h.namespace, lobby.id))!.config, closed: true },
    })
    await h.db
      .insert(sessionDirectoryMembers)
      .values({ sessionId: lobby.id, playerId: ids[2], joinedAt: Date.now(), updatedAt: Date.now(), leftAt: null })
    expect((await h.request(`/api/sessions/${lobby.id}`, ids[2])).status).toBe(200)
    expect((await getSessionRecord(h.namespace, lobby.id))?.roster.slots).not.toContain(ids[2])
    expect((await h.request(`/api/sessions/${lobby.id}/join`, ids[2], {}, 'desktop')).status).toBe(409)
  } finally {
    await h.close()
  }
})

async function seedHeldRanks(h: Awaited<ReturnType<typeof setup>>, ratings: Record<string, number>) {
  await h.db.insert(seasons).values({
    id: 's9',
    seasonNumber: 9,
    name: 'Season 9',
    startsAt: 0,
    active: true,
    ratingSystem: 'rp',
    publicReadsEnabled: true,
  })
  for (const [playerId, publicRating] of Object.entries(ratings)) {
    await h.db.insert(players).values({ id: playerId, displayName: playerId, createdAt: 0 }).onConflictDoNothing()
    await h.db.insert(playerRatings).values({ playerId, mode: 'duel', publicRating, effectiveGames: 100 })
  }
}

test('shared guild joins enforce both rank bounds without fetching Discord roles and recheck after transfer', async () => {
  const h = await setup()
  try {
    const lobby = await h.createGuild('ffa')
    await seedHeldRanks(h, { [ids[1]]: 1250, [ids[2]]: 1550, [ids[3]]: 1000 })
    await runSessionOpenLobbyCommand(h.namespace, lobby.id, { type: 'set-min-role', minRole: 'tier2' })
    await runSessionOpenLobbyCommand(h.namespace, lobby.id, { type: 'set-max-role', maxRole: 'tier2' })
    expect((await h.request(`/api/sessions/${lobby.id}/join`, ids[2], {}, 'desktop')).status).toBe(403)
    expect((await h.request(`/api/sessions/${lobby.id}/join`, ids[3], {}, 'activity')).status).toBe(403)
    expect((await h.request(`/api/sessions/${lobby.id}/join`, ids[4], {})).status).toBe(403)
    const sourceResponse = await h.request('/api/sessions', ids[1], { mode: '1v1', requestId: 'request-rank-source' })
    const source = ((await sourceResponse.json()) as any).session.sessionId
    const room = h.namespace.__getRoom(lobby.id)
    const original = room.onRequest.bind(room)
    let intercept = true
    room.onRequest = async request => {
      if (
        intercept &&
        new URL(request.url).pathname === '/commands/standalone-target' &&
        ((await request.clone().json()) as any).type === 'accept'
      ) {
        intercept = false
        await runSessionOpenLobbyCommand(h.namespace, lobby.id, { type: 'set-min-role', minRole: 'tier1' })
        await runSessionOpenLobbyCommand(h.namespace, lobby.id, { type: 'set-max-role', maxRole: 'tier1' })
      }
      return original(request)
    }
    expect((await h.request(`/api/sessions/${lobby.id}/join`, ids[1], {}, 'desktop')).status).toBe(403)
    expect(await getSessionRecord(h.namespace, source)).toMatchObject({
      phase: 'open',
      roster: { slots: [ids[1], null] },
    })
    await runSessionOpenLobbyCommand(h.namespace, lobby.id, { type: 'set-min-role', minRole: 'tier2' })
    await runSessionOpenLobbyCommand(h.namespace, lobby.id, { type: 'set-max-role', maxRole: 'tier2' })
    expect((await h.request(`/api/sessions/${lobby.id}/join`, ids[1], {}, 'desktop')).status).toBe(200)
    expect(h.network()).toBe(0)
  } finally {
    await h.close()
  }
})

test('without a division policy, rank-gated joins use the held RP rank and ignore saved legacy ranks', async () => {
  const h = await setup()
  try {
    const lobby = await h.createGuild('ffa')
    await seedHeldRanks(h, { [ids[1]]: 1550, [ids[2]]: 1250 })
    // ids[1] has tier 1 RP but no recent win against a tier 1 player, so it holds tier 2.
    await setRankProof(h.db, { seasonId: 's9', playerId: ids[1], mode: 'duel', seasonGames: 30, tier2: 3, tier3: 3 })
    await h.env.KV.put(
      currentRankAssignmentsKey(guild),
      JSON.stringify({ byPlayerId: { [ids[2]]: { tier: 'tier1', sourceMode: 'duel' } } }),
    )
    await runSessionOpenLobbyCommand(h.namespace, lobby.id, { type: 'set-min-role', minRole: 'tier1' })
    expect((await h.request(`/api/sessions/${lobby.id}/join`, ids[1], {}, 'desktop')).status).toBe(403)
    expect((await h.request(`/api/sessions/${lobby.id}/join`, ids[2], {}, 'desktop')).status).toBe(403)
    await runSessionOpenLobbyCommand(h.namespace, lobby.id, { type: 'set-min-role', minRole: 'tier2' })
    await runSessionOpenLobbyCommand(h.namespace, lobby.id, { type: 'set-max-role', maxRole: 'tier2' })
    expect((await h.request(`/api/sessions/${lobby.id}/join`, ids[1], {}, 'desktop')).status).toBe(200)
    expect((await h.request(`/api/sessions/${lobby.id}/join`, ids[2], {}, 'activity')).status).toBe(200)
    expect(h.network()).toBe(0)
  } finally {
    await h.close()
  }
})

test('a current shared division assignment works without a rank-delivery row in the lobby guild', async () => {
  const h = await setup()
  try {
    const lobby = await h.createGuild()
    const version = 'best-mode-one-division-v2'
    await h.env.KV.put(
      `ranked-roles:config:${guild}`,
      JSON.stringify({
        ...(await getRankedRoleConfig(h.env.KV, guild)),
        divisionPolicy: { version, roleIdsByMinimum: {} },
      }),
    )
    await h.db.insert(seasons).values({
      id: 'shared-season',
      seasonNumber: 1,
      name: 'Season',
      startsAt: 1,
      active: true,
      ratingSystem: 'rp',
      publicReadsEnabled: true,
    })
    await h.db.insert(divisionRankPolicies).values({
      guildId: 'rank-delivery-context',
      seasonId: 'shared-season',
      version,
      phase: 'active',
      configJson: '{}',
      updatedAt: Date.now(),
    })
    await h.db.insert(divisionRankSources).values({ playerId: ids[1], revision: 7 })
    await h.db.insert(divisionRankStates).values({
      guildId: 'rank-delivery-context',
      playerId: ids[1],
      sourceRevision: 7,
      resultJson: JSON.stringify({
        policyVersion: version,
        band: { tier: 'tier2', minimum: 1300 },
        sourceMode: 'duel',
        overallRating: 1300,
      }),
    })
    await runSessionOpenLobbyCommand(h.namespace, lobby.id, { type: 'set-min-role', minRole: 'tier2' })
    expect((await h.request(`/api/sessions/${lobby.id}/join`, ids[1], {}, 'desktop')).status).toBe(200)
    expect(h.network()).toBe(0)
  } finally {
    await h.close()
  }
})

interface DivisionCandidate {
  location: 'local' | 'shared' | 'other'
  tier: CompetitiveTier | null
  sourceRevision?: number
  phase?: 'prepared' | 'activating' | 'active'
  policyVersion?: string
  resultPolicyVersion?: string
  season?: 'current' | 'past' | 'private' | 'legacy'
  ready?: boolean
}

async function seedDivisionCandidates(h: Awaited<ReturnType<typeof setup>>, candidates: DivisionCandidate[]) {
  const version = 'best-mode-one-division-v2'
  await h.env.KV.put(
    `ranked-roles:config:${guild}`,
    JSON.stringify({
      ...(await getRankedRoleConfig(h.env.KV, guild)),
      divisionPolicy: { version, roleIdsByMinimum: {} },
    }),
  )
  await h.db.insert(seasons).values({
    id: 'current-season',
    seasonNumber: 2,
    name: 'Season',
    startsAt: 2,
    active: true,
    ratingSystem: 'rp',
    publicReadsEnabled: true,
  })
  await h.db.insert(seasons).values({
    id: 'past-season',
    seasonNumber: 1,
    name: 'Past season',
    startsAt: 1,
    active: false,
    ratingSystem: 'rp',
    publicReadsEnabled: true,
  })
  await h.db.insert(divisionRankSources).values({ playerId: ids[1], revision: 8 })
  for (const candidate of candidates) {
    const guildId = candidate.location === 'local' ? guild : `${candidate.location}-rank-context`
    const seasonId = candidate.season === 'past' ? 'past-season' : 'current-season'
    if (candidate.season === 'private')
      await h.db.update(seasons).set({ publicReadsEnabled: false }).where(eq(seasons.id, seasonId))
    if (candidate.season === 'legacy')
      await h.db.update(seasons).set({ ratingSystem: 'legacy' }).where(eq(seasons.id, seasonId))
    await h.db.insert(divisionRankPolicies).values({
      guildId,
      seasonId,
      version: candidate.policyVersion ?? version,
      phase: candidate.phase ?? 'active',
      configJson: '{}',
      updatedAt: Date.now(),
    })
    await h.db.insert(divisionRankStates).values({
      guildId,
      playerId: ids[1],
      sourceRevision: candidate.sourceRevision ?? 8,
      // Pending Discord/KV delivery does not make a current competitive result stale.
      pending: true,
      projectionPending: true,
      resultJson:
        candidate.ready === false
          ? null
          : JSON.stringify({
              policyVersion: candidate.resultPolicyVersion ?? version,
              band: candidate.tier ? { tier: candidate.tier, minimum: 1300 } : null,
              sourceMode: 'duel',
              overallRating: 1300,
            }),
    })
  }
}

for (const evidence of ['missing', 'conflicting'] as const) {
  for (const nextAction of ['create', 'join'] as const) {
    test(`known rank failure (${evidence}) cannot block ${nextAction} after coordinator restart`, async () => {
      const h = await setup()
      try {
        const restricted = await h.createGuild()
        await seedDivisionCandidates(
          h,
          evidence === 'missing'
            ? []
            : [
                { location: 'local', tier: 'tier1' },
                { location: 'shared', tier: 'tier3' },
              ],
        )
        await runSessionOpenLobbyCommand(h.namespace, restricted.id, { type: 'set-min-role', minRole: 'tier1' })
        const unrestricted = await h.request('/api/sessions', ids[2], {
          mode: '1v1',
          requestId: 'request-unrestricted',
        })
        expect(unrestricted.status).toBe(201)
        const unrestrictedId = ((await unrestricted.json()) as { session: { sessionId: string } }).session.sessionId
        const owner = `admission-${await hashStandaloneIntent(ids[1])}`
        const storage = (h.namespace.__getRoom(owner) as any).ctx.storage as DurableObjectStorage
        const rejected = await h.request(`/api/sessions/${restricted.id}/join`, ids[1], {}, 'desktop')
        expect(rejected.status).toBe(503)
        expect(rejected.headers.has('x-civup-admission-failure')).toBe(false)
        expect(await rejected.json()).toEqual({ error: 'Could not check your rank right now. Try again shortly.' })
        expect(await storage.get('standalone-admission-operation')).toBeUndefined()
        expect(await storage.getAlarm()).toBeNull()
        // Also recover a locate operation saved by the old implementation.
        await storage.put('standalone-admission-operation', {
          id: crypto.randomUUID(),
          stage: 'locate',
          input: {
            sessionId: restricted.id,
            actor: { userId: ids[1], displayName: 'Player', avatarUrl: null },
          },
        })
        await storage.setAlarm(Date.now())
        h.namespace.__evictRoom(owner)
        const next =
          nextAction === 'create'
            ? await h.request(
                '/api/sessions',
                ids[1],
                { mode: '1v1', requestId: 'request-after-rank-failure' },
                'desktop',
              )
            : await h.request(`/api/sessions/${unrestrictedId}/join`, ids[1], {}, 'desktop')
        expect(next.status).toBe(nextAction === 'create' ? 201 : 200)
        const nextId = ((await next.json()) as { session: { sessionId: string } }).session.sessionId
        expect((await getSessionRecord(h.namespace, restricted.id))?.roster.slots).toEqual([ids[0], null])
        expect((await getSessionRecord(h.namespace, nextId))?.roster.slots).toContain(ids[1])
        const restartedStorage = (h.namespace.__getRoom(owner) as any).ctx.storage as DurableObjectStorage
        expect(await restartedStorage.get('standalone-admission-operation')).toBeUndefined()
        expect(await restartedStorage.getAlarm()).toBeNull()
        expect(h.network()).toBe(0)
      } finally {
        await h.close()
      }
    })
  }

  for (const sourceChange of ['solo', 'changed', 'competing', 'interrupted'] as const) {
    test(`known rank failure (${evidence}) after source leave preserves ${sourceChange} ownership`, async () => {
      const h = await setup()
      try {
        const restricted = await h.createGuild()
        await seedDivisionCandidates(h, [
          { location: 'local', tier: 'tier1' },
          { location: 'shared', tier: 'tier1' },
        ])
        await runSessionOpenLobbyCommand(h.namespace, restricted.id, { type: 'set-min-role', minRole: 'tier1' })
        const created = await h.request('/api/sessions', sourceChange === 'changed' ? ids[3] : ids[1], {
          mode: sourceChange === 'changed' ? 'ffa' : '1v1',
          requestId: 'request-rank-source',
        })
        expect(created.status).toBe(201)
        const source = ((await created.json()) as { session: { sessionId: string } }).session.sessionId
        if (sourceChange === 'changed')
          expect((await h.request(`/api/sessions/${source}/join`, ids[1], {}, 'desktop')).status).toBe(200)
        const winner = await h.request('/api/sessions', ids[2], { mode: '1v1', requestId: 'request-competing' })
        expect(winner.status).toBe(201)
        const winnerId = ((await winner.json()) as { session: { sessionId: string } }).session.sessionId
        const room = h.namespace.__getRoom(restricted.id)
        const original = room.onRequest.bind(room)
        let intercept = true
        room.onRequest = async request => {
          if (
            intercept &&
            new URL(request.url).pathname === '/commands/standalone-target' &&
            ((await request.clone().json()) as { type: string }).type === 'accept'
          ) {
            intercept = false
            expect((await getSessionRecord(h.namespace, source))?.roster.slots).not.toContain(ids[1])
            if (evidence === 'missing')
              await h.db.delete(divisionRankStates).where(eq(divisionRankStates.playerId, ids[1]))
            else
              await h.db
                .update(divisionRankStates)
                .set({
                  resultJson: JSON.stringify({
                    policyVersion: 'best-mode-one-division-v2',
                    band: { tier: 'tier3', minimum: 1000 },
                  }),
                })
                .where(eq(divisionRankStates.guildId, 'shared-rank-context'))
            if (sourceChange === 'changed')
              await runSessionOpenLobbyCommand(h.namespace, source, {
                type: 'set-roster',
                memberPlayerIds: [ids[3], ids[4]],
                slots: [ids[3], ids[4], null, null, null, null, null, null],
              })
            if (sourceChange === 'competing')
              await runSessionOpenLobbyCommand(h.namespace, winnerId, {
                type: 'set-roster',
                memberPlayerIds: [ids[2], ids[1]],
                slots: [ids[2], ids[1]],
              })
            if (sourceChange === 'interrupted') {
              const storage = (h.namespace.__getRoom(source) as any).ctx.storage as DurableObjectStorage
              const put = storage.put.bind(storage)
              let fail = true
              storage.put = (async (key: string, value: unknown) => {
                if (key === 'session-record' && fail) {
                  fail = false
                  throw new Error('Synthetic interrupted rank rollback')
                }
                return put(key, value)
              }) as typeof storage.put
            }
          }
          return original(request)
        }
        const rejected = await h.request(`/api/sessions/${restricted.id}/join`, ids[1], {}, 'desktop')
        expect(rejected.status).toBe(sourceChange === 'competing' ? 409 : 503)
        const owner = `admission-${await hashStandaloneIntent(ids[1])}`
        if (sourceChange === 'interrupted') {
          const storage = (h.namespace.__getRoom(owner) as any).ctx.storage as DurableObjectStorage
          expect(await storage.get('standalone-admission-operation')).toMatchObject({ stage: 'rollback' })
          expect(await storage.getAlarm()).not.toBeNull()
          h.namespace.__evictRoom(source)
          h.namespace.__evictRoom(owner)
          await h.namespace.__getRoom(owner).onAlarm()
        }
        const restored = await getSessionRecord(h.namespace, source)
        expect(restored).toMatchObject(
          sourceChange === 'competing'
            ? { phase: 'cancelled', roster: { slots: [null, null] }, admissionTransfers: {} }
            : sourceChange === 'changed'
              ? {
                  phase: 'open',
                  roster: { slots: [ids[3], ids[4], ids[1], null, null, null, null, null] },
                  admissionTransfers: {},
                }
              : { phase: 'open', hostId: ids[1], roster: { slots: [ids[1], null] }, admissionTransfers: {} },
        )
        expect((await getSessionRecord(h.namespace, restricted.id))?.roster.slots).toEqual([ids[0], null])
        const claims = await h.db
          .select()
          .from(sessionDirectoryMembers)
          .where(and(eq(sessionDirectoryMembers.playerId, ids[1]), isNull(sessionDirectoryMembers.leftAt)))
        expect(claims.map(row => row.sessionId)).toEqual([sourceChange === 'competing' ? winnerId : source])
        const storage = (h.namespace.__getRoom(owner) as any).ctx.storage as DurableObjectStorage
        expect(await storage.get('standalone-admission-operation')).toBeUndefined()
        expect(await storage.getAlarm()).toBeNull()
        h.namespace.__evictRoom(owner)
        expect(
          (await h.request('/api/sessions', ids[1], { mode: '1v1', requestId: 'request-after-rollback' }, 'desktop'))
            .status,
        ).toBe(201)
        expect(h.network()).toBe(0)
      } finally {
        await h.close()
      }
    })
  }
}

test('an unclassified target 503 remains a recoverable admission, not a known rank failure', async () => {
  const h = await setup()
  try {
    const target = await h.createGuild()
    const room = h.namespace.__getRoom(target.id)
    const original = room.onRequest.bind(room)
    let unavailable = true
    room.onRequest = async request =>
      unavailable ? Response.json({ error: 'Synthetic unavailable target' }, { status: 503 }) : original(request)
    expect((await h.request(`/api/sessions/${target.id}/join`, ids[1], {}, 'desktop')).status).toBe(503)
    const owner = `admission-${await hashStandaloneIntent(ids[1])}`
    h.namespace.__evictRoom(owner)
    expect(
      (await h.request('/api/sessions', ids[1], { mode: '1v1', requestId: 'request-after-unknown' }, 'desktop')).status,
    ).toBe(503)
    const storage = (h.namespace.__getRoom(owner) as any).ctx.storage as DurableObjectStorage
    expect(await storage.get('standalone-admission-operation')).toMatchObject({
      stage: 'locate',
      input: { sessionId: target.id },
    })
    expect(await storage.getAlarm()).not.toBeNull()
    unavailable = false
    await h.namespace.__getRoom(owner).onAlarm()
    expect((await getSessionRecord(h.namespace, target.id))?.roster.slots).toContain(ids[1])
    expect(await storage.get('standalone-admission-operation')).toBeUndefined()
    expect(await storage.getAlarm()).toBeNull()
  } finally {
    await h.close()
  }
})

for (const bound of ['minimum', 'maximum'] as const) {
  const allowed = bound === 'minimum' ? 'tier1' : 'tier3'
  const blocked = bound === 'minimum' ? 'tier3' : 'tier1'
  const setBound = (h: Awaited<ReturnType<typeof setup>>, id: string) =>
    runSessionOpenLobbyCommand(
      h.namespace,
      id,
      bound === 'minimum' ? { type: 'set-min-role', minRole: allowed } : { type: 'set-max-role', maxRole: allowed },
    )

  test(`stale local division ranks cannot bypass the ${bound} bound with current shared evidence`, async () => {
    const h = await setup()
    try {
      const lobby = await h.createGuild()
      await seedDivisionCandidates(h, [
        { location: 'local', tier: allowed, sourceRevision: 7 },
        { location: 'shared', tier: blocked },
      ])
      await setBound(h, lobby.id)
      for (const removeLocal of [false, true]) {
        if (removeLocal) await h.db.delete(divisionRankStates).where(eq(divisionRankStates.guildId, guild))
        const response = await h.request(`/api/sessions/${lobby.id}/join`, ids[1], {}, 'desktop')
        expect(response.status).toBe(403)
        expect(((await response.json()) as { error: string }).error).toContain(
          bound === 'minimum' ? 'requires at least' : 'allows up to',
        )
        expect((await getSessionRecord(h.namespace, lobby.id))?.roster.slots).toEqual([ids[0], null])
      }
      expect(h.network()).toBe(0)
    } finally {
      await h.close()
    }
  })

  const cases: { name: string; candidates: DivisionCandidate[]; status: number }[] = [
    { name: 'current local result', candidates: [{ location: 'local', tier: allowed }], status: 200 },
    { name: 'current shared result', candidates: [{ location: 'shared', tier: allowed }], status: 200 },
    {
      name: 'agreeing current results',
      candidates: [
        { location: 'local', tier: allowed },
        { location: 'shared', tier: allowed },
      ],
      status: 200,
    },
    {
      name: 'stale local rejection does not override current shared approval',
      candidates: [
        { location: 'local', tier: blocked, sourceRevision: 7 },
        { location: 'shared', tier: allowed },
      ],
      status: 200,
    },
    {
      name: 'fresh local approval conflicts with shared rejection',
      candidates: [
        { location: 'local', tier: allowed },
        { location: 'shared', tier: blocked },
      ],
      status: 503,
    },
    {
      name: 'fresh local rejection conflicts with shared approval',
      candidates: [
        { location: 'local', tier: blocked },
        { location: 'shared', tier: allowed },
      ],
      status: 503,
    },
    {
      name: 'conflicting current shared results',
      candidates: [
        { location: 'shared', tier: allowed },
        { location: 'other', tier: blocked },
      ],
      status: 503,
    },
    {
      name: 'ranked and confirmed unranked results conflict',
      candidates: [
        { location: 'local', tier: allowed },
        { location: 'shared', tier: null },
      ],
      status: 503,
    },
    { name: 'no result', candidates: [], status: 503 },
    {
      name: 'only stale results',
      candidates: [
        { location: 'local', tier: allowed, sourceRevision: 7 },
        { location: 'shared', tier: allowed, sourceRevision: 7 },
      ],
      status: 503,
    },
    {
      name: 'unready results',
      candidates: [
        { location: 'local', tier: allowed, ready: false },
        { location: 'shared', tier: allowed, ready: false },
      ],
      status: 503,
    },
    {
      name: 'unready local result does not conflict with current shared result',
      candidates: [
        { location: 'local', tier: blocked, ready: false },
        { location: 'shared', tier: allowed },
      ],
      status: 200,
    },
    {
      name: 'confirmed unranked result',
      candidates: [{ location: 'local', tier: null }],
      status: bound === 'minimum' ? 403 : 200,
    },
  ]
  test.each(cases)(`${bound} division admission: $name`, async ({ candidates, status }) => {
    const h = await setup()
    try {
      const lobby = await h.createGuild()
      await seedDivisionCandidates(h, candidates)
      await setBound(h, lobby.id)
      const response = await h.request(`/api/sessions/${lobby.id}/join`, ids[1], {}, 'desktop')
      expect(response.status).toBe(status)
      if (status === 503)
        expect(await response.json()).toEqual({ error: 'Could not check your rank right now. Try again shortly.' })
      expect((await getSessionRecord(h.namespace, lobby.id))?.roster.slots).toEqual([
        ids[0],
        status === 200 ? ids[1] : null,
      ])
      expect(h.network()).toBe(0)
    } finally {
      await h.close()
    }
  })

  test.each([
    { name: 'allowed rank', tier: allowed, status: 200 },
    { name: 'blocked rank', tier: blocked, status: 403 },
  ])(`${bound} division admission still works between seasons: $name`, async ({ tier, status }) => {
    const h = await setup()
    try {
      const lobby = await h.createGuild()
      await seedDivisionCandidates(h, [{ location: 'local', tier }])
      // The season has ended and the next one has not started, so ranks from the ended season still count.
      await h.db.update(seasons).set({ active: false, endsAt: 100 }).where(eq(seasons.id, 'current-season'))
      await setBound(h, lobby.id)
      expect((await h.request(`/api/sessions/${lobby.id}/join`, ids[1], {}, 'desktop')).status).toBe(status)
    } finally {
      await h.close()
    }
  })

  const ineligible: { name: string; evidence: Partial<DivisionCandidate> }[] = [
    { name: 'prepared policy', evidence: { phase: 'prepared' } },
    { name: 'activating policy', evidence: { phase: 'activating' } },
    { name: 'different policy', evidence: { policyVersion: 'past-policy' } },
    { name: 'result from another policy', evidence: { resultPolicyVersion: 'past-policy' } },
    { name: 'past season', evidence: { season: 'past' } },
    { name: 'private season', evidence: { season: 'private' } },
    { name: 'legacy season', evidence: { season: 'legacy' } },
  ]
  for (const location of ['local', 'shared'] as const) {
    test(`${bound} does not trust ${location} evidence without its source revision`, async () => {
      const h = await setup()
      try {
        const lobby = await h.createGuild()
        await seedDivisionCandidates(h, [{ location, tier: allowed }])
        await h.db.delete(divisionRankSources).where(eq(divisionRankSources.playerId, ids[1]))
        await setBound(h, lobby.id)
        expect((await h.request(`/api/sessions/${lobby.id}/join`, ids[1], {}, 'desktop')).status).toBe(503)
        expect((await getSessionRecord(h.namespace, lobby.id))?.roster.slots).toEqual([ids[0], null])
        expect(h.network()).toBe(0)
      } finally {
        await h.close()
      }
    })
    test.each(ineligible)(`${bound} ignores ${location} evidence with $name`, async ({ evidence }) => {
      const h = await setup()
      try {
        const lobby = await h.createGuild()
        await seedDivisionCandidates(h, [{ location, tier: allowed, ...evidence }])
        await setBound(h, lobby.id)
        expect((await h.request(`/api/sessions/${lobby.id}/join`, ids[1], {}, 'desktop')).status).toBe(503)
        expect((await getSessionRecord(h.namespace, lobby.id))?.roster.slots).toEqual([ids[0], null])
        expect(h.network()).toBe(0)
      } finally {
        await h.close()
      }
    })
  }
}

test('guild-backed tournament joins keep eligibility and retry roster publication without repeating admission', async () => {
  const h = await setup()
  try {
    const lobby = await h.createGuild()
    const now = Date.now()
    await h.db.insert(tournaments).values({
      id: 'event',
      name: 'Test Cup',
      status: 'qualifier',
      createdById: ids[0],
      createdAt: now,
      updatedAt: now,
    })
    await h.db.insert(tournamentPlayers).values(
      [ids[0], ids[1]].map((playerId, index) => ({
        tournamentId: 'event',
        playerId,
        displayName: `Player ${index}`,
        confirmed: true,
        createdAt: now,
        updatedAt: now,
      })),
    )
    await createTournamentMatchLink(h.db, { tournamentId: 'event', sessionId: lobby.id, hostId: ids[0] })
    expect((await h.request(`/api/sessions/${lobby.id}/join`, ids[2], {}, 'activity')).status).toBe(403)
    const prepare = h.env.DB.prepare.bind(h.env.DB)
    let fail = true
    h.env.DB.prepare = query => {
      const statement = prepare(query)
      if (!query.startsWith('update "tournament_matches"')) return statement
      const bind = statement.bind.bind(statement)
      statement.bind = (...values) => {
        const bound = bind(...values)
        const run = bound.run.bind(bound)
        bound.run = (async () => {
          if (fail) {
            fail = false
            throw new Error('Synthetic interrupted tournament roster publication')
          }
          return run()
        }) as typeof bound.run
        return bound
      }
      return statement
    }
    expect((await h.request(`/api/sessions/${lobby.id}/join`, ids[1], {}, 'desktop')).status).toBe(503)
    expect((await getSessionRecord(h.namespace, lobby.id))?.roster.participants).toHaveLength(2)
    h.namespace.__evictRoom(lobby.id)
    h.namespace.__evictRoom(`admission-${await hashStandaloneIntent(ids[1])}`)
    expect((await h.request(`/api/sessions/${lobby.id}/join`, ids[1], {}, 'desktop')).status).toBe(200)
    expect(
      (await h.db.select().from(tournamentMatches).where(eq(tournamentMatches.sessionId, lobby.id)))[0],
    ).toMatchObject({ playerOneId: ids[0], playerTwoId: ids[1] })
    expect((await getSessionRecord(h.namespace, lobby.id))?.roster.participants).toHaveLength(2)
  } finally {
    await h.close()
  }
})
