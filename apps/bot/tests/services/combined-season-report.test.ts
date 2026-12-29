import type { Env } from '../../src/env.ts'
import type { Database } from '@civup/db'
import type { CombinedGlobalState, CombinedModeState } from '@civup/rating'
import { afterEach, expect, spyOn, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import {
  createDb,
  divisionRankPolicies,
  divisionRankStates,
  leaderboardDirtyStates,
  matches,
  matchParticipants,
  playerRatingEvents,
  playerRatings,
  players,
  publicRatingCalibrations,
  publicRatingSeeds,
  seasonPeakDivisionRanks,
  seasonRankProofs,
  seasonRatingCheckpoints,
  seasonRatingConfigurations,
  seasonMatchReports,
  seasonRatingStates,
  seasons,
} from '@civup/db'
import {
  applyCombinedReport,
  calibratePublicRatings,
  COMBINED_RANK_POLICY_VERSION,
  combinedGlobalPrior,
  combinedModePrior,
  combinedRatingDay,
  combinedRank,
  combinedRP,
  forecastPlacementTeams,
  hybridModeRP,
  PUBLIC_RATING_BANDS,
  PUBLIC_RATING_FORMULA_VERSION,
} from '@civup/rating'
import { ratedLeaderboardModes } from '../../src/services/leaderboard/message.ts'
import {
  buildLeaderboardModeSnapshotFromD1,
  getStoredLeaderboardModeSnapshot,
} from '../../src/services/leaderboard/snapshot.ts'
import { drainHeldReports } from '../../src/services/match/held.ts'
import { reportMatch } from '../../src/services/match/index.ts'
import { publishReportedMatch } from '../../src/services/match/report-projection.ts'
import { repairReportedMatchViews } from '../../src/services/match/report.ts'
import { prepareAtomicDivisionUpdates } from '../../src/services/ranked/atomic-divisions.ts'
import { calculateDueDivisionRanks } from '../../src/services/ranked/division-rank-runtime.ts'
import { refreshRankedPopulation } from '../../src/services/ranked/division-refresh.ts'
import { previewOverallDivisionRanks } from '../../src/services/ranked/overall-preview.ts'
import { initializeSeasonCheckpointPage } from '../../src/services/season/checkpoints.ts'
import { globalStateColumns, modeStateColumns } from '../../src/services/season/combined-state.ts'
import { changeRatingMaintenanceState } from '../../src/services/season/maintenance.ts'
import { checkSeasonReplay, prepareSeasonReplay } from '../../src/services/season/replay.ts'
import { prepareSeasonReport, runAtomicSeasonBatch } from '../../src/services/season/report.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase, createTestKv, runTestBatch } from '../helpers/test-env.ts'

const MODES = ['duel', 'duo', 'squad', 'ffa'] as const
type Mode = (typeof MODES)[number]
const STARTS_AT = 1_000
const DAY = 86_400_000
const close: Array<() => void> = []
afterEach(() => {
  for (const cleanup of close.splice(0)) cleanup()
})

function scopePolicy(scope: string) {
  return scope === 'global' ? 'shared-v1' : scope === 'red-death' ? 'rp-v3' : 'hybrid-v1'
}

async function addConfigurations(db: Database, seasonId: string, policy: (scope: string) => string) {
  for (const scope of ['global', ...MODES, 'red-death']) {
    const calibration = calibratePublicRatings({
      scope,
      version: `test-${scope}`,
      sourceDigest: 'fixture',
      qualifiedHiddenScores: Array.from({ length: 101 }, (_, index) => index),
    })
    await db.insert(publicRatingCalibrations).values({ ...calibration, calibration, createdAt: 1 })
    await db.insert(seasonRatingConfigurations).values({
      ratingPolicy: policy(scope),
      seasonId,
      mode: scope,
      formulaVersion: PUBLIC_RATING_FORMULA_VERSION,
      calibrationVersion: calibration.version,
    })
  }
}

async function setup(policy: (scope: string) => string = scopePolicy) {
  const fixture = await createTestDatabase()
  close.push(() => fixture.sqlite.close())
  const db = new Proxy(fixture.db, {
    get(target, property) {
      if (property === 'batch') return async (queries: unknown[]) => runTestBatch(fixture.sqlite, queries)
      const value = Reflect.get(target, property)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as Database
  await db.insert(seasons).values({
    id: 's9',
    seasonNumber: 9,
    name: 'Season 9',
    startsAt: STARTS_AT,
    active: true,
    ratingSystem: 'rp',
    isolatedRatingsEnabled: true,
  })
  await addConfigurations(db, 's9', policy)
  await db.insert(divisionRankPolicies).values({
    guildId: 'guild',
    seasonId: 's9',
    version: COMBINED_RANK_POLICY_VERSION,
    phase: 'active',
    updatedAt: 1,
    configJson: JSON.stringify({
      preparation: {
        unrankedRoleId: 'unranked',
        roleIdsByMinimum: Object.fromEntries(PUBLIC_RATING_BANDS.map(band => [band.minimum, `role-${band.minimum}`])),
      },
    }),
  })
  const reference = { global: new Map<string, CombinedGlobalState>(), modes: new Map<string, CombinedModeState>() }

  async function addPlayers(ids: string[]) {
    await db.insert(players).values(ids.map(id => ({ id, displayName: id, createdAt: 0 })))
  }

  /** A player carried over with saved engine states, as the recalculation tool leaves them. */
  async function seedPlayer(id: string, global: CombinedGlobalState, modes: Partial<Record<Mode, CombinedModeState>>) {
    await addPlayers([id])
    reference.global.set(id, global)
    const rows: Array<{ mode: string; engineState: CombinedGlobalState | CombinedModeState }> = [
      { mode: 'global', engineState: global },
      ...Object.entries(modes).map(([mode, engineState]) => ({ mode, engineState: engineState! })),
    ]
    for (const { mode, engineState } of rows) {
      if (mode !== 'global') reference.modes.set(`${id}:${mode}`, engineState as CombinedModeState)
      const columns =
        mode === 'global'
          ? globalStateColumns(engineState as CombinedGlobalState)
          : modeStateColumns(global, engineState as CombinedModeState)
      const evidence = {
        gamesPlayed: 30,
        wins: 15,
        importedGames: 0,
        effectiveGames: engineState.e,
        winsVsTier1: 0,
        winsVsTier2Plus: 0,
        effectiveWinsVsTier1: 0,
        effectiveWinsVsTier2Plus: 0,
      }
      await db.insert(publicRatingSeeds).values({
        seasonId: 's9',
        playerId: id,
        mode,
        rating: columns.publicRating,
        hiddenMu: columns.mu,
        hiddenSigma: columns.sigma,
        sourceMu: columns.mu,
        sourceSigma: columns.sigma,
        sourceHiddenScore: columns.mu,
        effectiveAt: STARTS_AT,
        lastPlayedAt: 500,
        formulaVersion: PUBLIC_RATING_FORMULA_VERSION,
        calibrationVersion: `test-${mode}`,
        seedVersion: mode === 'global' ? 'shared-v1-s8' : 'hybrid-v1-s8',
        evidence,
        engineState,
      })
      await db.insert(seasonRatingStates).values({
        seasonId: 's9',
        playerId: id,
        mode,
        mu: columns.mu,
        sigma: columns.sigma,
        publicRating: columns.publicRating,
        evidence,
        lastPlayedAt: 500,
        updatedAt: STARTS_AT,
        engineState,
      })
      await db.insert(playerRatings).values({
        playerId: id,
        mode,
        mu: columns.mu,
        sigma: columns.sigma,
        publicRating: columns.publicRating,
        ...evidence,
        lastPlayedAt: 500,
        updatedAt: STARTS_AT,
      })
    }
  }

  /** Sides in placement order. Team modes get one team per side; FFA has no teams. */
  async function report(
    id: string,
    gameMode: string,
    sides: string[][],
    at: number,
    options: { isOld?: boolean; redDeath?: boolean } = {},
  ) {
    await db.insert(matches).values({
      id,
      seasonId: 's9',
      gameMode,
      createdAt: at - 10,
      status: 'active',
      isOld: options.isOld ?? false,
      draftData: JSON.stringify({ completedAt: at - 5, redDeath: options.redDeath ?? false }),
    })
    await db.insert(matchParticipants).values(
      sides.flatMap((side, index) =>
        side.map(playerId => ({
          matchId: id,
          playerId,
          team: gameMode === 'ffa' ? null : index,
          placement: index + 1,
        })),
      ),
    )
    const [match] = await db.select().from(matches).where(eq(matches.id, id))
    const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, id))
    const prepared = await prepareSeasonReport(db, {
      match: match!,
      participants,
      acceptedAt: at,
      now: at,
      opponentTierByPlayerId: new Map(),
    })
    await runAtomicSeasonBatch(db, prepared.queries)
    await db.update(matches).set({ status: 'completed', completedAt: at }).where(eq(matches.id, id))
    return { prepared, match: match!, participants }
  }

  /** The same report applied straight to the engine, as a replay would. */
  function referenceReport(mode: Mode, sides: string[][], at: number, imported = false) {
    const results = applyCombinedReport({
      mode,
      day: combinedRatingDay(at, STARTS_AT),
      imported,
      players: sides.flatMap((side, index) =>
        side.map(playerId => ({
          playerId,
          placement: index + 1,
          global: reference.global.get(playerId) ?? combinedGlobalPrior(),
          mode: reference.modes.get(`${playerId}:${mode}`) ?? combinedModePrior(),
        })),
      ),
    })
    for (const row of results) {
      reference.global.set(row.playerId, row.global)
      reference.modes.set(`${row.playerId}:${mode}`, row.mode)
    }
  }

  /** Every saved state, live row and public RP must equal the engine-only reference exactly. */
  async function expectMatchesReference() {
    const states = await db.select().from(seasonRatingStates)
    const live = await db.select().from(playerRatings)
    for (const [playerId, global] of reference.global) {
      const state = states.find(row => row.playerId === playerId && row.mode === 'global')!
      expect(state.engineState).toEqual(global)
      expect(state.publicRating).toBe(combinedRP(global))
      expect(state.mu).toBe(global.m)
      expect(state.sigma).toBe(Math.sqrt(global.v))
      expect(live.find(row => row.playerId === playerId && row.mode === 'global')!.publicRating).toBe(
        combinedRP(global),
      )
    }
    for (const [key, mode] of reference.modes) {
      const [playerId, scope] = key.split(':') as [string, Mode]
      const global = reference.global.get(playerId)!
      const state = states.find(row => row.playerId === playerId && row.mode === scope)!
      const liveRow = live.find(row => row.playerId === playerId && row.mode === scope)!
      expect(state.engineState).toEqual(mode)
      expect(state.publicRating).toBe(hybridModeRP(global, mode))
      expect(liveRow.publicRating).toBe(hybridModeRP(global, mode))
      expect(liveRow.effectiveGames).toBe(mode.e)
    }
    expect(states.filter(row => row.mode !== 'red-death')).toHaveLength(reference.global.size + reference.modes.size)
  }

  return {
    db,
    sqlite: fixture.sqlite,
    addPlayers,
    seedPlayer,
    report,
    referenceReport,
    expectMatchesReference,
    reference,
  }
}

test.each([0, 1])('Placement preview matches the saved mode RP when side %i wins', async winner => {
  const { db, addPlayers, report } = await setup(scope => (scope === 'red-death' ? 'rp-v3' : 'placement-v1'))
  const teams = [
    ['a', 'b'],
    ['c', 'd'],
  ]
  await addPlayers(teams.flat())
  await report('first', '2v2', teams, STARTS_AT + DAY)
  await report('other', '1v1', [['c'], ['a']], STARTS_AT + 2 * DAY)
  const at = STARTS_AT + 64.75 * DAY
  const { placement } = await buildLeaderboardModeSnapshotFromD1(db, 'duo', at)
  expect(placement!.statesByPlayerId.a).not.toEqual(placement!.modeStatesByPlayerId!.a)
  const prediction = forecastPlacementTeams(placement!, teams, 'a', at)
  await report('result', '2v2', [teams[winner]!, teams[1 - winner]!], at)
  const saved = (await db.select().from(playerRatingEvents)).find(
    row => row.matchId === 'result' && row.mode === 'duo' && row.playerId === 'a',
  )!
  expect(prediction.deltas![winner]).toBe(saved.publicRatingAfter! - saved.publicRatingBefore!)
})

function carried(index: number): { global: CombinedGlobalState; modes: Record<Mode, CombinedModeState> } {
  return {
    global: {
      m: 0.31 * index - 1.2,
      v: 0.9 + 0.013 * index,
      k: 20 + index,
      e: 18.5 + index,
      last: -2.25 - index / 7,
      bm: 0.29 * index - 1.1,
      bv: 0.8 + 0.011 * index,
    },
    modes: Object.fromEntries(
      MODES.map((mode, offset) => [
        mode,
        { d: 0.013 * ((index + offset) % 5) - 0.03, w: 0.07 + 0.001 * offset, e: 4 + index + offset },
      ]),
    ) as Record<Mode, CombinedModeState>,
  }
}

const day = (days: number) => STARTS_AT + Math.round(days * DAY)

test('live reports equal the engine replayed in the same order, including other modes, imports and new players', async () => {
  const season = await setup()
  const ids = Array.from({ length: 10 }, (_, index) => `p${index}`)
  for (const [index, id] of ids.entries()) {
    const { global, modes } = carried(index)
    // Some players have never played some modes.
    await season.seedPlayer(id, global, index % 3 === 0 ? { duel: modes.duel } : modes)
  }
  await season.addPlayers(['n1', 'n2'])
  const games: Array<[string, string, Mode, string[][], number, boolean?]> = [
    ['duel-1', '1v1', 'duel', [['p1'], ['p2']], day(1.5)],
    [
      'duo-1',
      '2v2',
      'duo',
      [
        ['p1', 'p3'],
        ['p2', 'p4'],
      ],
      day(2.25),
      true,
    ],
    [
      'squad-1',
      '6v6',
      'squad',
      [
        ['p0', 'p1', 'p2', 'p3', 'p4', 'n1'],
        ['p5', 'p6', 'p7', 'p8', 'p9', 'n2'],
      ],
      day(3),
    ],
    // FFA is played as permanent-ally pairs, which rate as three sides of two.
    [
      'ffa-1',
      'ffa',
      'ffa',
      [
        ['p3', 'n1'],
        ['p0', 'p9'],
        ['p5', 'p6'],
      ],
      day(3.5),
    ],
    // A late result accepted at an earlier time still follows report order.
    ['duel-2', '1v1', 'duel', [['n2'], ['p1']], day(3.25)],
  ]
  const counts: Record<string, number> = {}
  for (const [id, gameMode, mode, sides, at, isOld] of games) {
    const { prepared } = await season.report(id, gameMode, sides, at, { isOld })
    counts[id] = prepared.queries.length
    season.referenceReport(mode, sides, at, isOld)
    await season.expectMatchesReference()
  }
  console.log('[combined-report] statements per report', counts)
  expect(counts['squad-1']).toBeLessThanOrEqual(400)

  const events = await season.db.select().from(playerRatingEvents)
  expect(events).toHaveLength(2 * (2 + 4 + 12 + 6 + 2))
  // Only the played mode and global get events.
  expect(
    events
      .filter(row => row.matchId === 'duel-1')
      .map(row => row.mode)
      .sort(),
  ).toEqual(['duel', 'duel', 'global', 'global'])
  const p1Duel = events.find(row => row.matchId === 'duel-1' && row.playerId === 'p1' && row.mode === 'duel')!
  expect(p1Duel.publicRatingBefore).toBe(hybridModeRP(carried(1).global, carried(1).modes.duel))
  expect(p1Duel.publicDecayDelta).toBe(0)
  expect(p1Duel.publicDecayAfter).toBeNull()
  expect(await season.db.select().from(seasonRankProofs)).toEqual([])

  const seeds = await season.db.select().from(publicRatingSeeds).where(eq(publicRatingSeeds.playerId, 'n1'))
  expect(seeds.map(row => [row.mode, row.seedVersion, row.engineState]).sort()).toEqual([
    ['ffa', 'new-player-v3', combinedModePrior()],
    ['global', 'new-player-v3', combinedGlobalPrior()],
    ['squad', 'new-player-v3', combinedModePrior()],
  ])
  // A player new to a mode starts from the prior deviation, not a newcomer RP.
  const p0Squad = events.find(row => row.matchId === 'squad-1' && row.playerId === 'p0' && row.mode === 'squad')!
  expect(p0Squad.publicRatingBefore).toBe(hybridModeRP(carried(0).global, combinedModePrior()))

  // Divisions follow the combined rank of every reported player.
  const divisions = await season.db.select().from(divisionRankStates)
  for (const id of [...ids, 'n1', 'n2']) {
    const global = season.reference.global.get(id)!
    const result = JSON.parse(divisions.find(row => row.playerId === id)!.resultJson)
    const band = combinedRank(combinedRP(global), global.e)
    expect(result).toEqual({
      playerId: id,
      policyVersion: COMBINED_RANK_POLICY_VERSION,
      band,
      sourceMode: null,
      overallRating: combinedRP(global),
      ratingChangeAt: null,
    })
  }

  // A retried report changes nothing.
  const [match] = await season.db.select().from(matches).where(eq(matches.id, 'duel-1'))
  const participants = await season.db.select().from(matchParticipants).where(eq(matchParticipants.matchId, 'duel-1'))
  const retry = await prepareSeasonReport(season.db, {
    match: { ...match!, status: 'active' },
    participants,
    acceptedAt: day(1.5),
    now: day(4),
    opponentTierByPlayerId: new Map(),
  })
  expect(retry).toMatchObject({ idempotent: true, queries: [] })
})

test('playing one mode moves the public RP of every other mode the player has', async () => {
  const season = await setup()
  const a = carried(4)
  const b = carried(6)
  await season.seedPlayer('a', a.global, a.modes)
  await season.seedPlayer('b', b.global, b.modes)
  const before = await season.db.select().from(seasonRatingStates).where(eq(seasonRatingStates.playerId, 'a'))
  await season.report('duel', '1v1', [['a'], ['b']], day(1))
  season.referenceReport('duel', [['a'], ['b']], day(1))
  await season.expectMatchesReference()
  const after = await season.db.select().from(seasonRatingStates).where(eq(seasonRatingStates.playerId, 'a'))
  for (const mode of ['duo', 'squad', 'ffa']) {
    const old = before.find(row => row.mode === mode)!
    const now = after.find(row => row.mode === mode)!
    expect(now.engineState).toEqual(old.engineState)
    expect(now.publicRating).not.toBe(old.publicRating)
    expect(now.publicRating).toBe(hybridModeRP(season.reference.global.get('a')!, a.modes[mode as Mode]))
    expect(now.revision).toBe(old.revision + 1)
    expect(now.seasonGames).toBe(old.seasonGames)
  }
  expect((await season.db.select().from(playerRatingEvents)).map(row => row.mode).sort()).toEqual([
    'duel',
    'duel',
    'global',
    'global',
  ])
})

test('repairing a reported result refreshes every mode leaderboard the result moved', async () => {
  const season = await setup()
  const a = carried(4)
  const b = carried(6)
  await season.seedPlayer('a', a.global, a.modes)
  await season.seedPlayer('b', b.global, b.modes)
  await season.report('duel-1', '1v1', [['a'], ['b']], day(1))
  await repairReportedMatchViews(season.db, createTestKv(), 'duel-1')
  expect(
    (await season.db.select().from(leaderboardDirtyStates))
      .map(row => row.scope)
      .filter(scope => scope.startsWith('player:'))
      .sort(),
  ).toEqual(['player:duel', 'player:duo', 'player:ffa', 'player:squad'])
})

test('a player with no games this season keeps their division until their first game', async () => {
  const season = await setup()
  const a = carried(9)
  const b = carried(1)
  await season.seedPlayer('a', a.global, a.modes)
  await season.seedPlayer('b', b.global, b.modes)
  const saved = JSON.stringify({
    playerId: 'a',
    policyVersion: 'recent-wins-v4',
    band: PUBLIC_RATING_BANDS[4],
    sourceMode: 'duel',
  })
  await season.db.insert(divisionRankStates).values({
    guildId: 'guild',
    playerId: 'a',
    sourceRevision: 0,
    resultJson: saved,
    desiredRoleId: 'kept',
    appliedRoleId: 'kept',
    pending: false,
  })
  // The top band, so a lower combined rank cannot lower the peak.
  await season.db
    .insert(seasonPeakDivisionRanks)
    .values({ seasonId: 's9', playerId: 'a', minimum: PUBLIC_RATING_BANDS.at(-1)!.minimum, achievedAt: 1 })
  const kept = await prepareAtomicDivisionUpdates(season.db, {
    seasonId: 's9',
    now: day(1),
    ratings: [],
    combined: [{ playerId: 'a', global: a.global, seasonGames: 0 }],
  })
  expect(kept).toEqual({ guards: [], updates: [] })

  await season.report('first', '1v1', [['a'], ['b']], day(1))
  const global = (
    await season.db
      .select()
      .from(seasonRatingStates)
      .where(and(eq(seasonRatingStates.playerId, 'a'), eq(seasonRatingStates.mode, 'global')))
  )[0]!.engineState as CombinedGlobalState
  const [state] = await season.db.select().from(divisionRankStates).where(eq(divisionRankStates.playerId, 'a'))
  const band = combinedRank(combinedRP(global), global.e)
  expect(band).not.toBeNull()
  expect(JSON.parse(state!.resultJson)).toMatchObject({ policyVersion: COMBINED_RANK_POLICY_VERSION, band })
  expect(state!.desiredRoleId).toBe(`role-${band!.minimum}`)
  expect(state!.pending).toBe(true)
  const peaks = await season.db.select().from(seasonPeakDivisionRanks)
  expect(peaks.find(row => row.playerId === 'a')!.minimum).toBe(PUBLIC_RATING_BANDS.at(-1)!.minimum)
  const otherGlobal = season.reference.global.get('b')!
  expect(peaks.find(row => row.playerId === 'b')?.minimum).toBe(
    combinedRank(combinedRP(otherGlobal), otherGlobal.e)?.minimum,
  )
})

test('role maintenance after a report keeps the combined rank, the keep rule and the peaks', async () => {
  const season = await setup()
  await season.db.update(seasons).set({ publicReadsEnabled: true }).where(eq(seasons.id, 's9'))
  const a = carried(9)
  const b = carried(1)
  const c = carried(5)
  await season.seedPlayer('a', a.global, a.modes)
  await season.seedPlayer('b', b.global, b.modes)
  await season.seedPlayer('c', c.global, c.modes)
  const savedForC = JSON.stringify({
    playerId: 'c',
    policyVersion: 'recent-wins-v4',
    band: PUBLIC_RATING_BANDS[6],
    sourceMode: 'duo',
  })
  await season.db.insert(divisionRankStates).values({
    guildId: 'guild',
    playerId: 'c',
    sourceRevision: 0,
    resultJson: savedForC,
    desiredRoleId: 'kept',
    appliedRoleId: 'kept',
    pending: false,
    nextCheckAt: 0,
  })
  await season.db
    .insert(seasonPeakDivisionRanks)
    .values({ seasonId: 's9', playerId: 'b', minimum: PUBLIC_RATING_BANDS.at(-1)!.minimum, achievedAt: 1 })
  await season.report('duel', '1v1', [['a'], ['b']], day(1))
  season.referenceReport('duel', [['a'], ['b']], day(1))

  const reported = await season.db.select().from(divisionRankStates)
  // The rating event queues both players for maintenance after the report wrote their divisions.
  expect(reported.filter(row => row.playerId !== 'c').map(row => row.nextCheckAt)).toEqual([0, 0])
  const [policy] = await season.db.select().from(divisionRankPolicies)
  expect(await calculateDueDivisionRanks(season.db, policy!, day(2))).toEqual({ calculated: 3, blocked: null })

  const maintained = await season.db.select().from(divisionRankStates)
  for (const id of ['a', 'b']) {
    const global = season.reference.global.get(id)!
    const band = combinedRank(combinedRP(global), global.e)
    const before = reported.find(row => row.playerId === id)!
    const after = maintained.find(row => row.playerId === id)!
    expect(JSON.parse(after.resultJson!)).toMatchObject({
      policyVersion: COMBINED_RANK_POLICY_VERSION,
      band,
      sourceMode: null,
      overallRating: combinedRP(global),
    })
    expect(after.desiredRoleId).toBe(before.desiredRoleId)
    expect(after.nextCheckAt).toBeNull()
  }
  const kept = maintained.find(row => row.playerId === 'c')!
  expect(kept).toMatchObject({ resultJson: savedForC, desiredRoleId: 'kept', pending: false, nextCheckAt: null })

  const peaks = await season.db.select().from(seasonPeakDivisionRanks)
  expect(peaks.find(row => row.playerId === 'b')!.minimum).toBe(PUBLIC_RATING_BANDS.at(-1)!.minimum)
  const aGlobal = season.reference.global.get('a')!
  expect(peaks.find(row => row.playerId === 'a')?.minimum).toBe(combinedRank(combinedRP(aGlobal), aGlobal.e)?.minimum)
  expect(peaks.some(row => row.playerId === 'c')).toBe(false)

  const previews = await previewOverallDivisionRanks(season.db, ['a', 'c', 'nobody'], day(2))
  expect(previews.map(row => [row.playerId, row.policyVersion, row.keep ?? false])).toEqual([
    ['a', COMBINED_RANK_POLICY_VERSION, false],
    ['c', COMBINED_RANK_POLICY_VERSION, true],
    ['nobody', COMBINED_RANK_POLICY_VERSION, true],
  ])

  // The catch-up refresh recalculates stale results of players with games and leaves kept players alone.
  await season.db
    .update(divisionRankStates)
    .set({
      resultJson: JSON.stringify({ playerId: 'a', policyVersion: 'recent-wins-v4', band: PUBLIC_RATING_BANDS[9] }),
    })
    .where(eq(divisionRankStates.playerId, 'a'))
  const refreshed = await refreshRankedPopulation(season.db, createTestKv(), policy!, day(3))
  expect(refreshed).toMatchObject({ calculated: 1, remaining: 0 })
  const afterRefresh = await season.db.select().from(divisionRankStates)
  expect(JSON.parse(afterRefresh.find(row => row.playerId === 'a')!.resultJson!).policyVersion).toBe(
    COMBINED_RANK_POLICY_VERSION,
  )
  expect(afterRefresh.find(row => row.playerId === 'c')!.resultJson).toBe(savedForC)
})

test('checkpoint initialization leaves combined-rank checkpoints and their engine states alone', async () => {
  const season = await setup()
  const a = carried(2)
  const b = carried(4)
  await season.seedPlayer('a', a.global, a.modes)
  await season.seedPlayer('b', b.global, b.modes)
  await season.report('duel', '1v1', [['a'], ['b']], day(1))
  season.referenceReport('duel', [['a'], ['b']], day(1))
  const checkpoints = await season.db.select().from(seasonRatingCheckpoints)
  expect(checkpoints).toHaveLength(4)
  for (const row of checkpoints) {
    const engineState = JSON.parse(row.summary).engineState
    expect(engineState).toEqual(
      row.mode === 'global'
        ? season.reference.global.get(row.playerId)
        : season.reference.modes.get(`${row.playerId}:${row.mode}`),
    )
  }
  await changeRatingMaintenanceState(season.db, 0, 'paused')
  for (const mode of ['global', 'duel'] as const)
    await expect(initializeSeasonCheckpointPage(season.db, 's9', 'a', mode, 1)).rejects.toThrow('season recalculation')
  expect(await season.db.select().from(seasonRatingCheckpoints)).toEqual(checkpoints)
})

test('Red Death keeps rp-v3 and changes no combined state, event or division', async () => {
  const season = await setup()
  const a = carried(3)
  const b = carried(5)
  await season.seedPlayer('a', a.global, a.modes)
  await season.seedPlayer('b', b.global, b.modes)
  const before = await season.db.select().from(seasonRatingStates)
  const live = await season.db.select().from(playerRatings)
  const { prepared } = await season.report('rd', '1v1', [['a'], ['b']], day(1), { redDeath: true })
  expect(prepared.idempotent).toBe(false)
  const after = await season.db.select().from(seasonRatingStates)
  expect(after.filter(row => row.mode !== 'red-death')).toEqual(before)
  expect((await season.db.select().from(playerRatings)).filter(row => row.mode !== 'red-death')).toEqual(live)
  const redDeath = after.filter(row => row.mode === 'red-death')
  expect(redDeath).toHaveLength(2)
  expect(redDeath.every(row => row.engineState === null && row.publicRating != null)).toBe(true)
  expect((await season.db.select().from(playerRatingEvents)).map(row => row.mode)).toEqual(['red-death', 'red-death'])
  expect(await season.db.select().from(divisionRankStates)).toEqual([])
})

test('a Red Death result rebuilds the Red Death standings without waiting for a Discord leaderboard', async () => {
  const season = await setup()
  const a = carried(3)
  const b = carried(5)
  await season.seedPlayer('a', a.global, a.modes)
  await season.seedPlayer('b', b.global, b.modes)
  await season.report('rd', '1v1', [['a'], ['b']], day(1), { redDeath: true })
  const kv = createTestKv()
  await repairReportedMatchViews(season.db, kv, 'rd')
  const snapshot = await getStoredLeaderboardModeSnapshot(kv, 'red-death')
  expect(snapshot?.rows.map(row => row.playerId).sort()).toEqual(['a', 'b'])
  expect(await season.db.select().from(leaderboardDirtyStates)).toEqual([])
})

test('a state without a saved combined rating stops the report', async () => {
  const season = await setup()
  const a = carried(2)
  const b = carried(7)
  await season.seedPlayer('a', a.global, a.modes)
  await season.seedPlayer('b', b.global, b.modes)
  await season.sqlite.exec("update season_rating_states set engine_state=null where player_id='b' and mode='global'")
  await expect(season.report('broken', '1v1', [['a'], ['b']], day(1))).rejects.toThrow('combined rating')
  expect(await season.db.select().from(playerRatingEvents)).toEqual([])
})

test.each(['shared-v1', 'placement-v1'])('a held result uses %s after the switch', async policy => {
  const clock = spyOn(Date, 'now').mockReturnValue(1_000)
  close.push(() => clock.mockRestore())
  const ids = ['h1', 'h2', 'h3', 'h4']
  async function heldSetup(changeFirst: boolean) {
    const { sqlite } = await createTestDatabase()
    close.push(() => sqlite.close())
    const env: Env['Bindings'] = {
      DB: createSqliteD1Database(sqlite),
      KV: createTestKv(),
      DISCORD_TOKEN: 'token',
      DISCORD_APPLICATION_ID: 'app',
      DISCORD_PUBLIC_KEY: 'key',
    }
    const db = createDb(env.DB)
    await db.insert(players).values(ids.map(id => ({ id, displayName: id, createdAt: 1 })))
    await db.insert(seasons).values({
      id: 's',
      seasonNumber: 1,
      name: 'Season',
      startsAt: 1,
      active: true,
      ratingSystem: 'rp',
      isolatedRatingsEnabled: true,
      publicReadsEnabled: true,
    })
    await addConfigurations(db, 's', () => 'rp-v3')
    const changePolicies = () => {
      sqlite.exec("update season_rating_configurations set rating_policy = 'shared-v1' where mode = 'global'")
      if (policy === 'placement-v1') {
        sqlite.exec("update season_rating_configurations set rating_policy = 'placement-v1' where mode = 'global'")
        sqlite.exec(
          "update season_rating_configurations set rating_policy = 'placement-v1' where mode not in ('global','red-death')",
        )
        return
      }
      sqlite.exec(
        "update season_rating_configurations set rating_policy = 'shared-v1' where mode not in ('global', 'red-death')",
      )
    }
    if (changeFirst) changePolicies()
    await db.insert(matches).values({
      id: 'held',
      gameMode: '2v2',
      status: 'active',
      seasonId: 's',
      createdAt: 10,
      draftData: JSON.stringify({ completedAt: 11, hostId: 'h1' }),
    })
    await db.insert(matchParticipants).values(ids.map((playerId, i) => ({ matchId: 'held', playerId, team: i % 2 })))
    const direct = { allowDirectTerminalWriteForTests: true }
    return {
      db,
      changePolicies,
      report: () => reportMatch(db, env.KV, { matchId: 'held', reporterId: 'h1', placements: 'B' }, direct),
      drain: () => drainHeldReports(env, direct),
    }
  }
  const held = await heldSetup(false)
  const live = await heldSetup(true)
  expect(await ratedLeaderboardModes(held.db, 'duo')).toEqual(['duo'])
  expect(await ratedLeaderboardModes(live.db, 'duo')).toEqual(['duel', 'duo', 'squad', 'ffa'])
  await changeRatingMaintenanceState(held.db, 0, 'paused')
  expect(await held.report()).toMatchObject({ held: true })
  held.changePolicies()
  await changeRatingMaintenanceState(held.db, 1, 'open')
  clock.mockReturnValue(5_000)
  expect(await held.drain()).toEqual({ applied: 1, dropped: 0, remaining: 0 })
  // A duo result moves the global skill shown on every board.
  expect(
    (await held.db.select().from(leaderboardDirtyStates))
      .map(row => row.scope)
      .filter(scope => scope.startsWith('player:'))
      .sort(),
  ).toEqual(['player:duel', 'player:duo', 'player:ffa', 'player:squad'])
  expect(await ratedLeaderboardModes(held.db, 'red-death')).toEqual(['red-death'])
  expect(await live.report()).toMatchObject({ match: { status: 'completed' } })
  const states = await held.db.select().from(seasonRatingStates)
  expect(states).toHaveLength(8)
  expect(states.every(row => row.engineState != null)).toBe(true)
  expect(states.find(row => row.playerId === 'h2' && row.mode === 'global')!.engineState).toMatchObject({ k: 1, e: 1 })
  expect(states.find(row => row.playerId === 'h2' && row.mode === 'duo')!.engineState).toMatchObject({ k: 1, e: 1 })
  for (const table of [playerRatings, playerRatingEvents, seasonRatingStates, matchParticipants])
    expect(await held.db.select().from(table)).toEqual(await live.db.select().from(table))
})

test('a held result saved after a newer live result keeps the idle clock moving forward and replays exactly', async () => {
  const clock = spyOn(Date, 'now').mockReturnValue(5 * DAY)
  close.push(() => clock.mockRestore())
  const { sqlite } = await createTestDatabase()
  close.push(() => sqlite.close())
  const env: Env['Bindings'] = {
    DB: createSqliteD1Database(sqlite),
    KV: createTestKv(),
    DISCORD_TOKEN: 'token',
    DISCORD_APPLICATION_ID: 'app',
    DISCORD_PUBLIC_KEY: 'key',
  }
  const db = createDb(env.DB)
  const ids = ['h1', 'h2', 'h3', 'h4']
  await db.insert(players).values(ids.map(id => ({ id, displayName: id, createdAt: 1 })))
  await db.insert(seasons).values({
    id: 's',
    seasonNumber: 1,
    name: 'Season',
    startsAt: 1,
    active: true,
    ratingSystem: 'rp',
    isolatedRatingsEnabled: true,
    publicReadsEnabled: true,
  })
  await addConfigurations(db, 's', scopePolicy)
  const direct = { allowDirectTerminalWriteForTests: true }
  const report = async (matchId: string) => {
    await db.insert(matches).values({
      id: matchId,
      gameMode: '2v2',
      status: 'active',
      seasonId: 's',
      createdAt: 10,
      draftData: JSON.stringify({ completedAt: 11, hostId: 'h1' }),
    })
    await db.insert(matchParticipants).values(ids.map((playerId, i) => ({ matchId, playerId, team: i % 2 })))
    return reportMatch(db, env.KV, { matchId, reporterId: 'h1', placements: 'B' }, direct)
  }
  const lastDays = async () =>
    new Map(
      (await db.select().from(seasonRatingStates).where(eq(seasonRatingStates.mode, 'global'))).map(row => [
        row.playerId,
        (row.engineState as CombinedGlobalState).last,
      ]),
    )

  await changeRatingMaintenanceState(db, 0, 'paused')
  expect(await report('held')).toMatchObject({ held: true })
  await changeRatingMaintenanceState(db, 1, 'open')
  clock.mockReturnValue(6 * DAY)
  expect(await report('newer')).toMatchObject({ match: { status: 'completed' } })
  const afterNewer = await lastDays()
  clock.mockReturnValue(6 * DAY + 1_000)
  expect(await drainHeldReports(env, direct)).toEqual({ applied: 1, dropped: 0, remaining: 0 })
  const afterHeld = await lastDays()
  clock.mockReturnValue(8 * DAY)
  expect(await report('next')).toMatchObject({ match: { status: 'completed' } })
  const afterNext = await lastDays()
  for (const id of ids) {
    expect(afterHeld.get(id)).toBeGreaterThanOrEqual(afterNewer.get(id)!)
    expect(afterNext.get(id)).toBeGreaterThanOrEqual(afterHeld.get(id)!)
  }

  // The held result is rated when it was saved, after the newer one, so the rating times follow the report order.
  const reports = (await db.select().from(seasonMatchReports)).sort((a, b) => a.sequence - b.sequence)
  expect(reports.map(row => [row.matchId, row.acceptedAt])).toEqual([
    ['newer', 6 * DAY],
    ['held', 6 * DAY + 1_000],
    ['next', 8 * DAY],
  ])

  // The replay rewrites the rows, so only their row ids, write times and write counters may differ.
  const tables = () =>
    ['player_rating_events', 'season_rating_states', 'player_ratings'].map(table =>
      (sqlite.query(`SELECT * FROM ${table}`).all() as Array<Record<string, unknown>>)
        .map(({ id: _id, updated_at: _updatedAt, revision: _revision, ...row }) => JSON.stringify(row))
        .sort(),
    )
  const before = tables()
  expect(await checkSeasonReplay(db, 's', 9 * DAY)).toBeGreaterThan(0)
  const replay = await prepareSeasonReplay(db, 's', undefined, 9 * DAY)
  await runAtomicSeasonBatch(db, replay.queries)
  expect(tables()).toEqual(before)
})

test('a 6v6 result in a combined season fits the D1 limits, summaries included', async () => {
  const clock = spyOn(Date, 'now').mockReturnValue(1_000)
  close.push(() => clock.mockRestore())
  const { sqlite } = await createTestDatabase()
  close.push(() => sqlite.close())
  const d1 = createSqliteD1Database(sqlite)
  const statements: Array<{ sql: string; params: number }> = []
  const prepare = d1.prepare.bind(d1)
  d1.prepare = (query: string) => {
    const prepared = prepare(query)
    const bind = prepared.bind.bind(prepared)
    statements.push({ sql: query, params: 0 })
    const entry = statements.at(-1)!
    prepared.bind = (...values: unknown[]) => {
      entry.params = values.length
      return bind(...values)
    }
    return prepared
  }
  const kv = createTestKv()
  const env = { DB: d1, KV: kv, DISCORD_TOKEN: 'token', DISCORD_APPLICATION_ID: 'app', DISCORD_PUBLIC_KEY: 'key' }
  const db = createDb(d1)
  const fetch = spyOn(globalThis, 'fetch').mockImplementation((async () =>
    Response.json({ id: 'message' })) as unknown as typeof globalThis.fetch)
  close.push(() => fetch.mockRestore())
  const ids = Array.from({ length: 12 }, (_, index) => `s${index}`)
  await db.insert(players).values(ids.map(id => ({ id, displayName: id, createdAt: 1 })))
  await db.insert(seasons).values({
    id: 's',
    seasonNumber: 1,
    name: 'Season',
    startsAt: 1,
    active: true,
    ratingSystem: 'rp',
    isolatedRatingsEnabled: true,
    publicReadsEnabled: true,
  })
  await addConfigurations(db, 's', scopePolicy)
  await db.insert(matches).values({
    id: 'big',
    gameMode: '6v6',
    status: 'active',
    seasonId: 's',
    createdAt: 10,
    draftData: JSON.stringify({ completedAt: 11, hostId: 's0' }),
  })
  await db.insert(matchParticipants).values(ids.map((playerId, i) => ({ matchId: 'big', playerId, team: i % 2 })))
  statements.length = 0
  const result = await reportMatch(
    db,
    kv,
    { matchId: 'big', reporterId: 's0', placements: 'A' },
    { allowDirectTerminalWriteForTests: true },
  )
  if ('error' in result) throw new Error(result.error)
  expect(result).toMatchObject({ match: { status: 'completed' } })
  // Publishing runs in the same request as the report and rebuilds the summaries the 0044 triggers queued.
  await publishReportedMatch(env, db, kv, result, null, { userId: 's0' })
  expect(await db.select().from(playerRatingEvents)).toHaveLength(24)
  expect(sqlite.query("select count(*) as n from player_match_results where match_id = 'big'").get()).toEqual({ n: 12 })
  expect(sqlite.query('select count(distinct player_id) as n from player_summaries').get()).toEqual({ n: 12 })
  console.log('[combined-report] D1 statements for a 6v6 report', statements.length)
  // D1 allows 1,000 queries per Worker invocation, 100 bound parameters and 100 KB per statement.
  expect(statements.length).toBeLessThan(500)
  for (const statement of statements) {
    expect(statement.params).toBeLessThanOrEqual(100)
    expect(new TextEncoder().encode(statement.sql).length).toBeLessThanOrEqual(100_000)
  }
})
