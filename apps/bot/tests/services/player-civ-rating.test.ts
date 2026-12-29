import { expect, test } from 'bun:test'
import { playerCivStats, playerRatings, players } from '@civup/db'
import { listTopPlayerCivRankings } from '../../src/services/leaderboard/player-civ-stats.ts'
import { createTestDatabase } from '../helpers/test-env.ts'

test('leader ranks weigh public RP, not the internal rating values', async () => {
  const { db, sqlite } = await createTestDatabase()
  try {
    for (const [id, mu, publicRating] of [
      ['low', 2, 700],
      ['high', -1, 1200],
    ] as const) {
      await db.insert(players).values({ id, displayName: id, createdAt: 0 })
      await db.insert(playerRatings).values({ playerId: id, mode: 'global', mu, sigma: 1, publicRating })
      await db
        .insert(playerCivStats)
        .values({
          seasonId: 's9',
          gameMode: '1v1',
          playerId: id,
          civId: 'rome-trajan',
          picks: 10,
          wins: 5,
          updatedAt: 0,
        })
    }
    const ranked = await listTopPlayerCivRankings(db, {}, 'rome-trajan', 5)
    expect(ranked.map(row => row.playerId)).toEqual(['high', 'low'])
  } finally {
    sqlite.close()
  }
})
