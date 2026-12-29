import { expect, test } from 'bun:test'
import { createDb, players, playerTrophies, tournamentCutPairings, tournaments } from '@civup/db'
import { backfillTournamentTrophies } from '../../scripts/backfill-tournament-trophies.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase } from '../helpers/test-env.ts'

test('estimates and backfills a historical podium once without overwriting existing awards', async () => {
  const { sqlite } = await createTestDatabase()
  const db = createDb(createSqliteD1Database(sqlite))
  const now = Date.UTC(2025, 6, 20)
  try {
    await db.insert(players).values(
      ['player-a', 'player-b', 'player-c', 'player-d'].map(id => ({
        id,
        displayName: id,
        createdAt: now,
      })),
    )
    await db.insert(tournaments).values(
      ['historical', 'already-awarded', 'missing-final', 'ongoing'].map(id => ({
        id,
        name: `Example Cup ${id}`,
        status: id === 'ongoing' ? 'top_cut' : 'completed',
        createdById: 'organizer',
        createdAt: now,
        updatedAt: now + 100,
      })),
    )
    await db.insert(tournamentCutPairings).values(
      ['historical', 'already-awarded', 'ongoing'].flatMap(tournamentId =>
        (
          [
            ['final', 1, 2, 'player-a', 'player-b'],
            ['semifinal', 1, 4, 'player-a', 'player-d'],
            ['semifinal', 2, 3, 'player-b', 'player-c'],
          ] as const
        ).map(([round, seedOne, seedTwo, playerOneId, playerTwoId]) => ({
          id: `${tournamentId}-${round}-${seedOne}`,
          tournamentId,
          round,
          seedOne,
          seedTwo,
          playerOneId,
          playerTwoId,
          winnerId: playerOneId,
          status: 'reported',
          createdAt: now,
          updatedAt: now + 50,
        })),
      ),
    )
    const existing = {
      id: 'existing-trophy',
      playerId: 'player-a',
      event: 'Example Cup already-awarded',
      placement: 1,
      source: 'tournament' as const,
      tournamentId: 'already-awarded',
      awardedAt: now,
      createdBy: 'tournament',
      createdAt: now,
    }
    await db.insert(playerTrophies).values(existing)
    expect(await backfillTournamentTrophies(db, 'estimate')).toEqual({
      eligibleTournaments: 1,
      skippedIncompleteBrackets: 1,
      missingTrophies: 4,
      addedTrophies: 0,
    })
    expect(await db.select().from(playerTrophies)).toMatchObject([existing])

    const applies = await Promise.all([
      backfillTournamentTrophies(db, 'apply'),
      backfillTournamentTrophies(db, 'apply'),
    ])
    expect(applies.map(result => result.addedTrophies).sort()).toEqual([0, 4])
    const readTrophies = () =>
      db.select().from(playerTrophies).orderBy(playerTrophies.placement, playerTrophies.playerId)
    const after = await readTrophies()
    expect(after.filter(trophy => trophy.tournamentId === 'historical')).toMatchObject(
      ['player-a', 'player-b', 'player-c', 'player-d'].map((playerId, index) => ({
        playerId,
        event: 'Example Cup historical',
        placement: Math.min(index + 1, 3),
        awardedAt: now + 50,
        source: 'tournament',
        createdBy: 'tournament',
      })),
    )
    expect(after.filter(trophy => trophy.tournamentId !== 'historical')).toMatchObject([existing])
    expect(await backfillTournamentTrophies(db, 'apply')).toMatchObject({ missingTrophies: 0, addedTrophies: 0 })
    expect(await readTrophies()).toEqual(after)
  } finally {
    sqlite.close()
  }
})
