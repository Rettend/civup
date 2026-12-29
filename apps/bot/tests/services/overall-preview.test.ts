import { expect, test } from 'bun:test'
import { playerRatings, players, seasons } from '@civup/db'
import { previewOverallDivisionRanks } from '../../src/services/ranked/overall-preview.ts'
import { setRankProof } from '../helpers/rank-proof.ts'
import { createTestDatabase } from '../helpers/test-env.ts'

test('overall preview uses the best qualifying mode and never changes ratings', async () => {
  const { db, sqlite } = await createTestDatabase()
  const now = Date.now()
  try {
    await db.insert(players).values({ id: 'p', displayName: 'Player', createdAt: 0 })
    await db.insert(seasons).values({
      id: 's9',
      seasonNumber: 9,
      name: 'Season 9',
      startsAt: 0,
      active: true,
      ratingSystem: 'rp',
      publicReadsEnabled: true,
    })
    await db.insert(playerRatings).values([
      { playerId: 'p', mode: 'global', publicRating: 1250, effectiveGames: 100 },
      { playerId: 'p', mode: 'duel', publicRating: 1102, effectiveGames: 100 },
      { playerId: 'p', mode: 'ffa', publicRating: 1600, effectiveGames: 3 },
    ])
    const before = await db.select().from(playerRatings)
    const [preview] = await previewOverallDivisionRanks(db, ['p'], now)
    expect(preview).toMatchObject({ currentGlobalRating: 1250, sourceMode: 'duel', nextCheckAt: null })
    expect(preview!.band?.minimum).toBe(1100)
    expect(await db.select().from(playerRatings)).toEqual(before)
  } finally {
    sqlite.close()
  }
})

test('overall preview holds a mode rank without recent wins against strong players', async () => {
  const { db, sqlite } = await createTestDatabase()
  try {
    await db.insert(players).values({ id: 'p', displayName: 'Player', createdAt: 0 })
    await db.insert(seasons).values({
      id: 's9',
      seasonNumber: 9,
      name: 'Season 9',
      startsAt: 0,
      active: true,
      ratingSystem: 'rp',
      publicReadsEnabled: true,
    })
    await db.insert(playerRatings).values([
      { playerId: 'p', mode: 'global', publicRating: 1589, effectiveGames: 100 },
      { playerId: 'p', mode: 'squad', publicRating: 1589, effectiveGames: 100 },
    ])
    const proof = { seasonId: 's9', playerId: 'p', mode: 'squad', seasonGames: 30 }
    await setRankProof(db, { ...proof, tier3: 2 })
    const [held] = await previewOverallDivisionRanks(db, ['p'], 1)
    expect(held).toMatchObject({ sourceMode: 'squad' })
    expect(held!.band?.minimum).toBe(1100)
    expect(held!.overallRating).toBeNull()

    await setRankProof(db, { ...proof, tier1: 1, tier2: 1, tier3: 2 })
    const [earned] = await previewOverallDivisionRanks(db, ['p'], 1)
    expect(earned!.band?.minimum).toBe(1500)
    expect(earned!.overallRating).toBe(1589)

    // Below ten games this season the check does not apply.
    await setRankProof(db, { ...proof, seasonGames: 9 })
    expect((await previewOverallDivisionRanks(db, ['p'], 1))[0]!.band?.minimum).toBe(1500)
  } finally {
    sqlite.close()
  }
})
