import type { GameSettingsAgreement } from '@civup/game'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { matches, players, tournaments } from '@civup/db'
import { createDefaultGameSettingsAgreement, getCivBlitzOptionCountMaximum, getMaxLeaderPoolSize } from '@civup/game'
import { buildActivityLaunchSnapshot } from '../../src/routes/activity.ts'
import { registerLobbyRoutes } from '../../src/routes/lobby/index.ts'
import { getLobbyForUser } from '../../src/services/activity/index.ts'
import { buildActivityOverviewSnapshotFromDirectory } from '../../src/services/activity/session-state.ts'
import { setRankedRoleCurrentRoles } from '../../src/services/ranked/roles.ts'
import { RANKED_OFF_SEASON_MESSAGE } from '../../src/services/season/index.ts'
import { createTournamentMatchLink } from '../../src/services/tournament/index.ts'
import { getSessionRecord } from '../../src/session-runtime/session-do-client.ts'
import { createExecutionContextHarness } from '../helpers/app-harness.ts'
import {
  buildTestLobbyEnv,
  seedRankedSeason,
  createLobby,
  getExistingTestLobbyRuntime,
  getLobbyById,
  setLobbyDraftConfig,
  setLobbyMaxRole,
  setLobbyMemberPlayerIds,
  setLobbyMinRole,
  setLobbySlots,
  setLobbyStatus,
  getTestLobbyRuntime,
  startTestSessionDraft,
} from '../helpers/lobby-runtime.ts'
import { seedRosterEntry as addToQueue } from '../helpers/session-roster.ts'
import { createTrackedKv } from '../helpers/tracked-kv.ts'

const originalFetch = globalThis.fetch
const originalMathRandom = Math.random
const TITAN_ROLE_ID = '99999999999999999'
const GLADIATOR_ROLE_ID = '11111111111111111'
const { executionCtx, flushBackgroundTasks } = createExecutionContextHarness()
const unexpectedNetworkRequests: string[] = []

beforeEach(() => {
  unexpectedNetworkRequests.length = 0
  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init)
    const description = `${request.method} ${request.url}`
    unexpectedNetworkRequests.push(description)
    throw new Error(`Unexpected network request: ${description}`)
  }) as typeof fetch
})

afterEach(async () => {
  try {
    // Background message updates must finish while this test's fetch mock is installed.
    await flushBackgroundTasks()
    expect(unexpectedNetworkRequests).toEqual([])
  } finally {
    globalThis.fetch = originalFetch
    Math.random = originalMathRandom
  }
})

function activityRuntimeOptions(kv: KVNamespace) {
  const runtime = getExistingTestLobbyRuntime(kv)
  return { db: runtime.d1, sessionNamespace: runtime.sessionNamespace }
}

describe('lobby routes', () => {
  test('game settings require the authenticated host and survive older config requests without returning Normal to Ranked', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)
    const lobby = await createLobby(kv, {
      mode: '1v1',
      guildId: null,
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })
    await addToQueue(kv, '1v1', { playerId: 'host', displayName: 'Host', avatarUrl: null, joinedAt: Date.now() })
    const gameSettings: GameSettingsAgreement = {
      schemaVersion: 1,
      policyVersion: 1,
      revision: 2,
      playType: 'normal',
      ruleset: 'standard',
      values: { speed: 'marathon', barbarians: true },
    }
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch
    const config = (input: Record<string, unknown>, userId = 'host', headers: HeadersInit = buildAuthHeaders(userId)) =>
      app.request(
        '/api/lobby/1v1/config',
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ userId, lobbyId: lobby.id, ...input }),
        },
        buildEnv(kv),
        executionCtx,
      )
    expect((await config({ gameSettings }, 'host', { 'Content-Type': 'application/json' })).status).toBe(401)
    expect((await config({ gameSettings }, 'host', buildAuthHeaders('guest'))).status).toBe(403)
    expect((await config({ gameSettings, steamLobbyLink: null }, 'guest')).status).toBe(403)
    expect((await config({ gameSettings: { ...gameSettings, values: { speed: 1 } } })).status).toBe(400)
    expect((await config({ gameSettings: null })).status).toBe(400)
    expect((await config({ gameSettings })).status).toBe(200)
    const reordered = await config({
      gameSettings: { ...gameSettings, values: { barbarians: true, speed: 'marathon' } },
    })
    expect(reordered.status).toBe(200)
    const legacyEdit = await config({ pickTimerSeconds: 30 })
    expect(legacyEdit.status).toBe(200)
    expect(await legacyEdit.json()).toMatchObject({ draftConfig: { gameSettings } })
    expect((await config({ gameSettings: { ...gameSettings, playType: 'ranked' } })).status).toBe(409)
    expect((await config({ gameSettings: null })).status).toBe(400)
    expect((await getLobbyById(kv, lobby.id))?.draftConfig.gameSettings).toEqual(gameSettings)
  })

  test('a lobby can always go from Ranked to Normal, but can only go back to Ranked while a season is running', async () => {
    const { kv } = createTrackedKv()
    await seedRankedSeason(kv)
    const app = new Hono()
    registerLobbyRoutes(app as any)
    const lobby = await createLobby(kv, {
      mode: '1v1',
      guildId: null,
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })
    await addToQueue(kv, '1v1', { playerId: 'host', displayName: 'Host', avatarUrl: null, joinedAt: Date.now() })
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch
    const config = (gameSettings: GameSettingsAgreement) =>
      app.request(
        '/api/lobby/1v1/config',
        {
          method: 'POST',
          headers: buildAuthHeaders('host'),
          body: JSON.stringify({ userId: 'host', lobbyId: lobby.id, gameSettings }),
        },
        buildEnv(kv),
        executionCtx,
      )
    const ranked = lobby.draftConfig.gameSettings!
    expect(ranked.playType).toBe('ranked')

    // The season ends while the lobby is still Ranked.
    await seedRankedSeason(kv, { endsAt: 1000 })
    const normal = { ...ranked, playType: 'normal' as const, revision: ranked.revision + 1 }
    expect((await config(normal)).status).toBe(200)
    expect((await getLobbyById(kv, lobby.id))?.draftConfig.gameSettings?.playType).toBe('normal')

    const blocked = await config({ ...normal, playType: 'ranked', revision: normal.revision + 1 })
    expect(blocked.status).toBe(409)
    expect(await blocked.json()).toEqual({ error: RANKED_OFF_SEASON_MESSAGE })
    expect((await getLobbyById(kv, lobby.id))?.draftConfig.gameSettings?.playType).toBe('normal')

    // A new season makes Ranked available again.
    await seedRankedSeason(kv)
    expect((await config({ ...normal, playType: 'ranked', revision: normal.revision + 1 })).status).toBe(200)
  })

  test('tournament lobbies keep their Ranked setting but can still save other game settings', async () => {
    const { kv } = createTrackedKv()
    await seedRankedSeason(kv)
    const app = new Hono()
    registerLobbyRoutes(app as any)
    const lobby = await createLobby(kv, {
      mode: '1v1',
      guildId: null,
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })
    await addToQueue(kv, '1v1', { playerId: 'host', displayName: 'Host', avatarUrl: null, joinedAt: Date.now() })
    const db = getExistingTestLobbyRuntime(kv).db
    const now = Date.now()
    await db.insert(players).values({ id: 'host', displayName: 'Host', createdAt: now })
    await db.insert(tournaments).values({
      id: 'event',
      name: 'Test Cup',
      status: 'qualifier',
      createdById: 'host',
      createdAt: now,
      updatedAt: now,
    })
    await createTournamentMatchLink(db, { tournamentId: 'event', sessionId: lobby.id, hostId: 'host' })
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch
    const config = (gameSettings: GameSettingsAgreement) =>
      app.request(
        '/api/lobby/1v1/config',
        {
          method: 'POST',
          headers: buildAuthHeaders('host'),
          body: JSON.stringify({ userId: 'host', lobbyId: lobby.id, gameSettings }),
        },
        buildEnv(kv),
        executionCtx,
      )
    const ranked = lobby.draftConfig.gameSettings!
    expect(ranked.playType).toBe('ranked')

    const unranked = await config({ ...ranked, playType: 'normal', revision: ranked.revision + 1 })
    expect(unranked.status).toBe(400)
    expect(await unranked.json()).toEqual({
      error: 'Tournament matches cannot be switched between Ranked and Unranked.',
    })
    expect((await getLobbyById(kv, lobby.id))?.draftConfig.gameSettings?.playType).toBe('ranked')

    const settings = { ...ranked, values: { ...ranked.values, barbarians: false }, revision: ranked.revision + 1 }
    expect((await config(settings)).status).toBe(200)
    expect((await getLobbyById(kv, lobby.id))?.draftConfig.gameSettings).toMatchObject({ playType: 'ranked' })
  })

  test('a lobby that turns Red Death on loses its PPL settings, and gets them back when it turns off', async () => {
    const { kv } = createTrackedKv()
    await seedRankedSeason(kv)
    const app = new Hono()
    registerLobbyRoutes(app as any)
    const lobby = await createLobby(kv, {
      mode: 'ffa',
      guildId: null,
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })
    await addToQueue(kv, 'ffa', { playerId: 'host', displayName: 'Host', avatarUrl: null, joinedAt: Date.now() })
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch
    expect(lobby.draftConfig.gameSettings).toMatchObject({ ruleset: 'standard', preset: { id: 'ppl' } })
    const config = async (redDeath: boolean) => {
      const response = await app.request(
        '/api/lobby/ffa/config',
        {
          method: 'POST',
          headers: buildAuthHeaders('host'),
          body: JSON.stringify({ userId: 'host', lobbyId: lobby.id, redDeath }),
        },
        buildEnv(kv),
        executionCtx,
      )
      expect(response.status).toBe(200)
      return (await getLobbyById(kv, lobby.id))?.draftConfig.gameSettings
    }
    expect(await config(true)).toMatchObject({ playType: 'ranked', ruleset: 'red-death', values: {}, revision: 2 })
    expect(await config(false)).toMatchObject({
      playType: 'ranked',
      ruleset: 'standard',
      preset: { id: 'ppl' },
      revision: 3,
    })
  })

  test('start applies the Ranked values itself, rejects what it cannot fix and allows unknown settings without Steam or a shared Discord server', async () => {
    const { kv } = createTrackedKv()
    await seedRankedSeason(kv)
    const app = new Hono()
    registerLobbyRoutes(app as any)
    const lobby = await createLobby(kv, {
      mode: '1v1',
      guildId: null,
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })
    for (const playerId of ['host', 'guest'])
      await addToQueue(kv, '1v1', { playerId, displayName: playerId, avatarUrl: null, joinedAt: Date.now() })
    const members = await setLobbyMemberPlayerIds(kv, lobby.id, ['host', 'guest'], lobby)
    await setLobbySlots(kv, lobby.id, ['host', 'guest'], members ?? lobby)
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch
    const request = (action: 'config' | 'start', input: Record<string, unknown> = {}) =>
      app.request(
        `/api/lobby/1v1/${action}`,
        {
          method: 'POST',
          headers: buildAuthHeaders('host'),
          body: JSON.stringify({ userId: 'host', lobbyId: lobby.id, ...input }),
        },
        buildEnv(kv),
        executionCtx,
      )
    const gameSettings: GameSettingsAgreement = {
      schemaVersion: 1,
      policyVersion: 1,
      revision: 2,
      playType: 'ranked',
      ruleset: 'standard',
      values: { speed: 'marathon', mapType: 'east-vs-west', mapScript: 'seven-seas' },
    }
    expect((await request('config', { gameSettings })).status).toBe(200)
    const invalid = await request('start')
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toEqual({
      error: 'Choose a supported map and team spawn combination from map voting. To play anyway, switch to Normal.',
    })
    expect((await getLobbyById(kv, lobby.id))?.status).toBe('open')
    expect(
      (await request('config', { gameSettings: { ...gameSettings, revision: 3, values: { speed: 'marathon' } } }))
        .status,
    ).toBe(200)
    const started = await request('start')
    expect(started.status).toBe(200)
    expect(await started.json()).toMatchObject({ ok: true, matchId: lobby.id })
    const stored = await getLobbyById(kv, lobby.id)
    expect(stored?.guildId).toBeNull()
    expect(stored?.steamLobbyLink).toBeNull()
    expect(stored?.draftConfig.gameSettings).toMatchObject({
      revision: 4,
      playType: 'ranked',
      values: { speed: 'online', mapSize: 'duel', cityStateCount: 3, scoreVictory: true },
    })
    expect(
      (await request('config', { gameSettings: { ...gameSettings, revision: 4, playType: 'normal' } })).status,
    ).toBe(409)
  })

  test('an FFA Ranked lobby starts with the values for the players present, not the count its settings were saved for', async () => {
    const { kv } = createTrackedKv()
    await seedRankedSeason(kv)
    const app = new Hono()
    registerLobbyRoutes(app as any)
    const lobby = await createLobby(kv, {
      mode: 'ffa',
      guildId: null,
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })
    const playerIds = ['host', 'p2', 'p3', 'p4', 'p5', 'p6']
    for (const [index, playerId] of playerIds.entries())
      await addToQueue(kv, 'ffa', { playerId, displayName: playerId, avatarUrl: null, joinedAt: Date.now() + index })
    const members = await setLobbyMemberPlayerIds(kv, lobby.id, playerIds, lobby)
    await setLobbySlots(kv, lobby.id, [...playerIds, null, null], members ?? lobby)
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch
    const request = (action: 'config' | 'start', input: Record<string, unknown> = {}) =>
      app.request(
        `/api/lobby/ffa/${action}`,
        {
          method: 'POST',
          headers: buildAuthHeaders('host'),
          body: JSON.stringify({ userId: 'host', lobbyId: lobby.id, ...input }),
        },
        buildEnv(kv),
        executionCtx,
      )
    const savedForEight: GameSettingsAgreement = {
      schemaVersion: 1,
      policyVersion: 1,
      revision: 2,
      playType: 'ranked',
      ruleset: 'standard',
      values: {
        mapSize: 'standard',
        cityStateCount: 12,
        mapType: 'standard',
        mapScript: 'pangaea-ultima',
        hutFrequencyMultiplier: 1,
        scoreVictory: true,
        scienceVictory: true,
        dominationVictory: true,
      },
    }
    expect((await request('config', { gameSettings: savedForEight })).status).toBe(200)
    const started = await request('start')
    expect(started.status).toBe(200)
    expect((await getLobbyById(kv, lobby.id))?.draftConfig.gameSettings).toMatchObject({
      revision: 3,
      values: { mapSize: 'small', cityStateCount: 9, mapScript: 'pangaea-ultima', hutFrequencyMultiplier: 1 },
    })
  })

  test('a Ranked lobby cannot start a draft once the season has ended', async () => {
    const { kv } = createTrackedKv()
    await seedRankedSeason(kv)
    const app = new Hono()
    registerLobbyRoutes(app as any)
    const lobby = await createLobby(kv, {
      mode: '1v1',
      guildId: null,
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })
    for (const playerId of ['host', 'guest'])
      await addToQueue(kv, '1v1', { playerId, displayName: playerId, avatarUrl: null, joinedAt: Date.now() })
    const members = await setLobbyMemberPlayerIds(kv, lobby.id, ['host', 'guest'], lobby)
    await setLobbySlots(kv, lobby.id, ['host', 'guest'], members ?? lobby)
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch
    const request = (action: 'config' | 'start', input: Record<string, unknown> = {}) =>
      app.request(
        `/api/lobby/1v1/${action}`,
        {
          method: 'POST',
          headers: buildAuthHeaders('host'),
          body: JSON.stringify({ userId: 'host', lobbyId: lobby.id, ...input }),
        },
        buildEnv(kv),
        executionCtx,
      )
    const gameSettings: GameSettingsAgreement = {
      schemaVersion: 1,
      policyVersion: 1,
      revision: 2,
      playType: 'ranked',
      ruleset: 'standard',
      values: { speed: 'online' },
    }
    expect((await request('config', { gameSettings })).status).toBe(200)

    await seedRankedSeason(kv, { endsAt: 1000 })
    const refused = await request('start')
    expect(refused.status).toBe(409)
    expect(await refused.json()).toEqual({ error: RANKED_OFF_SEASON_MESSAGE })
    expect((await getLobbyById(kv, lobby.id))?.status).toBe('open')

    // The host can still play it as a normal game.
    expect(
      (await request('config', { gameSettings: { ...gameSettings, revision: 3, playType: 'normal' } })).status,
    ).toBe(200)
    expect((await request('start')).status).toBe(200)
  })

  test('raising min rank ignores a player after they leave the lobby', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '2v2',
      guildId: 'guild-1',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '2v2', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })
    await addToQueue(kv, '2v2', {
      playerId: 'guest',
      displayName: 'Guest',
      avatarUrl: null,
      joinedAt: Date.now() + 1,
    })

    const withMember = await setLobbyMemberPlayerIds(kv, lobby.id, ['host', 'guest'], lobby)
    const withSlots = await setLobbySlots(kv, lobby.id, ['host', 'guest', null, null], withMember ?? lobby)
    expect(withSlots).not.toBeNull()

    await setRankedRoleCurrentRoles(kv, 'guild-1', {
      tier2: GLADIATOR_ROLE_ID,
    })

    globalThis.fetch = (async input => {
      const url = String(input)
      const match = url.match(/\/guilds\/[^/]+\/members\/([^/?]+)/)
      const userId = match?.[1]
      if (userId) {
        const roles = userId === 'host' ? [GLADIATOR_ROLE_ID] : []
        return new Response(JSON.stringify({ roles }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }

      return new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch

    const removeResponse = await app.request(
      '/api/lobby/2v2/remove',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({ userId: 'host', slot: 1, lobbyId: lobby.id }),
      },
      buildEnv(kv),
      executionCtx,
    )
    expect(removeResponse.status).toBe(200)

    const storedLobby = await getLobbyById(kv, lobby.id)
    expect(storedLobby?.memberPlayerIds).toEqual(['host'])

    const configResponse = await app.request(
      '/api/lobby/2v2/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          minRole: 'tier2',
          banTimerSeconds: null,
          pickTimerSeconds: null,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )
    expect(configResponse.status).toBe(200)

    const configuredLobby = await configResponse.json()
    expect(configuredLobby.minRole).toBe('tier2')
  })

  test('lobby rank options use the live Discord role names and colors', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)
    const lobby = await createLobby(kv, {
      mode: '2v2',
      guildId: 'guild-1',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })
    await setRankedRoleCurrentRoles(
      kv,
      'guild-1',
      { tier1: TITAN_ROLE_ID, tier2: GLADIATOR_ROLE_ID },
      new Map([
        [TITAN_ROLE_ID, { name: 'Setup Top', color: '#E7B080' }],
        [GLADIATOR_ROLE_ID, { name: 'Setup Second', color: '#E7B080' }],
      ]),
    )
    let roleRequests = 0
    globalThis.fetch = (async input => {
      if (!String(input).endsWith('/guilds/guild-1/roles')) throw new Error(`Unexpected request: ${String(input)}`)
      roleRequests += 1
      return new Response(
        JSON.stringify([
          { id: TITAN_ROLE_ID, name: 'Top', color: 0 },
          { id: GLADIATOR_ROLE_ID, name: 'Second', color: 0x70bce8 },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }) as typeof fetch

    const request = () =>
      app.request(`/api/lobby-ranks/2v2/${lobby.id}`, { headers: buildAuthHeaders('host') }, buildEnv(kv), executionCtx)
    const response = await request()
    expect(response.status).toBe(200)
    expect((await response.json()).options).toEqual([
      { tier: 'tier1', rank: 1, roleId: TITAN_ROLE_ID, label: 'Top', color: null },
      { tier: 'tier2', rank: 2, roleId: GLADIATOR_ROLE_ID, label: 'Second', color: '#70BCE8' },
    ])

    expect((await request()).status).toBe(200)
    expect(roleRequests).toBe(1)
  })

  test('server rank options use the caller server live roles without an open lobby', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)
    await getTestLobbyRuntime(kv)
    await setRankedRoleCurrentRoles(
      kv,
      'guild-1',
      { tier1: TITAN_ROLE_ID, tier2: GLADIATOR_ROLE_ID },
      new Map([
        [TITAN_ROLE_ID, { name: 'Setup Top', color: '#E7B080' }],
        [GLADIATOR_ROLE_ID, { name: 'Setup Second', color: '#E7B080' }],
      ]),
    )
    globalThis.fetch = (async input => {
      if (!String(input).endsWith('/guilds/guild-1/roles')) throw new Error(`Unexpected request: ${String(input)}`)
      return new Response(
        JSON.stringify([
          { id: TITAN_ROLE_ID, name: 'Top', color: 0xc92a2a },
          { id: GLADIATOR_ROLE_ID, name: 'Second', color: 0 },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }) as typeof fetch

    const response = await app.request(
      '/api/lobby-ranks/server',
      { headers: { ...buildAuthHeaders('player'), 'X-CivUp-Activity-Guild-Id': 'guild-1' } },
      buildEnv(kv),
      executionCtx,
    )
    expect(response.status).toBe(200)
    expect((await response.json()).options).toEqual([
      { tier: 'tier1', rank: 1, roleId: TITAN_ROLE_ID, label: 'Top', color: '#C92A2A' },
      { tier: 'tier2', rank: 2, roleId: GLADIATOR_ROLE_ID, label: 'Second', color: null },
    ])

    const withoutServer = await app.request(
      '/api/lobby-ranks/server',
      { headers: buildAuthHeaders('player') },
      buildEnv(kv),
      executionCtx,
    )
    expect((await withoutServer.json()).options).toEqual([])
  })

  test('direct lobby joins ignore matchmaking min rank', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '2v2',
      guildId: 'guild-1',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '2v2', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    await setRankedRoleCurrentRoles(kv, 'guild-1', {
      tier2: GLADIATOR_ROLE_ID,
    })

    const gatedLobby = await getLobbyById(kv, lobby.id)
    expect(gatedLobby).not.toBeNull()
    const labelled = await setLobbyDraftConfig(kv, lobby.id, { ...gatedLobby!.draftConfig, closed: true }, gatedLobby!)
    await setLobbyMinRole(kv, lobby.id, 'tier2', labelled!)

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const joinResponse = await app.request(
      '/api/lobby/2v2/place',
      {
        method: 'POST',
        headers: buildAuthHeaders('guest', 'Guest'),
        body: JSON.stringify({
          userId: 'guest',
          lobbyId: lobby.id,
          targetSlot: 1,
          displayName: 'Guest',
          avatarUrl: null,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(joinResponse.status).toBe(200)
    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.memberPlayerIds).toEqual(['host', 'guest'])
    expect(updatedLobby?.draftConfig.closed).toBe(true)
  })

  test('direct lobby joins reject players who are already in a live match', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const liveLobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'player-1',
      channelId: 'channel-1',
      messageId: 'message-live',
    })
    const openLobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-open',
    })

    await addToQueue(kv, '2v2', {
      playerId: 'player-1',
      displayName: 'Player 1',
      avatarUrl: null,
      joinedAt: Date.now(),
    })
    await addToQueue(kv, '2v2', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now() + 1,
    })
    await startTestSessionDraft(kv, liveLobby.id, liveLobby)

    const joinResponse = await app.request(
      '/api/lobby/2v2/place',
      {
        method: 'POST',
        headers: buildAuthHeaders('player-1', 'Player 1'),
        body: JSON.stringify({
          userId: 'player-1',
          lobbyId: openLobby.id,
          targetSlot: 1,
          displayName: 'Player 1',
          avatarUrl: null,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(joinResponse.status).toBe(400)
    await expect(joinResponse.json()).resolves.toEqual({ error: 'That player is already in a live match.' })
    expect((await getLobbyById(kv, openLobby.id))?.memberPlayerIds).toEqual(['host'])
  })

  test('direct lobby joins allow players from draft-complete active lobbies', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const liveLobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'player-1',
      channelId: 'channel-live',
      messageId: 'message-live',
    })
    const openLobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'host',
      channelId: 'channel-open',
      messageId: 'message-open',
    })

    await addToQueue(kv, '2v2', {
      playerId: 'player-1',
      displayName: 'Player 1',
      avatarUrl: null,
      joinedAt: Date.now(),
    })
    await addToQueue(kv, '2v2', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now() + 1,
    })
    const draftingLobby = await startTestSessionDraft(kv, liveLobby.id, liveLobby)
    await setLobbyStatus(kv, liveLobby.id, 'active', draftingLobby ?? liveLobby)
    await getExistingTestLobbyRuntime(kv)
      .db.update(matches)
      .set({ status: 'active', draftData: JSON.stringify({ completedAt: Date.now() }) })
      .where(eq(matches.id, liveLobby.id))

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const joinResponse = await app.request(
      '/api/lobby/2v2/place',
      {
        method: 'POST',
        headers: buildAuthHeaders('player-1', 'Player 1'),
        body: JSON.stringify({
          userId: 'player-1',
          lobbyId: openLobby.id,
          targetSlot: 1,
          displayName: 'Player 1',
          avatarUrl: null,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(joinResponse.status).toBe(200)
    expect((await getLobbyById(kv, openLobby.id))?.memberPlayerIds).toEqual(['host', 'player-1'])
  })

  test('direct lobby joins move a player from another open lobby', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const sourceLobby = await createLobby(kv, {
      mode: '1v1',
      hostId: 'source-host',
      channelId: 'channel-source',
      messageId: 'message-source',
    })
    const targetLobby = await createLobby(kv, {
      mode: '1v1',
      hostId: 'target-host',
      channelId: 'channel-target',
      messageId: 'message-target',
    })

    await addToQueue(kv, '1v1', {
      playerId: 'source-host',
      displayName: 'Source Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })
    await addToQueue(kv, '1v1', {
      playerId: 'guest',
      displayName: 'Guest',
      avatarUrl: null,
      joinedAt: Date.now() + 1,
    })
    await addToQueue(kv, '1v1', {
      playerId: 'target-host',
      displayName: 'Target Host',
      avatarUrl: null,
      joinedAt: Date.now() + 2,
    })

    const populatedSource = await setLobbyMemberPlayerIds(kv, sourceLobby.id, ['source-host', 'guest'], sourceLobby)
    await setLobbySlots(kv, sourceLobby.id, ['source-host', 'guest'], populatedSource ?? sourceLobby)
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const joinResponse = await app.request(
      '/api/lobby/1v1/place',
      {
        method: 'POST',
        headers: buildAuthHeaders('guest', 'Guest'),
        body: JSON.stringify({
          userId: 'guest',
          lobbyId: targetLobby.id,
          targetSlot: 1,
          displayName: 'Guest',
          avatarUrl: null,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(joinResponse.status).toBe(200)
    await expect(joinResponse.json()).resolves.toMatchObject({
      transferNotice: 'Moved you from your previous 1v1 lobby.',
    })
    expect((await getLobbyById(kv, sourceLobby.id))?.memberPlayerIds).toEqual(['source-host'])
    expect((await getLobbyById(kv, targetLobby.id))?.memberPlayerIds).toEqual(['target-host', 'guest'])
    expect(await getLobbyForUser(getExistingTestLobbyRuntime(kv).db, 'guest')).toBe(targetLobby.id)
  })

  test('a move that fails on the new lobby puts the player back in their previous lobby', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const sourceLobby = await createLobby(kv, {
      mode: '1v1',
      hostId: 'source-host',
      channelId: 'channel-source',
      messageId: 'message-source',
    })
    const targetLobby = await createLobby(kv, {
      mode: '1v1',
      hostId: 'target-host',
      channelId: 'channel-target',
      messageId: 'message-target',
    })
    for (const [index, playerId] of ['source-host', 'guest', 'target-host'].entries()) {
      await addToQueue(kv, '1v1', { playerId, displayName: playerId, avatarUrl: null, joinedAt: Date.now() + index })
    }
    const populatedSource = await setLobbyMemberPlayerIds(kv, sourceLobby.id, ['source-host', 'guest'], sourceLobby)
    await setLobbySlots(kv, sourceLobby.id, ['source-host', 'guest'], populatedSource ?? sourceLobby)

    globalThis.fetch = (async () => Response.json({ id: 'message-1' })) as unknown as typeof fetch
    const env = buildEnv(kv)
    const sessions = env.SessionDO as DurableObjectNamespace
    env.SessionDO = {
      idFromName: (name: string) => sessions.idFromName(name),
      get: (id: DurableObjectId) => ({
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          const request = new Request(input, init)
          if (String(id) === targetLobby.id && (await request.clone().text()).includes('"set-roster"'))
            return Response.json({ error: 'Session version is stale' }, { status: 409 })
          return sessions.get(id).fetch(request)
        },
      }),
    }

    const response = await app.request(
      '/api/lobby/1v1/place',
      {
        method: 'POST',
        headers: buildAuthHeaders('guest', 'Guest'),
        body: JSON.stringify({ userId: 'guest', lobbyId: targetLobby.id, targetSlot: 1 }),
      },
      env,
      executionCtx,
    )

    await expect(response.json()).resolves.toEqual({
      error: 'Someone else changed the lobby at the same time. Check the lobby and try again.',
    })
    expect(response.status).toBe(409)
    const restoredSource = await getLobbyById(kv, sourceLobby.id)
    expect(restoredSource?.memberPlayerIds).toEqual(['source-host', 'guest'])
    expect(restoredSource?.slots).toEqual(['source-host', 'guest'])
    expect((await getLobbyById(kv, targetLobby.id))?.memberPlayerIds).toEqual(['target-host'])
    expect(await getLobbyForUser(getExistingTestLobbyRuntime(kv).db, 'guest')).toBe(sourceLobby.id)
  })

  test('a restore that meets another change keeps it and seats the returning player elsewhere', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    for (const [index, playerId] of ['source-host', 'guest', 'newcomer'].entries()) {
      await addToQueue(kv, '2v2', { playerId, displayName: playerId, avatarUrl: null, joinedAt: Date.now() + index })
    }
    const sourceLobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'source-host',
      channelId: 'channel-source',
      messageId: 'message-source',
    })
    const targetLobby = await createLobby(kv, {
      mode: '1v1',
      hostId: 'target-host',
      channelId: 'channel-target',
      messageId: 'message-target',
    })
    const populatedSource = await setLobbyMemberPlayerIds(kv, sourceLobby.id, ['source-host', 'guest'], sourceLobby)
    await setLobbySlots(kv, sourceLobby.id, ['source-host', 'guest', null, null], populatedSource ?? sourceLobby)

    globalThis.fetch = (async () => Response.json({ id: 'message-1' })) as unknown as typeof fetch
    const env = buildEnv(kv)
    const sessions = env.SessionDO as DurableObjectNamespace
    let sourceRosterSaves = 0
    env.SessionDO = {
      idFromName: (name: string) => sessions.idFromName(name),
      get: (id: DurableObjectId) => ({
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          const request = new Request(input, init)
          const savesRoster = (await request.clone().text()).includes('"set-roster"')
          if (savesRoster && String(id) === targetLobby.id)
            return Response.json({ error: 'Session version is stale' }, { status: 409 })
          // The first save removes the guest, the second is the first try to put them back.
          if (savesRoster && String(id) === sourceLobby.id && ++sourceRosterSaves === 2) {
            const current = (await getLobbyById(kv, sourceLobby.id))!
            const joined = await setLobbyMemberPlayerIds(kv, current.id, ['source-host', 'newcomer'], current)
            await setLobbySlots(kv, current.id, ['source-host', 'newcomer', null, null], joined ?? current)
          }
          return sessions.get(id).fetch(request)
        },
      }),
    }

    const response = await app.request(
      '/api/lobby/1v1/place',
      {
        method: 'POST',
        headers: buildAuthHeaders('guest', 'Guest'),
        body: JSON.stringify({ userId: 'guest', lobbyId: targetLobby.id, targetSlot: 1 }),
      },
      env,
      executionCtx,
    )

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({
      error: 'Someone else changed the lobby at the same time. Check the lobby and try again.',
    })
    const restoredSource = await getLobbyById(kv, sourceLobby.id)
    expect(restoredSource?.memberPlayerIds.toSorted()).toEqual(['guest', 'newcomer', 'source-host'])
    expect(restoredSource?.slots).toEqual(['source-host', 'newcomer', 'guest', null])
  })

  for (const company of [false, true]) {
    const where = company ? 'shared' : 'had to themselves'
    const left = company
      ? { status: 'open', hostId: 'source-host', memberPlayerIds: ['source-host'], slots: ['source-host', null] }
      : { status: 'cancelled' }

    test(`a move from a lobby the player ${where} still lands when the new lobby changes`, async () => {
      const move = await setUpMove({ company, changes: 1 })
      const response = await move.send()

      expect(await response.json()).toMatchObject({ transferNotice: 'Moved you from your previous 1v1 lobby.' })
      expect(response.status).toBe(200)
      expect((await move.target()).slots).toEqual([null, 'guest', 'target-host', null])
      expect(await move.source()).toMatchObject(left)
      expect(await move.names()).toEqual(company ? ['Source Host', 'Target Host', 'Guest'] : ['Target Host', 'Guest'])
      expect(await move.guestLobbyId()).toBe(move.targetId)
    })
  }

  test('a player who had their lobby to themselves is told when it cannot be restored', async () => {
    const move = await setUpMove({ company: false, changes: Number.POSITIVE_INFINITY })
    const response = await move.send()

    expect(await response.json()).toEqual({
      error: 'Could not restore your previous lobby after the transfer failed. Please refresh and try again.',
    })
    expect(response.status).toBe(409)
    expect(await move.source()).toMatchObject({ status: 'cancelled' })
    expect((await move.target()).memberPlayerIds).toEqual(['target-host'])
    expect(await move.guestLobbyId()).toBeNull()
  })

  const back = { status: 'open', hostId: 'source-host', slots: ['source-host', 'guest'] }

  test('a player goes back to their shared lobby when the new lobby keeps changing', async () => {
    const move = await setUpMove({ company: true, changes: Number.POSITIVE_INFINITY })
    const response = await move.send()

    expect(await response.json()).toEqual({
      error: 'Someone else changed the lobby at the same time. Check the lobby and try again.',
    })
    expect(response.status).toBe(409)
    expect(move.saves).toBe(4)
    expect(await move.source()).toMatchObject(back)
    expect((await move.target()).memberPlayerIds).toEqual(['target-host'])
    expect(await move.names()).toEqual(['Source Host', 'Guest', 'Target Host'])
    expect(await move.guestLobbyId()).toBe(move.sourceId)
  })

  test('a player goes back to their shared lobby when the seat is taken first', async () => {
    const move = await setUpMove({ company: true, changes: 1, takeSeat: true })
    const response = await move.send()

    expect(await response.json()).toEqual({ error: 'You can only move to empty slots.' })
    expect(response.status).toBe(403)
    expect(await move.source()).toMatchObject(back)
    expect((await move.target()).slots).toEqual(['target-host', 'newcomer', null, null])
    expect(await move.guestLobbyId()).toBe(move.sourceId)
  })

  for (const [taken, error] of [
    ['guest', 'You are already in another lobby or match.'],
    ['target-host', 'Target Host is already in another lobby or match.'],
  ]) {
    test(`a move refused because ${taken} is elsewhere says so and puts the player back`, async () => {
      const move = await setUpMove({ company: true, changes: 0, taken })
      const response = await move.send()

      expect(await response.json()).toEqual({ error })
      expect(response.status).toBe(409)
      expect(await move.source()).toMatchObject(back)
      expect(await move.guestLobbyId()).toBe(move.sourceId)
    })
  }

  test('a move does not start when the previous lobby cannot be read', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    for (const [index, playerId] of ['source-host', 'guest'].entries()) {
      await addToQueue(kv, '1v1', { playerId, displayName: playerId, avatarUrl: null, joinedAt: Date.now() + index })
    }
    const sourceLobby = await createLobby(kv, {
      mode: '1v1',
      hostId: 'source-host',
      channelId: 'channel-source',
      messageId: 'message-source',
    })
    const targetLobby = await createLobby(kv, {
      mode: '1v1',
      hostId: 'target-host',
      channelId: 'channel-target',
      messageId: 'message-target',
    })
    const populatedSource = await setLobbyMemberPlayerIds(kv, sourceLobby.id, ['source-host', 'guest'], sourceLobby)
    await setLobbySlots(kv, sourceLobby.id, ['source-host', 'guest'], populatedSource ?? sourceLobby)

    const env = buildEnv(kv)
    const sessions = env.SessionDO as DurableObjectNamespace
    env.SessionDO = {
      idFromName: (name: string) => sessions.idFromName(name),
      get: (id: DurableObjectId) => ({
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          const request = new Request(input, init)
          if (String(id) === sourceLobby.id && request.url.endsWith('/record'))
            return Response.json({ error: 'Unavailable' }, { status: 503 })
          return sessions.get(id).fetch(request)
        },
      }),
    }

    const response = await app.request(
      '/api/lobby/1v1/place',
      {
        method: 'POST',
        headers: buildAuthHeaders('guest', 'Guest'),
        body: JSON.stringify({ userId: 'guest', lobbyId: targetLobby.id, targetSlot: 1 }),
      },
      env,
      executionCtx,
    )

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'Could not join the lobby. Try again shortly.' })
    expect((await getLobbyById(kv, sourceLobby.id))?.memberPlayerIds).toEqual(['source-host', 'guest'])
    expect((await getLobbyById(kv, targetLobby.id))?.memberPlayerIds).toEqual(['target-host'])
  })

  test('direct lobby joins block hosts from abandoning players in another open lobby', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const sourceLobby = await createLobby(kv, {
      mode: '1v1',
      hostId: 'guest',
      channelId: 'channel-source',
      messageId: 'message-source',
    })
    const targetLobby = await createLobby(kv, {
      mode: '1v1',
      hostId: 'target-host',
      channelId: 'channel-target',
      messageId: 'message-target',
    })

    await addToQueue(kv, '1v1', {
      playerId: 'guest',
      displayName: 'Guest',
      avatarUrl: null,
      joinedAt: Date.now(),
    })
    await addToQueue(kv, '1v1', {
      playerId: 'ally',
      displayName: 'Ally',
      avatarUrl: null,
      joinedAt: Date.now() + 1,
    })
    await addToQueue(kv, '1v1', {
      playerId: 'target-host',
      displayName: 'Target Host',
      avatarUrl: null,
      joinedAt: Date.now() + 2,
    })

    const populatedSource = await setLobbyMemberPlayerIds(kv, sourceLobby.id, ['guest', 'ally'], sourceLobby)
    await setLobbySlots(kv, sourceLobby.id, ['guest', 'ally'], populatedSource ?? sourceLobby)

    const joinResponse = await app.request(
      '/api/lobby/1v1/place',
      {
        method: 'POST',
        headers: buildAuthHeaders('guest', 'Guest'),
        body: JSON.stringify({
          userId: 'guest',
          lobbyId: targetLobby.id,
          targetSlot: 1,
          displayName: 'Guest',
          avatarUrl: null,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(joinResponse.status).toBe(400)
    await expect(joinResponse.json()).resolves.toEqual({
      error: 'You are hosting another open lobby with other players. Cancel it first.',
    })
  })

  for (const action of ['cancel', 'remove'] as const) {
    test(`closing the Activity during a lobby ${action} still updates the Discord message`, async () => {
      const { kv } = createTrackedKv()
      const app = new Hono()
      registerLobbyRoutes(app as any)
      const lobby = await createLobby(kv, {
        mode: '2v2',
        hostId: 'host',
        channelId: 'channel-1',
        messageId: 'message-1',
      })
      for (const playerId of ['host', 'guest'])
        await addToQueue(kv, '2v2', { playerId, displayName: playerId, avatarUrl: null, joinedAt: Date.now() })
      const withMembers = await setLobbyMemberPlayerIds(kv, lobby.id, ['host', 'guest'], lobby)
      await setLobbySlots(kv, lobby.id, ['host', 'guest', null, null], withMembers ?? lobby)

      const edits: string[] = []
      globalThis.fetch = (async (input, init) => {
        const request = new Request(input, init)
        if (request.method === 'PATCH') edits.push(await request.text())
        return new Response(JSON.stringify({ id: 'message-1' }), { headers: { 'Content-Type': 'application/json' } })
      }) as typeof fetch

      const saving = Promise.withResolvers<void>()
      const proceed = Promise.withResolvers<void>()
      const env = buildEnv(kv)
      const sessions = env.SessionDO
      env.SessionDO = new Proxy(sessions, {
        get(target, property) {
          const value = Reflect.get(target, property)
          if (property !== 'get') return typeof value === 'function' ? value.bind(target) : value
          return (...args: unknown[]) => {
            const stub = value.apply(target, args)
            return {
              fetch: async (input: RequestInfo, init?: RequestInit) => {
                if (new Request(input, init).url.endsWith('/commands/open-lobby')) {
                  saving.resolve()
                  await proceed.promise
                }
                return stub.fetch(input, init)
              },
            }
          }
        },
      })

      const tasks: Promise<unknown>[] = []
      const userId = action === 'cancel' ? 'host' : 'guest'
      const response = app.request(
        `/api/lobby/2v2/${action}`,
        {
          method: 'POST',
          headers: buildAuthHeaders(userId),
          body: JSON.stringify({ userId, slot: 1, lobbyId: lobby.id }),
        },
        env,
        {
          waitUntil: (task: Promise<unknown>) => tasks.push(task),
          passThroughOnException() {},
        } as unknown as ExecutionContext,
      )
      try {
        await saving.promise
        expect(tasks).toHaveLength(1)
      } finally {
        proceed.resolve()
        await response
      }
      for (let index = 0; index < tasks.length; index += 1) await tasks[index]

      expect(edits).toHaveLength(1)
      const stored = await getLobbyById(kv, lobby.id)
      if (action === 'cancel') {
        expect(stored?.status).toBe('cancelled')
        expect(edits[0]).toContain('LOBBY CANCELLED')
      } else {
        expect(stored?.memberPlayerIds).toEqual(['host'])
        expect(edits[0]).not.toContain('guest')
      }
    })
  }

  test('slot removal only removes the selected player', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '2v2', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })
    await addToQueue(kv, '2v2', {
      playerId: 'player-1',
      displayName: 'Player 1',
      avatarUrl: null,
      joinedAt: Date.now() + 1,
      partyIds: ['player-2'],
    })
    await addToQueue(kv, '2v2', {
      playerId: 'player-2',
      displayName: 'Player 2',
      avatarUrl: null,
      joinedAt: Date.now() + 2,
      partyIds: ['player-1'],
    })

    const withMembers = await setLobbyMemberPlayerIds(kv, lobby.id, ['host', 'player-1', 'player-2'], lobby)
    await setLobbySlots(kv, lobby.id, ['host', 'player-1', 'player-2', null], withMembers ?? lobby)

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/2v2/remove',
      {
        method: 'POST',
        headers: buildAuthHeaders('player-1', 'Player 1'),
        body: JSON.stringify({ userId: 'player-1', slot: 1, lobbyId: lobby.id }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    expect((await getLobbyById(kv, lobby.id))?.slots).toEqual(['host', null, 'player-2', null])
  })

  test('a seat move still lands when another player moves at the same time', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)
    const lobby = await createSeatedTwoVsTwoLobby(kv)
    mockDiscordMessages()

    const env = buildEnv(kv)
    const changes = changeLobbyBeforeEachWrite(env, kv, lobby.id, 1)
    const response = await app.request(
      '/api/lobby/2v2/place',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({ userId: 'host', lobbyId: lobby.id, targetSlot: 2 }),
      },
      env,
      executionCtx,
    )

    expect(response.status).toBe(200)
    expect(changes.count).toBe(1)
    expect((await getLobbyById(kv, lobby.id))?.slots).toEqual([null, null, 'host', 'guest'])
  })

  test('a settings change still saves when a player moves at the same time', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)
    const lobby = await createSeatedTwoVsTwoLobby(kv)
    mockDiscordMessages()

    const env = buildEnv(kv)
    const changes = changeLobbyBeforeEachWrite(env, kv, lobby.id, 1)
    const response = await app.request(
      '/api/lobby/2v2/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({ userId: 'host', lobbyId: lobby.id, pickTimerSeconds: 45 }),
      },
      env,
      executionCtx,
    )

    expect(response.status).toBe(200)
    expect(changes.count).toBe(1)
    const updated = await getLobbyById(kv, lobby.id)
    expect(updated?.draftConfig.pickTimerSeconds).toBe(45)
    expect(updated?.slots).toEqual(['host', null, null, 'guest'])
  })

  test('a seat move that keeps losing to other lobby changes says so', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)
    const lobby = await createSeatedTwoVsTwoLobby(kv)
    mockDiscordMessages()

    const env = buildEnv(kv)
    const changes = changeLobbyBeforeEachWrite(env, kv, lobby.id, Number.POSITIVE_INFINITY)
    const response = await app.request(
      '/api/lobby/2v2/place',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({ userId: 'host', lobbyId: lobby.id, targetSlot: 2 }),
      },
      env,
      executionCtx,
    )

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: 'Someone else changed the lobby at the same time. Check the lobby and try again.',
    })
    expect(changes.count).toBe(4)
    expect((await getLobbyById(kv, lobby.id))?.slots[0]).toBe('host')
  })

  test('host can transfer an open lobby to another slotted player', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '2v2', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })
    await addToQueue(kv, '2v2', {
      playerId: 'guest',
      displayName: 'Guest',
      avatarUrl: null,
      joinedAt: Date.now() + 1,
    })

    const withMembers = await setLobbyMemberPlayerIds(kv, lobby.id, ['host', 'guest'], lobby)
    await setLobbySlots(kv, lobby.id, ['host', 'guest', null, null], withMembers ?? lobby)

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/2v2/transfer-host',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({ userId: 'host', lobbyId: lobby.id, targetPlayerId: 'guest' }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      hostId: 'guest',
      memberPlayerIds: ['host', 'guest'],
    })
    expect((await getLobbyById(kv, lobby.id))?.hostId).toBe('guest')

    const nonHostResponse = await app.request(
      '/api/lobby/2v2/transfer-host',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({ userId: 'host', lobbyId: lobby.id, targetPlayerId: 'host' }),
      },
      buildEnv(kv),
      executionCtx,
    )
    expect(nonHostResponse.status).toBe(403)

    const unslottedResponse = await app.request(
      '/api/lobby/2v2/transfer-host',
      {
        method: 'POST',
        headers: buildAuthHeaders('guest', 'Guest'),
        body: JSON.stringify({ userId: 'guest', lobbyId: lobby.id, targetPlayerId: 'missing' }),
      },
      buildEnv(kv),
      executionCtx,
    )
    expect(unslottedResponse.status).toBe(400)
    await expect(unslottedResponse.json()).resolves.toEqual({ error: 'New host must be in a lobby slot.' })
  })

  test('arrange route accepts shuffle-teams', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    for (const [index, playerId] of ['host', 'p2', 'p3', 'p4'].entries()) {
      await addToQueue(kv, '2v2', {
        playerId,
        displayName: playerId,
        avatarUrl: null,
        joinedAt: Date.now() + index,
      })
    }

    const withMembers = await setLobbyMemberPlayerIds(kv, lobby.id, ['host', 'p2', 'p3', 'p4'], lobby)
    await setLobbySlots(kv, lobby.id, ['host', 'p2', 'p3', 'p4'], withMembers ?? lobby)

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch
    Math.random = () => 0

    const response = await app.request(
      '/api/lobby/2v2/arrange',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({ userId: 'host', lobbyId: lobby.id, strategy: 'shuffle-teams' }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.slots).toEqual(expect.arrayContaining(['host', 'p2', 'p3', 'p4']))
    expect(updatedLobby?.slots).not.toEqual(['host', 'p2', 'p3', 'p4'])
  })

  test('arrange route rejects shuffle-teams in FFA', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: 'ffa',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, 'ffa', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/ffa/arrange',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({ userId: 'host', lobbyId: lobby.id, strategy: 'shuffle-teams' }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: 'Shuffle teams is only available in team lobbies.' })
  })

  test('start route randomizes first pick for regular 1v1 lobbies', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)
    const hostId = '1000000000000001'
    const opponentId = '1000000000000002'

    const lobby = await createLobby(kv, {
      mode: '1v1',
      hostId,
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '1v1', {
      playerId: hostId,
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })
    await addToQueue(kv, '1v1', {
      playerId: opponentId,
      displayName: 'Player 2',
      avatarUrl: null,
      joinedAt: Date.now() + 1,
    })

    const withMembers = await setLobbyMemberPlayerIds(kv, lobby.id, [hostId, opponentId], lobby)
    await setLobbySlots(kv, lobby.id, [hostId, opponentId], withMembers ?? lobby)

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch
    Math.random = () => 0

    const response = await app.request(
      '/api/lobby/1v1/start',
      {
        method: 'POST',
        headers: buildAuthHeaders(hostId, 'Host'),
        body: JSON.stringify({ userId: hostId, lobbyId: lobby.id }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.status).toBe('drafting')
    expect(updatedLobby?.slots).toEqual([opponentId, hostId])
    expect(updatedLobby?.lastArrange?.strategy).toBe('shuffle-teams')
  })

  test('direct lobby joins ignore matchmaking max rank', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '2v2',
      guildId: 'guild-1',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '2v2', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    await setRankedRoleCurrentRoles(kv, 'guild-1', {
      tier1: TITAN_ROLE_ID,
      tier2: GLADIATOR_ROLE_ID,
    })

    const gatedLobby = await getLobbyById(kv, lobby.id)
    expect(gatedLobby).not.toBeNull()
    await setLobbyMaxRole(kv, lobby.id, 'tier2', gatedLobby!)

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const joinResponse = await app.request(
      '/api/lobby/2v2/place',
      {
        method: 'POST',
        headers: buildAuthHeaders('titan', 'Titan'),
        body: JSON.stringify({
          userId: 'titan',
          lobbyId: lobby.id,
          targetSlot: 1,
          displayName: 'Titan',
          avatarUrl: null,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(joinResponse.status).toBe(200)
    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.memberPlayerIds).toEqual(['host', 'titan'])
  })

  test('config route stores matchmaking max rank', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '2v2',
      guildId: 'guild-1',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '2v2', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    await setRankedRoleCurrentRoles(kv, 'guild-1', {
      tier2: GLADIATOR_ROLE_ID,
    })

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/2v2/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          maxRole: 'tier2',
          banTimerSeconds: null,
          pickTimerSeconds: null,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    const configuredLobby = await response.json()
    expect(configuredLobby.maxRole).toBe('tier2')
  })

  test('config route swaps inverted matchmaking rank bounds', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '2v2',
      guildId: 'guild-1',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '2v2', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    await setRankedRoleCurrentRoles(kv, 'guild-1', {
      tier2: GLADIATOR_ROLE_ID,
      tier3: '22222222222222222',
    })

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/2v2/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          minRole: 'tier2',
          maxRole: 'tier3',
          banTimerSeconds: null,
          pickTimerSeconds: null,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    const configuredLobby = await response.json()
    expect(configuredLobby.minRole).toBe('tier3')
    expect(configuredLobby.maxRole).toBe('tier2')
  })

  test('config route clears matchmaking rank bounds when enabling CivBlitz', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '2v2',
      guildId: 'guild-1',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })
    const withMinRole = await setLobbyMinRole(kv, lobby.id, 'tier3', lobby)
    const withMaxRole = await setLobbyMaxRole(kv, lobby.id, 'tier2', withMinRole ?? lobby)
    expect(withMaxRole).not.toBeNull()

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/2v2/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          civBlitz: true,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    const configuredLobby = await response.json()
    expect(configuredLobby.minRole).toBeNull()
    expect(configuredLobby.maxRole).toBeNull()
    expect(configuredLobby.lobbyRank).toBeNull()
    expect(configuredLobby.draftConfig.civBlitz).toBe(true)
  })

  test('config route keeps Expanded CivBlitz on live BBG when beta is requested', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)
    const expandedMax = getCivBlitzOptionCountMaximum('live', { excludeBbgExpanded: false })

    const lobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/2v2/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          leaderDataVersion: 'beta',
          civBlitz: true,
          civBlitzExcludeBbgExpanded: false,
          civBlitzOptionCount: expandedMax,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    const configuredLobby = await response.json()
    expect(lobby.draftConfig.leaderDataVersion).toBe('live')
    expect(configuredLobby.draftConfig.leaderDataVersion).toBe('live')
    expect(configuredLobby.draftConfig.civBlitz).toBe(true)
    expect(configuredLobby.draftConfig.civBlitzExcludeBbgExpanded).toBe(false)
    expect(configuredLobby.draftConfig.civBlitzOptionCount).toBe(expandedMax)
  })

  test('config route reopens closed lobbies in the activity overview', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })
    const runtime = getExistingTestLobbyRuntime(kv)

    await addToQueue(kv, '2v2', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const closeResponse = await app.request(
      '/api/lobby/2v2/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({ userId: 'host', lobbyId: lobby.id, closed: true }),
      },
      buildEnv(kv),
      executionCtx,
    )
    expect(closeResponse.status).toBe(200)
    await expect(closeResponse.json()).resolves.toMatchObject({ draftConfig: { closed: true } })
    expect((await buildActivityOverviewSnapshotFromDirectory(runtime.db, 'channel-1'))?.options).toContainEqual(
      expect.objectContaining({ id: lobby.id, status: 'closed' }),
    )

    const openResponse = await app.request(
      '/api/lobby/2v2/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({ userId: 'host', lobbyId: lobby.id, closed: false }),
      },
      buildEnv(kv),
      executionCtx,
    )
    expect(openResponse.status).toBe(200)
    await expect(openResponse.json()).resolves.toMatchObject({ draftConfig: { closed: false } })
    expect((await buildActivityOverviewSnapshotFromDirectory(runtime.db, 'channel-1'))?.options).toContainEqual(
      expect.objectContaining({ id: lobby.id, status: 'open' }),
    )
  })

  test('config route saves whether the lobby uses voice channels', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)
    const lobby = await createLobby(kv, { mode: '2v2', hostId: 'host', channelId: 'channel-1', messageId: 'message-1' })
    expect(lobby.draftConfig.matchVoice).toBe(false)
    await addToQueue(kv, '2v2', { playerId: 'host', displayName: 'Host', avatarUrl: null, joinedAt: Date.now() })
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch
    const save = (userId: string, matchVoice: unknown) =>
      app.request(
        '/api/lobby/2v2/config',
        {
          method: 'POST',
          headers: buildAuthHeaders(userId, userId),
          body: JSON.stringify({ userId, lobbyId: lobby.id, matchVoice }),
        },
        buildEnv(kv),
        executionCtx,
      )

    const on = await save('host', true)
    expect(on.status).toBe(200)
    await expect(on.json()).resolves.toMatchObject({ draftConfig: { matchVoice: true } })
    expect((await getLobbyById(kv, lobby.id))?.draftConfig.matchVoice).toBe(true)
    expect((await save('player-2', false)).status).toBe(403)
    expect((await save('host', 'no')).status).toBe(400)
    const off = await save('host', false)
    await expect(off.json()).resolves.toMatchObject({ draftConfig: { matchVoice: false } })
    expect((await getLobbyById(kv, lobby.id))?.draftConfig.matchVoice).toBe(false)
  })

  test('config route rejects spoofed activity user IDs', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    const response = await app.request(
      '/api/lobby/2v2/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('attacker', 'Attacker'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          banTimerSeconds: null,
          pickTimerSeconds: null,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(403)
  })

  test('config route updates the Steam lobby link for the authenticated host', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '2v2', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/2v2/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          banTimerSeconds: null,
          pickTimerSeconds: null,
          steamLobbyLink: 'steam://joinlobby/289070/12345678901234567/76561198000000000',
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.steamLobbyLink).toBe('steam://joinlobby/289070/12345678901234567/76561198000000000')
  })

  test('config route lets slotted non-host players update only the Steam lobby link', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })
    const withMembers = await setLobbyMemberPlayerIds(kv, lobby.id, ['host', 'guest'], lobby)
    await setLobbySlots(kv, lobby.id, ['host', 'guest', null, null], withMembers ?? lobby)

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/2v2/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('guest', 'Guest'),
        body: JSON.stringify({
          userId: 'guest',
          lobbyId: lobby.id,
          steamLobbyLink: 'steam://joinlobby/289070/22222222222222222/76561198000000000',
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.steamLobbyLink).toBe('steam://joinlobby/289070/22222222222222222/76561198000000000')
  })

  test('config route rejects spectator Steam lobby link updates', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })
    const withMembers = await setLobbyMemberPlayerIds(kv, lobby.id, ['host', 'guest'], lobby)
    await setLobbySlots(kv, lobby.id, ['host', 'guest', null, null], withMembers ?? lobby)

    const response = await app.request(
      '/api/lobby/2v2/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('spectator', 'Spectator'),
        body: JSON.stringify({
          userId: 'spectator',
          lobbyId: lobby.id,
          steamLobbyLink: 'steam://joinlobby/289070/33333333333333333/76561198000000000',
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(403)
    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.steamLobbyLink).toBeNull()
  })

  test('config route preserves existing timers when only the Steam lobby link changes', async () => {
    const { kv } = createTrackedKv()
    await seedRankedSeason(kv)
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '2v2', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    const configuredLobby = await setLobbyDraftConfig(
      kv,
      lobby.id,
      {
        banCount: 4,
        banTimerSeconds: 45,
        pickTimerSeconds: 60,
        leaderPoolSize: 12,
        leaderDataVersion: 'live',
        simultaneousPick: false,
        redDeath: false,
        dealOptionsSize: 2,
        randomDraft: false,
        duplicateFactions: false,
      },
      lobby,
    )
    expect(configuredLobby).not.toBeNull()

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/2v2/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          steamLobbyLink: 'steam://joinlobby/289070/12345678901234567/76561198000000000',
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.draftConfig).toEqual({
      gameSettings: createDefaultGameSettingsAgreement({ playType: 'ranked' }),
      banCount: 4,
      banTimerSeconds: 45,
      pickTimerSeconds: 60,
      leaderPoolSize: 12,
      leaderDataVersion: 'live',
      mapVoteEnabled: false,
      blindBans: true,
      blindPicks: false,
      simultaneousPick: false,
      permanentAlly: false,
      redDeath: false,
      dealOptionsSize: null,
      civBlitz: false,
      civBlitzOptionCount: 4,
      civBlitzExcludeBbgExpanded: true,
      randomDraft: false,
      hiddenDraft: false,
      duplicateFactions: false,
      closed: false,
      matchVoice: false,
    })
    expect(updatedLobby?.steamLobbyLink).toBe('steam://joinlobby/289070/12345678901234567/76561198000000000')
  })

  test('config route rejects an oversized leader pool and accepts the current live maximum', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '2v2', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    const liveMax = getMaxLeaderPoolSize('live')
    const oversizedPool = liveMax + 10

    const configuredLobby = await setLobbyDraftConfig(
      kv,
      lobby.id,
      {
        ...lobby.draftConfig,
        leaderPoolSize: oversizedPool,
        leaderDataVersion: 'beta',
      },
      lobby,
    )
    expect(configuredLobby).not.toBeNull()

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const invalid = await app.request(
      '/api/lobby/2v2/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          leaderDataVersion: 'live',
          leaderPoolSize: oversizedPool,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )
    expect(invalid.status).toBe(400)
    const response = await app.request(
      '/api/lobby/2v2/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({ userId: 'host', lobbyId: lobby.id, leaderDataVersion: 'live', leaderPoolSize: liveMax }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      draftConfig: {
        leaderDataVersion: 'live',
        leaderPoolSize: liveMax,
      },
    })
    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.draftConfig.leaderDataVersion).toBe('live')
    expect(updatedLobby?.draftConfig.leaderPoolSize).toBe(liveMax)
  })

  test('config route allows clearing Red Death factions to server default', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '2v2', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    const configuredLobby = await setLobbyDraftConfig(
      kv,
      lobby.id,
      {
        banTimerSeconds: null,
        pickTimerSeconds: null,
        leaderPoolSize: null,
        leaderDataVersion: 'live',
        simultaneousPick: false,
        redDeath: true,
        dealOptionsSize: 4,
        randomDraft: false,
        duplicateFactions: false,
      },
      lobby,
    )
    expect(configuredLobby).not.toBeNull()

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/2v2/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          dealOptionsSize: null,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.draftConfig.dealOptionsSize).toBeNull()
  })

  test('config route updates FFA map vote and simultaneous pick toggles', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: 'ffa',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, 'ffa', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/ffa/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          mapVoteEnabled: true,
          simultaneousPick: true,
          blindPicks: false,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.draftConfig.mapVoteEnabled).toBe(true)
    expect(updatedLobby?.draftConfig.simultaneousPick).toBe(true)
  })

  test('config route does not edit the lobby message for pick and ban visibility changes', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '2v2', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    let discordMessageEdits = 0
    globalThis.fetch = (async input => {
      if (String(input).includes('/channels/channel-1/messages/message-1')) discordMessageEdits += 1
      return new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch

    const response = await app.request(
      '/api/lobby/2v2/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          ...lobby.draftConfig,
          blindBans: false,
          blindPicks: true,
          minRole: null,
          maxRole: null,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    await flushBackgroundTasks()

    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.draftConfig.blindBans).toBe(false)
    expect(updatedLobby?.draftConfig.blindPicks).toBe(true)
    expect(discordMessageEdits).toBe(0)
  })

  test('config route still edits the lobby message for rendered config changes', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '2v2', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    let discordMessageEdits = 0
    globalThis.fetch = (async input => {
      if (String(input).includes('/channels/channel-1/messages/message-1')) discordMessageEdits += 1
      return new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch

    const response = await app.request(
      '/api/lobby/2v2/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          closed: true,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    await flushBackgroundTasks()

    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.draftConfig.closed).toBe(true)
    expect(discordMessageEdits).toBe(1)
  })

  test('config route edits the lobby message when CivBlitz changes the rendered title', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '2v2', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    let discordMessageEdits = 0
    let editPayload = ''
    globalThis.fetch = (async (input, init) => {
      if (String(input).includes('/channels/channel-1/messages/message-1')) {
        discordMessageEdits += 1
        editPayload = String(init?.body ?? '')
      }
      return new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch

    const response = await app.request(
      '/api/lobby/2v2/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          civBlitz: true,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    await flushBackgroundTasks()

    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.draftConfig.civBlitz).toBe(true)
    expect(discordMessageEdits).toBe(1)
    expect(editPayload).toContain('CivBlitz 2v2')
  })

  test('config route edits the lobby message when the host switches between Ranked and Unranked', async () => {
    const { kv } = createTrackedKv()
    await seedRankedSeason(kv)
    const app = new Hono()
    registerLobbyRoutes(app as any)
    const lobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })
    await addToQueue(kv, '2v2', { playerId: 'host', displayName: 'Host', avatarUrl: null, joinedAt: Date.now() })

    const editTitles: string[] = []
    globalThis.fetch = (async (input, init) => {
      if (String(input).includes('/channels/channel-1/messages/message-1') && init?.body) {
        const body = JSON.parse(String(init.body)) as { embeds?: { title?: string }[] }
        editTitles.push(body.embeds?.[0]?.title ?? '')
      }
      return new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch
    const config = async (gameSettings: GameSettingsAgreement) => {
      const response = await app.request(
        '/api/lobby/2v2/config',
        {
          method: 'POST',
          headers: buildAuthHeaders('host', 'Host'),
          body: JSON.stringify({ userId: 'host', lobbyId: lobby.id, gameSettings }),
        },
        buildEnv(kv),
        executionCtx,
      )
      await flushBackgroundTasks()
      return response.status
    }

    const ranked = lobby.draftConfig.gameSettings!
    expect(ranked.playType).toBe('ranked')
    const unranked = { ...ranked, playType: 'normal' as const, revision: ranked.revision + 1 }
    expect(await config(unranked)).toBe(200)
    expect(editTitles).toEqual(['PUBLIC LOBBY  -  2v2 UNRANKED'])

    expect(await config({ ...unranked, values: { ...unranked.values, barbarians: true }, revision: 3 })).toBe(200)
    expect(editTitles).toHaveLength(1)

    expect(await config({ ...unranked, playType: 'ranked', revision: 4 })).toBe(200)
    expect(editTitles).toEqual(['PUBLIC LOBBY  -  2v2 UNRANKED', 'PUBLIC LOBBY  -  2v2'])
  })

  test('config route expands and preserves regular FFA target size', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: 'ffa',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, 'ffa', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const expandResponse = await app.request(
      '/api/lobby/ffa/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          targetSize: 12,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(expandResponse.status).toBe(200)
    await expect(expandResponse.json()).resolves.toMatchObject({ targetSize: 12 })
    expect((await getLobbyById(kv, lobby.id))?.slots).toHaveLength(12)

    const configResponse = await app.request(
      '/api/lobby/ffa/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          mapVoteEnabled: true,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(configResponse.status).toBe(200)
    await expect(configResponse.json()).resolves.toMatchObject({ targetSize: 12 })
    expect((await getLobbyById(kv, lobby.id))?.slots).toHaveLength(12)
  })

  test('config route updates the base-game random draft toggle', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '1v1',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '1v1', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/1v1/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          randomDraft: true,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.draftConfig.randomDraft).toBe(true)
    expect(updatedLobby?.draftConfig.redDeath).toBe(false)
  })

  test('config route updates the base-game duplicate leaders toggle', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '1v1',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '1v1', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/1v1/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          duplicateFactions: true,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.draftConfig.duplicateFactions).toBe(true)
    expect(updatedLobby?.draftConfig.redDeath).toBe(false)
  })

  test('config route updates the Steam lobby link for an active hosted lobby', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '1v1',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    const draftingLobby = await startTestSessionDraft(kv, lobby.id, lobby)
    expect(draftingLobby).not.toBeNull()
    const activeLobby = await setLobbyStatus(kv, lobby.id, 'active', draftingLobby!)
    expect(activeLobby).not.toBeNull()

    const response = await app.request(
      '/api/lobby/1v1/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          steamLobbyLink: 'steam://joinlobby/289070/12345678901234567/76561198000000000',
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.steamLobbyLink).toBe('steam://joinlobby/289070/12345678901234567/76561198000000000')
    expect(updatedLobby?.status).toBe('active')
  })

  test('config route rejects timer updates after the draft starts', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '1v1',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    const draftingLobby = await startTestSessionDraft(kv, lobby.id, lobby)
    expect(draftingLobby).not.toBeNull()

    const response = await app.request(
      '/api/lobby/1v1/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          banTimerSeconds: 45,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'Only the Steam lobby link can be updated after the draft starts.' })
  })

  test('removing yourself from a slot clears lobby membership so you can rejoin', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '1v1',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '1v1', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })
    await addToQueue(kv, '1v1', {
      playerId: 'guest',
      displayName: 'Guest',
      avatarUrl: null,
      joinedAt: Date.now() + 1,
    })

    const withMember = await setLobbyMemberPlayerIds(kv, lobby.id, ['host', 'guest'], lobby)
    const withSlots = await setLobbySlots(kv, lobby.id, ['host', 'guest'], withMember ?? lobby)
    expect(withSlots).not.toBeNull()

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const removeResponse = await app.request(
      '/api/lobby/1v1/remove',
      {
        method: 'POST',
        headers: buildAuthHeaders('guest', 'Guest'),
        body: JSON.stringify({ userId: 'guest', slot: 1, lobbyId: lobby.id }),
      },
      buildEnv(kv),
      executionCtx,
    )
    expect(removeResponse.status).toBe(200)

    expect(await getLobbyForUser(getExistingTestLobbyRuntime(kv).db, 'guest')).toBeNull()

    const rejoinResponse = await app.request(
      '/api/lobby/1v1/place',
      {
        method: 'POST',
        headers: buildAuthHeaders('guest', 'Guest'),
        body: JSON.stringify({
          userId: 'guest',
          lobbyId: lobby.id,
          targetSlot: 1,
          displayName: 'Guest',
          avatarUrl: null,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(rejoinResponse.status).toBe(200)
    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.memberPlayerIds).toEqual(['host', 'guest'])
  })

  test('removing yourself keeps the current lobby available for spectating', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '1v1',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '1v1', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })
    await addToQueue(kv, '1v1', {
      playerId: 'guest',
      displayName: 'Guest',
      avatarUrl: null,
      joinedAt: Date.now() + 1,
    })

    const withMember = await setLobbyMemberPlayerIds(kv, lobby.id, ['host', 'guest'], lobby)
    const withSlots = await setLobbySlots(kv, lobby.id, ['host', 'guest'], withMember ?? lobby)
    expect(withSlots).not.toBeNull()

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const removeResponse = await app.request(
      '/api/lobby/1v1/remove',
      {
        method: 'POST',
        headers: buildAuthHeaders('guest', 'Guest'),
        body: JSON.stringify({ userId: 'guest', slot: 1, lobbyId: lobby.id }),
      },
      buildEnv(kv),
      executionCtx,
    )
    expect(removeResponse.status).toBe(200)

    const snapshot = await buildActivityLaunchSnapshot(
      'secret',
      kv,
      lobby.channelId,
      'guest',
      activityRuntimeOptions(kv),
    )
    expect(snapshot.selection).toBeNull()
    expect(snapshot.options).toContainEqual(expect.objectContaining({ kind: 'lobby', id: lobby.id }))
  })

  test('mode changes keep the host seat order when already slotted', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '4v4',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '4v4', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    const otherPlayers = ['p1', 'p2', 'p3', 'p5', 'p6']
    for (let index = 0; index < otherPlayers.length; index++) {
      const playerId = otherPlayers[index]
      await addToQueue(kv, '4v4', {
        playerId,
        displayName: playerId,
        avatarUrl: null,
        joinedAt: Date.now() + index + 1,
      })
    }

    const withMembers = await setLobbyMemberPlayerIds(kv, lobby.id, ['host', ...otherPlayers], lobby)
    const withSlots = await setLobbySlots(
      kv,
      lobby.id,
      ['p1', 'p2', 'p3', 'host', 'p5', 'p6', null, null],
      withMembers ?? lobby,
    )
    expect(withSlots).not.toBeNull()

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/4v4/mode',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          nextMode: '3v3',
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)

    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.mode).toBe('3v3')
    expect(updatedLobby?.slots).toEqual(['p1', 'p2', 'p3', 'host', 'p5', 'p6'])
  })

  test('mode changes keep Red Death config when switching base modes', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '2v2', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    const configuredLobby = await setLobbyDraftConfig(
      kv,
      lobby.id,
      {
        banTimerSeconds: null,
        pickTimerSeconds: null,
        leaderPoolSize: null,
        leaderDataVersion: 'live',
        simultaneousPick: false,
        redDeath: true,
        dealOptionsSize: 4,
        randomDraft: true,
        duplicateFactions: false,
      },
      lobby,
    )
    expect(configuredLobby).not.toBeNull()

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/2v2/mode',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          nextMode: '1v1',
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)

    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.mode).toBe('1v1')
    expect(updatedLobby?.draftConfig.redDeath).toBe(true)
    expect(updatedLobby?.draftConfig.randomDraft).toBe(true)
    expect(updatedLobby?.draftConfig.duplicateFactions).toBe(false)
  })

  test('mode changes preserve closed lobbies', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '2v2', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    const closedLobby = await setLobbyDraftConfig(kv, lobby.id, { ...lobby.draftConfig, closed: true }, lobby)
    expect(closedLobby?.draftConfig.closed).toBe(true)

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/2v2/mode',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          nextMode: '3v3',
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      mode: '3v3',
      draftConfig: { closed: true },
    })
    expect((await getLobbyById(kv, lobby.id))?.draftConfig.closed).toBe(true)
  })

  test('mode changes force duplicate factions for Red Death 6v6', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '5v5',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '5v5', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    const configuredLobby = await setLobbyDraftConfig(
      kv,
      lobby.id,
      {
        banTimerSeconds: null,
        pickTimerSeconds: null,
        leaderPoolSize: null,
        leaderDataVersion: 'live',
        simultaneousPick: false,
        redDeath: true,
        dealOptionsSize: 4,
        randomDraft: false,
        duplicateFactions: false,
      },
      lobby,
    )
    expect(configuredLobby).not.toBeNull()

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/5v5/mode',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          nextMode: '6v6',
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)

    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.mode).toBe('6v6')
    expect(updatedLobby?.draftConfig.redDeath).toBe(true)
    expect(updatedLobby?.draftConfig.duplicateFactions).toBe(true)
  })

  test('mode changes clear FFA simultaneous pick when switching to another mode', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: 'ffa',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, 'ffa', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    const configuredLobby = await setLobbyDraftConfig(
      kv,
      lobby.id,
      {
        banTimerSeconds: null,
        pickTimerSeconds: null,
        leaderPoolSize: null,
        leaderDataVersion: 'live',
        redDeath: false,
        simultaneousPick: true,
        dealOptionsSize: null,
        randomDraft: false,
        duplicateFactions: false,
      },
      lobby,
    )
    expect(configuredLobby).not.toBeNull()

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/ffa/mode',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          nextMode: '1v1',
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)

    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.mode).toBe('1v1')
    expect(updatedLobby?.draftConfig.simultaneousPick).toBe(false)
  })

  test('mode changes preserve blind bans off when the destination FFA mode supports them', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '3v3',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '3v3', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    const configuredLobby = await setLobbyDraftConfig(
      kv,
      lobby.id,
      {
        banTimerSeconds: null,
        pickTimerSeconds: null,
        leaderPoolSize: null,
        leaderDataVersion: 'live',
        blindBans: false,
        simultaneousPick: false,
        redDeath: false,
        dealOptionsSize: null,
        randomDraft: false,
        duplicateFactions: false,
      },
      lobby,
    )
    expect(configuredLobby).not.toBeNull()

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/3v3/mode',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          nextMode: 'ffa',
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      mode: 'ffa',
      draftConfig: { blindBans: false },
    })
    expect((await getLobbyById(kv, lobby.id))?.draftConfig.blindBans).toBe(false)
  })

  test('mode changes preserve the current team split when expanding team size', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '3v3',
      hostId: 'p1',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    const playerIds = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']
    for (let index = 0; index < playerIds.length; index++) {
      const playerId = playerIds[index]
      await addToQueue(kv, '3v3', {
        playerId,
        displayName: playerId,
        avatarUrl: null,
        joinedAt: Date.now() + index,
      })
    }

    const withMembers = await setLobbyMemberPlayerIds(kv, lobby.id, playerIds, lobby)
    const withSlots = await setLobbySlots(kv, lobby.id, ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'], withMembers ?? lobby)
    expect(withSlots).not.toBeNull()

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/3v3/mode',
      {
        method: 'POST',
        headers: buildAuthHeaders('p1', 'P1'),
        body: JSON.stringify({
          userId: 'p1',
          lobbyId: lobby.id,
          nextMode: '4v4',
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)

    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.mode).toBe('4v4')
    expect(updatedLobby?.slots).toEqual(['p1', 'p2', 'p3', null, 'p4', 'p5', 'p6', null])
  })

  test('mode changes expand 2v2 to fit the current player count', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '3v3',
      hostId: 'p1',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    const playerIds = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']
    for (let index = 0; index < playerIds.length; index++) {
      const playerId = playerIds[index]
      await addToQueue(kv, '3v3', {
        playerId,
        displayName: playerId,
        avatarUrl: null,
        joinedAt: Date.now() + index,
      })
    }

    const withMembers = await setLobbyMemberPlayerIds(kv, lobby.id, playerIds, lobby)
    const withSlots = await setLobbySlots(kv, lobby.id, ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'], withMembers ?? lobby)
    expect(withSlots).not.toBeNull()

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/3v3/mode',
      {
        method: 'POST',
        headers: buildAuthHeaders('p1', 'P1'),
        body: JSON.stringify({
          userId: 'p1',
          lobbyId: lobby.id,
          nextMode: '2v2',
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)

    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.mode).toBe('2v2')
    expect(updatedLobby?.slots).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6', null, null])
    expect(updatedLobby?.memberPlayerIds).toEqual(playerIds)
  })

  test('mode changes use canonical member ids instead of slotted queue residue', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '3v3',
      hostId: 'p1',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    const playerIds = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']
    for (let index = 0; index < playerIds.length; index++) {
      const playerId = playerIds[index]
      await addToQueue(kv, '3v3', {
        playerId,
        displayName: playerId,
        avatarUrl: null,
        joinedAt: Date.now() + index,
      })
    }

    const withMembers = await setLobbyMemberPlayerIds(kv, lobby.id, ['p1', 'p2', 'p3', 'p4', 'p5'], lobby)
    await setLobbySlots(kv, lobby.id, ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'], withMembers ?? lobby)

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/3v3/mode',
      {
        method: 'POST',
        headers: buildAuthHeaders('p1', 'P1'),
        body: JSON.stringify({
          userId: 'p1',
          lobbyId: lobby.id,
          nextMode: '2v2',
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    const updatedLobby = await getLobbyById(kv, lobby.id)
    expect(updatedLobby?.memberPlayerIds).toEqual(['p1', 'p2', 'p3', 'p4', 'p5'])
    expect(updatedLobby?.slots.filter((playerId): playerId is string => playerId != null)).toEqual([
      'p1',
      'p2',
      'p3',
      'p4',
      'p5',
    ])
    expect(updatedLobby?.slots).not.toContain('p6')
  })

  test('validates the ban count and the pool needed for a full FFA', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)
    const lobby = await createLobby(kv, { mode: 'ffa', hostId: 'host', channelId: 'channel-1', messageId: 'message-1' })
    await addToQueue(kv, 'ffa', { playerId: 'host', displayName: 'Host', avatarUrl: null, joinedAt: Date.now() })
    globalThis.fetch = (async () => Response.json({ id: 'message-1' })) as typeof fetch
    const update = (banCount: unknown, leaderPoolSize?: number) =>
      app.request(
        '/api/lobby/ffa/config',
        {
          method: 'POST',
          headers: buildAuthHeaders('host', 'Host'),
          body: JSON.stringify({ userId: 'host', lobbyId: lobby.id, banCount, leaderPoolSize }),
        },
        buildEnv(kv),
        executionCtx,
      )

    expect(lobby.draftConfig.banCount).toBe(2)
    for (const value of [-1, 7, 1.5, '2', false, null]) expect((await update(value)).status).toBe(400)
    const minimum = lobby.slots.length * 6
    expect((await update(5, minimum - 1)).status).toBe(400)
    expect((await update(5, minimum)).status).toBe(200)
    expect((await getLobbyById(kv, lobby.id))?.draftConfig.banCount).toBe(5)
    expect((await update(0, lobby.slots.length)).status).toBe(200)
    expect((await getLobbyById(kv, lobby.id))?.draftConfig.banCount).toBe(0)
  })

  test('an FFA lobby saved without a ban count uses two bans and keeps its earlier leader pool', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)
    const lobby = await createLobby(kv, { mode: 'ffa', hostId: 'host', channelId: 'channel-1', messageId: 'message-1' })
    await addToQueue(kv, 'ffa', { playerId: 'host', displayName: 'Host', avatarUrl: null, joinedAt: Date.now() })
    globalThis.fetch = (async () => Response.json({ id: 'message-1' })) as typeof fetch
    const priorMinimum = lobby.slots.length * 3
    const { banCount: _banCount, ...legacyConfig } = lobby.draftConfig
    await setLobbyDraftConfig(kv, lobby.id, { ...legacyConfig, leaderPoolSize: priorMinimum })
    expect((await getLobbyById(kv, lobby.id))?.draftConfig).toMatchObject({ banCount: 2, leaderPoolSize: priorMinimum })

    const update = (body: Record<string, unknown>) =>
      app.request(
        '/api/lobby/ffa/config',
        {
          method: 'POST',
          headers: buildAuthHeaders('host', 'Host'),
          body: JSON.stringify({ userId: 'host', lobbyId: lobby.id, ...body }),
        },
        buildEnv(kv),
        executionCtx,
      )
    expect((await update({ pickTimerSeconds: 90 })).status).toBe(200)
    expect((await getLobbyById(kv, lobby.id))?.draftConfig).toMatchObject({ banCount: 2, leaderPoolSize: priorMinimum })
    expect((await update({ banCount: 3 })).status).toBe(400)
    expect((await getLobbyById(kv, lobby.id))?.draftConfig).toMatchObject({ banCount: 2, leaderPoolSize: priorMinimum })
    const threeBanMinimum = lobby.slots.length * 4
    expect((await update({ banCount: 3, leaderPoolSize: threeBanMinimum })).status).toBe(200)
    expect((await getLobbyById(kv, lobby.id))?.draftConfig).toMatchObject({
      banCount: 3,
      leaderPoolSize: threeBanMinimum,
    })
  })

  test('mode changes move a default ban count to the new mode default and keep a chosen count', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)
    const lobby = await createLobby(kv, { mode: 'ffa', hostId: 'host', channelId: 'channel-1', messageId: 'message-1' })
    await addToQueue(kv, 'ffa', { playerId: 'host', displayName: 'Host', avatarUrl: null, joinedAt: Date.now() })
    globalThis.fetch = (async () => Response.json({ id: 'message-1' })) as typeof fetch
    const changeMode = (mode: string, nextMode: string) =>
      app.request(
        `/api/lobby/${mode}/mode`,
        {
          method: 'POST',
          headers: buildAuthHeaders('host', 'Host'),
          body: JSON.stringify({ userId: 'host', lobbyId: lobby.id, nextMode }),
        },
        buildEnv(kv),
        executionCtx,
      )

    expect(lobby.draftConfig.banCount).toBe(2)
    expect((await changeMode('ffa', '1v1')).status).toBe(200)
    expect((await getLobbyById(kv, lobby.id))?.draftConfig.banCount).toBe(3)
    expect((await changeMode('1v1', 'ffa')).status).toBe(200)
    expect((await getLobbyById(kv, lobby.id))?.draftConfig.banCount).toBe(2)

    const current = (await getLobbyById(kv, lobby.id))!
    await setLobbyDraftConfig(kv, lobby.id, { ...current.draftConfig, banCount: 1 })
    expect((await changeMode('ffa', '1v1')).status).toBe(200)
    expect((await getLobbyById(kv, lobby.id))?.draftConfig.banCount).toBe(1)
    expect((await changeMode('1v1', 'ffa')).status).toBe(200)
    expect((await getLobbyById(kv, lobby.id))?.draftConfig.banCount).toBe(1)
  })

  test('lobby config defaults blind bans on and preserves false for supported modes', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '3v3',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '3v3', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    expect((await getLobbyById(kv, lobby.id))?.draftConfig.blindBans).toBe(true)

    const response = await app.request(
      '/api/lobby/3v3/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          blindBans: false,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      draftConfig: { blindBans: false },
    })
    expect((await getLobbyById(kv, lobby.id))?.draftConfig.blindBans).toBe(false)
  })

  test('lobby config preserves blind bans false for 1v1', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    const lobby = await createLobby(kv, {
      mode: '1v1',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })

    await addToQueue(kv, '1v1', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const response = await app.request(
      '/api/lobby/1v1/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          blindBans: false,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      draftConfig: { blindBans: false },
    })
    expect((await getLobbyById(kv, lobby.id))?.draftConfig.blindBans).toBe(false)
  })

  test('lobby config preserves FFA draft bans and forces blind bans on for unsupported modes and sizes', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const ffaLobby = await createLobby(kv, {
      mode: 'ffa',
      hostId: 'ffa-host',
      channelId: 'channel-ffa',
      messageId: 'message-ffa',
    })
    await addToQueue(kv, 'ffa', {
      playerId: 'ffa-host',
      displayName: 'FFA Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    const ffaResponse = await app.request(
      '/api/lobby/ffa/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('ffa-host', 'FFA Host'),
        body: JSON.stringify({
          userId: 'ffa-host',
          lobbyId: ffaLobby.id,
          blindBans: false,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(ffaResponse.status).toBe(200)
    await expect(ffaResponse.json()).resolves.toMatchObject({
      draftConfig: { blindBans: false },
    })
    expect((await getLobbyById(kv, ffaLobby.id))?.draftConfig.blindBans).toBe(false)

    const redDeathLobby = await createLobby(kv, {
      mode: '3v3',
      hostId: 'red-death-host',
      channelId: 'channel-red-death',
      messageId: 'message-red-death',
    })
    await addToQueue(kv, '3v3', {
      playerId: 'red-death-host',
      displayName: 'Red Death Host',
      avatarUrl: null,
      joinedAt: Date.now() + 1,
    })

    const redDeathResponse = await app.request(
      '/api/lobby/3v3/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('red-death-host', 'Red Death Host'),
        body: JSON.stringify({
          userId: 'red-death-host',
          lobbyId: redDeathLobby.id,
          blindBans: false,
          redDeath: true,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(redDeathResponse.status).toBe(200)
    await expect(redDeathResponse.json()).resolves.toMatchObject({
      draftConfig: { blindBans: true, redDeath: true },
    })
    expect((await getLobbyById(kv, redDeathLobby.id))?.draftConfig.blindBans).toBe(true)

    const oversizedLobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'oversized-host',
      channelId: 'channel-oversized',
      messageId: 'message-oversized',
    })
    await addToQueue(kv, '2v2', {
      playerId: 'oversized-host',
      displayName: 'Oversized Host',
      avatarUrl: null,
      joinedAt: Date.now() + 2,
    })

    const oversizedResponse = await app.request(
      '/api/lobby/2v2/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('oversized-host', 'Oversized Host'),
        body: JSON.stringify({
          userId: 'oversized-host',
          lobbyId: oversizedLobby.id,
          blindBans: false,
          targetSize: 8,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(oversizedResponse.status).toBe(200)
    await expect(oversizedResponse.json()).resolves.toMatchObject({
      draftConfig: { blindBans: true },
      targetSize: 8,
    })
    const updatedOversizedLobby = await getLobbyById(kv, oversizedLobby.id)
    expect(updatedOversizedLobby?.draftConfig.blindBans).toBe(true)
    expect(updatedOversizedLobby?.slots).toEqual(['oversized-host', null, null, null, null, null, null, null])
  })

  test('lobby config shrink applies blind bans against the destination 2v2 size', async () => {
    const { kv } = createTrackedKv()
    const app = new Hono()
    registerLobbyRoutes(app as any)

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'message-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const lobby = await createLobby(kv, {
      mode: '2v2',
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
    })
    await addToQueue(kv, '2v2', {
      playerId: 'host',
      displayName: 'Host',
      avatarUrl: null,
      joinedAt: Date.now(),
    })

    const expandedLobby = await setLobbySlots(kv, lobby.id, ['host', null, null, null, null, null, null, null], lobby)
    expect(expandedLobby?.draftConfig.blindBans).toBe(true)

    const response = await app.request(
      '/api/lobby/2v2/config',
      {
        method: 'POST',
        headers: buildAuthHeaders('host', 'Host'),
        body: JSON.stringify({
          userId: 'host',
          lobbyId: lobby.id,
          targetSize: 4,
          blindBans: false,
        }),
      },
      buildEnv(kv),
      executionCtx,
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      draftConfig: { blindBans: false },
      targetSize: 4,
    })
    expect((await getLobbyById(kv, lobby.id))?.draftConfig.blindBans).toBe(false)
    expect((await getLobbyById(kv, lobby.id))?.slots).toEqual(['host', null, null, null])
  })
})

async function createSeatedTwoVsTwoLobby(kv: KVNamespace) {
  const lobby = await createLobby(kv, {
    mode: '2v2',
    hostId: 'host',
    channelId: 'channel-1',
    messageId: 'message-1',
  })
  await addToQueue(kv, '2v2', { playerId: 'host', displayName: 'Host', avatarUrl: null, joinedAt: Date.now() })
  await addToQueue(kv, '2v2', { playerId: 'guest', displayName: 'Guest', avatarUrl: null, joinedAt: Date.now() + 1 })
  const withMembers = await setLobbyMemberPlayerIds(kv, lobby.id, ['host', 'guest'], lobby)
  return (await setLobbySlots(kv, lobby.id, ['host', 'guest', null, null], withMembers ?? lobby)) ?? lobby
}

function mockDiscordMessages() {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ id: 'message-1' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch
}

/** Moves the guest between slots 1 and 3 just before the route writes, as if they clicked at the same moment. */
function changeLobbyBeforeEachWrite(env: Record<string, unknown>, kv: KVNamespace, lobbyId: string, times: number) {
  const namespace = env.SessionDO as DurableObjectNamespace
  const changes = { count: 0 }
  env.SessionDO = {
    idFromName: (name: string) => namespace.idFromName(name),
    get: (id: DurableObjectId) => {
      const stub = namespace.get(id)
      return {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init)
          if (
            changes.count < times &&
            request.method === 'POST' &&
            new URL(request.url).pathname === '/commands/open-lobby'
          ) {
            changes.count += 1
            const current = await getLobbyById(kv, lobbyId)
            const slots = [...current!.slots]
            const guestSlot = slots.indexOf('guest')
            slots[guestSlot] = null
            slots[guestSlot === 1 ? 3 : 1] = 'guest'
            await setLobbySlots(kv, lobbyId, slots, current!)
          }
          return stub.fetch(request)
        },
      }
    },
  }
  return changes
}

/** The guest moves from a 1v1 lobby to a 2v2 one, which changes just before the first saves of the move. */
async function setUpMove(input: { company: boolean; changes: number; takeSeat?: boolean; taken?: string }) {
  const { kv } = createTrackedKv()
  const app = new Hono()
  registerLobbyRoutes(app as any)
  mockDiscordMessages()
  const names = { 'source-host': 'Source Host', 'guest': 'Guest', 'target-host': 'Target Host', 'newcomer': 'Newcomer' }
  for (const [index, [playerId, displayName]] of Object.entries(names).entries()) {
    const mode = playerId === 'source-host' || playerId === 'guest' ? '1v1' : '2v2'
    await addToQueue(kv, mode, { playerId, displayName, avatarUrl: null, joinedAt: Date.now() + index })
  }
  const [source, target] = await Promise.all(
    [
      { mode: '1v1' as const, hostId: input.company ? 'source-host' : 'guest', name: 'source' },
      { mode: '2v2' as const, hostId: 'target-host', name: 'target' },
    ].map(({ mode, hostId, name }) =>
      createLobby(kv, { mode, hostId, channelId: `channel-${name}`, messageId: `message-${name}` }),
    ),
  )
  if (input.company) {
    const joined = await setLobbyMemberPlayerIds(kv, source!.id, ['source-host', 'guest'], source!)
    await setLobbySlots(kv, source!.id, ['source-host', 'guest'], joined!)
  }

  const env = buildEnv(kv)
  const sessions = env.SessionDO as DurableObjectNamespace
  const targetLobby = async () => (await getLobbyById(kv, target!.id))!
  const move = {
    saves: 0,
    sourceId: source!.id,
    targetId: target!.id,
    source: async () => (await getLobbyById(kv, source!.id))!,
    target: targetLobby,
    guestLobbyId: () => getLobbyForUser(getExistingTestLobbyRuntime(kv).db, 'guest'),
    /** The names saved in the open lobbies. */
    names: async () => {
      const records = await Promise.all([source!.id, target!.id].map(id => getSessionRecord(sessions, id)))
      return records.flatMap(record =>
        record?.phase === 'open' ? record.roster.participants.map(member => member.displayName) : [],
      )
    },
    send: async () =>
      await app.request(
        '/api/lobby/2v2/place',
        {
          method: 'POST',
          headers: buildAuthHeaders('guest', 'Guest'),
          body: JSON.stringify({ userId: 'guest', lobbyId: target!.id, targetSlot: 1 }),
        },
        env,
        executionCtx,
      ),
  }
  env.SessionDO = {
    idFromName: (name: string) => sessions.idFromName(name),
    get: (id: DurableObjectId) => ({
      async fetch(info: RequestInfo | URL, init?: RequestInit) {
        const request = new Request(info, init)
        if (String(id) === target!.id && (await request.clone().text()).includes('"set-roster"')) {
          if (input.taken) {
            return Response.json(
              { error: 'Player already has a live session', playerIds: [input.taken] },
              { status: 409 },
            )
          }
          if (move.saves++ < input.changes) {
            const current = await targetLobby()
            if (input.takeSeat) {
              const joined = await setLobbyMemberPlayerIds(kv, current.id, ['target-host', 'newcomer'], current)
              await setLobbySlots(kv, current.id, ['target-host', 'newcomer', null, null], joined!)
            } else {
              const seat = current.slots.indexOf('target-host') === 0 ? 2 : 0
              const slots = current.slots.map((_, index) => (index === seat ? 'target-host' : null))
              await setLobbySlots(kv, current.id, slots, current)
            }
          }
        }
        return sessions.get(id).fetch(request)
      },
    }),
  }
  return move
}

function buildEnv(kv: KVNamespace) {
  return buildTestLobbyEnv(kv, {
    DISCORD_APPLICATION_ID: 'app',
    DISCORD_PUBLIC_KEY: 'key',
    DISCORD_TOKEN: 'token',
    CIVUP_SECRET: 'secret',
  }) as any
}

function buildAuthHeaders(userId: string, displayName = userId): HeadersInit {
  return {
    'Content-Type': 'application/json',
    'X-CivUp-Internal-Secret': 'secret',
    'X-CivUp-Activity-User-Id': userId,
    'X-CivUp-Activity-Display-Name': displayName,
  }
}
