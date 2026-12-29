import type { Database } from '@civup/db'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import {
  divisionRankPolicies,
  divisionRankStates,
  matches,
  matchParticipants,
  matchPlayerCivStatContributions,
  playerCivStats,
  playerRatingEvents,
  playerRatings,
  players,
  publicRatingCalibrations,
  publicRatingDecayPolicies,
  publicRatingSeeds,
  seasonMatchReports,
  seasonRatingCheckpoints,
  seasonRankProofs,
  seasonRatingConfigurations,
  seasonRatingStates,
  seasons,
} from '@civup/db'
import { createDefaultGameSettingsAgreement } from '@civup/game'
import {
  calibratePublicRatings,
  OVERALL_RANK_POLICY_VERSION,
  PUBLIC_RATING_BANDS,
  PUBLIC_RATING_FORMULA_VERSION,
  PUBLIC_RATING_START,
  publicRatingRank,
  resolveOverallRank,
} from '@civup/rating'
import { cancelMatchByModerator, resolveMatchByModerator } from '../../src/services/match/moderation.ts'
import { reportMatch } from '../../src/services/match/report.ts'
import { prepareAtomicDivisionUpdates } from '../../src/services/ranked/atomic-divisions.ts'
import { loadRankProofs, rankProofKey } from '../../src/services/ranked/rank-proof.ts'
import { initializeSeasonCheckpointPage } from '../../src/services/season/checkpoints.ts'
import { SEASON_REPORTING_WINDOW_MS } from '../../src/services/season/policy.ts'
import { prepareSeasonReplay } from '../../src/services/season/replay.ts'
import { prepareSeasonReport, runAtomicSeasonBatch } from '../../src/services/season/report.ts'
import { createTestDatabase, createTestKv, runTestBatch } from '../helpers/test-env.ts'

async function setup(mode = 'duel') {
  const fixture = await createTestDatabase()
  const db = new Proxy(fixture.db, {
    get(target, property) {
      if (property === 'batch') return async (queries: unknown[]) => runTestBatch(fixture.sqlite, queries)
      const value = Reflect.get(target, property)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as Database
  await db.insert(players).values(['p', 'q'].map(id => ({ id, displayName: id, createdAt: 0 })))
  await db.insert(seasons).values({
    id: 's9',
    seasonNumber: 9,
    name: 'Season 9',
    startsAt: 1000,
    active: true,
    ratingSystem: 'rp',
    isolatedRatingsEnabled: true,
  })
  for (const scope of ['global', mode]) {
    const calibration = calibratePublicRatings({
      scope,
      version: `test-${scope}`,
      sourceDigest: 'fixture',
      qualifiedHiddenScores: Array.from({ length: 101 }, (_, index) => index),
    })
    await db.insert(publicRatingCalibrations).values({ ...calibration, calibration, createdAt: 1000 })
    await db.insert(seasonRatingConfigurations).values({
      ratingPolicy: 'rp-v3',
      seasonId: 's9',
      mode: scope,
      formulaVersion: PUBLIC_RATING_FORMULA_VERSION,
      calibrationVersion: calibration.version,
    })
  }
  const addMatch = async (id: string, createdAt: number, seasonId = 's9', isOld = false) => {
    await db.insert(matches).values({
      id,
      seasonId,
      gameMode: '1v1',
      createdAt,
      status: 'active',
      isOld,
      draftData: JSON.stringify({ completedAt: createdAt + 1 }),
    })
    await db
      .insert(matchParticipants)
      .values(['p', 'q'].map((playerId, team) => ({ matchId: id, playerId, team, placement: team + 1 })))
    const [match] = await db.select().from(matches).where(eq(matches.id, id))
    const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, id))
    return { match: match!, participants }
  }
  return { db, sqlite: fixture.sqlite, addMatch }
}

/** An ended RP season "s8" whose late reports are accepted until `reportingDeadline`. */
async function insertEndedRpSeason(db: Database, reportingDeadline: number) {
  await db.insert(seasons).values({
    id: 's8',
    seasonNumber: 8,
    name: 'Season 8',
    startsAt: 0,
    endsAt: 1000,
    reportingDeadline,
    ratingSystem: 'rp',
    isolatedRatingsEnabled: true,
  })
  for (const scope of ['global', 'duel'])
    await db.insert(seasonRatingConfigurations).values({
      seasonId: 's8',
      mode: scope,
      formulaVersion: PUBLIC_RATING_FORMULA_VERSION,
      calibrationVersion: `test-${scope}`,
      ratingPolicy: 'rp-v3',
    })
}

/** Gives a player seeded RP in the selected and global scopes. */
async function seedStrongPlayer(db: Database, playerId: string, rating: number, scope = 'duel') {
  const evidence = {
    gamesPlayed: 20,
    wins: 10,
    effectiveGames: 20,
    importedGames: 0,
    winsVsTier1: 0,
    winsVsTier2Plus: 0,
    effectiveWinsVsTier1: 0,
    effectiveWinsVsTier2Plus: 0,
  }
  for (const mode of [scope, 'global']) {
    await db.insert(publicRatingSeeds).values({
      seasonId: 's9',
      playerId,
      mode,
      rating,
      hiddenMu: 40,
      hiddenSigma: 6,
      sourceMu: 40,
      sourceSigma: 3,
      sourceHiddenScore: 37.75,
      effectiveAt: 1000,
      lastPlayedAt: 500,
      formulaVersion: PUBLIC_RATING_FORMULA_VERSION,
      calibrationVersion: `test-${mode}`,
      seedVersion: 's9-compression-v1',
      evidence,
    })
    await db.insert(seasonRatingStates).values({
      seasonId: 's9',
      playerId,
      mode,
      mu: 40,
      sigma: 6,
      publicRating: rating,
      evidence,
      lastPlayedAt: 500,
      updatedAt: 1000,
    })
    await db.insert(playerRatings).values({
      playerId,
      mode,
      mu: 40,
      sigma: 6,
      publicRating: rating,
      ...evidence,
      lastPlayedAt: 500,
      updatedAt: 1000,
    })
  }
}

describe('atomic season reporting', () => {
  let clock: ReturnType<typeof spyOn>
  beforeEach(() => {
    clock = spyOn(Date, 'now').mockReturnValue(3000)
  })
  afterEach(() => {
    clock.mockRestore()
  })
  test.each(['p', 'q'])(
    'restoring a cancelled rated match with winner %s matches uninterrupted history',
    async winner => {
      const fixtures = await Promise.all([setup(), setup()])
      try {
        for (const [index, { db, addMatch }] of fixtures.entries()) {
          for (const [id, at] of [
            ['target', 1100],
            ['later', 1300],
          ] as const) {
            const input = await addMatch(id, at)
            if (index === 1 && id === 'target' && winner === 'q') {
              for (const row of input.participants) {
                row.placement = row.playerId === winner ? 1 : 2
                await db
                  .update(matchParticipants)
                  .set({ placement: row.placement })
                  .where(eq(matchParticipants.playerId, row.playerId))
              }
            }
            await runAtomicSeasonBatch(
              db,
              (
                await prepareSeasonReport(db, {
                  ...input,
                  acceptedAt: at + 1,
                  now: at + 1,
                  opponentTierByPlayerId: new Map(),
                })
              ).queries,
            )
            await db.update(matches).set({ status: 'completed' }).where(eq(matches.id, id))
          }
        }
        const { db } = fixtures[0]!
        await runAtomicSeasonBatch(
          db,
          (await prepareSeasonReplay(db, 's9', { matchId: 'target', cancel: true }, 1500)).queries,
        )
        await db.update(matches).set({ status: 'cancelled' }).where(eq(matches.id, 'target'))
        const participants = (
          await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, 'target'))
        ).map(row => ({ ...row, placement: row.playerId === winner ? 1 : 2 }))
        const replay = await prepareSeasonReplay(db, 's9', { matchId: 'target', participants, restore: true }, 1600)
        expect(replay.matchIds).toEqual(['target', 'later'])
        await runAtomicSeasonBatch(db, replay.queries)
        const saved = await db.select().from(playerRatingEvents)
        // A retry after a terminal-write interruption must preserve the restored winner.
        expect(
          await resolveMatchByModerator(
            db,
            createTestKv(),
            { matchId: 'target', placements: winner === 'p' ? '<@q>' : '<@p>', resolvedAt: 3000 },
            { allowDirectTerminalWriteForTests: true },
          ),
        ).toMatchObject({ match: { status: 'completed' } })
        expect(await db.select().from(playerRatingEvents)).toEqual(saved)
        const normalize = (rows: typeof saved) =>
          rows
            .map(({ updatedAt, ...row }) => row)
            .sort((a, b) =>
              `${a.matchId}:${a.playerId}:${a.mode}`.localeCompare(`${b.matchId}:${b.playerId}:${b.mode}`),
            )
        expect(normalize(saved)).toEqual(normalize(await fixtures[1]!.db.select().from(playerRatingEvents)))
        expect(await db.select().from(seasonMatchReports)).toEqual(
          await fixtures[1]!.db.select().from(seasonMatchReports),
        )
        await expect(prepareSeasonReplay(db, 's9', undefined, 3000)).resolves.toBeDefined()
      } finally {
        for (const fixture of fixtures) fixture.sqlite.close()
      }
    },
  )
  test('cancelled first-report recovery preserves the saved winner and never rates twice', async () => {
    const { db, sqlite, addMatch } = await setup()
    try {
      const input = await addMatch('cancelled-first-report', 1100)
      await db.update(matches).set({ status: 'cancelled' }).where(eq(matches.id, input.match.id))
      input.match.status = 'cancelled'
      const reportInput = { ...input, acceptedAt: 1200, now: 1200, opponentTierByPlayerId: new Map() }
      // Participant reporting cannot bypass cancellation; only moderator resolution opts in.
      await expect(runAtomicSeasonBatch(db, (await prepareSeasonReport(db, reportInput)).queries)).rejects.toThrow()
      expect(await db.select().from(playerRatingEvents)).toHaveLength(0)
      await runAtomicSeasonBatch(db, (await prepareSeasonReport(db, { ...reportInput, allowCancelled: true })).queries)
      const events = await db.select().from(playerRatingEvents)
      const ratings = await db.select().from(playerRatings)
      const reports = await db.select().from(seasonMatchReports)
      // Simulate a saved rating transaction whose terminal lifecycle update was interrupted.
      const result = await resolveMatchByModerator(
        db,
        createTestKv(),
        { matchId: input.match.id, placements: '<@q>', resolvedAt: 3000 },
        { allowDirectTerminalWriteForTests: true },
      )
      expect(result).toMatchObject({ match: { status: 'completed' } })
      expect((await db.select().from(matchParticipants)).find(row => row.playerId === 'p')!.placement).toBe(1)
      expect(await db.select().from(playerRatingEvents)).toEqual(events)
      expect(await db.select().from(playerRatings)).toEqual(ratings)
      expect(await db.select().from(seasonMatchReports)).toEqual(reports)
    } finally {
      sqlite.close()
    }
  })
  test('a recent substitution replays over 100 connected reports and players with overall divisions atomically', async () => {
    const { db, sqlite, addMatch } = await setup()
    try {
      await db.insert(players).values(
        [...Array.from({ length: 101 }, (_, i) => `opponent-${i}`), 'sub'].map(id => ({
          id,
          displayName: id,
          createdAt: 0,
        })),
      )
      for (let i = 0; i < 101; i++) {
        const input = await addMatch(`large-${i}`, 1100 + i)
        await db
          .update(matchParticipants)
          .set({ playerId: `opponent-${i}` })
          .where(eq(matchParticipants.playerId, 'q'))
        input.participants = await db
          .select()
          .from(matchParticipants)
          .where(eq(matchParticipants.matchId, input.match.id))
        await runAtomicSeasonBatch(
          db,
          (
            await prepareSeasonReport(db, {
              ...input,
              acceptedAt: 1300 + i,
              now: 1300 + i,
              opponentTierByPlayerId: new Map(),
            })
          ).queries,
        )
        await db
          .update(matches)
          .set({ status: 'completed', completedAt: 1300 + i })
          .where(eq(matches.id, input.match.id))
      }
      await db.update(seasons).set({ publicReadsEnabled: true }).where(eq(seasons.id, 's9'))
      await db.insert(divisionRankPolicies).values({
        guildId: 'guild',
        seasonId: 's9',
        version: OVERALL_RANK_POLICY_VERSION,
        phase: 'active',
        updatedAt: 1500,
        configJson: JSON.stringify({
          preparation: {
            unrankedRoleId: 'unranked',
            roleIdsByMinimum: Object.fromEntries(PUBLIC_RATING_BANDS.map(b => [b.minimum, `role-${b.minimum}`])),
          },
        }),
      })
      const participants = (
        await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, 'large-0'))
      ).map(row => ({ ...row, playerId: row.playerId === 'p' ? 'sub' : row.playerId }))
      const replay = await prepareSeasonReplay(db, 's9', { matchId: 'large-0', participants }, 1500)
      expect(replay.matchIds).toHaveLength(101)
      expect(replay.queries.length).toBeGreaterThan(400)
      for (const query of replay.queries)
        expect((query as unknown as { toSQL(): { params: unknown[] } }).toSQL().params.length).toBeLessThanOrEqual(100)
      await runAtomicSeasonBatch(db, replay.queries)
      expect(await db.select().from(playerRatingEvents)).toHaveLength(404)
      expect(
        (await db.select().from(seasonRatingStates).where(eq(seasonRatingStates.playerId, 'p'))).every(
          row => row.seasonGames === 100,
        ),
      ).toBe(true)
      expect(
        (await db.select().from(seasonRatingStates).where(eq(seasonRatingStates.playerId, 'sub'))).every(
          row => row.seasonGames === 1,
        ),
      ).toBe(true)
      expect(await db.select().from(divisionRankStates)).toHaveLength(103)
      expect((await prepareSeasonReplay(db, 's9', undefined, 1600)).matchIds).toHaveLength(101)
    } finally {
      sqlite.close()
    }
  })
  test('historical checkpoint pages resume, verify complete summaries, and reject partial or racing sources', async () => {
    const { db, sqlite, addMatch } = await setup()
    try {
      for (let i = 0; i < 41; i++) {
        const input = await addMatch(`checkpoint-${i}`, 1100 + i)
        await runAtomicSeasonBatch(
          db,
          (
            await prepareSeasonReport(db, {
              ...input,
              acceptedAt: 1200 + i,
              now: 1200 + i,
              opponentTierByPlayerId: new Map(),
            })
          ).queries,
        )
        await db
          .update(matches)
          .set({ status: 'completed', completedAt: 1200 + i })
          .where(eq(matches.id, input.match.id))
      }
      const saved = await db.select().from(seasonRatingCheckpoints)
      const before = await db.select().from(seasonRatingStates)
      await db.delete(seasonRatingCheckpoints)
      await expect(prepareSeasonReplay(db, 's9', { matchId: 'checkpoint-40', cancel: true }, 1400)).rejects.toThrow(
        'checkpoints are not ready',
      )
      await expect(initializeSeasonCheckpointPage(db, 's9', 'p', 'global', 1)).rejects.toThrow()
      expect(await db.select().from(seasonRatingCheckpoints)).toHaveLength(0)
      sqlite.exec("update rating_maintenance set state='paused', generation=1")
      expect(await initializeSeasonCheckpointPage(db, 's9', 'p', 'global', 1)).toBe(false)
      expect(await db.select().from(seasonRatingCheckpoints)).toHaveLength(40)
      await expect(prepareSeasonReplay(db, 's9', { matchId: 'checkpoint-40', cancel: true }, 1400)).rejects.toThrow(
        'checkpoints are not ready',
      )
      sqlite.exec("update season_rating_states set season_games=season_games+1 where player_id='p' and mode='global'")
      await expect(initializeSeasonCheckpointPage(db, 's9', 'p', 'global', 1)).rejects.toThrow('saved season summary')
      expect(await db.select().from(seasonRatingCheckpoints)).toHaveLength(40)
      sqlite.exec("update season_rating_states set season_games=season_games-1 where player_id='p' and mode='global'")
      expect(await initializeSeasonCheckpointPage(db, 's9', 'p', 'global', 1)).toBe(true)
      for (const [playerId, mode] of [
        ['p', 'duel'],
        ['q', 'global'],
        ['q', 'duel'],
      ] as const) {
        while (!(await initializeSeasonCheckpointPage(db, 's9', playerId, mode, 1))) {}
      }
      const rebuilt = await db.select().from(seasonRatingCheckpoints)
      const normalize = (rows: typeof rebuilt) =>
        rows
          .map(row => ({ ...row, fromHistory: false, summary: JSON.parse(row.summary) }))
          .sort(
            (a, b) => a.sequence - b.sequence || a.playerId.localeCompare(b.playerId) || a.mode.localeCompare(b.mode),
          )
      expect(normalize(rebuilt)).toEqual(normalize(saved))
      expect(await db.select().from(seasonRatingStates)).toEqual(before)
      const prepared = await prepareSeasonReplay(db, 's9', { matchId: 'checkpoint-40', cancel: true }, 1400)
      sqlite.exec(
        "update season_rating_checkpoints set summary=json_set(summary,'$.seasonWins',0) where player_id='p' and mode='global' and match_id='checkpoint-39'",
      )
      await expect(runAtomicSeasonBatch(db, prepared.queries)).rejects.toThrow()
      expect(await db.select().from(seasonRatingStates)).toEqual(before)
    } finally {
      sqlite.close()
    }
  })
  test('replay accepts machine-rounding differences but rejects materially changed rating events', async () => {
    const { db, sqlite, addMatch } = await setup()
    try {
      const input = await addMatch('rounding', 1100)
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReport(db, { ...input, acceptedAt: 1200, now: 1200, opponentTierByPlayerId: new Map() }))
          .queries,
      )
      await db.update(matches).set({ status: 'completed', completedAt: 1200 }).where(eq(matches.id, 'rounding'))
      sqlite.exec(
        "update player_rating_events set public_rating_after=public_rating_after+0.0000000000001 where match_id='rounding' and player_id='p' and mode='global'",
      )
      expect((await prepareSeasonReplay(db, 's9', { matchId: 'rounding', cancel: true }, 1300)).matchIds).toEqual([
        'rounding',
      ])
      sqlite.exec(
        "update player_rating_events set public_rating_after=public_rating_after+0.001 where match_id='rounding' and player_id='p' and mode='global'",
      )
      await expect(prepareSeasonReplay(db, 's9', { matchId: 'rounding', cancel: true }, 1300)).rejects.toThrow(
        'No-op season replay did not reproduce',
      )
    } finally {
      sqlite.close()
    }
  })

  test('cancellation skips unrelated reports and restores late-joining opponents from their own chain prefixes', async () => {
    const { db, sqlite, addMatch } = await setup()
    try {
      await db.insert(players).values(['r', 's', 't'].map(id => ({ id, displayName: id, createdAt: 0 })))
      async function play(id: string, first: string, second: string, at: number) {
        const input = await addMatch(id, at)
        await db.delete(matchParticipants).where(eq(matchParticipants.matchId, id))
        await db
          .insert(matchParticipants)
          .values(input.participants.map((row, index) => ({ ...row, playerId: index === 0 ? first : second })))
        const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, id))
        await runAtomicSeasonBatch(
          db,
          (
            await prepareSeasonReport(db, {
              match: input.match,
              participants,
              acceptedAt: at,
              now: at,
              opponentTierByPlayerId: new Map(),
            })
          ).queries,
        )
        await db.update(matches).set({ status: 'completed', completedAt: at }).where(eq(matches.id, id))
      }
      await play('target', 'p', 'q', 1100)
      for (let i = 0; i < 42; i++) await play(`unrelated-${i}`, 'r', 's', 1200 + i)
      await play('connected', 'p', 'r', 1300)
      await play('transitive', 'r', 't', 1400)
      const original = (await db.select().from(playerRatingEvents)).filter(row => row.matchId.startsWith('unrelated-'))
      const replay = await prepareSeasonReplay(db, 's9', { matchId: 'target', cancel: true }, 1500)
      expect(replay.matchIds).toEqual(['target', 'connected', 'transitive'])
      await runAtomicSeasonBatch(db, replay.queries)
      const after = await db.select().from(playerRatingEvents)
      expect(after.filter(row => row.matchId.startsWith('unrelated-'))).toEqual(original)
      expect(after.filter(row => row.matchId === 'target')).toHaveLength(0)
      expect(
        (await db.select().from(playerRatings))
          .filter(row => row.playerId === 'r')
          .every(row => row.effectiveGames === 44),
      ).toBe(true)
    } finally {
      sqlite.close()
    }
  })

  test('report and cancellation commit overall assignments with ratings, and reject concurrent other-mode changes', async () => {
    const { db, sqlite, addMatch } = await setup()
    try {
      for (let i = 0; i < 3; i++) {
        const input = await addMatch(`prior-${i}`, 1100 + i)
        await runAtomicSeasonBatch(
          db,
          (
            await prepareSeasonReport(db, {
              ...input,
              acceptedAt: 1200 + i,
              now: 1200 + i,
              opponentTierByPlayerId: new Map(),
            })
          ).queries,
        )
        await db.update(matches).set({ status: 'completed' }).where(eq(matches.id, input.match.id))
      }
      await db.update(seasons).set({ publicReadsEnabled: true }).where(eq(seasons.id, 's9'))
      await db.insert(divisionRankPolicies).values({
        guildId: 'guild',
        seasonId: 's9',
        version: 'best-mode-quality-v1',
        phase: 'active',
        updatedAt: 1300,
        configJson: JSON.stringify({
          preparation: {
            unrankedRoleId: 'unranked',
            roleIdsByMinimum: Object.fromEntries(PUBLIC_RATING_BANDS.map(b => [b.minimum, `role-${b.minimum}`])),
          },
        }),
      })
      const match = await addMatch('fourth', 1400)
      const input = { ...match, acceptedAt: 1500, now: 1500, opponentTierByPlayerId: new Map() }
      const prepared = await prepareSeasonReport(db, input)
      await db.insert(playerRatings).values({ playerId: 'p', mode: 'duo', effectiveGames: 0, publicRating: 750 })
      await expect(runAtomicSeasonBatch(db, prepared.queries)).rejects.toThrow()
      expect((await db.select().from(playerRatingEvents)).filter(e => e.matchId === 'fourth')).toHaveLength(0)
      expect(await db.select().from(divisionRankStates)).toHaveLength(0)
      await runAtomicSeasonBatch(db, (await prepareSeasonReport(db, input)).queries)
      const assigned = await db.select().from(divisionRankStates)
      expect(assigned).toHaveLength(2)
      for (const state of assigned) {
        const result = JSON.parse(state.resultJson!)
        expect(result.policyVersion).toBe(OVERALL_RANK_POLICY_VERSION)
        expect(result.band).not.toBeNull()
        expect(state.projectionPending).toBe(true)
        expect(state.pending).toBe(true)
      }
      await db.update(matches).set({ status: 'completed' }).where(eq(matches.id, 'fourth'))
      const replay = await prepareSeasonReplay(db, 's9', { matchId: 'fourth', cancel: true }, 1600)
      await runAtomicSeasonBatch(db, replay.queries)
      for (const state of await db.select().from(divisionRankStates))
        expect(JSON.parse(state.resultJson!).band).toBeNull()
      expect(
        (await db.select().from(playerRatings)).filter(r => r.mode === 'duel').every(r => r.effectiveGames === 3),
      ).toBe(true)
    } finally {
      sqlite.close()
    }
  })

  test('moderators cannot scrap past-season games even within the late reporting window', async () => {
    const { db, sqlite, addMatch } = await setup()
    try {
      const now = Date.now()
      await insertEndedRpSeason(db, now + 60_000)
      const rated = await addMatch('rated', 500, 's8')
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReport(db, { ...rated, acceptedAt: now, now, opponentTierByPlayerId: new Map() })).queries,
      )
      const current = await addMatch('current', 1100)
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReport(db, { ...current, acceptedAt: now, now, opponentTierByPlayerId: new Map() }))
          .queries,
      )
      await addMatch('scrap', 600, 's8')
      await db.update(matchParticipants).set({ placement: null }).where(eq(matchParticipants.matchId, 'scrap'))
      const ratings = await db.select().from(playerRatings)
      const states = await db.select().from(seasonRatingStates)
      const events = await db.select().from(playerRatingEvents)
      const kv = createTestKv()
      const options = { allowDirectTerminalWriteForTests: true }
      expect(await cancelMatchByModerator(db, kv, { matchId: 'scrap', cancelledAt: now }, options)).toMatchObject({
        error: expect.stringContaining('older season'),
      })
      expect(await cancelMatchByModerator(db, kv, { matchId: 'rated', cancelledAt: now }, options)).toMatchObject({
        error: expect.stringContaining('older season'),
      })
      await db.update(matches).set({ status: 'completed' }).where(eq(matches.id, 'rated'))
      expect(await cancelMatchByModerator(db, kv, { matchId: 'rated', cancelledAt: now }, options)).toHaveProperty(
        'error',
      )
      expect(await db.select().from(playerRatings)).toEqual(ratings)
      expect(await db.select().from(seasonRatingStates)).toEqual(states)
      expect(await db.select().from(playerRatingEvents)).toEqual(events)
    } finally {
      sqlite.close()
    }
  })
  test('completed late-season retries repair missing statistics once without changing results, ratings or the reporter', async () => {
    const { db, sqlite, addMatch } = await setup()
    try {
      const current = await addMatch('current', 1100)
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReport(db, { ...current, acceptedAt: 1200, now: 1200, opponentTierByPlayerId: new Map() }))
          .queries,
      )
      await insertEndedRpSeason(db, 2000)
      const old = await addMatch('old', 500, 's8')
      await db
        .update(matchParticipants)
        .set({ civId: 'rome-trajan' })
        .where(eq(matchParticipants.matchId, old.match.id))
      old.participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, old.match.id))
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReport(db, { ...old, acceptedAt: 1900, now: 1900, opponentTierByPlayerId: new Map() }))
          .queries,
      )
      await db
        .update(matches)
        .set({
          status: 'completed',
          completedAt: 1900,
          draftData: JSON.stringify({ completedAt: 501, reportedById: 'p' }),
        })
        .where(eq(matches.id, old.match.id))
      await db.update(seasons).set({ finalizedAt: 2100 }).where(eq(seasons.id, 's8'))
      const ratingRows = await db.select().from(playerRatings)
      const states = await db.select().from(seasonRatingStates)
      const events = await db.select().from(playerRatingEvents)
      const [saved] = await db.select().from(matches).where(eq(matches.id, old.match.id))
      const kv = createTestKv()
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await reportMatch(db, kv, { matchId: old.match.id, reporterId: 'q', placements: 'q' })
        expect(result).toMatchObject({ idempotent: true, historicalSeason: true, match: saved })
        const statistics = await db.select().from(playerCivStats)
        expect(statistics.map(row => [row.playerId, row.picks, row.wins]).sort()).toEqual([
          ['p', 1, 1],
          ['q', 1, 0],
        ])
        expect(await db.select().from(matchPlayerCivStatContributions)).toHaveLength(1)
      }
      expect(await db.select().from(playerRatings)).toEqual(ratingRows)
      expect(await db.select().from(seasonRatingStates)).toEqual(states)
      expect(await db.select().from(playerRatingEvents)).toEqual(events)
    } finally {
      sqlite.close()
    }
  })
  test('decay is recorded once, leaves opponents unchanged, and correction replay restores the right reserve', async () => {
    const fixtures = await Promise.all([setup(), setup()])
    const day = 86_400_000
    try {
      for (const [index, { db, addMatch }] of fixtures.entries()) {
        await db.update(publicRatingDecayPolicies).set({ enabledAt: index === 0 ? 1000 : 1000 + 1000 * day })
        for (const mode of ['duel', 'global'])
          for (const playerId of ['p', 'q']) {
            const rating = playerId === 'p' ? 1600 : 1300
            const mu = playerId === 'p' ? 40 : 30
            const evidence = {
              gamesPlayed: 40,
              wins: 20,
              importedGames: 0,
              effectiveGames: 40,
              winsVsTier1: 3,
              winsVsTier2Plus: 6,
              effectiveWinsVsTier1: 3,
              effectiveWinsVsTier2Plus: 6,
            }
            await db.insert(publicRatingSeeds).values({
              seasonId: 's9',
              playerId,
              mode,
              rating,
              hiddenMu: mu,
              hiddenSigma: 3,
              sourceMu: mu,
              sourceSigma: 3,
              sourceHiddenScore: mu - 2.25,
              effectiveAt: 1000,
              formulaVersion: PUBLIC_RATING_FORMULA_VERSION,
              calibrationVersion: `test-${mode}`,
              seedVersion: 'test',
              evidence,
            })
            await db
              .insert(seasonRatingStates)
              .values({ seasonId: 's9', playerId, mode, mu, sigma: 3, publicRating: rating, evidence, updatedAt: 1000 })
            await db
              .insert(playerRatings)
              .values({ playerId, mode, mu, sigma: 3, publicRating: rating, ...evidence, updatedAt: 1000 })
          }
        const match = await addMatch('return', 1000 + 79 * day)
        const options = {
          ...match,
          acceptedAt: 1000 + 80 * day,
          now: 1000 + 80 * day,
          opponentTierByPlayerId: new Map([
            ['p', 'tier1'],
            ['q', 'tier2'],
          ]),
        }
        await runAtomicSeasonBatch(db, (await prepareSeasonReport(db, options)).queries)
        await db
          .update(matches)
          .set({ status: 'completed', completedAt: options.acceptedAt })
          .where(eq(matches.id, 'return'))
        const saved = await db.select().from(playerRatingEvents)
        await runAtomicSeasonBatch(db, (await prepareSeasonReport(db, options)).queries)
        expect(await db.select().from(playerRatingEvents)).toEqual(saved)
        await expect(prepareSeasonReplay(db, 's9')).resolves.toBeDefined()
      }
      const [decayed, normal] = await Promise.all(fixtures.map(({ db }) => db.select().from(playerRatingEvents)))
      expect(
        decayed
          .filter(row => row.playerId === 'p')
          .every(row => row.publicDecayDelta === -40 && row.publicRatingBefore === 1560),
      ).toBe(true)
      for (const event of decayed.filter(row => row.playerId === 'q')) {
        const other = normal.find(row => row.playerId === event.playerId && row.mode === event.mode)!
        expect(event.publicRatingAfter).toBe(other.publicRatingAfter)
        expect(event.ratingAfterMu).toBe(other.ratingAfterMu)
        expect(event.ratingAfterSigma).toBe(other.ratingAfterSigma)
      }
      const { db, addMatch } = fixtures[0]!
      const next = await addMatch('return2', 1000 + 99 * day)
      await runAtomicSeasonBatch(
        db,
        (
          await prepareSeasonReport(db, {
            ...next,
            acceptedAt: 1000 + 100 * day,
            now: 1000 + 100 * day,
            opponentTierByPlayerId: new Map(),
          })
        ).queries,
      )
      await db.update(matches).set({ status: 'completed' }).where(eq(matches.id, 'return2'))
      expect(await prepareSeasonReplay(db, 's9', { matchId: 'return2' }, 1000 + 101 * day)).toBeDefined()
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReplay(db, 's9', { matchId: 'return', cancel: true }, 1000 + 101 * day)).queries,
      )
      const remaining = await db.select().from(playerRatingEvents).where(eq(playerRatingEvents.playerId, 'p'))
      expect(
        remaining.every(row => row.publicDecayDelta === -80 && row.publicDecayAfter?.bankUntil === 1000 + 114 * day),
      ).toBe(true)
      await expect(prepareSeasonReplay(db, 's9')).resolves.toBeDefined()
    } finally {
      for (const fixture of fixtures) fixture.sqlite.close()
    }
  })
  test('a rated loss across a division line lowers the mode rank and overall role at once, also after replay', async () => {
    const { db, sqlite, addMatch } = await setup()
    try {
      await db.update(seasons).set({ publicReadsEnabled: true }).where(eq(seasons.id, 's9'))
      await db.insert(divisionRankPolicies).values({
        guildId: 'guild',
        seasonId: 's9',
        version: OVERALL_RANK_POLICY_VERSION,
        phase: 'active',
        updatedAt: 1000,
        configJson: JSON.stringify({
          preparation: {
            unrankedRoleId: 'unranked',
            roleIdsByMinimum: Object.fromEntries(PUBLIC_RATING_BANDS.map(b => [b.minimum, `role-${b.minimum}`])),
          },
        }),
      })
      const duel = async () =>
        (await db.select().from(playerRatings).where(eq(playerRatings.playerId, 'q'))).find(row => row.mode === 'duel')!
      const overall = async () => {
        const states = await db.select().from(divisionRankStates).where(eq(divisionRankStates.playerId, 'q'))
        return JSON.parse(states[0]!.resultJson!).band?.minimum ?? null
      }
      let crossing: { id: string; before: number; after: number } | null = null
      // q wins eight games, then loses until the duel rating drops across a division line.
      for (let index = 0; index < 40 && !crossing; index++) {
        const id = `game-${index}`
        const input = await addMatch(id, 1100 + index)
        if (index < 8)
          for (const row of input.participants) {
            row.placement = row.playerId === 'q' ? 1 : 2
            await db
              .update(matchParticipants)
              .set({ placement: row.placement })
              .where(and(eq(matchParticipants.matchId, id), eq(matchParticipants.playerId, row.playerId)))
          }
        const before = index ? (await duel()).publicRating! : null
        const options = { ...input, acceptedAt: 1200 + index, now: 1200 + index, opponentTierByPlayerId: new Map() }
        await runAtomicSeasonBatch(db, (await prepareSeasonReport(db, options)).queries)
        await db
          .update(matches)
          .set({ status: 'completed', completedAt: 1200 + index })
          .where(eq(matches.id, id))
        const after = (await duel()).publicRating!
        if (index >= 8 && publicRatingRank(after).minimum < publicRatingRank(before!).minimum)
          crossing = { id, before: before!, after }
      }
      expect(crossing).not.toBeNull()
      const lowered = publicRatingRank(crossing!.after).minimum
      expect(await overall()).toBe(lowered)
      await expect(prepareSeasonReplay(db, 's9')).resolves.toBeDefined()
      // Checkpoints saved by earlier versions can carry a field that is no longer used.
      sqlite.exec("update season_rating_checkpoints set summary=json_set(summary,'$.publicBadge',700)")
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReplay(db, 's9', { matchId: crossing!.id, cancel: true }, 1400)).queries,
      )
      expect((await duel()).publicRating).toBeCloseTo(crossing!.before, 9)
      expect(await overall()).toBe(publicRatingRank(crossing!.before).minimum)
    } finally {
      sqlite.close()
    }
  })
  test('substitution creates only missing newcomer seeds and restores the removed player without changing opponents opening state', async () => {
    const { db, sqlite, addMatch } = await setup()
    try {
      const match = await addMatch('sub', 1100)
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReport(db, { ...match, acceptedAt: 1300, now: 1300, opponentTierByPlayerId: new Map() }))
          .queries,
      )
      await db.update(matches).set({ status: 'completed', completedAt: 1300 }).where(eq(matches.id, 'sub'))
      const seeds = await db.select().from(publicRatingSeeds)
      await db.insert(players).values({ id: 'newcomer', displayName: 'Newcomer', createdAt: 0 })
      const participants = match.participants.map(row => ({
        ...row,
        playerId: row.playerId === 'p' ? 'newcomer' : row.playerId,
      }))
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReplay(db, 's9', { matchId: 'sub', participants }, 1400)).queries,
      )
      expect(
        (await db.select().from(playerRatings).where(eq(playerRatings.playerId, 'p'))).every(
          row => row.gamesPlayed === 0 && row.publicRating === 750,
        ),
      ).toBe(true)
      expect((await db.select().from(playerRatingEvents)).every(event => event.playerId !== 'p')).toBe(true)
      expect((await db.select().from(publicRatingSeeds)).filter(seed => seed.playerId !== 'newcomer')).toEqual(seeds)
      expect(await db.select().from(publicRatingSeeds)).toHaveLength(6)
      await expect(prepareSeasonReplay(db, 's9')).resolves.toBeDefined()
    } finally {
      sqlite.close()
    }
  })
  test.each([
    { mode: '2v2', scope: 'duo', count: 4, permanentAlly: false },
    { mode: '4v4', scope: 'squad', count: 8, permanentAlly: false },
    { mode: 'ffa', scope: 'ffa', count: 12, permanentAlly: false },
    { mode: 'ffa', scope: 'ffa', count: 12, permanentAlly: true },
  ])(
    'live/imported $mode (paired: $permanentAlly) reproduces both scopes and stays inside atomic limits',
    async ({ mode, scope, count, permanentAlly }) => {
      const { db, sqlite } = await setup()
      try {
        await db.update(seasons).set({ publicReadsEnabled: true }).where(eq(seasons.id, 's9'))
        await db.insert(divisionRankPolicies).values({
          guildId: 'guild',
          seasonId: 's9',
          version: OVERALL_RANK_POLICY_VERSION,
          phase: 'active',
          updatedAt: 1000,
          configJson: JSON.stringify({
            preparation: {
              unrankedRoleId: 'unranked',
              roleIdsByMinimum: Object.fromEntries(PUBLIC_RATING_BANDS.map(b => [b.minimum, `role-${b.minimum}`])),
            },
          }),
        })
        const calibration = calibratePublicRatings({
          scope,
          version: `test-${scope}`,
          sourceDigest: 'fixture',
          qualifiedHiddenScores: Array.from({ length: 101 }, (_, index) => index),
        })
        await db.insert(publicRatingCalibrations).values({ ...calibration, calibration, createdAt: 1000 })
        await db.insert(seasonRatingConfigurations).values({
          ratingPolicy: 'rp-v3',
          seasonId: 's9',
          mode: scope,
          formulaVersion: PUBLIC_RATING_FORMULA_VERSION,
          calibrationVersion: calibration.version,
        })
        const ids = Array.from({ length: count }, (_, index) => `player-${index}`)
        await db.insert(players).values(ids.map(id => ({ id, displayName: id, createdAt: 0 })))
        for (const [index, isOld] of [false, true].entries()) {
          const id = `format-${index}`
          await db.insert(matches).values({
            id,
            gameMode: mode,
            seasonId: 's9',
            status: 'active',
            isOld,
            createdAt: 1200 - index,
            draftData: JSON.stringify({ completedAt: 1250, permanentAlly }),
          })
          await db.insert(matchParticipants).values(
            ids.map((playerId, seat) => ({
              matchId: id,
              playerId,
              team: mode === 'ffa' ? null : Math.floor(seat / (count / 2)),
              placement:
                mode === 'ffa' ? Math.floor(seat / (permanentAlly ? 2 : 1)) + 1 : Math.floor(seat / (count / 2)) + 1,
            })),
          )
          const [match] = await db.select().from(matches).where(eq(matches.id, id))
          const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, id))
          await runAtomicSeasonBatch(
            db,
            (
              await prepareSeasonReport(db, {
                match: match!,
                participants,
                acceptedAt: 1300 + index,
                now: 1300 + index,
                opponentTierByPlayerId: new Map(),
              })
            ).queries,
          )
          await db
            .update(matches)
            .set({ status: 'completed', completedAt: 1300 + index })
            .where(eq(matches.id, id))
        }
        const original = await db.select().from(playerRatings)
        expect(original).toHaveLength(count * 2)
        expect(
          original.every(row => row.effectiveGames === 1.5 && row.gamesPlayed === 2 && row.lastPlayedAt === 1300),
        ).toBe(true)
        await runAtomicSeasonBatch(db, (await prepareSeasonReplay(db, 's9')).queries)
        expect(await db.select().from(playerRatings)).toEqual(original)
        expect(await db.select().from(divisionRankStates)).toHaveLength(count)
      } finally {
        sqlite.close()
      }
    },
  )
  test('moderator retries preserve committed placements, and pending lifecycle cancellation cannot leave rated cancelled matches', async () => {
    const { db, sqlite, addMatch } = await setup()
    try {
      const pending = await addMatch('pending', 1100)
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReport(db, { ...pending, acceptedAt: 1200, now: 1200, opponentTierByPlayerId: new Map() }))
          .queries,
      )
      const events = await db.select().from(playerRatingEvents)
      const options = { allowDirectTerminalWriteForTests: true }
      const kv = createTestKv()
      expect(await cancelMatchByModerator(db, kv, { matchId: 'pending', cancelledAt: 1400 }, options)).toMatchObject({
        error: expect.stringContaining('Finish the saved report'),
      })
      const retry = await resolveMatchByModerator(
        db,
        kv,
        { matchId: 'pending', placements: 'q', resolvedAt: 1500 },
        options,
      )
      expect(retry).toMatchObject({ match: { status: 'completed' } })
      expect((await db.select().from(matchParticipants).where(eq(matchParticipants.playerId, 'p')))[0]!.placement).toBe(
        1,
      )
      expect(await db.select().from(playerRatingEvents)).toEqual(events)
      const correction = await resolveMatchByModerator(
        db,
        kv,
        { matchId: 'pending', placements: 'q', resolvedAt: 1600 },
        options,
      )
      expect('error' in correction).toBe(false)
      expect((await db.select().from(matchParticipants).where(eq(matchParticipants.playerId, 'p')))[0]!.placement).toBe(
        2,
      )
      expect(await cancelMatchByModerator(db, kv, { matchId: 'pending', cancelledAt: 1700 }, options)).toMatchObject({
        match: { status: 'cancelled' },
      })
      expect(await cancelMatchByModerator(db, kv, { matchId: 'pending', cancelledAt: 1800 }, options)).toMatchObject({
        match: { status: 'cancelled' },
      })
      expect(await db.select().from(playerRatingEvents)).toHaveLength(0)
    } finally {
      sqlite.close()
    }
  })

  test('replay restores returning players to frozen opening activity and rejects evidence-only stale writes', async () => {
    const { db, sqlite, addMatch } = await setup()
    try {
      const evidence = {
        gamesPlayed: 20,
        wins: 10,
        effectiveGames: 20,
        importedGames: 0,
        winsVsTier1: 0,
        winsVsTier2Plus: 0,
        effectiveWinsVsTier1: 0,
        effectiveWinsVsTier2Plus: 0,
      }
      for (const mode of ['duel', 'global']) {
        await db.insert(publicRatingSeeds).values({
          seasonId: 's9',
          playerId: 'p',
          mode,
          rating: 850,
          hiddenMu: 40,
          hiddenSigma: 6,
          sourceMu: 40,
          sourceSigma: 3,
          sourceHiddenScore: 37.75,
          effectiveAt: 1000,
          lastPlayedAt: 500,
          formulaVersion: PUBLIC_RATING_FORMULA_VERSION,
          calibrationVersion: `test-${mode}`,
          seedVersion: 's9-compression-v1',
          evidence,
        })
        await db.insert(seasonRatingStates).values({
          seasonId: 's9',
          playerId: 'p',
          mode,
          mu: 40,
          sigma: 6,
          publicRating: 850,
          evidence,
          lastPlayedAt: 500,
          updatedAt: 1000,
        })
        await db.insert(playerRatings).values({
          playerId: 'p',
          mode,
          mu: 40,
          sigma: 6,
          publicRating: 850,
          ...evidence,
          lastPlayedAt: 500,
          updatedAt: 1000,
        })
      }
      const match = await addMatch('return', 1100)
      const prepare = () =>
        prepareSeasonReport(db, { ...match, acceptedAt: 1300, now: 1300, opponentTierByPlayerId: new Map() })
      const stale = await prepare()
      await db.update(playerRatings).set({ wins: 11 }).where(eq(playerRatings.playerId, 'p'))
      await expect(runAtomicSeasonBatch(db, stale.queries)).rejects.toThrow()
      expect(await db.select().from(seasonMatchReports)).toHaveLength(0)
      await db.update(playerRatings).set({ wins: 10 }).where(eq(playerRatings.playerId, 'p'))
      await runAtomicSeasonBatch(db, (await prepare()).queries)
      await db.update(matches).set({ status: 'completed', completedAt: 1300 }).where(eq(matches.id, 'return'))
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReplay(db, 's9', { matchId: 'return', cancel: true }, 1400)).queries,
      )
      const rows = await db.select().from(playerRatings).where(eq(playerRatings.playerId, 'p'))
      expect(
        rows.every(
          row => row.lastPlayedAt === 500 && row.gamesPlayed === 20 && row.mu === 40 && row.publicRating === 850,
        ),
      ).toBe(true)
      await expect(prepareSeasonReplay(db, 's9')).resolves.toBeDefined()
    } finally {
      sqlite.close()
    }
  })
  test('seeded replay reproduces out-of-start-order reports and supports corrections and cancellations without replacing seeds', async () => {
    const { db, sqlite, addMatch } = await setup()
    try {
      const one = await addMatch('one', 1200)
      const two = await addMatch('two', 1100)
      for (const [index, input] of [one, two].entries()) {
        await runAtomicSeasonBatch(
          db,
          (
            await prepareSeasonReport(db, {
              ...input,
              acceptedAt: 1500 + index,
              now: 1500 + index,
              opponentTierByPlayerId: new Map([['q', 'tier1']]),
            })
          ).queries,
        )
        await db
          .update(matches)
          .set({ status: 'completed', completedAt: 1500 + index })
          .where(eq(matches.id, input.match.id))
      }
      const original = await db.select().from(playerRatings)
      const seeds = await db.select().from(publicRatingSeeds)
      await runAtomicSeasonBatch(db, (await prepareSeasonReplay(db, 's9', undefined, 1700)).queries)
      expect(await db.select().from(playerRatings)).toEqual(original)
      await runAtomicSeasonBatch(
        db,
        (
          await prepareSeasonReplay(
            db,
            's9',
            {
              matchId: 'one',
              participants: one.participants.map(row => ({ ...row, placement: row.placement === 1 ? 2 : 1 })),
            },
            1800,
          )
        ).queries,
      )
      expect(await db.select().from(playerRatings)).not.toEqual(original)
      await expect(prepareSeasonReplay(db, 's9')).resolves.toBeDefined()
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReplay(db, 's9', { matchId: 'two', cancel: true }, 1900)).queries,
      )
      expect((await db.select().from(playerRatingEvents)).every(event => event.matchId === 'one')).toBe(true)
      expect((await db.select().from(seasonRatingStates)).every(state => state.seasonGames === 1)).toBe(true)
      await expect(prepareSeasonReplay(db, 's9')).resolves.toBeDefined()
      expect(await db.select().from(publicRatingSeeds)).toEqual(seeds)
      const three = await addMatch('three', 1300)
      const stale = await prepareSeasonReplay(db, 's9')
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReport(db, { ...three, acceptedAt: 2000, now: 2000, opponentTierByPlayerId: new Map() }))
          .queries,
      )
      const fresh = await db.select().from(playerRatings)
      await expect(runAtomicSeasonBatch(db, stale.queries)).rejects.toThrow()
      expect(await db.select().from(playerRatings)).toEqual(fresh)
      await db.update(seasons).set({ active: false, endsAt: 2500 }).where(eq(seasons.id, 's9'))
      await expect(prepareSeasonReplay(db, 's9')).rejects.toThrow('active public season')
    } finally {
      sqlite.close()
    }
  })
  test('normal reports append in acceptance order, agree with both summaries, and retry without changing seeds', async () => {
    const { db, sqlite, addMatch } = await setup()
    try {
      const first = await addMatch('first', 1200)
      const earlierStart = await addMatch('earlier-start', 1100, 's9', true)
      const a = await prepareSeasonReport(db, {
        ...first,
        acceptedAt: 1500,
        now: 1500,
        opponentTierByPlayerId: new Map(),
      })
      await runAtomicSeasonBatch(db, a.queries)
      const seeds = await db.select().from(publicRatingSeeds)
      expect(seeds).toHaveLength(4)
      expect(seeds.every(seed => seed.rating === 750)).toBe(true)
      const b = await prepareSeasonReport(db, {
        ...earlierStart,
        acceptedAt: 1600,
        now: 1600,
        opponentTierByPlayerId: new Map(),
      })
      await runAtomicSeasonBatch(db, b.queries)
      const reports = await db.select().from(seasonMatchReports).orderBy(seasonMatchReports.sequence)
      expect(reports.map(row => row.matchId)).toEqual(['first', 'earlier-start'])
      const events = await db.select().from(playerRatingEvents).where(eq(playerRatingEvents.matchId, 'earlier-start'))
      const live = await db.select().from(playerRatings)
      const states = await db.select().from(seasonRatingStates)
      for (const event of events) {
        const row = live.find(row => row.playerId === event.playerId && row.mode === event.mode)!
        const state = states.find(row => row.playerId === event.playerId && row.mode === event.mode)!
        expect(row).toMatchObject({
          mu: event.ratingAfterMu,
          sigma: event.ratingAfterSigma,
          publicRating: event.publicRatingAfter,
          effectiveGames: 1.5,
          gamesPlayed: 2,
        })
        expect(state).toMatchObject({
          mu: row.mu,
          sigma: row.sigma,
          publicRating: row.publicRating,
          revision: 2,
          seasonGames: 2,
        })
        expect(event.publicSequence).toBe(reports[1]!.sequence)
      }
      const retry = await prepareSeasonReport(db, {
        ...first,
        acceptedAt: 1700,
        now: 1700,
        opponentTierByPlayerId: new Map(),
      })
      expect(retry).toMatchObject({ idempotent: true, queries: [], acceptedAt: 1500 })
      expect(await db.select().from(publicRatingSeeds)).toEqual(seeds)
      expect(await db.select().from(playerRatings)).toEqual(live)
      const delayed = await addMatch('earlier-acceptance', 1300)
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReport(db, { ...delayed, acceptedAt: 1400, now: 1800, opponentTierByPlayerId: new Map() }))
          .queries,
      )
      expect((await db.select().from(playerRatings)).every(row => row.lastPlayedAt === 1500)).toBe(true)
      expect((await db.select().from(seasonMatchReports).orderBy(seasonMatchReports.sequence)).at(-1)!.matchId).toBe(
        'earlier-acceptance',
      )
    } finally {
      sqlite.close()
    }
  })

  test('a concurrent stale preparation rolls back every scope, event, seed, and report order allocation', async () => {
    const { db, sqlite, addMatch } = await setup()
    try {
      const first = await addMatch('first', 1100)
      const second = await addMatch('second', 1200)
      const prepare = (match: typeof first) =>
        prepareSeasonReport(db, { ...match, acceptedAt: 1500, now: 1500, opponentTierByPlayerId: new Map() })
      const a = await prepare(first)
      const stale = await prepare(second)
      await runAtomicSeasonBatch(db, a.queries)
      const state = await db.select().from(seasonRatingStates)
      const summaries = await db.select().from(playerRatings)
      await expect(runAtomicSeasonBatch(db, stale.queries)).rejects.toThrow()
      expect(await db.select().from(seasonRatingStates)).toEqual(state)
      expect(await db.select().from(playerRatings)).toEqual(summaries)
      expect(await db.select().from(seasonMatchReports)).toHaveLength(1)
      expect(await db.select().from(publicRatingSeeds)).toHaveLength(4)
      expect(await db.select().from(playerRatingEvents)).toHaveLength(4)
      await runAtomicSeasonBatch(db, (await prepare(second)).queries)
      expect(await db.select().from(seasonMatchReports)).toHaveLength(2)
    } finally {
      sqlite.close()
    }
  })

  test('a late report for the previous season can cross its deadline but never writes live ratings or seeds', async () => {
    const { db, sqlite, addMatch } = await setup()
    try {
      const current = await addMatch('new', 1100)
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReport(db, { ...current, acceptedAt: 1200, now: 1200, opponentTierByPlayerId: new Map() }))
          .queries,
      )
      const live = await db.select().from(playerRatings)
      const seeds = await db.select().from(publicRatingSeeds).where(eq(publicRatingSeeds.seasonId, 's9'))
      const s9 = await db.select().from(seasonRatingStates)
      await insertEndedRpSeason(db, 2000)
      const late = await addMatch('old', 500, 's8')
      await runAtomicSeasonBatch(
        db,
        (
          await prepareSeasonReport(db, {
            ...late,
            acceptedAt: 1999,
            now: 2001,
            opponentTierByPlayerId: new Map([['q', 'tier1']]),
          })
        ).queries,
      )
      expect(await db.select().from(playerRatings)).toEqual(live)
      expect(await db.select().from(publicRatingSeeds).where(eq(publicRatingSeeds.seasonId, 's9'))).toEqual(seeds)
      expect(await db.select().from(seasonRatingStates).where(eq(seasonRatingStates.seasonId, 's9'))).toEqual(s9)
      const events = await db.select().from(playerRatingEvents).where(eq(playerRatingEvents.matchId, 'old'))
      expect(events.length).toBeGreaterThan(0)
      expect(events.every(event => event.seasonId === 's8')).toBe(true)
      const tooLate = await addMatch('too-late', 600, 's8')
      await expect(
        prepareSeasonReport(db, { ...tooLate, acceptedAt: 2000, now: 2000, opponentTierByPlayerId: new Map() }),
      ).rejects.toThrow('older season')
      await db.update(seasons).set({ finalizedAt: 2100 }).where(eq(seasons.id, 's8'))
      expect(
        (await prepareSeasonReport(db, { ...late, acceptedAt: 2200, now: 2200, opponentTierByPlayerId: new Map() }))
          .idempotent,
      ).toBe(true)
    } finally {
      sqlite.close()
    }
  })

  test("a report stores each game's team size and strongest opponent, and the winner's recent strong wins", async () => {
    const { db, sqlite, addMatch } = await setup()
    try {
      await seedStrongPlayer(db, 'q', 1800)
      const input = await addMatch('strong-win', 1100)
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReport(db, { ...input, acceptedAt: 1200, now: 1200, opponentTierByPlayerId: new Map() }))
          .queries,
      )
      const events = await db.select().from(playerRatingEvents)
      const event = (playerId: string, mode: string) =>
        events.find(row => row.playerId === playerId && row.mode === mode)!
      expect(event('p', 'duel')).toMatchObject({ teamSize: 1, opponentRating: 1800, winsDelta: 1 })
      expect(event('q', 'duel')).toMatchObject({ teamSize: 1, opponentRating: PUBLIC_RATING_START, winsDelta: 0 })
      expect(event('p', 'global')).toMatchObject({ teamSize: null, opponentRating: null })
      expect(event('q', 'global')).toMatchObject({ teamSize: null, opponentRating: null })
      const proofs = await loadRankProofs(db, 's9', ['p', 'q'])
      expect(proofs.get(rankProofKey('p', 'duel'))).toEqual({ seasonGames: 1, tier1: 1, tier2: 1, tier3: 1 })
      // A loss holds no strong wins, and the global scope has no proof.
      expect(proofs.get(rankProofKey('q', 'duel'))).toEqual({ seasonGames: 1, tier1: 0, tier2: 0, tier3: 0 })
      expect(proofs.has(rankProofKey('p', 'global'))).toBe(false)
      const stored = await db.select().from(seasonRankProofs)
      expect(stored.map(row => `${row.playerId}:${row.mode}`).sort()).toEqual(['p:duel', 'q:duel'])
    } finally {
      sqlite.close()
    }
  })
  test.each([true, false])('FFA proof counts only opponents on report and replay (paired: %s)', async permanentAlly => {
    const { db, sqlite } = await setup('ffa')
    try {
      await db.insert(players).values(['r', 's'].map(id => ({ id, displayName: id, createdAt: 0 })))
      await seedStrongPlayer(db, 'q', 1800, 'ffa')
      await seedStrongPlayer(db, 'r', 1300, 'ffa')
      const [match] = await db
        .insert(matches)
        .values({
          id: 'strong-ffa',
          seasonId: 's9',
          gameMode: 'ffa',
          status: 'active',
          createdAt: 1100,
          draftData: JSON.stringify({ completedAt: 1150, permanentAlly }),
        })
        .returning()
      const participants = await db
        .insert(matchParticipants)
        .values(
          ['p', 'q', 'r', 's'].map((playerId, seat) => ({
            matchId: match!.id,
            playerId,
            team: null,
            placement: permanentAlly ? Math.floor(seat / 2) + 1 : seat + 1,
          })),
        )
        .returning()
      const report = await prepareSeasonReport(db, {
        match: match!,
        participants,
        acceptedAt: 1200,
        now: 1200,
        opponentTierByPlayerId: new Map(),
      })
      await runAtomicSeasonBatch(db, report.queries)
      await db.update(matches).set({ status: 'completed', completedAt: 1200 })
      const checkProof = async () => {
        const events = await db.select().from(playerRatingEvents).where(eq(playerRatingEvents.mode, 'ffa'))
        expect(events.find(row => row.playerId === 'p')).toMatchObject({
          teamSize: permanentAlly ? 2 : 1,
          opponentRating: permanentAlly ? 1300 : 1800,
        })
        const proofs = await loadRankProofs(db, 's9', ['p', 'q'])
        expect(proofs.get(rankProofKey('p', 'ffa'))).toEqual(
          permanentAlly
            ? { seasonGames: 1, tier1: 0, tier2: 0.5, tier3: 0.5 }
            : { seasonGames: 1, tier1: 1, tier2: 1, tier3: 1 },
        )
        expect(proofs.get(rankProofKey('q', 'ffa'))?.tier2).toBe(permanentAlly ? 0.5 : 0)
      }
      await checkProof()
      await db
        .update(playerRatingEvents)
        .set({ teamSize: 1, opponentRating: 1800 })
        .where(eq(playerRatingEvents.mode, 'ffa'))
      await db.update(seasonRankProofs).set({ recentTier1Wins: 1, recentTier2Wins: 1, recentTier3Wins: 1 })
      await runAtomicSeasonBatch(db, (await prepareSeasonReplay(db, 's9')).queries)
      await checkProof()
    } finally {
      sqlite.close()
    }
  })

  test("cancelling a strong win lowers the stored recent wins and keeps later games' opponents up to date", async () => {
    const { db, sqlite, addMatch } = await setup()
    try {
      await seedStrongPlayer(db, 'q', 1800)
      for (const [id, at] of [
        ['first', 1100],
        ['second', 1300],
      ] as const) {
        const input = await addMatch(id, at)
        await runAtomicSeasonBatch(
          db,
          (
            await prepareSeasonReport(db, {
              ...input,
              acceptedAt: at + 1,
              now: at + 1,
              opponentTierByPlayerId: new Map(),
            })
          ).queries,
        )
        await db
          .update(matches)
          .set({ status: 'completed', completedAt: at + 1 })
          .where(eq(matches.id, id))
      }
      const proof = async (playerId: string) =>
        (await loadRankProofs(db, 's9', [playerId])).get(rankProofKey(playerId, 'duel'))!
      expect(await proof('p')).toEqual({ seasonGames: 2, tier1: 2, tier2: 2, tier3: 2 })
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReplay(db, 's9', { matchId: 'first', cancel: true }, 1500)).queries,
      )
      expect(await proof('p')).toEqual({ seasonGames: 1, tier1: 1, tier2: 1, tier3: 1 })
      const events = await db.select().from(playerRatingEvents).where(eq(playerRatingEvents.matchId, 'second'))
      const pEvent = events.find(row => row.playerId === 'p' && row.mode === 'duel')!
      const qEvent = events.find(row => row.playerId === 'q' && row.mode === 'duel')!
      // The replay gives each rebuilt game the opponent's RP before that game.
      expect(pEvent).toMatchObject({ teamSize: 1, opponentRating: qEvent.publicRatingBefore })
      expect(qEvent).toMatchObject({ teamSize: 1, opponentRating: pEvent.publicRatingBefore })
      expect(qEvent.publicRatingBefore).toBe(1800)
      // A replay that changes nothing still agrees with the stored recent wins.
      await runAtomicSeasonBatch(db, (await prepareSeasonReplay(db, 's9', undefined, 1600)).queries)
      expect(await proof('p')).toEqual({ seasonGames: 1, tier1: 1, tier2: 1, tier3: 1 })
    } finally {
      sqlite.close()
    }
  })
  test("cancelling a mode's only game leaves its proof at zeros", async () => {
    const { db, sqlite, addMatch } = await setup()
    try {
      await seedStrongPlayer(db, 'q', 1800)
      const input = await addMatch('only', 1100)
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReport(db, { ...input, acceptedAt: 1200, now: 1200, opponentTierByPlayerId: new Map() }))
          .queries,
      )
      await db.update(matches).set({ status: 'completed', completedAt: 1200 }).where(eq(matches.id, 'only'))
      expect((await loadRankProofs(db, 's9', ['p'])).get(rankProofKey('p', 'duel'))).toMatchObject({ tier1: 1 })
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReplay(db, 's9', { matchId: 'only', cancel: true }, 1500)).queries,
      )
      const proofs = await loadRankProofs(db, 's9', ['p', 'q'])
      expect(proofs.get(rankProofKey('p', 'duel'))).toEqual({ seasonGames: 0, tier1: 0, tier2: 0, tier3: 0 })
      expect(proofs.get(rankProofKey('q', 'duel'))).toEqual({ seasonGames: 0, tier1: 0, tier2: 0, tier3: 0 })
    } finally {
      sqlite.close()
    }
  })
  test("a correction keeps a player's earlier game that is not replayed in their proof", async () => {
    const { db, sqlite } = await setup()
    try {
      await db.insert(players).values(['r', 's'].map(id => ({ id, displayName: id, createdAt: 0 })))
      await seedStrongPlayer(db, 's', 1800)
      // The corrected game is first. Then r beats strong s, who is unrelated to the corrected game, and
      // then r plays p, whose games are replayed. r's strong win lies between the first replayed
      // game and r's own first replayed game.
      const games = [
        ['target', 1100, 'p', 'q'],
        ['unrelated', 1200, 'r', 's'],
        ['tail', 1300, 'r', 'p'],
      ] as const
      for (const [id, at, winner, loser] of games) {
        await db.insert(matches).values({
          id,
          seasonId: 's9',
          gameMode: '1v1',
          createdAt: at,
          status: 'active',
          draftData: JSON.stringify({ completedAt: at + 1 }),
        })
        await db.insert(matchParticipants).values([
          { matchId: id, playerId: winner, team: 0, placement: 1 },
          { matchId: id, playerId: loser, team: 1, placement: 2 },
        ])
        const [match] = await db.select().from(matches).where(eq(matches.id, id))
        const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, id))
        await runAtomicSeasonBatch(
          db,
          (
            await prepareSeasonReport(db, {
              match: match!,
              participants,
              acceptedAt: at + 1,
              now: at + 1,
              opponentTierByPlayerId: new Map(),
            })
          ).queries,
        )
        await db
          .update(matches)
          .set({ status: 'completed', completedAt: at + 1 })
          .where(eq(matches.id, id))
      }
      const proof = async (playerId: string) =>
        (await loadRankProofs(db, 's9', [playerId])).get(rankProofKey(playerId, 'duel'))
      expect(await proof('r')).toEqual({ seasonGames: 2, tier1: 1, tier2: 1, tier3: 1 })
      const replay = await prepareSeasonReplay(db, 's9', { matchId: 'target', cancel: true }, 1500)
      // r's game against s is not part of the replay, but r's later game is.
      expect(replay.matchIds).toEqual(['target', 'tail'])
      await runAtomicSeasonBatch(db, replay.queries)
      expect(await proof('r')).toEqual({ seasonGames: 2, tier1: 1, tier2: 1, tier3: 1 })
      expect(await proof('s')).toEqual({ seasonGames: 1, tier1: 0, tier2: 0, tier3: 0 })
      expect(await proof('p')).toEqual({ seasonGames: 1, tier1: 0, tier2: 0, tier3: 0 })
    } finally {
      sqlite.close()
    }
  })
  test('large division corrections guard other modes and players with no live ratings in the same batch', async () => {
    const { db, sqlite } = await setup()
    try {
      await db.insert(divisionRankPolicies).values({
        guildId: 'guild',
        seasonId: 's9',
        version: OVERALL_RANK_POLICY_VERSION,
        phase: 'active',
        updatedAt: 1000,
        configJson: JSON.stringify({
          preparation: {
            unrankedRoleId: 'unranked',
            roleIdsByMinimum: Object.fromEntries(PUBLIC_RATING_BANDS.map(b => [b.minimum, `role-${b.minimum}`])),
          },
        }),
      })
      const ids = Array.from({ length: 301 }, (_, i) => `player-${String(i).padStart(12, '0')}`)
      await db.insert(players).values(ids.map(id => ({ id, displayName: id, createdAt: 0 })))
      const now = 1_800_000_000_000
      const live = ids.slice(0, -1).flatMap(playerId =>
        ['duel', 'duo', 'ffa', 'squad', 'global'].map(mode => ({
          playerId,
          mode,
          publicRating: 1612.3456789,
          publicDecay: { version: 'rp-decay-v1', active: true, checkedAt: now, bankUntil: now + 86_400_000 },
          effectiveGames: 35.5,
        })),
      )
      await db.insert(playerRatings).values(live)
      const division = await prepareAtomicDivisionUpdates(db, {
        seasonId: 's9',
        now,
        ratings: ids.map(playerId => ({ playerId, mode: 'duel', publicRating: 1500, effectiveGames: 30 })),
      })
      const missing = eq(playerRatings.playerId, ids.at(-1)!)
      await db.insert(playerRatings).values({ playerId: ids.at(-1)!, mode: 'ffa', publicRating: 1300 })
      await expect(runAtomicSeasonBatch(db, division.guards)).rejects.toThrow('malformed JSON')
      await db.delete(playerRatings).where(missing)
      const otherMode = and(eq(playerRatings.playerId, ids.at(-2)!), eq(playerRatings.mode, 'squad'))
      await db.update(playerRatings).set({ effectiveGames: 36.5 }).where(otherMode)
      await expect(runAtomicSeasonBatch(db, division.guards)).rejects.toThrow('malformed JSON')
      await db.update(playerRatings).set({ effectiveGames: 35.5 }).where(otherMode)
      await runAtomicSeasonBatch(db, [...division.guards, ...division.updates])
      expect(await db.select().from(divisionRankStates)).toHaveLength(ids.length)
    } finally {
      sqlite.close()
    }
  }, 30_000)

  test('a high Squad rating with no recent strong wins holds the overall role until strong wins are recorded', async () => {
    const { db, sqlite } = await setup()
    try {
      await db.insert(divisionRankPolicies).values({
        guildId: 'guild',
        seasonId: 's9',
        version: OVERALL_RANK_POLICY_VERSION,
        phase: 'active',
        updatedAt: 1000,
        configJson: JSON.stringify({
          preparation: {
            unrankedRoleId: 'unranked',
            roleIdsByMinimum: Object.fromEntries(PUBLIC_RATING_BANDS.map(b => [b.minimum, `role-${b.minimum}`])),
          },
        }),
      })
      await db.insert(playerRatings).values({ playerId: 'p', mode: 'squad', publicRating: 1600, effectiveGames: 100 })
      const squadState = {
        seasonId: 's9',
        playerId: 'p',
        mode: 'squad',
        mu: 25,
        sigma: 5,
        publicRating: 1600,
        evidence: {},
        seasonGames: 12,
        seasonWins: 6,
        updatedAt: 1000,
      }
      await db.insert(seasonRatingStates).values(squadState)
      const overall = async () => {
        const [state] = await db.select().from(divisionRankStates).where(eq(divisionRankStates.playerId, 'p'))
        return JSON.parse(state!.resultJson!).band.minimum as number
      }
      const update = async () => {
        const division = await prepareAtomicDivisionUpdates(db, {
          seasonId: 's9',
          now: 2000,
          ratings: [{ playerId: 'p', mode: 'squad', publicRating: 1600, effectiveGames: 100 }],
        })
        await runAtomicSeasonBatch(db, [...division.guards, ...division.updates])
      }
      await update()
      const natural = resolveOverallRank({ modes: [{ mode: 'squad', rating: 1600, effectiveGames: 100, proof: null }] })
      const held = resolveOverallRank({
        modes: [
          {
            mode: 'squad',
            rating: 1600,
            effectiveGames: 100,
            proof: { seasonGames: 12, tier1: 0, tier2: 0, tier3: 0 },
          },
        ],
      })
      expect(held.band!.minimum).toBeLessThan(natural.band!.minimum)
      expect(await overall()).toBe(held.band!.minimum)
      await db.insert(seasonRankProofs).values({
        seasonId: 's9',
        playerId: 'p',
        mode: 'squad',
        recentTier1Wins: 1,
        recentTier2Wins: 1,
        recentTier3Wins: 1,
      })
      await update()
      expect(await overall()).toBe(natural.band!.minimum)
    } finally {
      sqlite.close()
    }
  })

  test('the report service finishes a committed rating batch after a lifecycle interruption without replaying it', async () => {
    const { db, sqlite, addMatch } = await setup()
    try {
      const match = await addMatch('pending-lifecycle', 1100)
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReport(db, { ...match, acceptedAt: 1300, now: 1300, opponentTierByPlayerId: new Map() }))
          .queries,
      )
      const events = await db.select().from(playerRatingEvents)
      const result = await reportMatch(
        db,
        createTestKv(),
        { matchId: match.match.id, reporterId: 'p', placements: 'q' },
        { allowDirectTerminalWriteForTests: true },
      )
      expect(result).toMatchObject({ idempotent: true, match: { status: 'completed', completedAt: 1300 } })
      expect(await db.select().from(playerRatingEvents)).toEqual(events)
      expect((await db.select().from(matchParticipants).where(eq(matchParticipants.playerId, 'p')))[0]!.placement).toBe(
        1,
      )
      const fresh = await addMatch('normal-report', 1500)
      const next = await reportMatch(
        db,
        createTestKv(),
        { matchId: fresh.match.id, reporterId: 'p', placements: 'p' },
        { allowDirectTerminalWriteForTests: true },
      )
      expect('error' in next).toBe(false)
      expect(await db.select().from(seasonMatchReports)).toHaveLength(2)
    } finally {
      sqlite.close()
    }
  })
})

describe('reporting around the end of a season', () => {
  let clock: ReturnType<typeof spyOn>
  beforeEach(() => {
    clock = spyOn(Date, 'now').mockReturnValue(3000)
  })
  afterEach(() => {
    clock.mockRestore()
  })

  async function endSeason(db: Database, endsAt: number) {
    await db
      .update(seasons)
      .set({ active: false, endsAt, reportingDeadline: endsAt + SEASON_REPORTING_WINDOW_MS })
      .where(eq(seasons.id, 's9'))
  }

  test('a normal game without a season reports while an RP season exists', async () => {
    const { db, sqlite } = await setup()
    try {
      await endSeason(db, 2000)
      await db.insert(matches).values({
        id: 'normal-off-season',
        seasonId: null,
        gameMode: '1v1',
        createdAt: 2500,
        status: 'active',
        draftData: JSON.stringify({
          completedAt: 2501,
          gameSettings: createDefaultGameSettingsAgreement({ playType: 'normal' }),
        }),
      })
      await db
        .insert(matchParticipants)
        .values(['p', 'q'].map((playerId, team) => ({ matchId: 'normal-off-season', playerId, team })))
      const result = await reportMatch(
        db,
        createTestKv(),
        { matchId: 'normal-off-season', reporterId: 'p', placements: 'p' },
        { allowDirectTerminalWriteForTests: true },
      )
      expect(result).not.toHaveProperty('error')
      expect(result).toMatchObject({ match: { status: 'completed', seasonId: null } })
      expect(await db.select().from(seasonMatchReports)).toHaveLength(0)
      expect(await db.select().from(playerRatingEvents)).toHaveLength(0)
      expect(await db.select().from(playerRatings)).toHaveLength(0)
    } finally {
      sqlite.close()
    }
  })

  test('a ranked game from an ended season inside the reporting window only changes that season', async () => {
    const { db, sqlite, addMatch } = await setup()
    try {
      const input = await addMatch('late-ranked', 1100)
      await endSeason(db, 2000)
      const result = await reportMatch(
        db,
        createTestKv(),
        { matchId: input.match.id, reporterId: 'p', placements: 'p' },
        { allowDirectTerminalWriteForTests: true },
      )
      expect(result).not.toHaveProperty('error')
      expect(result).toMatchObject({ match: { status: 'completed', seasonId: 's9' } })
      expect(await db.select().from(playerRatings)).toHaveLength(0)
      expect(await db.select().from(divisionRankStates)).toHaveLength(0)
      const states = await db.select().from(seasonRatingStates).where(eq(seasonRatingStates.seasonId, 's9'))
      expect(states.map(row => row.playerId).sort()).toEqual(['p', 'p', 'q', 'q'])
      const events = await db.select().from(playerRatingEvents).where(eq(playerRatingEvents.matchId, 'late-ranked'))
      expect(events.length).toBeGreaterThan(0)
      expect(events.every(event => event.seasonId === 's9')).toBe(true)
    } finally {
      sqlite.close()
    }
  })

  test('a ranked game from an ended season cannot be reported after the reporting window', async () => {
    const { db, sqlite, addMatch } = await setup()
    try {
      const input = await addMatch('too-late-ranked', 1100)
      await endSeason(db, 2000)
      clock.mockReturnValue(2000 + SEASON_REPORTING_WINDOW_MS + 1)
      const result = await reportMatch(
        db,
        createTestKv(),
        { matchId: input.match.id, reporterId: 'p', placements: 'p' },
        { allowDirectTerminalWriteForTests: true },
      )
      expect(result).toEqual({ error: expect.stringContaining('older season') })
      expect(await db.select().from(playerRatingEvents)).toHaveLength(0)
      expect(await db.select().from(seasonMatchReports)).toHaveLength(0)
    } finally {
      sqlite.close()
    }
  })
})
