import { describe, expect, spyOn, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import {
  createDb,
  divisionRankPolicies,
  divisionRankStates,
  playerRatings,
  seasonPeakDivisionRanks,
  seasonPeakModeRanks,
  seasonPeakRanks,
  seasonRatingStates,
  seasons,
} from '@civup/db'
import { createDefaultGameSettingsAgreement } from '@civup/game'
import { DEFAULT_SIGMA, resolveModeRank } from '@civup/rating'
import { convertOpenRankedLobbiesToNormal } from '../../src/services/lobby/convert.ts'
import { loadRankProofs, rankProofKey } from '../../src/services/ranked/rank-proof.ts'
import { getRankedSeason } from '../../src/services/season/index.ts'
import { endRankedSeason, finalizeRankedSeason, runSeasonFinalization } from '../../src/services/season/lifecycle.ts'
import { SEASON_REPORTING_WINDOW_MS } from '../../src/services/season/policy.ts'
import {
  cancelScheduledSeasonStart,
  getScheduledSeasonStart,
  scheduleRankedSeasonStart,
  SeasonStartRefused,
  startRankedSeason,
} from '../../src/services/season/start.ts'
import { runSeasonLifecycleTick } from '../../src/services/season/tick.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createLobby, getLobbyById, getTestLobbyRuntime } from '../helpers/lobby-runtime.ts'
import { addDivisionPolicy, createRankedSeasonFixture } from '../helpers/ranked-season.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const ENDED_AT = 5000
const DEADLINE = ENDED_AT + SEASON_REPORTING_WINDOW_MS

describe('RP season lifecycle', () => {
  test('ending a season saves the final division peaks together with closing the season, and repeating it changes nothing', async () => {
    const f = await createRankedSeasonFixture()
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await f.reportGame('m0', 'p0', 'p1', 2000, 2500)
      await addDivisionPolicy(f)
      // A failure while closing the season must not leave the peaks behind.
      f.sqlite.exec(
        "CREATE TRIGGER fail_close BEFORE UPDATE OF active ON seasons WHEN NEW.active = 0 BEGIN SELECT RAISE(ABORT, 'blocked'); END",
      )
      await expect(endRankedSeason(f.db, { now: ENDED_AT })).rejects.toThrow()
      expect(await f.db.select().from(seasonPeakDivisionRanks)).toHaveLength(0)
      expect((await f.db.select().from(seasons).where(eq(seasons.id, 's2')))[0]!.active).toBe(true)
      f.sqlite.exec('DROP TRIGGER fail_close; DELETE FROM rating_mutation_leases')

      const ended = await endRankedSeason(f.db, { now: ENDED_AT })
      expect(ended).toMatchObject({
        id: 's2',
        active: false,
        endsAt: ENDED_AT,
        reportingDeadline: DEADLINE,
        justEnded: true,
      })
      // Only players who played this season keep a peak; p5 has a saved division but no games.
      const peaks = await f.db.select().from(seasonPeakDivisionRanks)
      expect(peaks.map(row => [row.playerId, row.minimum]).sort()).toEqual([
        ['p0', 1200],
        ['p1', 900],
      ])
      expect((await f.db.select().from(seasonPeakRanks)).map(row => [row.playerId, row.tier]).sort()).toEqual([
        ['p0', 'tier2'],
        ['p1', 'tier3'],
      ])

      const again = await endRankedSeason(f.db, { now: ENDED_AT + 10 })
      expect(again).toMatchObject({ id: 's2', endsAt: ENDED_AT, justEnded: false })
      expect(await f.db.select().from(seasonPeakDivisionRanks)).toHaveLength(2)
    } finally {
      errors.mockRestore()
      f.close()
    }
  })

  test('ending refuses without a running season and while accepted match changes are pending', async () => {
    const f = await createRankedSeasonFixture()
    try {
      f.sqlite.exec(
        "INSERT INTO rating_mutation_leases(id, match_id, generation, created_at) VALUES ('w', 'match-change:m', 2, 0)",
      )
      await expect(endRankedSeason(f.db, { now: ENDED_AT })).rejects.toThrow('still being saved')
      f.sqlite.exec('DELETE FROM rating_mutation_leases')
      await endRankedSeason(f.db, { now: ENDED_AT })
      f.sqlite.exec("UPDATE seasons SET finalized_at = 1 WHERE id = 's2'")
      await expect(endRankedSeason(f.db, { now: ENDED_AT })).rejects.toThrow('no active season')
    } finally {
      f.close()
    }
  })

  test('the next season is refused while the previous one still takes results or is not final, and then starts', async () => {
    const f = await createRankedSeasonFixture()
    try {
      await expect(startRankedSeason(f.db, f.kv, { now: 2000 })).rejects.toThrow(
        'A season is already running. End it first.',
      )
      await f.reportGame('m0', 'p0', 'p1', 2000, 2500)
      await endRankedSeason(f.db, { now: ENDED_AT })
      await expect(startRankedSeason(f.db, f.kv, { now: ENDED_AT + 1 })).rejects.toThrow('still accepting results')
      await expect(startRankedSeason(f.db, f.kv, { now: DEADLINE + 1 })).rejects.toThrow('still being wrapped up')
      await expect(startRankedSeason(f.db, f.kv, { now: DEADLINE + 1, seasonNumber: 2 })).rejects.toBeInstanceOf(
        SeasonStartRefused,
      )
      expect(await f.kv.get('season-lifecycle:opening')).toBeNull()
      expect(f.sqlite.query('SELECT state, generation FROM rating_maintenance').get()).toEqual({
        state: 'open',
        generation: 2,
      })
    } finally {
      f.close()
    }
  })

  test('finalization waits for the deadline and runs only once, and the saved standings include late reports', async () => {
    const f = await createRankedSeasonFixture()
    try {
      await f.reportGame('m0', 'p0', 'p1', 2000, 2500)
      await f.db.insert(divisionRankPolicies).values({
        guildId: 'g',
        seasonId: 's2',
        version: 'best-mode-one-division-v2',
        phase: 'prepared',
        configJson: '{}',
        updatedAt: 0,
      })
      await endRankedSeason(f.db, { now: ENDED_AT })
      // A game that started before the end and is reported inside the window.
      await f.reportGame('late', 'p2', 'p3', 4500, 6000)
      expect(await finalizeRankedSeason(f.db, { now: DEADLINE - 1 })).toEqual({ status: 'none' })
      expect((await f.db.select().from(seasons).where(eq(seasons.id, 's2')))[0]!.finalizedAt).toBeNull()

      const result = await finalizeRankedSeason(f.db, { now: DEADLINE })
      expect(result).toMatchObject({ status: 'finalized', seasonId: 's2' })
      expect(await finalizeRankedSeason(f.db, { now: DEADLINE + 1 })).toEqual({ status: 'none' })
      expect((await f.db.select().from(seasons).where(eq(seasons.id, 's2')))[0]!.finalizedAt).toBe(DEADLINE)

      const saved = f.sqlite.query("SELECT payload FROM season_standing_snapshots WHERE season_id = 's2'").get() as {
        payload: string
      }
      const standings = JSON.parse(saved.payload) as {
        modes: Array<{ playerId: string; mode: string; rating: number }>
      }
      const lateWinner = (
        await f.db.select().from(seasonRatingStates).where(eq(seasonRatingStates.seasonId, 's2'))
      ).find(row => row.playerId === 'p2' && row.mode === 'duel')!
      expect(lateWinner.seasonGames).toBe(1)
      expect(standings.modes.find(row => row.playerId === 'p2' && row.mode === 'duel')!.rating).toBe(
        lateWinner.publicRating!,
      )
      // Mode peaks are saved for every player, with a rank only for those with enough games.
      const modePeaks = await f.db.select().from(seasonPeakModeRanks).where(eq(seasonPeakModeRanks.seasonId, 's2'))
      expect(modePeaks.length).toBeGreaterThanOrEqual(8 * 5)
      expect(modePeaks.find(row => row.playerId === 'p2' && row.mode === 'duel')!.rating).toBeGreaterThanOrEqual(
        Math.round(lateWinner.publicRating!),
      )
    } finally {
      f.close()
    }
  })

  test('finalization waits while a result held during the season is still pending', async () => {
    const f = await createRankedSeasonFixture()
    try {
      await f.reportGame('m0', 'p0', 'p1', 2000, 2500)
      f.sqlite.exec(`
        INSERT INTO matches (id, game_mode, status, season_id, created_at) VALUES ('held', '1v1', 'active', 's2', 3000);
        INSERT INTO held_match_reports (match_id, reporter_id, placements, created_at) VALUES ('held', 'p0', 'A', 4000);
      `)
      await endRankedSeason(f.db, { now: ENDED_AT })
      expect(await finalizeRankedSeason(f.db, { now: DEADLINE })).toEqual({ status: 'busy', seasonId: 's2' })
      expect((await f.db.select().from(seasons).where(eq(seasons.id, 's2')))[0]!.finalizedAt).toBeNull()
      f.sqlite.exec("DELETE FROM held_match_reports WHERE match_id = 'held'")
      expect(await finalizeRankedSeason(f.db, { now: DEADLINE })).toMatchObject({ status: 'finalized', seasonId: 's2' })
    } finally {
      f.close()
    }
  })

  test('mode peaks follow the ladder rank: a high reached before enough games stays limited by the games played then', async () => {
    const f = await createRankedSeasonFixture()
    try {
      await f.reportGame('m0', 'p0', 'p1', 2000, 2500)
      await f.reportGame('m1', 'p0', 'p1', 2600, 3000)
      f.sqlite.exec(`
        UPDATE player_rating_events SET public_rating_after = 1700, effective_games_delta = 1
          WHERE match_id = 'm0' AND player_id = 'p0' AND mode = 'duel';
        UPDATE player_rating_events SET public_rating_after = 1000, effective_games_delta = 20
          WHERE match_id = 'm1' AND player_id = 'p0' AND mode = 'duel';
        UPDATE season_rating_states SET public_rating = 1000,
          evidence = json_set(evidence, '$.gamesPlayed', 21, '$.effectiveGames', 21)
          WHERE season_id = 's2' AND player_id = 'p0' AND mode = 'duel';
      `)
      await endRankedSeason(f.db, { now: ENDED_AT })
      expect(await finalizeRankedSeason(f.db, { now: DEADLINE })).toMatchObject({ status: 'finalized' })
      const [peak] = await f.db
        .select()
        .from(seasonPeakModeRanks)
        .where(and(eq(seasonPeakModeRanks.playerId, 'p0'), eq(seasonPeakModeRanks.mode, 'duel')))
      const reached = resolveModeRank({ rating: 1700, effectiveGames: 1, proof: null }).band
      const final = resolveModeRank({ rating: 1000, effectiveGames: 21, proof: null }).band!
      expect(reached).toBeNull()
      expect(final.tier).not.toBe(resolveModeRank({ rating: 1700, effectiveGames: 21, proof: null }).band!.tier)
      expect(peak).toMatchObject({ tier: final.tier, rating: 1700 })
    } finally {
      f.close()
    }
  })

  test('history roles wait until the next season opens, so players keep their rank roles between seasons', async () => {
    const f = await createRankedSeasonFixture()
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('[]', { status: 200 }))
    try {
      await f.reportGame('m0', 'p0', 'p1', 2000, 2500)
      await addDivisionPolicy(f)
      await endRankedSeason(f.db, { now: ENDED_AT })
      const env = { kv: f.kv, token: 'token', guildId: 'g' }
      expect(await runSeasonFinalization(f.db, env, DEADLINE)).toMatchObject({ status: 'finalized', seasonId: 's2' })
      expect(await runSeasonFinalization(f.db, env, DEADLINE + 1)).toEqual({ status: 'none' })
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(await f.kv.get('lifecycle:history-roles:s2')).toBeNull()
    } finally {
      fetchSpy.mockRestore()
      f.close()
    }
  })

  test('end, late report, finalize, then the next season starts from the final ratings with the reset applied', async () => {
    const f = await createRankedSeasonFixture()
    try {
      await f.reportGame('m0', 'p0', 'p1', 2000, 2500)
      await addDivisionPolicy(f)
      expect(await getRankedSeason(f.db, 2000)).toMatchObject({ id: 's2' })
      await endRankedSeason(f.db, { now: ENDED_AT })
      // Ranked games are off between seasons.
      expect(await getRankedSeason(f.db, ENDED_AT + 1)).toBeNull()
      await f.reportGame('late', 'p2', 'p3', 4500, 6000)
      await finalizeRankedSeason(f.db, { now: DEADLINE })
      const finalStates = await f.db.select().from(seasonRatingStates).where(eq(seasonRatingStates.seasonId, 's2'))
      const finalWinner = finalStates.find(row => row.playerId === 'p2' && row.mode === 'duel')!

      const started = await startRankedSeason(f.db, f.kv, { now: DEADLINE + 5 })
      expect(started.season).toMatchObject({
        id: 's3',
        seasonNumber: 3,
        active: true,
        ratingSystem: 'rp',
        publicReadsEnabled: true,
        resetFactor: 0.5,
      })
      expect(started.notes).toEqual([])
      expect(await getRankedSeason(f.db, DEADLINE + 6)).toMatchObject({ id: 's3' })
      expect(f.sqlite.query('SELECT state, generation FROM rating_maintenance').get()).toEqual({
        state: 'open',
        generation: 4,
      })
      expect(await f.kv.get('season-lifecycle:opening')).toBeNull()

      // The late result carried into the new season, with sigma pulled halfway back to the default.
      const live = (await f.db.select().from(playerRatings)).find(row => row.playerId === 'p2' && row.mode === 'duel')!
      expect(live.mu).toBe(finalWinner.mu)
      expect(live.sigma).toBeCloseTo(finalWinner.sigma + (DEFAULT_SIGMA - finalWinner.sigma) * 0.5, 10)
      expect(live.gamesPlayed).toBe(finalWinner.evidence.gamesPlayed!)
      const opening = (await f.db.select().from(seasonRatingStates).where(eq(seasonRatingStates.seasonId, 's3'))).find(
        row => row.playerId === 'p2' && row.mode === 'duel',
      )!
      expect(opening).toMatchObject({ seasonGames: 0, mu: live.mu, sigma: live.sigma, publicRating: live.publicRating })
      expect(opening.evidence).toEqual(finalWinner.evidence)
      expect(f.sqlite.query("SELECT count(*) AS n FROM public_rating_seeds WHERE season_id = 's3'").get()).toEqual({
        n: 48,
      })
      expect(
        f.sqlite.query("SELECT count(*) AS n FROM season_rating_configurations WHERE season_id = 's3'").get(),
      ).toEqual({ n: 6 })
      // New seasons open on the rp-v3 rules with no RP offset.
      expect(
        f.sqlite
          .query(
            "SELECT DISTINCT rating_policy, public_rating_offset FROM season_rating_configurations WHERE season_id = 's3'",
          )
          .all(),
      ).toEqual([{ rating_policy: 'rp-v3', public_rating_offset: 0 }])
      // Recent wins count from this season's games only, so no mode rank is held on the first day.
      const proof = (await loadRankProofs(f.db, 's3', ['p2'])).get(rankProofKey('p2', 'duel'))
      expect(proof).toEqual({ seasonGames: 0, tier1: 0, tier2: 0, tier3: 0 })
      expect(
        resolveModeRank({ rating: live.publicRating!, effectiveGames: live.effectiveGames, proof: proof! }).heldBy,
      ).toBeNull()

      // The division policy follows the new season and everyone is measured again.
      const [policy] = await f.db.select().from(divisionRankPolicies)
      expect(policy!.seasonId).toBe('s3')
      const states = await f.db.select().from(divisionRankStates)
      expect(states.every(row => row.resultJson === null && row.sourceRevision === -1 && row.projectionPending)).toBe(
        true,
      )
      expect(states.find(row => row.playerId === 'p0')!.appliedRoleId).toBe('role-a')
      expect(states.length).toBe(8)

      // Reports in the new season pass the live-rating checks, so ranked games work again.
      await f.reportGame('m-new', 'p4', 'p5', DEADLINE + 10, DEADLINE + 20, 's3')
      const next = (await f.db.select().from(seasonRatingStates).where(eq(seasonRatingStates.seasonId, 's3'))).find(
        row => row.playerId === 'p4' && row.mode === 'duel',
      )!
      expect(next.seasonGames).toBe(1)
      // The old season stays as it was.
      expect(await f.db.select().from(seasonRatingStates).where(eq(seasonRatingStates.seasonId, 's2'))).toEqual(
        finalStates,
      )

      // Starting again is refused while a season runs, and nothing is duplicated.
      await expect(startRankedSeason(f.db, f.kv, { now: DEADLINE + 30 })).rejects.toThrow('already running')
    } finally {
      f.close()
    }
  })

  test('a player whose only games were reported late still gets a rating in the next season', async () => {
    const f = await createRankedSeasonFixture({ players: 9 })
    try {
      await f.reportGame('m0', 'p0', 'p1', 2000, 2500)
      await endRankedSeason(f.db, { now: ENDED_AT })
      f.sqlite.exec("INSERT INTO players(id, display_name, created_at) VALUES ('fresh', 'Fresh', 0)")
      await f.reportGame('late', 'fresh', 'p1', 4500, 6000)
      expect(await f.db.select().from(playerRatings).where(eq(playerRatings.playerId, 'fresh'))).toHaveLength(0)
      await finalizeRankedSeason(f.db, { now: DEADLINE })
      await startRankedSeason(f.db, f.kv, { now: DEADLINE + 1 })
      expect((await f.db.select().from(playerRatings).where(eq(playerRatings.playerId, 'fresh'))).length).toBe(2)
      await f.reportGame('m-new', 'fresh', 'p4', DEADLINE + 10, DEADLINE + 20, 's3')
    } finally {
      f.close()
    }
  })

  test('opening resumes after a crash: a saved record, the new season missing, and ratings paused', async () => {
    const f = await createRankedSeasonFixture()
    try {
      await endRankedSeason(f.db, { now: ENDED_AT })
      await finalizeRankedSeason(f.db, { now: DEADLINE })
      f.sqlite.exec("UPDATE rating_maintenance SET state = 'paused', generation = 3")
      await f.kv.put(
        'season-lifecycle:opening',
        JSON.stringify({
          seasonId: 's3',
          seasonNumber: 3,
          startsAt: DEADLINE + 1,
          resetFactor: 0.5,
          pausedGeneration: 3,
        }),
      )
      const started = await startRankedSeason(f.db, f.kv)
      expect(started.season.id).toBe('s3')
      expect(f.sqlite.query('SELECT state, generation FROM rating_maintenance').get()).toEqual({
        state: 'open',
        generation: 4,
      })
      // Running it again is harmless.
      await f.kv.put(
        'season-lifecycle:opening',
        JSON.stringify({
          seasonId: 's3',
          seasonNumber: 3,
          startsAt: DEADLINE + 1,
          resetFactor: 0.5,
          pausedGeneration: 3,
        }),
      )
      expect((await startRankedSeason(f.db, f.kv)).season.id).toBe('s3')
      expect(await f.db.select().from(seasons).where(eq(seasons.id, 's3'))).toHaveLength(1)
      expect(await f.kv.get('season-lifecycle:opening')).toBeNull()
    } finally {
      f.close()
    }
  })

  test('a scheduled start runs from the hourly check once its time comes, and can be cancelled', async () => {
    const f = await createRankedSeasonFixture()
    const env = { kv: f.kv }
    try {
      await endRankedSeason(f.db, { now: ENDED_AT })
      const startsAt = DEADLINE + 3_600_000
      await expect(scheduleRankedSeasonStart(f.db, f.kv, { now: ENDED_AT, startsAt: DEADLINE - 1 })).rejects.toThrow(
        'still accepting results',
      )
      const scheduled = await scheduleRankedSeasonStart(f.db, f.kv, { now: ENDED_AT, startsAt, createdBy: 'admin' })
      expect(scheduled).toMatchObject({ seasonNumber: 3, startsAt, resetFactor: 0.5 })
      // The reporting window closes first; the start waits for the season to be final.
      expect(await runSeasonLifecycleTick(f.db, env, DEADLINE + 10)).toMatchObject({
        finalization: 'finalized',
        started: false,
      })
      expect(await runSeasonLifecycleTick(f.db, env, startsAt - 1)).toMatchObject({
        finalization: 'none',
        started: false,
      })
      expect((await f.db.select().from(seasons)).map(row => row.id).sort()).toEqual(['s1', 's2'])
      expect(await runSeasonLifecycleTick(f.db, env, startsAt)).toMatchObject({ started: true })
      expect((await f.db.select().from(seasons).where(eq(seasons.id, 's3')))[0]).toMatchObject({
        active: true,
        startsAt,
      })
      expect(await getScheduledSeasonStart(f.kv)).toBeNull()
      // Nothing runs a second time.
      expect(await runSeasonLifecycleTick(f.db, env, startsAt + 1)).toMatchObject({
        finalization: 'none',
        started: false,
      })

      await cancelScheduledSeasonStart(f.kv)
      expect(await getScheduledSeasonStart(f.kv)).toBeNull()
    } finally {
      f.close()
    }
  })

  test('the first season starts from the existing ratings when no ranked season came before', async () => {
    const { sqlite } = await createTestDatabase()
    const db = createDb(createSqliteD1Database(sqlite))
    try {
      for (let index = 0; index < 6; index++) {
        sqlite
          .prepare('INSERT INTO players(id, display_name, created_at) VALUES (?, ?, 0)')
          .run(`p${index}`, `P${index}`)
        for (const mode of ['global', 'duel', 'duo', 'squad', 'ffa', 'red-death'])
          sqlite
            .prepare(
              'INSERT INTO player_ratings(player_id, mode, mu, sigma, games_played, wins, effective_games) VALUES (?, ?, ?, 4, 40, 20, 40)',
            )
            .run(`p${index}`, mode, 12 + index * 3)
      }
      const kv = createTestKv()
      const started = await startRankedSeason(db, kv, { now: 5000 })
      expect(started.season).toMatchObject({ id: 's1', seasonNumber: 1, ratingSystem: 'rp', active: true })
      expect(
        sqlite
          .query("SELECT count(*) AS n FROM public_rating_seeds WHERE season_id = 's1' AND source_season_id IS NULL")
          .get(),
      ).toEqual({ n: 36 })
      expect(sqlite.query('SELECT count(*) AS n FROM player_ratings WHERE public_rating IS NOT NULL').get()).toEqual({
        n: 36,
      })
      expect(started.notes).toEqual(['Rank roles are not set up on this server, so no player roles were changed.'])
    } finally {
      sqlite.close()
    }
  })

  test('waiting ranked lobbies become normal games and keep their rank limits', async () => {
    const kv = createTestKv()
    const runtime = await getTestLobbyRuntime(kv)
    // Created while the season was running.
    const lobby = await createLobby(kv, {
      mode: '1v1',
      hostId: 'host',
      channelId: null,
      db: runtime.db,
      gameSettings: createDefaultGameSettingsAgreement({ playType: 'ranked' }),
    })
    expect(lobby.draftConfig.gameSettings?.playType).toBe('ranked')
    const result = await convertOpenRankedLobbiesToNormal(kv, undefined, {
      db: runtime.db,
      sessionNamespace: runtime.sessionNamespace,
    })
    expect(result).toEqual({ converted: 1, failed: 0 })
    const converted = await getLobbyById(kv, lobby.id)
    expect(converted?.draftConfig.gameSettings).toMatchObject({ playType: 'normal', revision: 2 })
    expect(converted?.hostId).toBe('host')
    expect(
      await convertOpenRankedLobbiesToNormal(kv, undefined, {
        db: runtime.db,
        sessionNamespace: runtime.sessionNamespace,
      }),
    ).toEqual({ converted: 0, failed: 0 })
  })
})
