import { describe, expect, test } from 'bun:test'
import { matches, matchParticipants, players } from '@civup/db'
import { findPersistedBlockingDraftMatchIdsForPlayers } from '../../src/services/match/live.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase } from '../helpers/test-env.ts'

describe('live match lookup', () => {
  test('treats only drafting or incomplete active matches as blocking', async () => {
    const { db, sqlite } = await createTestDatabase()

    try {
      await db.insert(players).values([
        { id: 'p1', displayName: 'Player One', avatarUrl: null, createdAt: 1 },
        { id: 'p2', displayName: 'Player Two', avatarUrl: null, createdAt: 1 },
        { id: 'p3', displayName: 'Player Three', avatarUrl: null, createdAt: 1 },
      ])
      await db.insert(matches).values([
        {
          id: 'draft-1',
          gameMode: '1v1',
          status: 'drafting',
          createdAt: 10,
          completedAt: null,
          seasonId: null,
          draftData: null,
        },
        {
          id: 'active-complete',
          gameMode: '1v1',
          status: 'active',
          createdAt: 20,
          completedAt: null,
          seasonId: null,
          draftData: JSON.stringify({ completedAt: 20 }),
        },
        {
          id: 'active-anomalous',
          gameMode: '1v1',
          status: 'active',
          createdAt: 30,
          completedAt: null,
          seasonId: null,
          draftData: null,
        },
      ])
      await db.insert(matchParticipants).values([
        {
          matchId: 'draft-1',
          playerId: 'p1',
          team: 0,
          civId: null,
          placement: null,
          ratingBeforeMu: null,
          ratingBeforeSigma: null,
          ratingAfterMu: null,
          ratingAfterSigma: null,
        },
        {
          matchId: 'active-complete',
          playerId: 'p2',
          team: 0,
          civId: null,
          placement: null,
          ratingBeforeMu: null,
          ratingBeforeSigma: null,
          ratingAfterMu: null,
          ratingAfterSigma: null,
        },
        {
          matchId: 'active-anomalous',
          playerId: 'p3',
          team: 0,
          civId: null,
          placement: null,
          ratingBeforeMu: null,
          ratingBeforeSigma: null,
          ratingAfterMu: null,
          ratingAfterSigma: null,
        },
      ])

      const blockingMatchIds = await findPersistedBlockingDraftMatchIdsForPlayers(createSqliteD1Database(sqlite), [
        'p1',
        'p2',
        'p3',
      ])

      expect(blockingMatchIds).toEqual(
        new Map([
          ['p1', 'draft-1'],
          ['p3', 'active-anomalous'],
        ]),
      )
    } finally {
      sqlite.close()
    }
  })
})
