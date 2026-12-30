import type { Env } from '../../src/env.ts'
import type { LobbyState } from '../../src/services/lobby/types.ts'
import type {
  AutomaticResultCommand,
  AutomaticResultRuntime,
  PendingAutomaticResult,
} from '../../src/session-runtime/automatic-results.ts'
import type { DraftState } from '@civup/game'
import type { AutomaticMatchResultRequest } from '@civup/session/game-results'
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import {
  accountPlayers,
  appModeratorAudit,
  authAccounts,
  authUsers,
  createDb,
  heldMatchReports,
  matchChangeAudit,
  matchChangeNotifications,
  matches,
  matchParticipants,
  playerRatingEvents,
  playerRatings,
  players,
  publicRatingCalibrations,
  seasonRatingConfigurations,
  seasonRatingStates,
  seasons,
} from '@civup/db'
import { allLeaderIds } from '@civup/game'
import { calibratePublicRatings, PUBLIC_RATING_FORMULA_VERSION } from '@civup/rating'
import { bootstrapModeratorStatements } from '../../../../scripts/bootstrap-app-moderator.ts'
import { registerAutomaticResultRoutes } from '../../src/routes/automatic-results.ts'
import { registerGameArchiveRoutes } from '../../src/routes/game-archive.ts'
import { registerMatchChangeRoutes } from '../../src/routes/match-changes.ts'
import { setAppModerator } from '../../src/services/account/moderators.ts'
import { buildDraftRuntimeConfig } from '../../src/services/activity/index.ts'
import { DEFAULT_DRAFT_CONFIG } from '../../src/services/lobby/normalize.ts'
import { pruneAbandonedMatches } from '../../src/services/match/cleanup.ts'
import {
  cancelMatchByModerator,
  correctMatchLeadersByModerator,
  resolveMatchByModerator,
  substituteMatchPlayerByModerator,
} from '../../src/services/match/moderation.ts'
import { releaseReportedMatchProcessingClaim, reportMatch } from '../../src/services/match/report.ts'
import * as reportService from '../../src/services/match/report.ts'
import { endRankedSeason } from '../../src/services/season/lifecycle.ts'
import { changeRatingMaintenanceState } from '../../src/services/season/maintenance.ts'
import { prepareSeasonReport, runAtomicSeasonBatch } from '../../src/services/season/report.ts'
import { normalizeAutomaticPlacements } from '../../src/session-runtime/automatic-result-normalization.ts'
import {
  AUTOMATIC_RESULT_KEY,
  AUTOMATIC_RESULT_ADMISSION_KEY,
  handleAutomaticResult,
  repairAutomaticResult,
  recoverAutomaticResultAdmission,
} from '../../src/session-runtime/automatic-results.ts'
import { createRoomRecord, ROOM_RECORD_KEY } from '../../src/session-runtime/draft-room-domain.ts'
import {
  MATCH_CHANGES_KEY,
  MATCH_CHANGE_ADMISSION_KEY,
  handleMatchChange,
} from '../../src/session-runtime/match-changes.ts'
import { SessionDO } from '../../src/session-runtime/session-do.ts'
import { buildSessionRecordFromLobby } from '../../src/session-runtime/session-record.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createFakeDurableObjectState } from '../helpers/session-runtime.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

let clock: ReturnType<typeof spyOn>
beforeEach(() => {
  clock = spyOn(Date, 'now').mockReturnValue(100_000)
})
afterEach(() => clock.mockRestore())

async function fixture(options: { active?: boolean; ranked?: boolean } = {}) {
  const { db, sqlite } = await createTestDatabase()
  const kv = createTestKv()
  const state = createFakeDurableObjectState()
  const get = state.storage.get.bind(state.storage)
  const put = state.storage.put.bind(state.storage)
  state.storage.get = (async (key: string) => structuredClone(await get(key))) as typeof state.storage.get
  state.storage.put = (async (key: string, value: unknown) =>
    put(key, structuredClone(value))) as typeof state.storage.put
  const gameSettings = {
    schemaVersion: 1 as const,
    policyVersion: 1,
    revision: 1,
    playType: options.ranked ? ('ranked' as const) : ('normal' as const),
    ruleset: 'standard' as const,
    values: {},
  }
  const lobby: LobbyState = {
    id: 'match-1',
    mode: '1v1',
    status: options.active ? 'active' : 'completed',
    hostId: 'p1',
    guildId: null,
    channelId: null,
    messageId: null,
    matchId: 'match-1',
    steamLobbyLink: null,
    minRole: null,
    maxRole: null,
    lastArrange: null,
    memberPlayerIds: ['p1', 'p2'],
    slots: ['p1', 'p2'],
    lastActivityAt: 10,
    draftConfig: { ...DEFAULT_DRAFT_CONFIG, gameSettings },
    createdAt: 10,
    updatedAt: 20,
    revision: 1,
  }
  const draft = buildDraftRuntimeConfig(
    '1v1',
    ['p1', 'p2'].map(playerId => ({ playerId, displayName: playerId, avatarUrl: null, joinedAt: 10 })),
    { matchId: lobby.id, hostId: lobby.hostId, gameSettings },
  )
  const draftState: DraftState = {
    matchId: lobby.id,
    formatId: draft.config.formatId,
    seats: draft.seats,
    steps: [],
    currentStepIndex: 0,
    submissions: {},
    bans: [],
    picks: draft.seats.map((_, seatIndex) => ({ civId: allLeaderIds[seatIndex]!, seatIndex, stepIndex: seatIndex })),
    availableCivIds: [],
    status: 'complete',
    cancelReason: null,
  }
  await state.storage.put('session-record', buildSessionRecordFromLobby(lobby))
  await state.storage.put(
    ROOM_RECORD_KEY,
    createRoomRecord(draft.config, draftState, undefined, { swapWindowOpen: false, completedAt: 20 }),
  )
  for (let i = 1; i <= 4; i++) {
    await db.insert(players).values({ id: `p${i}`, displayName: `Player ${i}`, createdAt: 1 })
    await db
      .insert(authUsers)
      .values({ id: `u${i}`, name: `Player ${i}`, role: i === 3 ? 'moderator' : 'user', createdAt: 1 })
    await db.insert(authAccounts).values({ userId: `u${i}`, provider: 'discord', providerAccountId: `p${i}` })
    await db.insert(accountPlayers).values({ accountId: `u${i}`, playerId: `p${i}`, discordId: `p${i}` })
  }
  await db.insert(matches).values({
    id: lobby.id,
    gameMode: '1v1',
    status: options.active ? 'active' : 'completed',
    createdAt: 10,
    completedAt: options.active ? null : 20,
    draftData: JSON.stringify({
      hostId: 'p1',
      completedAt: 20,
      gameSettings,
      state: draftState,
      leaderDataVersion: 'live',
    }),
  })
  await db.insert(matchParticipants).values(
    ['p1', 'p2'].map((playerId, i) => ({
      matchId: lobby.id,
      playerId,
      team: i,
      civId: allLeaderIds[i]!,
      placement: options.active ? null : i + 1,
    })),
  )
  const d1 = createSqliteD1Database(sqlite)
  let batchQueue: Promise<unknown> = Promise.resolve()
  const database = {
    ...d1,
    batch: (statements: D1PreparedStatement[]) => {
      const result = batchQueue.then(() => d1.batch(statements))
      batchQueue = result.catch(() => {})
      return result
    },
  } as D1Database
  const env = { DB: database, KV: kv, CIVUP_SECRET: 'secret' } as Env['Bindings']
  let room = new SessionDO(state, env as any)
  env.SessionDO = {
    idFromName: (id: string) => id,
    get: () => ({
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        room.fetch(input instanceof Request ? input : new Request(input, init)),
    }),
  } as unknown as DurableObjectNamespace
  const app = new Hono<Env>()
  app.use('*', async (c, next) => {
    const player = c.req.header('test-player')
    if (player) {
      c.set('accountIdentity', {
        accountId: c.req.header('test-account') ?? '',
        userId: player,
        displayName: player,
        avatarUrl: null,
        guildId: 'guild',
        guildPermissions: '8',
        appModerator: true,
      })
    }
    await next()
  })
  registerMatchChangeRoutes(app)
  registerGameArchiveRoutes(app)
  registerAutomaticResultRoutes(app)
  const request = (path: string, actor = 'p1', body?: unknown, accountId?: string) =>
    app.fetch(
      new Request(`https://test.invalid${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'test-player': actor, ...(accountId ? { 'test-account': accountId } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
      { waitUntil: () => {} } as unknown as ExecutionContext,
    )
  const command = (body: unknown, actor = 'p1') => request('/api/match/match-1/changes', actor, body)
  const input = async (extra: Record<string, unknown> = {}, actor = 'p1') => {
    const meta = (await (await request('/api/match/match-1/changes', actor)).json()) as any
    return {
      action: 'result',
      placements: 'B',
      requestId: 'change-1',
      reason: 'Correct winner after reviewing the match.',
      expectedRevision: meta.revision,
      expectedVersion: meta.version,
      expectedRoster: meta.roster,
      expectedResult: meta.resultToken,
      ...extra,
    }
  }
  return {
    db: createDb(env.DB),
    sqlite,
    state,
    env,
    request,
    command,
    input,
    evict: () => {
      room = new SessionDO(state, env as any)
    },
    getRoom: () => room,
  }
}

test('only current app moderators can set the deployment Activity features', async () => {
  const f = await fixture()
  const publicPath = '/api/public/activity-features'
  const privatePath = '/api/moderation/activity-features'
  try {
    const defaults = await f.request(publicPath, '')
    expect(await defaults.json()).toEqual({ enabled: false })
    expect(defaults.headers.get('Cache-Control')).toBe('no-store')
    expect((await f.request(privatePath, '', { enabled: true })).status).toBe(401)
    expect((await f.request(privatePath, 'p1', { enabled: true })).status).toBe(403)
    expect((await f.request(privatePath, 'p3', { enabled: 'true' })).status).toBe(400)
    expect(await (await f.request(privatePath, 'p3', { enabled: true })).json()).toEqual({ enabled: true })
    expect(await (await f.request(publicPath, '')).json()).toEqual({ enabled: true })
    expect(await (await f.request(privatePath, 'p3', { enabled: false })).json()).toEqual({ enabled: false })
    expect(await (await f.request(privatePath, 'p3')).json()).toEqual({ enabled: false })
  } finally {
    f.sqlite.close()
  }
})

test('routes use the signed-in player and current app role, not supplied actors or Discord permissions', async () => {
  const f = await fixture()
  try {
    const body = await f.input()
    expect((await f.command({ ...body, actorId: 'p1', appModerator: true }, 'p2')).status).toBe(403)
    expect((await f.command(body, 'stranger')).status).toBe(403)
    expect((await f.request('/api/moderation/matches/match-1/audit', 'p1')).status).toBe(403)
    expect((await f.command(body, 'p3')).status).toBe(200)
    await f.db.update(authUsers).set({ role: 'user' }).where(eq(authUsers.id, 'u3'))
    expect((await f.request('/api/moderation/matches/match-1/audit', 'p3')).status).toBe(403)
    expect(await f.db.select().from(matchChangeAudit)).toHaveLength(1)
  } finally {
    f.sqlite.close()
  }
})

test('concurrent corrections serialize, stale snapshots reject, and retries never rerate Normal games', async () => {
  const f = await fixture()
  try {
    const body = await f.input()
    expect((await f.command({ ...body, reason: '' })).status).toBe(400)
    expect((await f.command({ ...body, requestId: 'x'.repeat(81) })).status).toBe(400)
    expect((await f.command({ ...body, expectedRoster: ['p1', 'p4'] })).status).toBe(409)
    expect((await f.command({ ...body, expectedResult: '0'.repeat(64) })).status).toBe(409)
    const responses = await Promise.all([
      f.command(body),
      f.command({ ...body, requestId: 'change-2', placements: 'A' }),
    ])
    expect(responses.map(r => r.status).sort()).toEqual([200, 409])
    expect((await f.command(body)).status).toBe(200)
    expect((await f.command({ ...body, reason: 'Different request.' })).status).toBe(409)
    expect(await f.db.select().from(playerRatings)).toHaveLength(0)
    expect(await f.db.select().from(playerRatingEvents)).toHaveLength(0)
    const notifications = await f.db.select().from(matchChangeNotifications)
    expect(notifications.map(n => n.playerId).sort()).toEqual(['p1', 'p2'])
    const [audit] = await f.db.select().from(matchChangeAudit)
    expect(audit).toMatchObject({
      actorId: 'p1',
      reason: body.reason,
      action: 'result',
      authority: 'host',
      revision: 1,
    })
    expect(JSON.parse(audit!.before).participants.find((p: any) => p.playerId === 'p1').placement).toBe(1)
    expect(JSON.parse(audit!.after).participants.find((p: any) => p.playerId === 'p1').placement).toBe(2)
  } finally {
    f.sqlite.close()
  }
})

test('an accepted receipt survives an audit failure before effects and a restart after its effects', async () => {
  const f = await fixture()
  try {
    const body = await f.input()
    f.sqlite.exec(
      "CREATE TRIGGER fail_audit BEFORE INSERT ON match_change_audit BEGIN SELECT RAISE(ABORT, 'test failure'); END",
    )
    expect((await f.command(body)).status).toBe(503)
    expect((await f.state.storage.get<any>(MATCH_CHANGES_KEY)).pending.input.reason).toBe(body.reason)
    expect((await f.db.select().from(matchParticipants)).find(p => p.playerId === 'p1')!.placement).toBe(1)
    f.sqlite.exec('DROP TRIGGER fail_audit')
    f.sqlite.exec(
      "CREATE TRIGGER fail_notification BEFORE INSERT ON match_change_notifications BEGIN SELECT RAISE(ABORT, 'test failure'); END",
    )
    expect((await f.command(body)).status).toBe(503)
    expect((await f.db.select().from(matchParticipants)).find(p => p.playerId === 'p1')!.placement).toBe(2)
    f.evict()
    f.sqlite.exec('DROP TRIGGER fail_notification')
    expect((await f.command(body)).status).toBe(200)
    expect(await f.db.select().from(playerRatings)).toEqual([])
    expect(await f.db.select().from(matchChangeAudit)).toHaveLength(1)
    expect(await f.db.select().from(matchChangeNotifications)).toHaveLength(2)
  } finally {
    f.sqlite.close()
  }
})

test('host manual substitution updates canonical ownership and excludes the outgoing reporter', async () => {
  const f = await fixture({ active: true })
  try {
    const body = await f.input({ action: 'substitute', playerId: 'p1', incomingPlayerId: 'p4' })
    expect((await f.command(body)).status).toBe(200)
    expect((await f.command(body)).status).toBe(200)
    expect((await f.db.select().from(matchParticipants)).map(p => p.playerId).sort()).toEqual(['p2', 'p4'])
    const metadata = (await (await f.request('/api/match/match-1/changes', 'p4')).json()) as any
    expect(metadata.hostId).toBe('p4')
    expect(
      (
        await f.command({
          ...body,
          requestId: 'later',
          expectedRoster: metadata.roster,
          expectedVersion: metadata.version,
          expectedRevision: metadata.revision,
        })
      ).status,
    ).toBe(403)
    const removed = await reportMatch(
      f.db,
      f.env.KV,
      { matchId: 'match-1', reporterId: 'p1', placements: 'A' },
      { sessionNamespace: f.env.SessionDO },
    )
    expect(removed).toHaveProperty('error')
    const reported = await reportMatch(
      f.db,
      f.env.KV,
      { matchId: 'match-1', reporterId: 'p4', placements: 'A' },
      { sessionNamespace: f.env.SessionDO },
    )
    expect(reported).not.toHaveProperty('error')
    const notifications = await f.db.select().from(matchChangeNotifications)
    expect(
      notifications
        .filter(n => n.revision === 0)
        .map(n => n.playerId)
        .sort(),
    ).toEqual(['p2', 'p4'])
  } finally {
    f.sqlite.close()
  }
})

test('a substitute who joins a started ranked match is rated when it is reported, and the replaced player is not', async () => {
  const f = await fixture({ active: true, ranked: true })
  try {
    await seedIsolatedSeason(f)
    const body = await f.input({ action: 'substitute', playerId: 'p1', incomingPlayerId: 'p4' })
    const changed = await f.command(body)
    expect(changed.status).toBe(200)
    expect((await f.db.select().from(matchParticipants)).map(p => p.playerId).sort()).toEqual(['p2', 'p4'])
    expect((await f.db.select().from(matches))[0]!.status).toBe('active')
    expect(await f.db.select().from(playerRatingEvents)).toEqual([])

    const reported = await reportMatch(
      f.db,
      f.env.KV,
      { matchId: 'match-1', reporterId: 'p4', placements: 'A' },
      { sessionNamespace: f.env.SessionDO },
    )
    expect(reported).not.toHaveProperty('error')
    if ('error' in reported) return
    expect(reported.match.status).toBe('completed')
    const events = await f.db.select().from(playerRatingEvents)
    expect([...new Set(events.map(event => event.playerId))].sort()).toEqual(['p2', 'p4'])
    expect(events.find(event => event.playerId === 'p4' && event.mode === 'duel')?.winsDelta).toBe(1)
    const states = await f.db.select().from(seasonRatingStates)
    expect(states.some(state => state.playerId === 'p1')).toBe(false)
    expect(states.find(state => state.playerId === 'p4' && state.mode === 'duel')?.publicRating).toBeGreaterThan(750)
  } finally {
    f.sqlite.close()
  }
})

test('reported substitutions require an app moderator; leader revisions and scraps remain auditable after cleanup', async () => {
  const f = await fixture()
  try {
    const sub = await f.input({ action: 'substitute', playerId: 'p2', incomingPlayerId: 'p4' })
    expect((await f.command(sub)).status).toBe(403)
    expect((await f.command(sub, 'p3')).status).toBe(200)
    const leaders = await f.input({
      action: 'leaders',
      requestId: 'leaders',
      leaderAssignments: { p4: allLeaderIds[3]! },
    })
    expect((await f.command(leaders)).status).toBe(200)
    expect((await f.db.select().from(matchParticipants)).find(p => p.playerId === 'p4')?.civId).toBe(allLeaderIds[3])
    const scrap = await f.input({ action: 'scrap', requestId: 'scrap', reason: 'Match agreed to be scrapped.' })
    expect((await f.command(scrap)).status).toBe(200)
    clock.mockReturnValue(40 * 24 * 60 * 60 * 1000)
    const cancelled = await f.command(await f.input({ requestId: 'cancelled' }))
    expect(cancelled.status).toBe(409)
    expect(((await cancelled.json()) as any).error).toContain('cancelled')
    await f.db.delete(matchParticipants)
    await f.db.delete(matches)
    const audit = await f.request('/api/moderation/matches/match-1/audit', 'p3')
    expect(audit.status).toBe(200)
    const { changes } = (await audit.json()) as any
    expect(changes).toHaveLength(3)
    expect(changes[0].before.participants.map((p: any) => p.playerId).sort()).toEqual(['p1', 'p4'])
    expect((await f.request('/api/moderation/matches/match-1/audit', 'p1')).status).toBe(403)
  } finally {
    f.sqlite.close()
  }
})

test('a correction in a combined season refreshes every mode leaderboard, not only the one played', async () => {
  const f = await fixture({ ranked: true })
  try {
    await f.db.insert(seasons).values({
      id: 'season-1',
      name: 'Season 1',
      seasonNumber: 1,
      startsAt: 0,
      active: true,
      ratingSystem: 'rp',
      isolatedRatingsEnabled: true,
    })
    const calibration = calibratePublicRatings({
      version: 'test-global',
      scope: 'global',
      sourceDigest: 'synthetic',
      qualifiedHiddenScores: Array.from({ length: 101 }, (_, i) => i),
    })
    await f.db.insert(publicRatingCalibrations).values({ ...calibration, calibration, createdAt: 0 })
    await f.db.insert(seasonRatingConfigurations).values({
      seasonId: 'season-1',
      mode: 'global',
      formulaVersion: PUBLIC_RATING_FORMULA_VERSION,
      calibrationVersion: calibration.version,
      ratingPolicy: 'shared-v1',
    })
    await f.db.update(matches).set({ seasonId: 'season-1' })
    const leaders = await f.input({
      action: 'leaders',
      requestId: 'leaders',
      leaderAssignments: { p2: allLeaderIds[3]! },
    })
    expect((await f.command(leaders)).status).toBe(200)
    const scopes = f.sqlite.query("SELECT scope FROM leaderboard_dirty_states WHERE scope LIKE 'player:%'").all()
    expect(scopes.map((row: any) => row.scope).sort()).toEqual([
      'player:duel',
      'player:duo',
      'player:ffa',
      'player:squad',
    ])
  } finally {
    f.sqlite.close()
  }
})

test('moderator assignment is app-only, forbids self-changes, and preserves a moderator under competing removals', async () => {
  const f = await fixture()
  try {
    expect(await setAppModerator(f.db, 'p1', 'u4', 'moderator', 'Trusted reviewer.')).toHaveProperty('status', 403)
    expect(await setAppModerator(f.db, 'p3', 'u3', 'user', 'Self removal.')).toHaveProperty('status', 400)
    expect(await setAppModerator(f.db, 'p3', 'u4', 'moderator', 'Trusted reviewer.')).toEqual({ ok: true })
    await Promise.all([
      setAppModerator(f.db, 'p3', 'u4', 'user', 'Review ended.'),
      setAppModerator(f.db, 'p4', 'u3', 'user', 'Review ended.'),
    ])
    expect((await f.db.select().from(authUsers)).filter(u => u.role === 'moderator')).toHaveLength(1)
    expect(await f.db.select().from(appModeratorAudit)).toHaveLength(2)
  } finally {
    f.sqlite.close()
  }
})

test('host corrections reuse isolated-season RP replay and retries preserve the resulting RP revision', async () => {
  const f = await fixture({ active: true, ranked: true })
  try {
    await f.db.insert(seasons).values({
      id: 'season-1',
      name: 'Season 1',
      seasonNumber: 1,
      startsAt: 0,
      active: true,
      ratingSystem: 'rp',
      isolatedRatingsEnabled: true,
    })
    for (const scope of ['duel', 'global']) {
      const calibration = calibratePublicRatings({
        version: `test-${scope}`,
        scope,
        sourceDigest: 'synthetic',
        qualifiedHiddenScores: Array.from({ length: 101 }, (_, i) => i),
      })
      await f.db.insert(publicRatingCalibrations).values({ ...calibration, calibration, createdAt: 0 })
      await f.db.insert(seasonRatingConfigurations).values({
        seasonId: 'season-1',
        mode: scope,
        formulaVersion: PUBLIC_RATING_FORMULA_VERSION,
        calibrationVersion: calibration.version,
        ratingPolicy: 'rp-v3',
      })
    }
    await f.db.update(matches).set({ seasonId: 'season-1' })
    const reported = await reportMatch(
      f.db,
      f.env.KV,
      { matchId: 'match-1', reporterId: 'p1', placements: 'A' },
      { sessionNamespace: f.env.SessionDO },
    )
    expect(reported).not.toHaveProperty('error')
    if (!('error' in reported) && reported.reportClaim)
      await releaseReportedMatchProcessingClaim(f.env.SessionDO, reported.reportClaim)
    const initial = await f.db.select().from(seasonRatingStates)
    const body = await f.input()
    f.sqlite.exec(
      "CREATE TRIGGER fail_notification BEFORE INSERT ON match_change_notifications WHEN NEW.revision > 0 BEGIN SELECT RAISE(ABORT, 'test failure'); END",
    )
    expect((await f.command(body)).status).toBe(503)
    const corrected = await f.db.select().from(seasonRatingStates)
    expect(corrected).not.toEqual(initial)
    expect(corrected.every(row => row.seasonGames === 1)).toBe(true)
    const events = await f.db.select().from(playerRatingEvents)
    f.evict()
    f.sqlite.exec('DROP TRIGGER fail_notification')
    expect((await f.command(body)).status).toBe(200)
    expect(await f.db.select().from(seasonRatingStates)).toEqual(corrected)
    expect(await f.db.select().from(playerRatingEvents)).toEqual(events)
    const audit = await f.request('/api/moderation/matches/match-1/audit', 'p3')
    const { changes } = (await audit.json()) as any
    expect(changes[0].after.resultRevision).toBe(1)
    expect(changes[0].after.rpRevisions.every((row: any) => row.revision >= 2)).toBe(true)
    expect(changes[0].after.participants.every((p: any) => p.ratingAfterMu != null)).toBe(true)
    await f.db.update(seasons).set({ active: false, endsAt: 50_000, reportingDeadline: 200_000 })
    expect((await f.command(await f.input({ requestId: 'closed', placements: 'A' }))).status).toBe(409)
    expect((await f.command(await f.input({ requestId: 'closed-mod', placements: 'A' }, 'p3'), 'p3')).status).toBe(409)
  } finally {
    f.sqlite.close()
  }
})

test('hosts cannot use correction authority to bypass the existing 30-day limit', async () => {
  const f = await fixture()
  try {
    const body = await f.input()
    clock.mockReturnValue(31 * 24 * 60 * 60 * 1000)
    expect((await f.command(body)).status).toBe(409)
    expect(await f.db.select().from(matchChangeAudit)).toHaveLength(0)
  } finally {
    f.sqlite.close()
  }
})

test('automatic cancellation retains its match and roster audit before working data is pruned', async () => {
  const f = await fixture({ active: true })
  try {
    const response = await f.getRoom().fetch(
      new Request('https://session.local/commands/session-lifecycle', {
        method: 'POST',
        body: JSON.stringify({
          type: 'cancel-session',
          matchId: 'match-1',
          at: 100_000,
          reason: 'Unreported match expired.',
        }),
      }),
    )
    expect(response.status).toBe(200)
    await f.db.delete(matchParticipants)
    await f.db.delete(matches)
    const { changes } = (await (await f.request('/api/moderation/matches/match-1/audit', 'p3')).json()) as any
    expect(changes[0]).toMatchObject({ action: 'scrap', authority: 'maintenance', reason: 'Unreported match expired.' })
    expect(changes[0].before.participants).toHaveLength(2)
    const publicHistory = (await (await f.request('/api/match/match-1/changes/history')).json()) as any
    expect(publicHistory.changes).toEqual([])
  } finally {
    f.sqlite.close()
  }
})

test('local bootstrap permits only the first moderator and records the assignment atomically', async () => {
  const f = await fixture()
  try {
    await f.db.update(authUsers).set({ role: 'user' })
    const execute = (accountId: string) =>
      f.env.DB.batch(
        bootstrapModeratorStatements(accountId, 'Initial moderator setup.', 100_000).map(statement =>
          f.env.DB.prepare(statement.sql).bind(...(statement.params ?? [])),
        ),
      )
    await execute('u1')
    await expect(execute('u2')).rejects.toThrow()
    expect((await f.db.select().from(authUsers)).filter(row => row.role === 'moderator').map(row => row.id)).toEqual([
      'u1',
    ])
    expect(await f.db.select().from(appModeratorAudit)).toHaveLength(1)
  } finally {
    f.sqlite.close()
  }
})

async function reportInIsolatedSeason(f: Awaited<ReturnType<typeof fixture>>) {
  await seedIsolatedSeason(f)
  const reported = await reportMatch(
    f.db,
    f.env.KV,
    { matchId: 'match-1', reporterId: 'p1', placements: 'A' },
    { sessionNamespace: f.env.SessionDO },
  )
  expect(reported).not.toHaveProperty('error')
  if (!('error' in reported) && reported.reportClaim)
    await releaseReportedMatchProcessingClaim(f.env.SessionDO, reported.reportClaim)
}

async function seedIsolatedSeason(f: Awaited<ReturnType<typeof fixture>>) {
  await f.db.insert(seasons).values({
    id: 'season-1',
    name: 'Season 1',
    seasonNumber: 1,
    startsAt: 0,
    active: true,
    ratingSystem: 'rp',
    isolatedRatingsEnabled: true,
  })
  for (const scope of ['duel', 'global']) {
    const calibration = calibratePublicRatings({
      version: `test-${scope}`,
      scope,
      sourceDigest: 'synthetic',
      qualifiedHiddenScores: Array.from({ length: 101 }, (_, i) => i),
    })
    await f.db.insert(publicRatingCalibrations).values({ ...calibration, calibration, createdAt: 0 })
    await f.db.insert(seasonRatingConfigurations).values({
      seasonId: 'season-1',
      mode: scope,
      formulaVersion: PUBLIC_RATING_FORMULA_VERSION,
      calibrationVersion: calibration.version,
      ratingPolicy: 'rp-v3',
    })
  }
  await f.db.update(matches).set({ seasonId: 'season-1' })
}

test('an oversized later match rejects ranked changes before acceptance and leaves the request reusable', async () => {
  const f = await fixture({ active: true, ranked: true })
  try {
    await reportInIsolatedSeason(f)
    const [match] = await f.db
      .insert(matches)
      .values({
        id: 'later',
        seasonId: 'season-1',
        gameMode: '1v1',
        createdAt: 100_001,
        status: 'active',
        draftData: JSON.stringify({ completedAt: 100_002 }),
      })
      .returning()
    const participants = await f.db
      .insert(matchParticipants)
      .values(['p1', 'p2'].map((playerId, team) => ({ matchId: 'later', playerId, team, placement: team + 1 })))
      .returning()
    clock.mockReturnValue(100_003)
    const report = await prepareSeasonReport(f.db, {
      match: match!,
      participants,
      acceptedAt: 100_003,
      now: 100_003,
      opponentTierByPlayerId: new Map(),
    })
    await runAtomicSeasonBatch(f.db, report.queries)
    const later = eq(matches.id, 'later')
    await f.db
      .update(matches)
      .set({ status: 'completed', draftData: JSON.stringify({ completedAt: 100_002, notes: '界'.repeat(34_000) }) })
      .where(later)
    const body = await f.input()
    const initial = await f.db.select().from(seasonRatingStates)
    for (const [request, actor] of [
      [body, 'p1'],
      [await f.input({ action: 'scrap' }), 'p1'],
      [await f.input({ action: 'substitute', playerId: 'p2', incomingPlayerId: 'p4' }, 'p3'), 'p3'],
    ] as const) {
      const response = await f.command(request, actor)
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({ error: 'This rating update is too large to save here.' })
    }
    expect(await f.state.storage.get(MATCH_CHANGES_KEY)).toBeUndefined()
    expect(await f.state.storage.get(MATCH_CHANGE_ADMISSION_KEY)).toBeUndefined()
    expect(f.sqlite.query("SELECT id FROM rating_mutation_leases WHERE match_id LIKE 'match-change:%'").all()).toEqual(
      [],
    )
    expect((await f.db.select().from(matchChangeAudit)).map(row => row.revision)).toEqual([0])
    expect(await f.db.select().from(seasonRatingStates)).toEqual(initial)
    await f.db.update(matches).set({ draftData: match!.draftData }).where(later)
    expect((await f.command(body)).status).toBe(200)
  } finally {
    f.sqlite.close()
  }
}, 30_000)

test('a lost ranked substitution response keeps the accepted lease until repair confirms the roster', async () => {
  const f = await fixture({ active: true, ranked: true })
  try {
    await reportInIsolatedSeason(f)
    const body = await f.input({ action: 'substitute', playerId: 'p2', incomingPlayerId: 'p4' }, 'p3')
    const batch = f.env.DB.batch.bind(f.env.DB)
    f.env.DB.batch = async statements => {
      await batch(statements)
      f.env.DB.batch = batch
      throw new Error('Lost response after commit')
    }
    expect((await f.command(body, 'p3')).status).toBe(503)
    expect((await f.db.select().from(matchParticipants)).map(row => row.playerId).sort()).toEqual(['p1', 'p4'])
    const ratings = await f.db.select().from(seasonRatingStates)
    const pending = (await f.state.storage.get<any>(MATCH_CHANGES_KEY)).pending
    const leases = f.sqlite.query("SELECT id FROM rating_mutation_leases WHERE match_id LIKE 'match-change:%'")
    expect(leases.all()).toEqual([{ id: pending.admission.leaseId }])
    f.evict()
    expect((await f.command(body, 'p3')).status).toBe(200)
    expect(leases.all()).toEqual([])
    expect(await f.db.select().from(seasonRatingStates)).toEqual(ratings)
  } finally {
    f.sqlite.close()
  }
}, 30_000)

test('scrap notification failure and a lost DO effect marker cannot replay an isolated cancellation', async () => {
  const f = await fixture({ active: true, ranked: true })
  try {
    await reportInIsolatedSeason(f)
    let accepted: any
    const put = f.state.storage.put.bind(f.state.storage)
    f.state.storage.put = (async (key: string, value: any) => {
      if (key === MATCH_CHANGES_KEY && value.pending && !accepted) accepted = structuredClone(value)
      return put(key, value)
    }) as typeof f.state.storage.put
    const body = await f.input({ action: 'scrap' })
    f.sqlite.exec(
      "CREATE TRIGGER fail_notification BEFORE INSERT ON match_change_notifications WHEN NEW.revision > 0 BEGIN SELECT RAISE(ABORT, 'scrap notification failure'); END",
    )
    expect((await f.command(body)).status).toBe(503)
    expect((await f.state.storage.get<any>(MATCH_CHANGES_KEY)).pending.effectsComplete).toBe(true)
    expect((await f.state.storage.get<any>('session-record')).phase).toBe('cancelled')
    expect((await f.db.select().from(matches))[0]!.status).toBe('cancelled')
    expect((await f.db.select().from(matchParticipants)).every(row => row.placement == null)).toBe(true)
    const ratings = await f.db.select().from(seasonRatingStates)
    f.sqlite.exec('DROP TRIGGER fail_notification')
    // Reconstruct the durable receipt gap, not an object-reference mutation of fake storage.
    accepted.pending.after.participants = structuredClone(accepted.pending.before.participants)
    await put(MATCH_CHANGES_KEY, accepted)
    f.evict()
    expect((await f.command(body)).status).toBe(200)
    expect(await f.db.select().from(seasonRatingStates)).toEqual(ratings)
    expect((await f.state.storage.get<any>(MATCH_CHANGES_KEY)).pending).toBeNull()
    expect((await f.db.select().from(matchChangeNotifications)).filter(row => row.revision === 1)).toHaveLength(2)
  } finally {
    f.sqlite.close()
  }
})

test('reported substitution atomically rolls back roster, bans and draft on a draft persistence failure', async () => {
  const f = await fixture()
  try {
    const body = await f.input({ action: 'substitute', playerId: 'p2', incomingPlayerId: 'p4' }, 'p3')
    f.sqlite.exec(
      "CREATE TRIGGER fail_draft BEFORE UPDATE OF draft_data ON matches WHEN NEW.draft_data != OLD.draft_data BEGIN SELECT RAISE(ABORT, 'draft persistence failure'); END",
    )
    expect((await f.command(body, 'p3')).status).toBe(503)
    expect((await f.db.select().from(matchParticipants)).map(row => row.playerId).sort()).toEqual(['p1', 'p2'])
    f.sqlite.exec('DROP TRIGGER fail_draft')
    f.evict()
    expect((await f.command(body, 'p3')).status).toBe(200)
    const [match] = await f.db.select().from(matches)
    expect(
      JSON.parse(match!.draftData!)
        .state.seats.map((seat: any) => seat.playerId)
        .sort(),
    ).toEqual(['p1', 'p4'])
    expect(
      (await f.state.storage.get<any>('session-record')).roster.participants.map((p: any) => p.playerId).sort(),
    ).toEqual(['p1', 'p4'])
    expect((await f.db.select().from(matchChangeNotifications)).map(row => row.playerId).sort()).toEqual([
      'p1',
      'p2',
      'p4',
    ])
  } finally {
    f.sqlite.close()
  }
})

test('legacy moderation and completed-report repair cannot write around a pending accepted command', async () => {
  const f = await fixture()
  try {
    const body = await f.input()
    f.sqlite.exec(
      "CREATE TRIGGER fail_audit BEFORE INSERT ON match_change_audit BEGIN SELECT RAISE(ABORT, 'audit failure'); END",
    )
    expect((await f.command(body)).status).toBe(503)
    f.sqlite.exec('DROP TRIGGER fail_audit')
    const input = { matchId: 'match-1', playerId: 'p1', leaderId: allLeaderIds[3]!, correctedAt: 100_000 }
    const options = { sessionNamespace: f.env.SessionDO }
    expect(await correctMatchLeadersByModerator(f.db, input)).toHaveProperty('error')
    expect(await correctMatchLeadersByModerator(f.db, input, options)).toHaveProperty('error')
    expect(
      await resolveMatchByModerator(
        f.db,
        f.env.KV,
        { matchId: 'match-1', placements: 'A', resolvedAt: 100_000 },
        options,
      ),
    ).toHaveProperty('error')
    expect(
      await cancelMatchByModerator(f.db, f.env.KV, { matchId: 'match-1', cancelledAt: 100_000 }, options),
    ).toHaveProperty('error')
    expect(
      await substituteMatchPlayerByModerator(
        f.db,
        f.env.KV,
        {
          matchId: 'match-1',
          playerId: 'p2',
          subPlayer: { playerId: 'p4', displayName: 'Player 4' },
          correctedAt: 100_000,
        },
        options,
      ),
    ).toHaveProperty('error')
    expect(
      await reportMatch(f.db, f.env.KV, { matchId: 'match-1', reporterId: 'p1', placements: 'A' }, options),
    ).toHaveProperty('error')
    expect((await f.db.select().from(matchParticipants)).find(row => row.playerId === 'p1')!.civId).toBe(
      allLeaderIds[0],
    )
    f.evict()
    expect((await f.command(body)).status).toBe(200)
  } finally {
    f.sqlite.close()
  }
})

test('accepted eligibility survives the age boundary while a season close waits for the retained admission', async () => {
  const f = await fixture()
  try {
    await f.db.insert(seasons).values({
      id: 'season-1',
      name: 'Season 1',
      seasonNumber: 1,
      startsAt: 0,
      active: true,
      ratingSystem: 'rp',
      isolatedRatingsEnabled: true,
      publicReadsEnabled: true,
    })
    await f.db.update(matches).set({ seasonId: 'season-1' })
    const body = await f.input()
    f.sqlite.exec(
      "CREATE TRIGGER fail_audit BEFORE INSERT ON match_change_audit BEGIN SELECT RAISE(ABORT, 'audit failure'); END",
    )
    expect((await f.command(body)).status).toBe(503)
    await expect(endRankedSeason(f.db)).rejects.toThrow('Results are still being saved')
    expect((await f.db.select().from(seasons))[0]!.active).toBe(true)
    await changeRatingMaintenanceState(f.db, 0, 'paused')
    f.sqlite.exec('DROP TRIGGER fail_audit')
    clock.mockReturnValue(31 * 86_400_000)
    f.evict()
    expect((await f.command(body)).status).toBe(200)
    await changeRatingMaintenanceState(f.db, 1, 'open')
    expect((await f.command(await f.input({ requestId: 'late', placements: 'A' }))).status).toBe(409)
    await endRankedSeason(f.db)
    expect((await f.db.select().from(seasons))[0]!.active).toBe(false)
  } finally {
    f.sqlite.close()
  }
})

test('old active scraps reject before acceptance and completed Normal scraps never enter RP replay', async () => {
  const old = await fixture({ active: true })
  try {
    clock.mockReturnValue(31 * 86_400_000)
    expect((await old.command(await old.input({ action: 'scrap' }))).status).toBe(409)
    expect((await old.state.storage.get<any>(MATCH_CHANGES_KEY))?.pending).toBeUndefined()
    expect(await old.db.select().from(matchChangeAudit)).toHaveLength(0)
  } finally {
    old.sqlite.close()
  }
  clock.mockReturnValue(100_000)
  const normal = await fixture({ active: true })
  try {
    await reportInIsolatedSeason(normal)
    const body = await normal.input({ action: 'scrap' })
    expect((await normal.command(body)).status).toBe(200)
    normal.evict()
    expect((await normal.command(body)).status).toBe(200)
    expect(await normal.db.select().from(playerRatingEvents)).toHaveLength(0)
    expect(await normal.db.select().from(seasonRatingStates)).toHaveLength(0)
    expect((await normal.db.select().from(matches))[0]!.status).toBe('cancelled')
  } finally {
    normal.sqlite.close()
  }
})

test('a hard interruption immediately after durable acceptance leaves an armed recovery alarm', async () => {
  const f = await fixture()
  try {
    const body = await f.input()
    const put = f.state.storage.put.bind(f.state.storage)
    f.state.storage.put = (async (key: string, value: any) => {
      await put(key, value)
      if (key === MATCH_CHANGES_KEY && value.pending) throw new Error('stop after durable acceptance')
    }) as typeof f.state.storage.put
    // Call the actual admission path without onRequest's finally, as a process interruption would.
    await expect(
      handleMatchChange((f.getRoom() as any).matchChangeRuntime(), { ...body, actorId: 'p1' }),
    ).rejects.toThrow('stop after durable acceptance')
    expect(await f.state.storage.getAlarm()).toBeGreaterThan(0)
    expect((await f.state.storage.get<any>(MATCH_CHANGES_KEY)).pending).toBeTruthy()
    f.state.storage.put = put
    f.evict()
    clock.mockReturnValue(130_001)
    await f.getRoom().alarm()
    expect((await f.state.storage.get<any>(MATCH_CHANGES_KEY)).pending).toBeNull()
    expect(await f.state.storage.get(MATCH_CHANGE_ADMISSION_KEY)).toBeUndefined()
    expect((await f.db.select().from(matchParticipants)).find(row => row.playerId === 'p1')!.placement).toBe(2)
  } finally {
    f.sqlite.close()
  }
})

test('scrap resumes terminal cleanup after its atomic rating cancellation without another RP revision', async () => {
  const f = await fixture({ active: true, ranked: true })
  try {
    await reportInIsolatedSeason(f)
    const body = await f.input({ action: 'scrap' })
    f.sqlite.exec(
      "CREATE TRIGGER fail_terminal BEFORE UPDATE OF status ON matches WHEN NEW.status = 'cancelled' BEGIN SELECT RAISE(ABORT, 'terminal persistence failure'); END",
    )
    expect((await f.command(body)).status).toBe(503)
    const [audit] = (await f.db.select().from(matchChangeAudit)).filter(row => row.revision === 1)
    expect(audit!.effectsAppliedAt).not.toBeNull()
    expect((await f.state.storage.get<any>(MATCH_CHANGES_KEY)).pending.effectsComplete).not.toBe(true)
    expect((await f.db.select().from(matchChangeNotifications)).filter(row => row.revision === 1)).toHaveLength(0)
    const ratings = await f.db.select().from(seasonRatingStates)
    f.sqlite.exec('DROP TRIGGER fail_terminal')
    f.evict()
    expect((await f.command(body)).status).toBe(200)
    expect(await f.db.select().from(seasonRatingStates)).toEqual(ratings)
    expect((await f.db.select().from(matches))[0]!.status).toBe('cancelled')
  } finally {
    f.sqlite.close()
  }
})

test('an already queued older substitution can finish its saved draft after partial pre-fix persistence', async () => {
  const f = await fixture()
  try {
    const body = await f.input({ action: 'substitute', playerId: 'p2', incomingPlayerId: 'p4' }, 'p3')
    f.sqlite.exec(
      "CREATE TRIGGER fail_audit BEFORE INSERT ON match_change_audit BEGIN SELECT RAISE(ABORT, 'audit failure'); END",
    )
    expect((await f.command(body, 'p3')).status).toBe(503)
    f.sqlite.exec('DROP TRIGGER fail_audit')
    const receipt = await f.state.storage.get<any>(MATCH_CHANGES_KEY)
    // Reconstruct the exact older participant-write/draft-write gap; keep its accepted receipt.
    await f.db.delete(matchParticipants)
    await f.db.insert(matchParticipants).values(receipt.pending.after.participants)
    f.evict()
    expect((await f.command(body, 'p3')).status).toBe(200)
    const [match] = await f.db.select().from(matches)
    expect(
      JSON.parse(match!.draftData!)
        .state.seats.map((p: any) => p.playerId)
        .sort(),
    ).toEqual(['p1', 'p4'])
    expect(
      (await f.state.storage.get<any>('session-record')).roster.participants.map((p: any) => p.playerId).sort(),
    ).toEqual(['p1', 'p4'])
  } finally {
    f.sqlite.close()
  }
})

test('concurrent legacy admission owns the same DO queue before its first participant write', async () => {
  const f = await fixture()
  let release!: () => void
  try {
    const body = await f.input()
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    release = () => gate.resolve()
    const prepare = f.env.DB.prepare.bind(f.env.DB)
    let paused = false
    f.env.DB.prepare = (query: string) => {
      const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
        new Proxy(statement, {
          get(target, property) {
            const method = Reflect.get(target, property)
            if (typeof method !== 'function') return method
            if (property === 'bind') return (...args: unknown[]) => wrap(method.apply(target, args))
            if (
              ['run', 'all', 'raw'].includes(String(property)) &&
              /update "match_participants" set "civ_id"/i.test(query)
            )
              return async (...args: unknown[]) => {
                if (!paused) {
                  paused = true
                  entered.resolve()
                  await gate.promise
                }
                return method.apply(target, args)
              }
            return method.bind(target)
          },
        })
      return wrap(prepare(query))
    }
    const legacy = correctMatchLeadersByModerator(
      f.db,
      { matchId: 'match-1', playerId: 'p1', leaderId: allLeaderIds[3]!, correctedAt: 100_000 },
      { sessionNamespace: f.env.SessionDO },
    )
    await entered.promise
    const appChange = f.command(body)
    await Promise.resolve()
    expect((await f.state.storage.get<any>(MATCH_CHANGES_KEY))?.pending).toBeUndefined()
    release()
    expect(await legacy).not.toHaveProperty('error')
    expect((await appChange).status).toBe(409)
    expect((await f.db.select().from(matchParticipants)).find(row => row.playerId === 'p1')!.civId).toBe(
      allLeaderIds[3],
    )
  } finally {
    release?.()
    f.sqlite.close()
  }
})

test('an interruption before receipt persistence reclaims only its unaccepted season admission', async () => {
  const f = await fixture()
  try {
    const body = await f.input()
    const put = f.state.storage.put.bind(f.state.storage)
    f.state.storage.put = (async (key: string, value: any) => {
      if (key === MATCH_CHANGES_KEY && value.pending) throw new Error('stop before acceptance')
      await put(key, value)
    }) as typeof f.state.storage.put
    await expect(
      handleMatchChange((f.getRoom() as any).matchChangeRuntime(), { ...body, actorId: 'p1' }),
    ).rejects.toThrow('stop before acceptance')
    expect(await f.state.storage.getAlarm()).toBeGreaterThan(0)
    expect(await f.state.storage.get(MATCH_CHANGES_KEY)).toBeUndefined()
    f.state.storage.put = put
    f.evict()
    clock.mockReturnValue(130_001)
    await f.getRoom().alarm()
    expect(await f.state.storage.get(MATCH_CHANGE_ADMISSION_KEY)).toBeUndefined()
    expect(
      f.sqlite.query("SELECT COUNT(*) AS n FROM rating_mutation_leases WHERE match_id LIKE 'match-change:%'").get(),
    ).toEqual({ n: 0 })
    expect((await f.db.select().from(matchParticipants)).find(row => row.playerId === 'p1')!.placement).toBe(1)
  } finally {
    f.sqlite.close()
  }
})

test('abandonment cleanup cannot scrub a match owned by an accepted active substitution', async () => {
  const f = await fixture({ active: true })
  try {
    const body = await f.input({ action: 'substitute', playerId: 'p2', incomingPlayerId: 'p4' })
    f.sqlite.exec(
      "CREATE TRIGGER fail_audit BEFORE INSERT ON match_change_audit BEGIN SELECT RAISE(ABORT, 'audit failure'); END",
    )
    expect((await f.command(body)).status).toBe(503)
    const pruned = await pruneAbandonedMatches(f.db, f.env.KV, { sessionNamespace: f.env.SessionDO, staleActiveMs: 1 })
    expect(pruned.removedMatchIds).toEqual([])
    expect(pruned.scrubbedMatchIds).toEqual([])
    expect(await f.db.select().from(matchParticipants)).toHaveLength(2)
    f.sqlite.exec('DROP TRIGGER fail_audit')
    f.evict()
    expect((await f.command(body)).status).toBe(200)
  } finally {
    f.sqlite.close()
  }
})

async function automaticFixture(options: { ranked?: boolean; isolated?: boolean } = {}) {
  const f = await fixture({ active: true, ranked: options.ranked })
  if (options.isolated) await seedIsolatedSeason(f)
  const record = await f.state.storage.get<any>('session-record')
  const command: AutomaticResultCommand = {
    sessionId: 'match-1',
    attemptId: 'attempt-1',
    actorId: 'p1',
    accountId: 'u1',
    result: {
      requestId: 'native-1',
      expectedVersion: record.version,
      expectedRevision: 0,
      attemptRevision: 1,
      slots: [
        { slot: 0, playerId: 'p1', gameTeam: 8 },
        { slot: 1, playerId: 'p2', gameTeam: 9 },
      ],
      evidence: {
        source: 'native-host',
        stream: 'stream-1',
        sequence: 8,
        observedAt: 90_000,
        outcome: { type: 'victory', victoryType: 'science', winner: { team: 8 } },
      },
    },
  }
  let reports = 0
  let attempts = 0
  let finishes = 0
  let failFinish = false
  const runtime: AutomaticResultRuntime = {
    db: f.db,
    storage: f.state.storage,
    read: () => (f.getRoom() as any).getRecord(),
    revision: async () => (await f.state.storage.get<any>(MATCH_CHANGES_KEY))?.revision ?? 0,
    busy: async () => false,
    arm: () => f.state.storage.setAlarm(130_000),
    admitAttempt: async (identity, input, _record, participants) => {
      attempts++
      // Test-only authority. The production adapter must call the actual archive authority in the same queue.
      if (identity.attemptId !== 'attempt-1' || input.attemptRevision !== 1)
        return { error: 'This recording belongs to an earlier game. Choose the current game.' }
      return normalizeAutomaticPlacements(
        input,
        new Map(participants.map((row, slot) => [slot, { playerId: row.playerId, team: row.team }])),
      )
    },
    report: async (pending: PendingAutomaticResult) => {
      reports++
      expect((await f.state.storage.get<any>(AUTOMATIC_RESULT_KEY)).pending.claim).toEqual(pending.claim)
      expect(await f.state.storage.getAlarm()).toBeGreaterThan(0)
      return (f.getRoom() as any).automaticResultRecoveryRuntime().report(pending)
    },
    finish: async pending => {
      finishes++
      if (failFinish) throw new Error('notification delivery interrupted')
      await (f.getRoom() as any).automaticResultRecoveryRuntime().finish(pending)
    },
  }
  return {
    ...f,
    runtime,
    automatic: command,
    counts: () => ({ reports, attempts, finishes }),
    failFinish: (value: boolean) => {
      failFinish = value
    },
  }
}

test.each([
  { ranked: false, isolated: false },
  { ranked: true, isolated: true },
])(
  'automatic report adapter reuses $ranked/$isolated reporting and exact retries never duplicate ratings',
  async options => {
    const f = await automaticFixture(options)
    try {
      const claim = spyOn(f.getRoom() as any, 'handleReportClaimCommand')
      expect((await handleAutomaticResult(f.runtime, f.automatic)).status).toBe(200)
      expect(claim).not.toHaveBeenCalled()
      const ratings = await f.db.select().from(playerRatings)
      const rp = await f.db.select().from(seasonRatingStates)
      const events = await f.db.select().from(playerRatingEvents)
      if (!options.ranked) {
        expect(ratings).toHaveLength(0)
        expect(rp).toHaveLength(0)
        expect(events).toHaveLength(0)
      } else if (options.isolated) {
        expect(rp.every(row => row.revision === 1 && row.seasonGames === 1)).toBe(true)
      } else {
        expect(ratings.every(row => row.gamesPlayed === 1)).toBe(true)
      }
      expect((await f.db.select().from(matchParticipants)).map(row => row.placement)).toEqual([1, 2])
      expect(JSON.parse((await f.db.select().from(matches))[0]!.draftData!).outcome).toEqual({
        type: 'victory',
        victoryType: 'science',
        winners: ['p1'],
      })
      expect((await f.db.select().from(matchChangeNotifications)).map(row => row.revision)).toEqual([0, 0])
      expect((await f.db.select().from(matchChangeAudit))[0]).toMatchObject({ revision: 0, action: 'report' })
      const history = await f.request('/api/match/match-1/changes/history')
      expect(history.status).toBe(200)
      const { changes } = (await history.json()) as any
      expect(changes).toHaveLength(1)
      expect(changes[0]).toMatchObject({
        revision: 0,
        action: 'report',
        authority: 'participant',
        before: { status: 'active' },
        after: { match: { status: 'completed' }, resultRevision: 0 },
      })
      expect(changes[0].before).toEqual({ status: 'active' })
      expect(changes[0].after.participants).toHaveLength(2)
      f.evict()
      expect((await handleAutomaticResult(f.runtime, structuredClone(f.automatic))).status).toBe(200)
      expect(f.counts().reports).toBe(1)
      expect(await f.db.select().from(playerRatings)).toEqual(ratings)
      expect(await f.db.select().from(seasonRatingStates)).toEqual(rp)
      expect(await f.db.select().from(playerRatingEvents)).toEqual(events)
      const changed = structuredClone(f.automatic) as any
      changed.result.evidence.outcome.winner = { team: 9 }
      expect((await handleAutomaticResult(f.runtime, changed)).status).toBe(409)
      changed.result.requestId = 'native-2'
      expect((await handleAutomaticResult(f.runtime, changed)).status).toBe(409)
      expect(f.counts().reports).toBe(1)
    } finally {
      f.sqlite.close()
    }
  },
)

test('a pending result blocks host changes, also when it is held during admission, and keeps no rating lease', async () => {
  const f = await fixture({ active: true, ranked: true })
  try {
    await seedIsolatedSeason(f)
    const PENDING = 'This result is still pending. Try again in a few minutes.'
    const hold = () =>
      f.db.insert(heldMatchReports).values({ matchId: 'match-1', reporterId: 'p1', placements: 'A', createdAt: 50_000 })
    const scrap = await f.input({ action: 'scrap', requestId: 'scrap-1', reason: 'Match agreed to be scrapped.' })
    await hold()
    const before = await f.command(scrap)
    expect(before.status).toBe(409)
    expect(((await before.json()) as any).error).toBe(PENDING)

    await f.db.delete(heldMatchReports)
    const put = f.state.storage.put.bind(f.state.storage)
    f.state.storage.put = (async (key: string, value: unknown) => {
      await put(key, value)
      if (key === MATCH_CHANGE_ADMISSION_KEY) await hold()
    }) as typeof f.state.storage.put
    const during = await f.command({ ...scrap, requestId: 'scrap-2' })
    f.state.storage.put = put
    expect(during.status).toBe(409)
    expect(((await during.json()) as any).error).toBe(PENDING)

    expect(f.sqlite.query("SELECT id FROM rating_mutation_leases WHERE match_id LIKE 'match-change:%'").all()).toEqual(
      [],
    )
    expect((await f.state.storage.get<any>(MATCH_CHANGES_KEY))?.pending).toBeUndefined()
    expect(await f.state.storage.get(MATCH_CHANGE_ADMISSION_KEY)).toBeUndefined()
    expect(await f.db.select().from(heldMatchReports)).toHaveLength(1)
    expect((await f.db.select().from(matches))[0]!.status).toBe('active')

    await f.db.delete(heldMatchReports)
    expect((await f.command({ ...scrap, requestId: 'scrap-3' })).status).toBe(200)
  } finally {
    f.sqlite.close()
  }
})

test('a pending result blocks an automatic report, also when it is held during admission, and keeps no rating lease', async () => {
  const f = await automaticFixture({ ranked: true, isolated: true })
  try {
    const PENDING = 'This result is still pending. Try again in a few minutes.'
    const hold = () =>
      f.db.insert(heldMatchReports).values({ matchId: 'match-1', reporterId: 'p1', placements: 'A', createdAt: 50_000 })
    await hold()
    const before = await handleAutomaticResult(f.runtime, f.automatic)
    expect(before.status).toBe(409)
    expect(((await before.json()) as any).error).toBe(PENDING)

    await f.db.delete(heldMatchReports)
    const put = f.state.storage.put.bind(f.state.storage)
    f.state.storage.put = (async (key: string, value: unknown) => {
      await put(key, value)
      if (key === AUTOMATIC_RESULT_ADMISSION_KEY) await hold()
    }) as typeof f.state.storage.put
    const during = await handleAutomaticResult(f.runtime, f.automatic)
    f.state.storage.put = put
    expect(during.status).toBe(409)
    expect(((await during.json()) as any).error).toBe(PENDING)

    expect(f.sqlite.query("SELECT id FROM rating_mutation_leases WHERE match_id LIKE 'match-change:%'").all()).toEqual(
      [],
    )
    expect(await f.state.storage.get(AUTOMATIC_RESULT_KEY)).toBeUndefined()
    expect(await f.state.storage.get(AUTOMATIC_RESULT_ADMISSION_KEY)).toBeUndefined()
    expect(f.counts().reports).toBe(0)
    expect((await f.db.select().from(matchParticipants)).every(row => row.placement == null)).toBe(true)
  } finally {
    f.sqlite.close()
  }
})

test('automatic admission rejects stale host, account, version, result revision, attempt and full roster before receipt', async () => {
  const f = await automaticFixture()
  try {
    for (const identity of [
      { actorId: 'p2', accountId: 'u2' },
      { actorId: 'p1', accountId: 'u2' },
    ])
      expect((await handleAutomaticResult(f.runtime, { ...f.automatic, ...identity })).status).toBe(403)
    for (const patch of [
      { expectedVersion: 999 },
      { expectedRevision: 1 },
      { attemptRevision: 2 },
      {
        slots: [
          { slot: 0, playerId: 'p1', gameTeam: 8 },
          { slot: 1, playerId: 'p4', gameTeam: 9 },
        ],
      },
    ]) {
      const body = structuredClone(f.automatic) as any
      Object.assign(body.result, patch)
      expect((await handleAutomaticResult(f.runtime, body)).status).toBe(409)
    }
    expect((await handleAutomaticResult(f.runtime, { ...f.automatic, attemptId: 'older-attempt' })).status).toBe(409)
    f.runtime.busy = async () => true
    expect((await handleAutomaticResult(f.runtime, f.automatic)).status).toBe(409)
    expect(await f.state.storage.get(AUTOMATIC_RESULT_KEY)).toBeUndefined()
    expect(f.counts().reports).toBe(0)
    expect(await f.db.select().from(matchChangeAudit)).toHaveLength(0)
    expect((await f.db.select().from(matchParticipants)).every(row => row.placement == null)).toBe(true)
  } finally {
    f.sqlite.close()
  }
})

test('automatic receipt survives a process interruption immediately after acceptance, with its owned claim and alarm', async () => {
  const f = await automaticFixture({ ranked: true, isolated: true })
  try {
    const put = f.state.storage.put.bind(f.state.storage)
    f.state.storage.put = (async (key: string, value: unknown) => {
      await put(key, value)
      if (key === AUTOMATIC_RESULT_KEY) throw new Error('stop after accepted report')
    }) as typeof f.state.storage.put
    await expect(handleAutomaticResult(f.runtime, f.automatic)).rejects.toThrow('stop after accepted report')
    expect(await f.state.storage.getAlarm()).toBeGreaterThan(0)
    expect((await f.state.storage.get<any>(AUTOMATIC_RESULT_KEY)).pending.claim.matchId).toBe('match-1')
    expect(f.counts().reports).toBe(0)
    f.state.storage.put = put
    f.evict()
    await changeRatingMaintenanceState(f.db, 0, 'paused')
    clock.mockReturnValue(31 * 86_400_000)
    expect((await repairAutomaticResult(f.runtime)).status).toBe(200)
    expect((await f.db.select().from(seasonRatingStates)).every(row => row.revision === 1)).toBe(true)
    expect((await handleAutomaticResult(f.runtime, f.automatic)).status).toBe(200)
    expect(f.counts().reports).toBe(1)
  } finally {
    f.sqlite.close()
  }
})

test('automatic notification retries retain the fingerprint and never call reporting again after effects completion', async () => {
  const f = await automaticFixture({ ranked: true, isolated: true })
  try {
    f.failFinish(true)
    expect((await handleAutomaticResult(f.runtime, f.automatic)).status).toBe(503)
    const saved = await f.state.storage.get<any>(AUTOMATIC_RESULT_KEY)
    expect(saved.pending.effectsComplete).toBe(true)
    const ratings = await f.db.select().from(seasonRatingStates)
    f.evict()
    f.failFinish(false)
    expect((await handleAutomaticResult(f.runtime, f.automatic)).status).toBe(200)
    expect(f.counts().reports).toBe(1)
    expect(await f.db.select().from(seasonRatingStates)).toEqual(ratings)
    expect((await f.state.storage.get<any>(AUTOMATIC_RESULT_KEY)).receipt.fingerprint).toBe(saved.receipt.fingerprint)
  } finally {
    f.sqlite.close()
  }
})

test.each([
  { ranked: false, isolated: false },
  { ranked: true, isolated: true },
])('a lost automatic effect-stage receipt repairs $ranked/$isolated without another rating update', async options => {
  const f = await automaticFixture(options)
  try {
    const put = f.state.storage.put.bind(f.state.storage)
    let accepted: any
    f.state.storage.put = (async (key: string, value: any) => {
      if (key === AUTOMATIC_RESULT_KEY && value.pending && !accepted) accepted = structuredClone(value)
      return put(key, value)
    }) as typeof f.state.storage.put
    expect((await handleAutomaticResult(f.runtime, f.automatic)).status).toBe(200)
    const ratings = await f.db.select().from(seasonRatingStates)
    const legacy = await f.db.select().from(playerRatings)
    const events = await f.db.select().from(playerRatingEvents)
    await put(AUTOMATIC_RESULT_KEY, accepted)
    f.evict()
    expect((await repairAutomaticResult(f.runtime)).status).toBe(200)
    expect(await f.db.select().from(seasonRatingStates)).toEqual(ratings)
    expect(await f.db.select().from(playerRatings)).toEqual(legacy)
    expect(await f.db.select().from(playerRatingEvents)).toEqual(events)
    expect(await f.db.select().from(matchChangeNotifications)).toHaveLength(2)
  } finally {
    f.sqlite.close()
  }
})

test.each([
  { ranked: false, isolated: false },
  { ranked: true, isolated: true },
])(
  'automatic $ranked/$isolated recovery finishes a failed initial notification without duplicate ratings',
  async options => {
    const f = await automaticFixture(options)
    try {
      f.sqlite.exec(
        "CREATE TRIGGER fail_initial_notification BEFORE INSERT ON match_change_notifications BEGIN SELECT RAISE(ABORT, 'initial notification interrupted'); END",
      )
      expect((await handleAutomaticResult(f.runtime, f.automatic)).status).toBe(503)
      expect((await f.state.storage.get<any>(AUTOMATIC_RESULT_KEY)).pending.effectsComplete).toBe(true)
      expect(
        f.sqlite.query("SELECT COUNT(*) AS n FROM rating_mutation_leases WHERE match_id LIKE 'match-change:%'").get(),
      ).toEqual({ n: 1 })
      f.sqlite.exec('DROP TRIGGER fail_initial_notification')
      f.evict()
      expect((await handleAutomaticResult(f.runtime, f.automatic)).status).toBe(200)
      expect(f.counts().reports).toBe(1)
      const legacy = await f.db.select().from(playerRatings)
      const rp = await f.db.select().from(seasonRatingStates)
      expect(legacy.every(row => row.gamesPlayed === 1)).toBe(true)
      expect(rp.every(row => row.revision === 1 && row.seasonGames === 1)).toBe(true)
      if (!options.ranked) {
        expect(legacy).toHaveLength(0)
        expect(rp).toHaveLength(0)
      }
      expect((await f.db.select().from(matchChangeNotifications)).map(row => row.revision)).toEqual([0, 0])
      expect((await handleAutomaticResult(f.runtime, f.automatic)).status).toBe(200)
      expect(await f.db.select().from(playerRatings)).toEqual(legacy)
      expect(await f.db.select().from(seasonRatingStates)).toEqual(rp)
    } finally {
      f.sqlite.close()
    }
  },
)

test('social result enqueue retries preserve initial zero and the exact correction revision without repeating ratings', async () => {
  const f = await automaticFixture({ ranked: true, isolated: true })
  try {
    const activeSub = await f.input({
      action: 'substitute',
      playerId: 'p2',
      incomingPlayerId: 'p4',
      requestId: 'active-sub',
    })
    expect((await f.command(activeSub)).status).toBe(200)
    expect(f.sqlite.query('SELECT * FROM social_inbox').all()).toHaveLength(0)
    const record = await f.state.storage.get<any>('session-record')
    f.automatic.result = {
      ...f.automatic.result,
      expectedVersion: record.version,
      expectedRevision: 1,
      slots: [
        { slot: 0, playerId: 'p1', gameTeam: 8 },
        { slot: 1, playerId: 'p4', gameTeam: 9 },
      ],
    }
    f.sqlite.exec(
      "CREATE TRIGGER fail_social_initial BEFORE INSERT ON social_inbox WHEN NEW.event = 'result_reported' BEGIN SELECT RAISE(ABORT, 'synthetic social failure'); END",
    )
    expect((await handleAutomaticResult(f.runtime, f.automatic)).status).toBe(503)
    expect((await f.state.storage.get<any>(AUTOMATIC_RESULT_KEY)).pending.effectsComplete).toBe(true)
    expect((await f.state.storage.get<any>('session-record')).terminalSync).not.toBeNull()
    const initialRatings = await f.db.select().from(seasonRatingStates)
    const initialEvents = await f.db.select().from(playerRatingEvents)
    f.sqlite.exec('DROP TRIGGER fail_social_initial')
    f.evict()
    expect((await handleAutomaticResult(f.runtime, f.automatic)).status).toBe(200)
    expect(f.counts().reports).toBe(1)
    expect(await f.db.select().from(seasonRatingStates)).toEqual(initialRatings)
    expect(await f.db.select().from(playerRatingEvents)).toEqual(initialEvents)
    expect((await f.state.storage.get<any>('session-record')).terminalSync).toBeNull()
    const inbox = () =>
      f.sqlite
        .query('SELECT recipient_id,event,dedupe_key,payload_json FROM social_inbox ORDER BY recipient_id,dedupe_key')
        .all() as {
        recipient_id: string
        event: string
        dedupe_key: string
        payload_json: string
      }[]
    expect(inbox().map(row => [row.recipient_id, row.event, JSON.parse(row.payload_json).revision])).toEqual([
      ['p1', 'result_reported', 0],
      ['p4', 'result_reported', 0],
    ])
    const correctedSub = await f.input(
      { action: 'substitute', playerId: 'p4', incomingPlayerId: 'p2', requestId: 'reported-sub' },
      'p3',
    )
    f.sqlite.exec(
      "CREATE TRIGGER fail_social_correction BEFORE INSERT ON social_inbox WHEN NEW.event = 'result_revised' BEGIN SELECT RAISE(ABORT, 'synthetic social failure'); END",
    )
    expect((await f.command(correctedSub, 'p3')).status).toBe(503)
    const pending = (await f.state.storage.get<any>(MATCH_CHANGES_KEY)).pending
    expect(pending).toMatchObject({ revision: 2, effectsComplete: true })
    const correctedRatings = await f.db.select().from(seasonRatingStates)
    const correctedEvents = await f.db.select().from(playerRatingEvents)
    f.sqlite.exec('DROP TRIGGER fail_social_correction')
    f.evict()
    expect((await f.command(correctedSub, 'p3')).status).toBe(200)
    expect((await f.state.storage.get<any>(MATCH_CHANGES_KEY)).pending).toBeNull()
    expect(await f.db.select().from(seasonRatingStates)).toEqual(correctedRatings)
    expect(await f.db.select().from(playerRatingEvents)).toEqual(correctedEvents)
    const revised = inbox().filter(row => row.event === 'result_revised')
    expect(revised.map(row => row.recipient_id)).toEqual(['p1', 'p2', 'p4'])
    expect(
      revised.every(row => JSON.parse(row.payload_json).revision === 2 && row.dedupe_key === 'result:match-1:2'),
    ).toBe(true)
    const accepted = inbox()
    expect((await f.command(correctedSub, 'p3')).status).toBe(200)
    expect((await handleAutomaticResult(f.runtime, f.automatic)).status).toBe(200)
    expect(inbox()).toEqual(accepted)
    expect(f.counts().reports).toBe(1)
    const scrap = await f.input({ action: 'scrap', requestId: 'scrap-after-result' })
    expect((await f.command(scrap)).status).toBe(200)
    expect(inbox()).toEqual(accepted)
  } finally {
    f.sqlite.close()
  }
})

test.each(['result', 'scrap'] as const)(
  'early terminal alarms retain the durable %s correction owner after eviction',
  async action => {
    const f = await fixture({ active: true, ranked: action === 'scrap' })
    const reports = spyOn(reportService, 'reportMatch')
    try {
      if (action === 'scrap') await seedIsolatedSeason(f)
      const reported = await reportMatch(
        f.db,
        f.env.KV,
        { matchId: 'match-1', reporterId: 'p1', placements: 'A' },
        { sessionNamespace: f.env.SessionDO },
      )
      expect(reported).not.toHaveProperty('error')
      if (!('error' in reported) && reported.reportClaim)
        await releaseReportedMatchProcessingClaim(f.env.SessionDO, reported.reportClaim)
      const initialReportCalls = reports.mock.calls.length
      const substitution = await f.input(
        { action: 'substitute', playerId: 'p2', incomingPlayerId: 'p4', requestId: 'reported-substitution' },
        'p3',
      )
      expect((await f.command(substitution, 'p3')).status).toBe(200)
      const initialRecipients = () =>
        f.sqlite
          .query("SELECT recipient_id FROM social_inbox WHERE event='result_reported' ORDER BY recipient_id")
          .all()
      expect(initialRecipients()).toEqual([{ recipient_id: 'p1' }, { recipient_id: 'p2' }])
      const command = await f.input({ action, requestId: 'delayed-terminal-correction' }, 'p3')
      const failure = spyOn(f.getRoom() as any, 'applyTerminalLifecycleSideEffects').mockRejectedValueOnce(
        new Error('Synthetic terminal effect interruption'),
      )
      expect((await f.command(command, 'p3')).status).toBe(503)
      failure.mockRestore()
      const pending = (await f.state.storage.get<any>(MATCH_CHANGES_KEY)).pending
      const terminal = (await f.state.storage.get<any>('session-record')).terminalSync
      expect(pending).toMatchObject({ revision: 2, nextRetryAt: 130_000 })
      expect(terminal).toMatchObject({
        nextRetryAt: 101_000,
        owner: {
          type: 'match-change',
          requestId: pending.requestId,
          fingerprint: pending.fingerprint,
          revision: 2,
        },
      })
      const ratings = await f.db.select().from(seasonRatingStates)
      const events = await f.db.select().from(playerRatingEvents)
      const audits = await f.db.select().from(matchChangeAudit)
      const receipts = await f.db.select().from(matchChangeNotifications)
      const inbox = f.sqlite.query('SELECT * FROM social_inbox ORDER BY id').all()
      f.sqlite.exec('CREATE TABLE terminal_effect_writes (table_name TEXT NOT NULL, operation TEXT NOT NULL)')
      for (const table of ['season_rating_states', 'player_ratings', 'player_rating_events', 'match_participants']) {
        for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
          f.sqlite.exec(
            `CREATE TRIGGER track_terminal_${table}_${operation} AFTER ${operation} ON ${table} BEGIN INSERT INTO terminal_effect_writes VALUES ('${table}', '${operation}'); END`,
          )
        }
      }
      f.evict()
      clock.mockReturnValue(101_000)
      const earlyFailure = spyOn(f.getRoom() as any, 'applyTerminalLifecycleSideEffects').mockRejectedValueOnce(
        new Error('Synthetic repeated terminal interruption'),
      )
      await f.getRoom().onAlarm()
      earlyFailure.mockRestore()
      expect((await f.state.storage.get<any>('session-record')).terminalSync).toMatchObject({
        owner: terminal.owner,
        nextRetryAt: 103_000,
        attempts: 2,
      })
      f.evict()
      clock.mockReturnValue(103_000)
      await f.getRoom().onAlarm()
      expect((await f.state.storage.get<any>('session-record')).terminalSync).toBeNull()
      expect((await f.state.storage.get<any>(MATCH_CHANGES_KEY)).pending).toMatchObject({
        revision: 2,
        nextRetryAt: 130_000,
      })
      expect(initialRecipients()).toEqual([{ recipient_id: 'p1' }, { recipient_id: 'p2' }])
      expect(f.sqlite.query('SELECT * FROM social_inbox ORDER BY id').all()).toEqual(inbox)
      expect(await f.db.select().from(matchChangeAudit)).toEqual(audits)
      expect(await f.db.select().from(matchChangeNotifications)).toEqual(receipts)
      expect(await f.db.select().from(seasonRatingStates)).toEqual(ratings)
      expect(await f.db.select().from(playerRatingEvents)).toEqual(events)
      expect(f.sqlite.query('SELECT * FROM terminal_effect_writes').all()).toEqual([])
      f.evict()
      clock.mockReturnValue(130_000)
      await f.getRoom().onAlarm()
      expect((await f.state.storage.get<any>(MATCH_CHANGES_KEY)).pending).toBeNull()
      expect(await f.db.select().from(seasonRatingStates)).toEqual(ratings)
      expect(await f.db.select().from(playerRatingEvents)).toEqual(events)
      expect(reports.mock.calls.length).toBe(initialReportCalls)
      expect(f.sqlite.query('SELECT * FROM terminal_effect_writes').all()).toEqual([])
      const revised = f.sqlite
        .query(
          "SELECT recipient_id,dedupe_key,payload_json FROM social_inbox WHERE event='result_revised' AND dedupe_key='result:match-1:2' ORDER BY recipient_id",
        )
        .all() as { recipient_id: string; dedupe_key: string; payload_json: string }[]
      expect(revised.map(row => row.recipient_id)).toEqual(action === 'result' ? ['p1', 'p4'] : [])
      expect(revised.every(row => JSON.parse(row.payload_json).revision === 2)).toBe(true)
      expect((await f.db.select().from(matchChangeAudit)).map(row => [row.revision, row.requestId])).toEqual([
        [0, 'initial-report'],
        [1, 'reported-substitution'],
        [2, 'delayed-terminal-correction'],
      ])
      expect((await f.command(command, 'p3')).status).toBe(200)
      expect(await f.db.select().from(seasonRatingStates)).toEqual(ratings)
      expect(await f.db.select().from(playerRatingEvents)).toEqual(events)
      expect(
        f.sqlite.query("SELECT COUNT(*) AS n FROM social_inbox WHERE dedupe_key='result:match-1:2'").get(),
      ).toEqual({ n: action === 'result' ? 2 : 0 })
      expect(f.sqlite.query('SELECT * FROM terminal_effect_writes').all()).toEqual([])
    } finally {
      reports.mockRestore()
      f.sqlite.close()
    }
  },
)

test.each([0, 7])(
  'ordinary cancellation keeps a session-owned terminal receipt without an accepted change (prior revision %d)',
  async revision => {
    const f = await fixture({ active: true })
    const room = f.getRoom() as any
    const apply = room.applyTerminalLifecycleSideEffects.bind(room)
    const owners: unknown[] = []
    const observed = spyOn(room, 'applyTerminalLifecycleSideEffects').mockImplementation(
      async (db: unknown, command: unknown, owner: unknown) => {
        owners.push({ owner, saved: (await f.state.storage.get<any>('session-record')).terminalSync.owner })
        return apply(db, command, owner)
      },
    )
    try {
      const record = await f.state.storage.get<any>('session-record')
      await f.state.storage.put('session-record', { ...record, matchChangeRevision: revision })
      expect((await f.state.storage.get<any>(MATCH_CHANGES_KEY))?.pending ?? null).toBeNull()
      const result = await cancelMatchByModerator(
        f.db,
        f.env.KV,
        { matchId: 'match-1', actorId: 'p3', cancelledAt: 100_000, reason: 'Cancel this match.' },
        { sessionNamespace: f.env.SessionDO },
      )
      expect('error' in result).toBe(false)
      expect(owners).toEqual([{ owner: { type: 'session' }, saved: { type: 'session' } }])
      const saved = await f.state.storage.get<any>('session-record')
      expect(saved.phase).toBe('cancelled')
      expect(saved.terminalSync).toBeNull()
      expect((await f.state.storage.get<any>(MATCH_CHANGES_KEY))?.pending ?? null).toBeNull()
      expect((await f.db.select().from(matches))[0]?.status).toBe('cancelled')
    } finally {
      observed.mockRestore()
      f.sqlite.close()
    }
  },
)

test('terminal command JSON cannot forge correction ownership or suppress a genuine initial result', async () => {
  const f = await fixture({ active: true })
  try {
    const failure = spyOn(f.getRoom() as any, 'applyTerminalLifecycleSideEffects').mockRejectedValueOnce(
      new Error('Synthetic terminal interruption'),
    )
    const response = await f.getRoom().fetch(
      new Request('https://session/commands/session-lifecycle', {
        method: 'POST',
        body: JSON.stringify({
          type: 'mark-reported',
          matchId: 'match-1',
          at: 100_000,
          owner: {
            type: 'match-change',
            matchId: 'match-1',
            requestId: 'forged-change',
            fingerprint: 'forged',
            revision: 8,
          },
        }),
      }),
    )
    expect(response.status).toBe(503)
    failure.mockRestore()
    expect((await f.state.storage.get<any>('session-record')).terminalSync.owner).toEqual({ type: 'session' })
    f.evict()
    clock.mockReturnValue(101_000)
    await f.getRoom().onAlarm()
    expect(
      f.sqlite
        .query("SELECT recipient_id,dedupe_key FROM social_inbox WHERE event='result_reported' ORDER BY recipient_id")
        .all(),
    ).toEqual([
      { recipient_id: 'p1', dedupe_key: 'result:match-1:0' },
      { recipient_id: 'p2', dedupe_key: 'result:match-1:0' },
    ])
    expect((await f.db.select().from(matchChangeAudit)).map(row => row.revision)).toEqual([0])
  } finally {
    f.sqlite.close()
  }
})

test('older terminal receipts recover correction ownership from the exact durable accepted request', async () => {
  const f = await fixture()
  try {
    const command = await f.input({ requestId: 'older-correction' })
    const failure = spyOn(f.getRoom() as any, 'applyTerminalLifecycleSideEffects').mockRejectedValueOnce(
      new Error('Synthetic terminal interruption'),
    )
    expect((await f.command(command)).status).toBe(503)
    failure.mockRestore()
    const record = await f.state.storage.get<any>('session-record')
    delete record.terminalSync.owner
    await f.state.storage.put('session-record', record)
    f.evict()
    clock.mockReturnValue(101_000)
    const repeated = spyOn(f.getRoom() as any, 'applyTerminalLifecycleSideEffects').mockRejectedValueOnce(
      new Error('Synthetic repeated interruption'),
    )
    await f.getRoom().onAlarm()
    repeated.mockRestore()
    const pending = (await f.state.storage.get<any>(MATCH_CHANGES_KEY)).pending
    expect((await f.state.storage.get<any>('session-record')).terminalSync.owner).toEqual({
      type: 'match-change',
      matchId: 'match-1',
      requestId: pending.requestId,
      fingerprint: pending.fingerprint,
      revision: 1,
    })
    f.evict()
    clock.mockReturnValue(103_000)
    await f.getRoom().onAlarm()
    expect(f.sqlite.query("SELECT * FROM social_inbox WHERE event='result_reported'").all()).toEqual([])
    expect((await f.state.storage.get<any>(MATCH_CHANGES_KEY)).pending.revision).toBe(1)
    clock.mockReturnValue(130_000)
    await f.getRoom().onAlarm()
    expect((await f.state.storage.get<any>(MATCH_CHANGES_KEY)).pending).toBeNull()
    expect(f.sqlite.query("SELECT dedupe_key FROM social_inbox WHERE event='result_revised'").all()).toEqual([
      { dedupe_key: 'result:match-1:1' },
      { dedupe_key: 'result:match-1:1' },
    ])
  } finally {
    f.sqlite.close()
  }
})

test('an orphan automatic admission releases its lease without manufacturing a report', async () => {
  const f = await automaticFixture()
  try {
    const put = f.state.storage.put.bind(f.state.storage)
    f.state.storage.put = (async (key: string, value: unknown) => {
      if (key === AUTOMATIC_RESULT_KEY) throw new Error('stop before report acceptance')
      return put(key, value)
    }) as typeof f.state.storage.put
    await expect(handleAutomaticResult(f.runtime, f.automatic)).rejects.toThrow('stop before report acceptance')
    expect(await f.state.storage.getAlarm()).toBeGreaterThan(0)
    expect(await f.state.storage.get(AUTOMATIC_RESULT_KEY)).toBeUndefined()
    f.state.storage.put = put
    await recoverAutomaticResultAdmission(f.runtime)
    expect(await f.state.storage.get(AUTOMATIC_RESULT_ADMISSION_KEY)).toBeUndefined()
    expect(
      f.sqlite.query("SELECT COUNT(*) AS n FROM rating_mutation_leases WHERE match_id LIKE 'match-change:%'").get(),
    ).toEqual({ n: 0 })
    expect(f.counts().reports).toBe(0)
  } finally {
    f.sqlite.close()
  }
})

test('SessionDO alarm repairs a durably accepted automatic report after eviction without a request finally', async () => {
  const f = await automaticFixture({ ranked: true, isolated: true })
  try {
    const put = f.state.storage.put.bind(f.state.storage)
    f.state.storage.put = (async (key: string, value: unknown) => {
      await put(key, value)
      if (key === AUTOMATIC_RESULT_KEY) throw new Error('process stopped after native receipt')
    }) as typeof f.state.storage.put
    await expect(handleAutomaticResult(f.runtime, f.automatic)).rejects.toThrow('process stopped after native receipt')
    f.state.storage.put = put
    f.evict()
    clock.mockReturnValue(130_001)
    await f.getRoom().alarm()
    expect((await f.state.storage.get<any>(AUTOMATIC_RESULT_KEY)).pending).toBeNull()
    expect(
      (await f.db.select().from(seasonRatingStates)).every(row => row.revision === 1 && row.seasonGames === 1),
    ).toBe(true)
    expect((await f.db.select().from(matchChangeNotifications)).map(row => row.revision)).toEqual([0, 0])
    expect((await handleAutomaticResult(f.runtime, f.automatic)).status).toBe(200)
    expect(f.counts().reports).toBe(0)
  } finally {
    f.sqlite.close()
  }
})

test('accepted automatic report holds the canonical mutation barriers and an owned nonexpiring claim', async () => {
  const f = await automaticFixture()
  try {
    f.runtime.report = async () => ({ error: 'Injected report interruption.' })
    expect((await handleAutomaticResult(f.runtime, f.automatic)).status).toBe(503)
    clock.mockReturnValue(100_000 + 20 * 60_000)
    const claim = await (f.getRoom() as any).getActiveReportClaimMarker('match-1')
    expect(claim.claimId).toBe((await f.state.storage.get<any>(AUTOMATIC_RESULT_KEY)).pending.claim.claimId)
    const options = { sessionNamespace: f.env.SessionDO }
    expect((await f.command(await f.input({ action: 'scrap' }))).status).toBe(409)
    expect(
      await resolveMatchByModerator(
        f.db,
        f.env.KV,
        { matchId: 'match-1', placements: 'B', resolvedAt: Date.now() },
        options,
      ),
    ).toHaveProperty('error')
    expect(
      await cancelMatchByModerator(f.db, f.env.KV, { matchId: 'match-1', cancelledAt: Date.now() }, options),
    ).toHaveProperty('error')
    expect(
      await substituteMatchPlayerByModerator(
        f.db,
        f.env.KV,
        {
          matchId: 'match-1',
          playerId: 'p2',
          subPlayer: { playerId: 'p4', displayName: 'Player 4' },
          correctedAt: Date.now(),
        },
        options,
      ),
    ).toHaveProperty('error')
    expect(
      await reportMatch(f.db, f.env.KV, { matchId: 'match-1', reporterId: 'p2', placements: 'B' }, options),
    ).toHaveProperty('error')
    expect((await pruneAbandonedMatches(f.db, f.env.KV, { ...options, staleActiveMs: 1 })).removedMatchIds).toEqual([])
    expect((await f.db.select().from(matchParticipants)).map(row => row.playerId).sort()).toEqual(['p1', 'p2'])
    expect((await f.db.select().from(matchParticipants)).every(row => row.placement == null)).toBe(true)
    expect(await f.db.select().from(matchChangeAudit)).toHaveLength(0)
  } finally {
    f.sqlite.close()
  }
})

test('winner-only automatic FFA observations reject before any durable acceptance or rating writes', async () => {
  const f = await automaticFixture()
  try {
    const record = await f.state.storage.get<any>('session-record')
    record.mode = 'ffa'
    record.roster.participants.push({ ...record.roster.participants[1], playerId: 'p3' })
    record.roster.slots.push('p3')
    await f.state.storage.put('session-record', record)
    await f.db.update(matchParticipants).set({ team: null })
    await f.db
      .insert(matchParticipants)
      .values({ matchId: 'match-1', playerId: 'p3', team: null, civId: allLeaderIds[2] })
    await f.db.update(matches).set({ gameMode: 'ffa' })
    const body = f.automatic as any
    body.result.slots.push({ slot: 2, playerId: 'p3', gameTeam: -1 })
    expect((await handleAutomaticResult(f.runtime, body)).status).toBe(409)
    expect(await f.state.storage.get(AUTOMATIC_RESULT_KEY)).toBeUndefined()
    expect(await f.db.select().from(playerRatingEvents)).toHaveLength(0)
    expect(await f.db.select().from(matchChangeAudit)).toHaveLength(0)
    expect(f.counts().reports).toBe(0)
  } finally {
    f.sqlite.close()
  }
})

async function nativeHttpFixture(options: { ranked?: boolean; isolated?: boolean } = {}) {
  const f = await automaticFixture(options)
  const record = await f.state.storage.get<any>('session-record')
  clock.mockReturnValue(80_000)
  const approval = await f.request(
    '/api/games/match-1/attempts',
    'p1',
    {
      commandKey: 'approve-1',
      expectedVersion: record.version,
      slots: [
        { slot: 0, playerId: 'p1' },
        { slot: 1, playerId: 'p2' },
      ],
    },
    'u1',
  )
  expect(approval.status).toBe(200)
  const { attempt } = await approval.json<any>()
  clock.mockReturnValue(100_000)
  const body = structuredClone(f.automatic.result) as AutomaticMatchResultRequest
  body.attemptRevision = attempt.session_version
  const send = (value: unknown = body, actor = 'p1', accountId: string | undefined = 'u1', attemptId = attempt.id) =>
    f.request(`/api/games/match-1/attempts/${attemptId}/report`, actor, value, accountId)
  return { ...f, body, attempt, send }
}

test.each([
  { ranked: false, isolated: false },
  { ranked: true, isolated: true },
])(
  'HTTP automatic $ranked/$isolated first reports use real approved archive authority and exact retries',
  async options => {
    const f = await nativeHttpFixture(options)
    const reports = spyOn(reportService, 'reportMatch')
    const claim = spyOn(f.getRoom() as any, 'handleReportClaimCommand')
    try {
      const response = await f.send()
      expect(response.status).toBe(200)
      expect(response.headers.get('Cache-Control')).toBe('private, no-store')
      expect(await response.json()).toMatchObject({ ok: true, requestId: 'native-1', revision: 0, acceptedAt: 100_000 })
      expect(reports).toHaveBeenCalledTimes(1)
      expect(claim).not.toHaveBeenCalled()
      const legacy = await f.db.select().from(playerRatings)
      const rp = await f.db.select().from(seasonRatingStates)
      const events = await f.db.select().from(playerRatingEvents)
      expect((await f.db.select().from(matchParticipants)).map(row => row.placement)).toEqual([1, 2])
      expect((await f.db.select().from(matchChangeNotifications)).map(row => row.revision)).toEqual([0, 0])
      const retry = structuredClone(f.body)
      retry.slots.reverse()
      f.evict()
      expect((await f.send(retry)).status).toBe(200)
      expect(reports).toHaveBeenCalledTimes(1)
      expect(await f.db.select().from(playerRatings)).toEqual(legacy)
      expect(await f.db.select().from(seasonRatingStates)).toEqual(rp)
      expect(await f.db.select().from(playerRatingEvents)).toEqual(events)
      expect((await f.send({ ...f.body, requestId: 'another-result' })).status).toBe(409)
      expect((await f.send({ ...f.body, expectedVersion: 999 })).status).toBe(409)
    } finally {
      reports.mockRestore()
      claim.mockRestore()
      f.sqlite.close()
    }
  },
)

test('HTTP automatic reporting requires Gau host identity, bounded paired-native DTO and current fences', async () => {
  const f = await nativeHttpFixture()
  try {
    expect((await f.request(`/api/games/match-1/attempts/${f.attempt.id}/report`, 'p1', f.body)).status).toBe(401)
    expect((await f.send(f.body, 'p2', 'u2')).status).toBe(403)
    expect((await f.send(f.body, 'p3', 'u3')).status).toBe(403)
    expect((await f.send(f.body, 'p1', 'u2')).status).toBe(403)
    expect((await f.send({ ...f.body, actorId: 'p1', accountId: 'u1' }, 'p2', 'u2')).status).toBe(400)
    expect((await f.send({ ...f.body, evidence: { ...f.body.evidence, source: 'parser' } })).status).toBe(400)
    expect((await f.send({ ...f.body, evidence: { ...f.body.evidence, rawChat: 'winner' } })).status).toBe(400)
    expect((await f.send({ ...f.body, evidence: { ...f.body.evidence, observedAt: 70_000 } })).status).toBe(409)
    for (const patch of [
      { expectedVersion: 999 },
      { expectedRevision: 1 },
      { attemptRevision: 999 },
      {
        slots: [
          { slot: 0, playerId: 'p1', gameTeam: 8 },
          { slot: 1, playerId: 'p4', gameTeam: 9 },
        ],
      },
      {
        slots: [
          { slot: 0, playerId: 'p1', gameTeam: 8 },
          { slot: 1, playerId: 'p2', gameTeam: 8 },
        ],
      },
    ])
      expect((await f.send({ ...f.body, ...patch })).status).toBe(409)
    expect((await f.send(f.body, 'p1', 'u1', 'stale-attempt')).status).toBe(409)
    expect(
      (
        await f.getRoom().fetch(
          new Request('https://session/commands/automatic-result', {
            method: 'POST',
            body: JSON.stringify(f.automatic),
          }),
        )
      ).status,
    ).toBe(403)
    expect(await f.state.storage.get(AUTOMATIC_RESULT_KEY)).toBeUndefined()
    const manual = await reportMatch(
      f.db,
      f.env.KV,
      { matchId: 'match-1', reporterId: 'p2', placements: 'B' },
      { sessionNamespace: f.env.SessionDO },
    )
    expect(manual).not.toHaveProperty('error')
    if (!('error' in manual) && manual.reportClaim)
      await releaseReportedMatchProcessingClaim(f.env.SessionDO, manual.reportClaim)
  } finally {
    f.sqlite.close()
  }
})

test('real archive replacement and changed canonical teams/settings invalidate old automatic evidence', async () => {
  const f = await nativeHttpFixture()
  try {
    const record = await f.state.storage.get<any>('session-record')
    const [originalMatch] = await f.db.select().from(matches)
    await f.db.update(matchParticipants).set({ team: 1 }).where(eq(matchParticipants.playerId, 'p1'))
    expect((await f.send()).status).toBe(409)
    await f.db.update(matchParticipants).set({ team: 0 }).where(eq(matchParticipants.playerId, 'p1'))
    const changed = structuredClone(record)
    changed.version++
    changed.config.gameSettings.revision++
    await f.state.storage.put('session-record', changed)
    await f.db.update(matches).set({
      draftData: JSON.stringify({
        ...JSON.parse(originalMatch!.draftData!),
        gameSettings: changed.config.gameSettings,
      }),
    })
    const staleSettings = await f.send({ ...f.body, expectedVersion: changed.version })
    expect(staleSettings.status).toBe(409)
    expect(await staleSettings.json()).toEqual({
      error: 'Confirm the current game players and settings before reporting automatically.',
    })
    await f.state.storage.put('session-record', record)
    await f.db.update(matches).set({ draftData: originalMatch!.draftData })
    clock.mockReturnValue(95_000)
    const replacement = await f.request(
      '/api/games/match-1/attempts',
      'p1',
      {
        commandKey: 'approve-replacement',
        expectedVersion: record.version,
        previousAttemptId: f.attempt.id,
        slots: [
          { slot: 0, playerId: 'p2' },
          { slot: 1, playerId: 'p1' },
        ],
      },
      'u1',
    )
    expect(replacement.status).toBe(200)
    const { attempt } = await replacement.json<any>()
    clock.mockReturnValue(100_000)
    expect((await f.send()).status).toBe(409)
    expect(
      (await f.send({ ...f.body, evidence: { ...f.body.evidence, observedAt: 100_000 } }, 'p1', 'u1', attempt.id))
        .status,
    ).toBe(409)
    expect(await f.state.storage.get(AUTOMATIC_RESULT_KEY)).toBeUndefined()
    expect(await f.db.select().from(playerRatingEvents)).toHaveLength(0)
  } finally {
    f.sqlite.close()
  }
})

test('automatic reporting rejects incomplete draft state and stale Normal settings before accepting work', async () => {
  const f = await nativeHttpFixture()
  try {
    const [match] = await f.db.select().from(matches)
    const draft = JSON.parse(match!.draftData!)
    await f.db.update(matches).set({ draftData: JSON.stringify({ ...draft, completedAt: null }) })
    expect((await f.send()).status).toBe(409)
    expect(await f.state.storage.get(AUTOMATIC_RESULT_KEY)).toBeUndefined()
    const stale = structuredClone(draft)
    stale.gameSettings.playType = 'ranked'
    await f.db.update(matches).set({ draftData: JSON.stringify(stale) })
    expect((await f.send()).status).toBe(409)
    expect(await f.state.storage.get(AUTOMATIC_RESULT_KEY)).toBeUndefined()
    expect(await f.db.select().from(playerRatingEvents)).toHaveLength(0)
    await f.db.update(matches).set({ draftData: match!.draftData })
    expect((await f.send()).status).toBe(200)
    expect(await f.db.select().from(playerRatingEvents)).toHaveLength(0)
    expect(await f.db.select().from(playerRatings)).toHaveLength(0)
  } finally {
    f.sqlite.close()
  }
})

test('automatic admission reuses hidden-leader validation before a receipt and leaves manual leader choices usable', async () => {
  const f = await nativeHttpFixture()
  try {
    const [match] = await f.db.select().from(matches)
    await f.db
      .update(matches)
      .set({ draftData: JSON.stringify({ ...JSON.parse(match!.draftData!), hiddenDraft: true }) })
    await f.db.update(matchParticipants).set({ civId: allLeaderIds[0] })
    const response = await f.send()
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'Each player must have a different leader.' })
    expect(await f.state.storage.get(AUTOMATIC_RESULT_KEY)).toBeUndefined()
    const manual = await reportMatch(
      f.db,
      f.env.KV,
      {
        matchId: 'match-1',
        reporterId: 'p1',
        placements: 'A',
        leaderAssignments: { p1: allLeaderIds[0]!, p2: allLeaderIds[1]! },
      },
      { sessionNamespace: f.env.SessionDO },
    )
    expect(manual).not.toHaveProperty('error')
    if (!('error' in manual) && manual.reportClaim)
      await releaseReportedMatchProcessingClaim(f.env.SessionDO, manual.reportClaim)
  } finally {
    f.sqlite.close()
  }
})

test('a host substitution requires the new Gau host and a new real approval without changing initial revision 0', async () => {
  const f = await nativeHttpFixture()
  try {
    const substitution = await f.input({ action: 'substitute', playerId: 'p1', incomingPlayerId: 'p4' })
    expect((await f.command(substitution)).status).toBe(200)
    expect((await f.send()).status).toBe(403)
    const metadata = await (await f.request('/api/match/match-1/changes', 'p4')).json<any>()
    const body = {
      ...f.body,
      requestId: 'native-new-host',
      expectedVersion: metadata.version,
      expectedRevision: metadata.revision,
      slots: [
        { slot: 0, playerId: 'p4', gameTeam: 8 },
        { slot: 1, playerId: 'p2', gameTeam: 9 },
      ],
      evidence: { ...f.body.evidence, observedAt: 100_000 },
    }
    expect(metadata.revision).toBe(1)
    expect((await f.send(body, 'p4', 'u4')).status).toBe(409)
    const approval = await f.request(
      '/api/games/match-1/attempts',
      'p4',
      {
        commandKey: 'new-host-approval',
        expectedVersion: metadata.version,
        previousAttemptId: f.attempt.id,
        slots: [
          { slot: 0, playerId: 'p4' },
          { slot: 1, playerId: 'p2' },
        ],
      },
      'u4',
    )
    expect(approval.status).toBe(200)
    const { attempt } = await approval.json<any>()
    const response = await f.send({ ...body, attemptRevision: attempt.session_version }, 'p4', 'u4', attempt.id)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ revision: 0 })
    expect((await f.db.select().from(matchParticipants)).find(row => row.playerId === 'p4')!.placement).toBe(1)
    expect(
      (await f.db.select().from(matchChangeNotifications))
        .filter(row => row.revision === 0)
        .map(row => row.playerId)
        .sort(),
    ).toEqual(['p2', 'p4'])
  } finally {
    f.sqlite.close()
  }
})

test.each([
  { ranked: false, isolated: false },
  { ranked: true, isolated: true },
])(
  'HTTP $ranked/$isolated terminal notification recovery retains owned claim and never calls reportMatch again',
  async options => {
    const f = await nativeHttpFixture(options)
    const reports = spyOn(reportService, 'reportMatch')
    try {
      f.sqlite.exec(
        "CREATE TRIGGER fail_native_notification BEFORE INSERT ON match_change_notifications BEGIN SELECT RAISE(ABORT, 'native notification interrupted'); END",
      )
      const first = await f.send()
      expect(first.status).toBe(503)
      expect(await first.json()).toMatchObject({ accepted: true, requestId: 'native-1' })
      expect((await f.state.storage.get<any>(AUTOMATIC_RESULT_KEY)).pending.effectsComplete).toBe(true)
      const legacy = await f.db.select().from(playerRatings)
      const rp = await f.db.select().from(seasonRatingStates)
      clock.mockReturnValue(100_000 + 20 * 60_000)
      const replacement = await f.request(
        '/api/games/match-1/attempts',
        'p1',
        {
          commandKey: 'blocked-replacement',
          expectedVersion: (await f.state.storage.get<any>('session-record')).version,
          previousAttemptId: f.attempt.id,
          slots: [
            { slot: 0, playerId: 'p1' },
            { slot: 1, playerId: 'p2' },
          ],
        },
        'u1',
      )
      expect(replacement.status).toBe(409)
      expect((await (f.getRoom() as any).getActiveReportClaimMarker('match-1')).expiresAt).toBeGreaterThan(Date.now())
      f.sqlite.exec('DROP TRIGGER fail_native_notification')
      f.evict()
      expect((await f.send()).status).toBe(200)
      expect(reports).toHaveBeenCalledTimes(1)
      expect(await f.db.select().from(playerRatings)).toEqual(legacy)
      expect(await f.db.select().from(seasonRatingStates)).toEqual(rp)
      expect((await f.db.select().from(matchChangeNotifications)).map(row => row.revision)).toEqual([0, 0])
    } finally {
      reports.mockRestore()
      f.sqlite.close()
    }
  },
)

test('actual archive replacement queues behind automatic acceptance before either can write conflicting work', async () => {
  const f = await nativeHttpFixture()
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  let native: Promise<Response> | undefined
  let replacement: Promise<Response> | undefined
  const put = f.state.storage.put.bind(f.state.storage)
  let paused = false
  try {
    f.state.storage.put = (async (key: string, value: any) => {
      await put(key, value)
      if (!paused && key === AUTOMATIC_RESULT_KEY && value.pending) {
        paused = true
        entered.resolve()
        await gate.promise
      }
    }) as typeof f.state.storage.put
    native = f.send()
    await entered.promise
    replacement = f.request(
      '/api/games/match-1/attempts',
      'p1',
      {
        commandKey: 'racing-replacement',
        expectedVersion: f.body.expectedVersion,
        previousAttemptId: f.attempt.id,
        slots: [
          { slot: 0, playerId: 'p2' },
          { slot: 1, playerId: 'p1' },
        ],
      },
      'u1',
    )
    await Promise.resolve()
    expect((f.sqlite.query('SELECT id FROM game_attempts WHERE current=1').get() as any).id).toBe(f.attempt.id)
    expect((await f.db.select().from(matchParticipants)).every(row => row.placement == null)).toBe(true)
    gate.resolve()
    expect((await native).status).toBe(200)
    expect((await replacement).status).toBe(409)
    expect(f.sqlite.query('SELECT COUNT(*) AS n FROM game_attempts').get()).toEqual({ n: 1 })
  } finally {
    gate.resolve()
    await Promise.allSettled([native, replacement].filter((value): value is Promise<Response> => value != null))
    f.state.storage.put = put
    f.sqlite.close()
  }
})

test('an archive replacement admitted first owns the same queue and fences an already-sent old native result', async () => {
  const f = await nativeHttpFixture()
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const batch = f.env.DB.batch.bind(f.env.DB)
  let replacement: Promise<Response> | undefined
  let native: Promise<Response> | undefined
  let paused = false
  try {
    f.env.DB.batch = (async (statements: D1PreparedStatement[]) => {
      if (!paused) {
        paused = true
        entered.resolve()
        await gate.promise
      }
      return batch(statements)
    }) as typeof f.env.DB.batch
    replacement = f.request(
      '/api/games/match-1/attempts',
      'p1',
      {
        commandKey: 'replacement-first',
        expectedVersion: f.body.expectedVersion,
        previousAttemptId: f.attempt.id,
        slots: [
          { slot: 0, playerId: 'p2' },
          { slot: 1, playerId: 'p1' },
        ],
      },
      'u1',
    )
    await entered.promise
    native = f.send()
    await Promise.resolve()
    expect(await f.state.storage.get(AUTOMATIC_RESULT_KEY)).toBeUndefined()
    gate.resolve()
    expect((await replacement).status).toBe(200)
    expect((await native).status).toBe(409)
    expect(await f.state.storage.get(AUTOMATIC_RESULT_KEY)).toBeUndefined()
    expect((await f.db.select().from(matchParticipants)).every(row => row.placement == null)).toBe(true)
    expect(await f.db.select().from(playerRatingEvents)).toHaveLength(0)
  } finally {
    gate.resolve()
    await Promise.allSettled([replacement, native].filter((value): value is Promise<Response> => value != null))
    f.env.DB.batch = batch
    f.sqlite.close()
  }
})

test('a hard terminal-command interruption after the owned effects checkpoint resumes without another report call', async () => {
  const f = await nativeHttpFixture({ ranked: true, isolated: true })
  const reports = spyOn(reportService, 'reportMatch')
  const room = f.getRoom() as any
  const terminal = room.handleSessionLifecycleCommand.bind(room)
  const stopped = spyOn(room, 'handleSessionLifecycleCommand').mockImplementation(async (request: Request) => {
    const command = await request.clone().json<any>()
    if (command.type === 'mark-reported') throw new Error('stop before terminal command')
    return terminal(request)
  })
  try {
    expect((await f.send()).status).toBe(503)
    expect((await f.state.storage.get<any>(AUTOMATIC_RESULT_KEY)).pending.effectsComplete).toBe(true)
    expect((await f.state.storage.get<any>('session-record')).phase).toBe('active')
    expect((await f.db.select().from(matches))[0]!.status).toBe('active')
    const ratings = await f.db.select().from(playerRatings)
    expect(ratings.length).toBeGreaterThan(0)
    stopped.mockRestore()
    f.evict()
    expect((await f.send()).status).toBe(200)
    expect(reports).toHaveBeenCalledTimes(1)
    expect(await f.db.select().from(playerRatings)).toEqual(ratings)
    expect((await f.state.storage.get<any>('session-record')).phase).toBe('reported')
    expect((await f.db.select().from(matchChangeNotifications)).map(row => row.revision)).toEqual([0, 0])
  } finally {
    stopped.mockRestore()
    reports.mockRestore()
    f.sqlite.close()
  }
})
