import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { matches, seasons } from '@civup/db'
import { createDraftMatch } from '../../src/services/match/index.ts'
import { getRankedSeason, isRankedSeason } from '../../src/services/season/index.ts'
import { createTestDatabase } from '../helpers/test-env.ts'

const NOW = 1_700_000_000_000
const DAY_MS = 86_400_000
const PLAYER_ID = '100010000000000001'

describe('ranked season availability', () => {
  const season = {
    id: 'ranked-test',
    seasonNumber: 2,
    name: 'Season 2',
    startsAt: NOW - DAY_MS,
    ratingSystem: 'rp' as const,
    active: true,
    isolatedRatingsEnabled: true,
    publicReadsEnabled: true,
  }

  test('there is no ranked season before any season exists', async () => {
    const { db, sqlite } = await createTestDatabase()
    expect(await getRankedSeason(db, NOW)).toBeNull()
    expect(isRankedSeason(null)).toBeFalse()
    sqlite.close()
  })

  test('a running season with public reads is the ranked season', async () => {
    const { db, sqlite } = await createTestDatabase()
    await db.insert(seasons).values(season)
    expect((await getRankedSeason(db, NOW))?.id).toBe('ranked-test')
    sqlite.close()
  })

  test('a season that is still being opened, has not started or has no isolated ratings is not ranked', async () => {
    const { db, sqlite } = await createTestDatabase()
    await db.insert(seasons).values({ ...season, publicReadsEnabled: false })
    expect(await getRankedSeason(db, NOW)).toBeNull()
    await db.update(seasons).set({ publicReadsEnabled: true, startsAt: NOW + DAY_MS })
    expect(await getRankedSeason(db, NOW)).toBeNull()
    await db.update(seasons).set({ startsAt: NOW - DAY_MS, isolatedRatingsEnabled: false })
    expect(await getRankedSeason(db, NOW)).toBeNull()
    await db.update(seasons).set({ isolatedRatingsEnabled: true, ratingSystem: 'legacy' })
    expect(await getRankedSeason(db, NOW)).toBeNull()
    sqlite.close()
  })

  test('an ended season is not ranked, even while its results can still be reported', async () => {
    const { db, sqlite } = await createTestDatabase()
    await db.insert(seasons).values({
      ...season,
      active: false,
      endsAt: NOW - 1000,
      reportingDeadline: NOW + DAY_MS,
    })
    expect(await getRankedSeason(db, NOW)).toBeNull()
    sqlite.close()
  })

  test('a season whose end time has passed is not ranked, even if it is still marked as running', () => {
    expect(isRankedSeason({ ...season, endsAt: NOW + 1000 }, NOW)).toBeTrue()
    expect(isRankedSeason({ ...season, endsAt: NOW }, NOW)).toBeFalse()
  })
})

async function insertActiveSeason(db: Awaited<ReturnType<typeof createTestDatabase>>['db'], startsAt: number) {
  const season = { id: 'season-1', seasonNumber: 1, name: 'Season 1', startsAt, active: true }
  await db.insert(seasons).values(season)
  return season
}

describe('season services', () => {
  test('createDraftMatch tags new matches with the active season', async () => {
    const { db, sqlite } = await createTestDatabase()
    const season = await insertActiveSeason(db, NOW)

    await createDraftMatch(db, {
      matchId: 'match-1',
      mode: 'ffa',
      seats: [{ playerId: PLAYER_ID, displayName: 'Player One' }],
    })

    const [match] = await db.select().from(matches).where(eq(matches.id, 'match-1')).limit(1)
    expect(match?.seasonId).toBe(season.id)

    sqlite.close()
  })
})
