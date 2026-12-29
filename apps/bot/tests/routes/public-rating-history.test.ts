import type { Env } from '../../src/env.ts'
import type { PublicRatingHistory } from '@civup/session/public-statistics'
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import {
  matches,
  matchParticipants,
  playerRatingEvents,
  players,
  publicRatingCalibrations,
  publicRatingSeeds,
  seasonRatingConfigurations,
  seasons,
} from '@civup/db'
import { registerPublicStatisticsRoutes } from '../../src/routes/public-statistics.ts'
import { useCombinedRating } from '../helpers/combined-season.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

async function setup() {
  const { db, sqlite } = await createTestDatabase()
  const env = { DB: createSqliteD1Database(sqlite), KV: createTestKv() } as Env['Bindings']
  const app = new Hono<Env>()
  registerPublicStatisticsRoutes(app)
  await db.insert(players).values([
    { id: '101', displayName: 'Player One', createdAt: 0 },
    { id: '202', displayName: 'Player Two', createdAt: 0 },
  ])
  await db.insert(seasons).values({
    id: 'rp-season',
    seasonNumber: 1,
    name: 'Season One',
    startsAt: 0,
    active: true,
    ratingSystem: 'rp',
    publicReadsEnabled: true,
  })
  await db.insert(publicRatingCalibrations).values({
    version: 'test-calibration',
    scope: 'duel',
    sourceDigest: 'synthetic',
    createdAt: 0,
    calibration: { version: 'test-calibration', scope: 'duel', sourceDigest: 'synthetic', population: 1, anchors: [] },
  })
  await db.insert(publicRatingSeeds).values({
    seasonId: 'rp-season',
    playerId: '101',
    mode: 'duel',
    rating: 1000,
    hiddenMu: 25,
    hiddenSigma: 6,
    sourceMu: 25,
    sourceSigma: 6,
    sourceHiddenScore: 19,
    effectiveAt: 0,
    formulaVersion: 'test-formula',
    calibrationVersion: 'test-calibration',
    seedVersion: 'test-seed',
    evidence: {},
  })
  const request = (path: string) =>
    app.request(`https://stats.example/api/public/statistics/players/101/rating-history${path}`, {}, env)
  return { db, sqlite, request }
}

/** Duel games alternating win and loss, each worth 10 RP. */
async function seedDuels(db: Awaited<ReturnType<typeof setup>>['db'], count: number) {
  let rating = 1000
  for (let index = 0; index < count; index++) {
    const id = `duel-${String(index).padStart(2, '0')}`
    const won = index % 2 === 0
    const after = rating + (won ? 10 : -10)
    await db.insert(matches).values({
      id,
      gameMode: '1v1',
      status: 'completed',
      seasonId: 'rp-season',
      createdAt: 1000 + index,
      completedAt: 2000 + index,
    })
    await db.insert(matchParticipants).values([
      { matchId: id, playerId: '101', civId: 'rome-trajan', placement: won ? 1 : 2 },
      { matchId: id, playerId: '202', civId: 'egypt-cleopatra', placement: won ? 2 : 1 },
    ])
    await db.insert(playerRatingEvents).values({
      matchId: id,
      playerId: '101',
      mode: 'duel',
      gameMode: '1v1',
      ratingBeforeMu: 25,
      ratingBeforeSigma: 6,
      ratingAfterMu: 25,
      ratingAfterSigma: 6,
      matchCreatedAt: 1000 + index,
      matchCompletedAt: 2000 + index,
      seasonId: 'rp-season',
      publicSequence: index + 1,
      publicRatingBefore: rating,
      publicRatingAfter: after,
      publicFormulaVersion: 'test-formula',
      publicCalibrationVersion: 'test-calibration',
    })
    rating = after
  }
}

test('rating history returns the latest games in order with the leader and result of each', async () => {
  const { db, sqlite, request } = await setup()
  try {
    await seedDuels(db, 25)
    const response = await request('?mode=duel&games=20')
    expect(response.status).toBe(200)
    const history = (await response.json()) as PublicRatingHistory
    expect(history.ready).toBe(true)
    expect(history.system).toBe('rp')
    expect(history.totalGames).toBe(25)
    expect(history.points.map(point => point.matchId)).toEqual(
      Array.from({ length: 20 }, (_, index) => `duel-${String(index + 5).padStart(2, '0')}`),
    )
    // Game 5 is a loss from 1010 to 1000.
    expect(history.start).toBe(1010)
    expect(history.points[0]).toEqual({
      matchId: 'duel-05',
      at: 2005,
      rating: 1000,
      change: -10,
      decay: 0,
      leaderId: 'rome-trajan',
      result: 'loss',
      placement: 2,
    })
    expect(history.points[1]!.result).toBe('win')
    expect(history.current).toBe(history.points.at(-1)!.rating)
    expect(history.bands.map(band => band.divisionMinimum)[0]).toBe(0)

    const all = (await (await request('?mode=duel&games=all')).json()) as PublicRatingHistory
    expect(all.points).toHaveLength(25)
    expect(all.start).toBe(1000)
  } finally {
    sqlite.close()
  }
})

test('rating history needs one season and hides RP until the season is public', async () => {
  const { db, sqlite, request } = await setup()
  try {
    await seedDuels(db, 3)
    expect((await request('?mode=duel&season=all')).status).toBe(400)
    expect((await request('?mode=duel&games=30')).status).toBe(400)
    expect((await request('?games=20')).status).toBe(400)

    await db.update(seasons).set({ publicReadsEnabled: false }).where(eq(seasons.id, 'rp-season'))
    const hidden = (await (await request('?mode=duel')).json()) as PublicRatingHistory
    expect(hidden).toMatchObject({ ready: false, start: null, current: null, totalGames: 0, points: [] })

    await db.update(seasons).set({ publicReadsEnabled: true }).where(eq(seasons.id, 'rp-season'))
    // A broken chain is reported as not ready rather than drawn with a gap.
    await db
      .update(playerRatingEvents)
      .set({ publicRatingBefore: 1500 })
      .where(eq(playerRatingEvents.matchId, 'duel-02'))
    const broken = (await (await request('?mode=duel')).json()) as PublicRatingHistory
    expect(broken).toMatchObject({ ready: false, points: [] })
  } finally {
    sqlite.close()
  }
})

test('combined seasons show RP from other modes between games, not as inactivity', async () => {
  const { db, sqlite, request } = await setup()
  try {
    await seedDuels(db, 3)
    // Games in other modes moved duel RP from 1000 to 1015 before duel-02.
    await db
      .update(playerRatingEvents)
      .set({ publicRatingBefore: 1015, publicRatingAfter: 1025 })
      .where(eq(playerRatingEvents.matchId, 'duel-02'))
    expect((await (await request('?mode=duel')).json()) as PublicRatingHistory).toMatchObject({ ready: false })

    await useCombinedRating(db, 'rp-season', ['duel'])
    const history = (await (await request('?mode=duel')).json()) as PublicRatingHistory
    expect(history.ready).toBe(true)
    expect(
      history.points.map(({ rating, change, decay, otherModes }) => ({ rating, change, decay, otherModes })),
    ).toEqual([
      { rating: 1010, change: 10, decay: 0, otherModes: undefined },
      { rating: 1000, change: -10, decay: 0, otherModes: undefined },
      { rating: 1025, change: 10, decay: 0, otherModes: 15 },
    ])

    // Once Duel has its own RP again, only Duel games move it, so the same gap is a broken chain.
    await db
      .update(seasonRatingConfigurations)
      .set({ ratingPolicy: 'rp-v3' })
      .where(eq(seasonRatingConfigurations.mode, 'duel'))
    expect((await (await request('?mode=duel')).json()) as PublicRatingHistory).toMatchObject({ ready: false })
    await db
      .update(seasonRatingConfigurations)
      .set({ ratingPolicy: 'shared-v1' })
      .where(eq(seasonRatingConfigurations.mode, 'duel'))
    expect((await (await request('?mode=duel')).json()) as PublicRatingHistory).toMatchObject({ ready: false })
    await db
      .update(playerRatingEvents)
      .set({ publicRatingBefore: 1000, publicRatingAfter: 1010 })
      .where(eq(playerRatingEvents.matchId, 'duel-02'))
    expect((await (await request('?mode=duel')).json()) as PublicRatingHistory).toMatchObject({ ready: true })
  } finally {
    sqlite.close()
  }
})
