import { describe, expect, test } from 'bun:test'
import { matches, playerRatingEvents, players, seasonRankProofs, seasonRatingStates, seasons } from '@civup/db'
import {
  loadRankProofs,
  loadRecentRankGames,
  rankGameFacts,
  rankProofKey,
} from '../../src/services/ranked/rank-proof.ts'
import { createTestDatabase } from '../helpers/test-env.ts'

describe('rankGameFacts', () => {
  test('counts teammates for team games and treats every other player as an opponent in a free-for-all', () => {
    const team = rankGameFacts(
      [
        { playerId: 'a', team: 0 },
        { playerId: 'b', team: 0 },
        { playerId: 'c', team: 1 },
        { playerId: 'd', team: 1 },
      ],
      new Map([
        ['a', 1000],
        ['b', 1900],
        ['c', 1600],
        ['d', 1100],
      ]),
    )
    expect(team.get('a')).toEqual({ teamSize: 2, opponentRating: 1600 })
    expect(team.get('c')).toEqual({ teamSize: 2, opponentRating: 1900 })

    const ffa = rankGameFacts(
      [
        { playerId: 'a', team: null },
        { playerId: 'b', team: null },
        { playerId: 'c', team: null },
      ],
      new Map([
        ['a', 1000],
        ['b', 1300],
        ['c', 1250],
      ]),
    )
    expect(ffa.get('a')).toEqual({ teamSize: 1, opponentRating: 1300 })
    expect(ffa.get('b')).toEqual({ teamSize: 1, opponentRating: 1250 })
  })

  test('has no opponent rating when no opponent has one', () => {
    const facts = rankGameFacts(
      [
        { playerId: 'a', team: null },
        { playerId: 'b', team: null },
      ],
      new Map([['a', 1000]]),
    )
    expect(facts.get('a')).toEqual({ teamSize: 1, opponentRating: null })
    expect(facts.get('b')).toEqual({ teamSize: 1, opponentRating: 1000 })
  })
})

describe('loadRecentRankGames', () => {
  test('returns the latest games oldest first, only before the given sequence, and skips other modes', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await db.insert(players).values({ id: 'a', displayName: 'a', createdAt: 0 })
      await db.insert(seasons).values({ id: 's1', seasonNumber: 1, name: 'Season 1', startsAt: 0 })
      for (let sequence = 1; sequence <= 35; sequence++) {
        await db.insert(matches).values({ id: `m${sequence}`, gameMode: '1v1', createdAt: sequence })
        for (const mode of ['duel', 'ffa'])
          await db.insert(playerRatingEvents).values({
            matchId: `m${sequence}`,
            playerId: 'a',
            mode,
            gameMode: '1v1',
            ratingBeforeMu: 25,
            ratingBeforeSigma: 8,
            ratingAfterMu: 25,
            ratingAfterSigma: 8,
            winsDelta: sequence % 2,
            matchCreatedAt: sequence,
            seasonId: 's1',
            publicSequence: sequence,
            teamSize: mode === 'duel' ? 1 : 2,
            opponentRating: 1000 + sequence,
          })
      }
      const games = await loadRecentRankGames(db, {
        seasonId: 's1',
        mode: 'duel',
        playerIds: ['a'],
        limit: 30,
        beforeSequence: 35,
      })
      const list = games.get(rankProofKey('a', 'duel'))!
      expect(list).toHaveLength(30)
      // Games 1 to 34 are earlier than 35, and the latest 30 of those are 5 to 34.
      expect(list.map(game => game.sequence)).toEqual(Array.from({ length: 30 }, (_, index) => index + 5))
      expect(list.every(game => game.teamSize === 1)).toBe(true)
    } finally {
      sqlite.close()
    }
  })

  test('applies a separate limit to each player', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await db.insert(players).values(['a', 'b'].map(id => ({ id, displayName: id, createdAt: 0 })))
      await db.insert(seasons).values({ id: 's1', seasonNumber: 1, name: 'Season 1', startsAt: 0 })
      for (let sequence = 1; sequence <= 6; sequence++) {
        await db.insert(matches).values({ id: `m${sequence}`, gameMode: '1v1', createdAt: sequence })
        for (const playerId of ['a', 'b'])
          await db.insert(playerRatingEvents).values({
            matchId: `m${sequence}`,
            playerId,
            mode: 'duel',
            gameMode: '1v1',
            ratingBeforeMu: 25,
            ratingBeforeSigma: 8,
            ratingAfterMu: 25,
            ratingAfterSigma: 8,
            matchCreatedAt: sequence,
            seasonId: 's1',
            publicSequence: sequence,
          })
      }
      const games = await loadRecentRankGames(db, {
        seasonId: 's1',
        mode: 'duel',
        playerIds: ['a', 'b'],
        limit: 30,
        beforeSequence: new Map([
          ['a', 3],
          ['b', 5],
        ]),
      })
      expect(games.get(rankProofKey('a', 'duel'))!.map(game => game.sequence)).toEqual([1, 2])
      expect(games.get(rankProofKey('b', 'duel'))!.map(game => game.sequence)).toEqual([1, 2, 3, 4])
    } finally {
      sqlite.close()
    }
  })
})

describe('loadRankProofs', () => {
  test('gives zeros to a mode state without a proof row and skips the global scope', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await db.insert(players).values({ id: 'a', displayName: 'a', createdAt: 0 })
      await db.insert(seasons).values({ id: 's1', seasonNumber: 1, name: 'Season 1', startsAt: 0 })
      for (const mode of ['global', 'duel', 'ffa'])
        await db.insert(seasonRatingStates).values({
          seasonId: 's1',
          playerId: 'a',
          mode,
          mu: 25,
          sigma: 5,
          evidence: {},
          seasonGames: 12,
          updatedAt: 0,
        })
      await db.insert(seasonRankProofs).values({
        seasonId: 's1',
        playerId: 'a',
        mode: 'duel',
        recentTier1Wins: 0.5,
        recentTier2Wins: 1,
        recentTier3Wins: 2,
      })
      const proofs = await loadRankProofs(db, 's1', ['a'])
      expect(proofs.get(rankProofKey('a', 'duel'))).toEqual({ seasonGames: 12, tier1: 0.5, tier2: 1, tier3: 2 })
      expect(proofs.get(rankProofKey('a', 'ffa'))).toEqual({ seasonGames: 12, tier1: 0, tier2: 0, tier3: 0 })
      expect(proofs.has(rankProofKey('a', 'global'))).toBe(false)
      expect(proofs.has(rankProofKey('a', 'squad'))).toBe(false)
    } finally {
      sqlite.close()
    }
  })
})
