import { expect, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import {
  createDb,
  matches,
  playerRatingEvents,
  playerRatings,
  players,
  seasonPeakDivisionRanks,
  seasonPeakModeRanks,
  seasonPeakRanks,
  seasonRatingConfigurations,
  seasonRatingStates,
  seasonStandingSnapshots,
  seasons,
} from '@civup/db'
import { BOARD_SEASON_GAMES_SINCE } from '../../src/services/leaderboard/rank.ts'
import { endRankedSeason, finalizeRankedSeason } from '../../src/services/season/lifecycle.ts'
import { SEASON_REPORTING_WINDOW_MS } from '../../src/services/season/policy.ts'
import { loadSeasonStandings, refreshHistoricalStandings } from '../../src/services/season/standings.ts'
import { useCombinedRating } from '../helpers/combined-season.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { usePlacementRating } from '../helpers/placement-rating.ts'
import { createRankedSeasonFixture } from '../helpers/ranked-season.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

test('historical standings are saved once, shared between players, and recovered from D1 on KV loss without reranking', async () => {
  const { sqlite } = await createTestDatabase()
  const queries: string[] = []
  const d1 = createSqliteD1Database({
    prepare(query: string) {
      queries.push(query)
      return sqlite.prepare(query)
    },
    exec: sqlite.exec.bind(sqlite),
  })
  const db = createDb(d1)
  const kv = createTestKv()
  try {
    await db.insert(seasons).values({ id: 's8', seasonNumber: 8, name: 'Season 8', startsAt: 0 })
    await db.insert(players).values(['a', 'b', 'new'].map(id => ({ id, displayName: id, createdAt: 0 })))
    await db.insert(seasonRatingStates).values(
      ['b', 'a', 'new'].map(id => ({
        seasonId: 's8',
        playerId: id,
        mode: 'duel',
        mu: id === 'new' ? 50 : 30,
        sigma: 3,
        evidence: { gamesPlayed: id === 'new' ? 1 : 10 },
        updatedAt: 1,
      })),
    )
    await db.insert(seasonPeakRanks).values({ seasonId: 's8', playerId: 'b', tier: 'tier2', achievedAt: 1 })
    await db
      .insert(seasonPeakModeRanks)
      .values({ seasonId: 's8', playerId: 'b', mode: 'duel', tier: 'tier3', rating: 1200, achievedAt: 1 })
    queries.length = 0
    await expect(loadSeasonStandings(db, kv, 's8')).rejects.toThrow('not ready')
    expect(queries.join('\n')).not.toContain('season_rating_states')
    expect(queries.join('\n')).not.toContain('insert')
    await refreshHistoricalStandings(db)
    const first = await loadSeasonStandings(db, kv, 's8')
    expect(first?.modes.find(row => row.playerId === 'a')?.position).toBe(1)
    expect(first?.modes.find(row => row.playerId === 'b')).toMatchObject({
      position: 2,
      peakTier: 'tier3',
      peakRating: 1200,
    })
    expect(first?.modes.find(row => row.playerId === 'new')?.position).toBeNull()
    expect(first?.peaks).toEqual([{ playerId: 'b', tier: 'tier2', divisionMinimum: null }])
    expect(await db.select().from(seasonStandingSnapshots)).toHaveLength(1)

    queries.length = 0
    expect(await loadSeasonStandings(db, kv, 's8')).toEqual(first)
    expect(queries).toHaveLength(1)
    expect(queries[0]).toContain('from "seasons"')
    const emptyKv = createTestKv()
    queries.length = 0
    expect(await loadSeasonStandings(db, emptyKv, 's8')).toEqual(first)
    expect(queries).toHaveLength(2)
    expect(queries.join('\n')).not.toContain('season_rating_states')
    expect(queries.join('\n')).not.toContain('insert')

    // A late report changes historical positions without involving live ratings.
    await db.update(seasonRatingStates).set({ mu: 35 }).where(eq(seasonRatingStates.playerId, 'b'))
    await refreshHistoricalStandings(db)
    expect((await loadSeasonStandings(db, kv, 's8'))?.modes.find(row => row.playerId === 'b')?.position).toBe(1)
    await db.delete(seasonRatingStates).where(eq(seasonRatingStates.playerId, 'b'))
    await refreshHistoricalStandings(db)
    expect((await loadSeasonStandings(db, kv, 's8'))?.modes.some(row => row.playerId === 'b')).toBe(false)
    await db.update(seasonPeakRanks).set({ tier: 'tier1' })
    await refreshHistoricalStandings(db)
    expect((await loadSeasonStandings(db, kv, 's8'))?.peaks).toEqual([
      { playerId: 'b', tier: 'tier1', divisionMinimum: null },
    ])

    await db.update(seasons).set({ finalizedAt: 3 }).where(eq(seasons.id, 's8'))
    await refreshHistoricalStandings(db)
    await loadSeasonStandings(db, kv, 's8')
    expect((await db.select().from(seasonStandingSnapshots))[0]?.finalizedAt).toBe(3)
    await db.insert(seasons).values({ id: 's9', seasonNumber: 9, name: 'Season 9', startsAt: 4, active: true })
    const revision = (await db.select().from(seasons).where(eq(seasons.id, 's8')))[0]!.standingsRevision
    await db.insert(playerRatings).values({ playerId: 'a', mode: 'duel', mu: 70 })
    await db
      .insert(seasonRatingStates)
      .values({ seasonId: 's9', playerId: 'a', mode: 'duel', mu: 70, sigma: 3, evidence: {}, updatedAt: 5 })
    expect((await db.select().from(seasons).where(eq(seasons.id, 's8')))[0]!.standingsRevision).toBe(revision)
    expect((await db.select().from(seasons).where(eq(seasons.id, 's9')))[0]!.standingsRevision).toBe(0)
  } finally {
    sqlite.close()
  }
})

test('standings publication failure preserves the saved snapshot and source races cannot poison an earlier revision key', async () => {
  const { db, sqlite } = await createTestDatabase()
  const kv = createTestKv()
  try {
    await db.insert(seasons).values({ id: 's8', seasonNumber: 8, name: 'Season 8', startsAt: 0 })
    await db.insert(players).values({ id: 'p', displayName: 'Player', createdAt: 0 })
    await db.insert(seasonRatingStates).values({
      seasonId: 's8',
      playerId: 'p',
      mode: 'duel',
      mu: 30,
      sigma: 3,
      evidence: { gamesPlayed: 10 },
      updatedAt: 1,
    })
    const get = kv.get.bind(kv)
    let raced = false
    kv.get = (async (...args: Parameters<typeof get>) => {
      if (!raced) {
        raced = true
        await db.update(seasonRatingStates).set({ mu: 35 })
        await refreshHistoricalStandings(db)
      }
      return get(...args)
    }) as typeof kv.get
    await loadSeasonStandings(db, kv, 's8')
    const saved = (await db.select().from(seasonStandingSnapshots))[0]!
    const keys = await kv.list({ prefix: 'leaderboard:season-snapshot:' })
    expect(keys.keys.map(key => key.name)).toEqual([`leaderboard:season-snapshot:v2:s8:${saved.revision}`])
    const failedKv = createTestKv()
    failedKv.put = async () => {
      throw new Error('KV unavailable')
    }
    await expect(loadSeasonStandings(db, failedKv, 's8')).rejects.toThrow('KV unavailable')
    expect((await db.select().from(seasonStandingSnapshots))[0]).toEqual(saved)
    expect(await loadSeasonStandings(db, createTestKv(), 's8')).toEqual(JSON.parse(saved.payload))
  } finally {
    sqlite.close()
  }
})

test('historical RP snapshots never substitute hidden ratings or reuse unpublished standings', async () => {
  const { db, sqlite } = await createTestDatabase()
  const kv = createTestKv()
  try {
    await db.insert(seasons).values({
      id: 's9',
      seasonNumber: 9,
      name: 'Season 9',
      startsAt: 0,
      ratingSystem: 'rp',
      publicReadsEnabled: false,
    })
    await db.insert(players).values({ id: 'p', displayName: 'Player', createdAt: 0 })
    await db.insert(seasonRatingStates).values({
      seasonId: 's9',
      playerId: 'p',
      mode: 'duel',
      mu: 50,
      sigma: 3,
      evidence: { gamesPlayed: 10 },
      updatedAt: 1,
    })
    expect(await loadSeasonStandings(db, kv, 's9')).toBeNull()
    await db.update(seasons).set({ publicReadsEnabled: true })
    await expect(loadSeasonStandings(db, kv, 's9')).rejects.toThrow('not ready')
    expect(await db.select().from(seasonStandingSnapshots)).toHaveLength(0)
    await db.update(seasonRatingStates).set({ publicRating: 1000 })
    await refreshHistoricalStandings(db)
    expect((await loadSeasonStandings(db, kv, 's9'))?.modes[0]).toMatchObject({ rating: 1000, position: 1 })
    await db.update(seasonRatingStates).set({ evidence: { gamesPlayed: 5, effectiveGames: 3.5 } })
    await refreshHistoricalStandings(db)
    expect((await loadSeasonStandings(db, kv, 's9'))?.modes[0]).toMatchObject({ rating: 1000, position: null })
    await db.insert(seasonPeakRanks).values({ seasonId: 's9', playerId: 'p', tier: 'tier2', achievedAt: 1 })
    await db.insert(seasonPeakDivisionRanks).values({ seasonId: 's9', playerId: 'p', minimum: 1400, achievedAt: 1 })
    await refreshHistoricalStandings(db)
    expect((await loadSeasonStandings(db, kv, 's9'))?.peaks).toEqual([
      { playerId: 'p', tier: 'tier2', divisionMinimum: 1400 },
    ])
    await db.update(seasons).set({ publicReadsEnabled: false })
    expect(await loadSeasonStandings(db, kv, 's9')).toBeNull()
  } finally {
    sqlite.close()
  }
})

test('Placement finalization caps each event by the games earned then and omits unqualified positions', async () => {
  const { sqlite } = await createTestDatabase()
  const db = createDb(createSqliteD1Database(sqlite))
  try {
    await db.insert(seasons).values({
      id: 's2',
      seasonNumber: 2,
      name: 'Season 2',
      startsAt: 0,
      endsAt: 5000,
      reportingDeadline: 6000,
      ratingSystem: 'rp',
      isolatedRatingsEnabled: true,
      publicReadsEnabled: true,
    })
    await usePlacementRating(db, 's2', ['duel'])
    const ids = ['p0', 'p1']
    await db.insert(players).values(ids.map(id => ({ id, displayName: id, createdAt: 0 })))
    await db.insert(seasonRatingStates).values(
      ids.map(playerId => ({
        seasonId: 's2',
        playerId,
        mode: 'duel',
        mu: 0,
        sigma: 1,
        publicRating: 700,
        seasonGames: 6,
        evidence: { gamesPlayed: 46, effectiveGames: playerId === 'p0' ? 46 : 43 },
        updatedAt: 5000,
      })),
    )
    sqlite.exec(`INSERT INTO public_rating_seeds (season_id,player_id,mode,rating,hidden_mu,hidden_sigma,source_mu,source_sigma,source_hidden_score,effective_at,formula_version,calibration_version,seed_version,evidence)
      SELECT 's2',id,'duel',1500,0,1,0,1,0,0,'test','test-placement','test','{"effectiveGames":40}' FROM players`)
    for (let i = 0; i < 6; i++) {
      const matchId = `m${i}`
      await db
        .insert(matches)
        .values({ id: matchId, gameMode: '1v1', status: 'completed', createdAt: i, seasonId: 's2' })
      await db.insert(playerRatingEvents).values(
        ids.map(playerId => ({
          matchId,
          playerId,
          seasonId: 's2',
          mode: 'duel',
          gameMode: '1v1',
          matchCreatedAt: i,
          publicSequence: i + 1,
          ratingBeforeMu: 0,
          ratingBeforeSigma: 1,
          ratingAfterMu: 0,
          ratingAfterSigma: 1,
          publicRatingAfter: i === 5 ? 700 : 1600,
          effectiveGamesDelta: playerId === 'p0' ? 1 : 0.5,
        })),
      )
    }
    await finalizeRankedSeason(db, { now: BOARD_SEASON_GAMES_SINCE + 1 })
    const standings = await loadSeasonStandings(db, undefined, 's2')
    const duel = standings!.modes.filter(row => row.mode === 'duel')
    expect(duel.find(row => row.playerId === 'p0')).toMatchObject({ position: 1, peakTier: 'tier4', peakRating: 1600 })
    expect(duel.find(row => row.playerId === 'p1')).toMatchObject({ position: null, peakTier: null })
  } finally {
    sqlite.close()
  }
})

test('the saved standings of a ranked season include results reported after it ended', async () => {
  const f = await createRankedSeasonFixture()
  try {
    await f.reportGame('m0', 'p0', 'p1', 2000, 2500)
    await endRankedSeason(f.db, { now: 5000 })
    // The game started before the end and was reported inside the window.
    await f.reportGame('late', 'p2', 'p3', 4500, 6000)
    await finalizeRankedSeason(f.db, { now: 5000 + SEASON_REPORTING_WINDOW_MS })
    const standings = await loadSeasonStandings(f.db, f.kv, 's2')
    const rows = standings!.modes.filter(row => row.mode === 'duel')
    const winner = rows.find(row => row.playerId === 'p2')!
    const loser = rows.find(row => row.playerId === 'p3')!
    expect(winner.position).not.toBeNull()
    expect(winner.rating).toBeGreaterThan(loser.rating)
    const stored = await f.db
      .select()
      .from(seasonRatingStates)
      .where(
        and(
          eq(seasonRatingStates.seasonId, 's2'),
          eq(seasonRatingStates.playerId, 'p2'),
          eq(seasonRatingStates.mode, 'duel'),
        ),
      )
    expect(winner.rating).toBe(stored[0]!.publicRating!)
    expect(stored[0]!.seasonGames).toBe(1)
  } finally {
    f.close()
  }
})

test('past Duel, Duo and Squad ladders need 18 effective games once each mode has its own RP under the combined rank', async () => {
  const { db, sqlite } = await createTestDatabase()
  const kv = createTestKv()
  try {
    for (const [id, seasonNumber] of [
      ['s9', 9],
      ['s10', 10],
    ] as const)
      await db.insert(seasons).values({
        id,
        seasonNumber,
        name: `Season ${seasonNumber}`,
        startsAt: seasonNumber,
        active: false,
        ratingSystem: 'rp',
        publicReadsEnabled: true,
      })
    await db.insert(players).values(['few', 'many'].map(id => ({ id, displayName: id, createdAt: 0 })))
    const states = (seasonId: string) =>
      (['duel', 'duo', 'squad', 'ffa'] as const).flatMap(mode =>
        (['few', 'many'] as const).map(playerId => ({
          seasonId,
          playerId,
          mode,
          mu: 25,
          sigma: 3,
          publicRating: playerId === 'few' ? 1200 : 1000,
          evidence: { gamesPlayed: 10, effectiveGames: playerId === 'few' ? 10 : 18 },
          updatedAt: 1,
        })),
      )
    await db.insert(seasonRatingStates).values([...states('s9'), ...states('s10')])
    // The two seasons use different Duo rating policies.
    await useCombinedRating(db, 's9')
    await db.insert(seasonRatingConfigurations).values({
      seasonId: 's10',
      mode: 'global',
      formulaVersion: 'test',
      calibrationVersion: 'test-combined',
      ratingPolicy: 'shared-v1',
    })
    await db.insert(seasonRatingConfigurations).values({
      seasonId: 's10',
      mode: 'duo',
      formulaVersion: 'test',
      calibrationVersion: 'test-combined',
      ratingPolicy: 'hybrid-v1',
    })
    while (await refreshHistoricalStandings(db)) {}
    const positions = async (seasonId: string) =>
      Object.fromEntries(
        (await loadSeasonStandings(db, kv, seasonId))!.modes
          .toSorted((a, b) => a.mode.localeCompare(b.mode) || a.playerId.localeCompare(b.playerId))
          .map(row => [`${row.mode}:${row.playerId}`, row.position]),
      )
    expect(await positions('s9')).toEqual({
      'duel:few': null,
      'duel:many': 1,
      'duo:few': null,
      'duo:many': 1,
      'ffa:few': 1,
      'ffa:many': 2,
      'squad:few': null,
      'squad:many': 1,
    })
    expect(await positions('s10')).toMatchObject({ 'duo:few': 1, 'duo:many': 2, 'duel:few': null })
  } finally {
    sqlite.close()
  }
})

test.each([
  ['Placement', true],
  ['shared-rating', false],
] as const)(
  'closed %s seasons give positions only to players with 5 rated games in the mode that season',
  async (_, placement) => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await db.insert(seasons).values({
        id: 's7',
        seasonNumber: 7,
        name: 'Season 7',
        startsAt: 0,
        endsAt: 10,
        ratingSystem: 'rp',
        publicReadsEnabled: true,
        isolatedRatingsEnabled: true,
      })
      if (placement) await usePlacementRating(db, 's7', ['duel'])
      const rows = [
        // Carried 40 games from earlier seasons, but played only 4 this season.
        { playerId: 'carried', seasonGames: 4, rating: 1600 },
        { playerId: 'edge', seasonGames: 5, rating: 1400 },
      ]
      await db.insert(players).values(rows.map(row => ({ id: row.playerId, displayName: row.playerId, createdAt: 0 })))
      await db.insert(seasonRatingStates).values(
        rows.map(row => ({
          seasonId: 's7',
          playerId: row.playerId,
          mode: 'duel',
          mu: 0,
          sigma: 1,
          publicRating: row.rating,
          seasonGames: row.seasonGames,
          evidence: { gamesPlayed: 40, effectiveGames: 40 },
          updatedAt: 1,
        })),
      )
      const positions = async () => {
        await refreshHistoricalStandings(db)
        const standings = await loadSeasonStandings(db, undefined, 's7')
        return standings?.modes.map(row => [row.playerId, row.position]).sort()
      }
      expect(await positions()).toEqual([
        ['carried', null],
        ['edge', 1],
      ])
      // A season finalized before the rule keeps the positions it closed with when its standings are saved again.
      await db
        .update(seasons)
        .set({ finalizedAt: BOARD_SEASON_GAMES_SINCE - 1, standingsRevision: 5 })
        .where(eq(seasons.id, 's7'))
      expect(await positions()).toEqual([
        ['carried', 1],
        ['edge', 2],
      ])
    } finally {
      sqlite.close()
    }
  },
)
