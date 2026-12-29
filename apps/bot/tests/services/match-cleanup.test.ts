import { afterEach, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import {
  matchBans,
  matches,
  matchParticipants,
  playerRatingEvents,
  players,
  seasonMatchReports,
  seasons,
} from '@civup/db'
import { getChannelForMatch } from '../../src/services/activity/index.ts'
import { pruneAbandonedMatches } from '../../src/services/match/cleanup.ts'
import {
  createLobby,
  getExistingTestLobbyRuntime,
  getLobbyById,
  getTestLobbyRuntime,
  setLobbyMemberPlayerIds,
  setLobbyStatus,
  startTestSessionDraft,
} from '../helpers/lobby-runtime.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('match cleanup reconciliation', () => {
  test('default retention keeps cancelled and unreported matches and prunes abandoned drafts', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    const now = Date.now()
    const day = 24 * 60 * 60 * 1000

    try {
      await db.insert(matches).values([
        { id: 'recent-cancel', gameMode: '1v1', status: 'cancelled', createdAt: now - 179 * day },
        { id: 'expired-cancel', gameMode: '1v1', status: 'cancelled', createdAt: now - 181 * day },
        { id: 'abandoned-draft', gameMode: '1v1', status: 'drafting', createdAt: now - day },
        { id: 'abandoned-game', gameMode: '1v1', status: 'active', createdAt: now - 200 * day },
      ])

      const result = await pruneAbandonedMatches(db, kv, {
        sessionNamespace: (await getTestLobbyRuntime(kv, db)).sessionNamespace,
      })

      expect(result.removedMatchIds.toSorted()).toEqual(['abandoned-draft', 'expired-cancel'])
      expect(result.scrubbedMatchIds).toEqual(['abandoned-game'])
      expect(
        (await db.select({ id: matches.id, status: matches.status }).from(matches)).toSorted((a, b) =>
          a.id.localeCompare(b.id),
        ),
      ).toEqual([
        { id: 'abandoned-game', status: 'cancelled' },
        { id: 'recent-cancel', status: 'cancelled' },
      ])
      expect(
        (
          await pruneAbandonedMatches(db, kv, {
            sessionNamespace: (await getTestLobbyRuntime(kv, db)).sessionNamespace,
          })
        ).removedMatchIds,
      ).toEqual([])
    } finally {
      sqlite.close()
    }
  })

  test('clears live lobbies whose backing match is already completed', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    const requests: Array<{ url: string; init?: RequestInit }> = []

    globalThis.fetch = (async (input, init) => {
      requests.push({ url: String(input), init })
      return new Response('{}', { headers: { 'Content-Type': 'application/json' } })
    }) as typeof fetch

    try {
      await db.insert(players).values([
        { id: 'host', displayName: 'Host', avatarUrl: null, createdAt: 1 },
        { id: 'player-2', displayName: 'Player 2', avatarUrl: null, createdAt: 1 },
      ])
      const lobby = await createLobby(kv, {
        mode: '1v1',
        hostId: 'host',
        channelId: 'channel-1',
        messageId: 'message-1',
        db,
      })
      const matchId = lobby.id
      await db.insert(matches).values({
        id: matchId,
        gameMode: '1v1',
        status: 'completed',
        createdAt: 1,
        completedAt: 2,
        seasonId: null,
        draftData: null,
      })
      await db.insert(matchParticipants).values([
        {
          matchId,
          playerId: 'host',
          team: 0,
          civId: null,
          placement: 1,
          ratingBeforeMu: null,
          ratingBeforeSigma: null,
          ratingAfterMu: null,
          ratingAfterSigma: null,
        },
        {
          matchId,
          playerId: 'player-2',
          team: 1,
          civId: null,
          placement: 2,
          ratingBeforeMu: null,
          ratingBeforeSigma: null,
          ratingAfterMu: null,
          ratingAfterSigma: null,
        },
      ])

      const withMembers = await setLobbyMemberPlayerIds(kv, lobby.id, ['host', 'player-2'], lobby)
      const draftingLobby = await startTestSessionDraft(kv, lobby.id, withMembers ?? lobby)
      const activeLobby = await setLobbyStatus(kv, lobby.id, 'active', draftingLobby!)

      const result = await pruneAbandonedMatches(db, kv, {
        sessionNamespace: getExistingTestLobbyRuntime(kv).sessionNamespace,
      })

      expect(result.removedMatchIds).toEqual([])
      expect(result.clearedLiveLobbyMatchIds).toEqual([matchId])
      expect((await getLobbyById(kv, activeLobby!.id))?.status).toBe('completed')
      expect(await kv.get('lobby:host:host')).toBeNull()
      expect(await getChannelForMatch(db, matchId)).toBeNull()
      const editRequest = requests.find(request => request.init?.method === 'PATCH')
      expect(editRequest).toBeDefined()
      expect(String(editRequest?.init?.body)).toContain('RESULT REPORTED')
    } finally {
      sqlite.close()
    }
  })

  test('skips abandoned matches that still have rating events', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()

    try {
      const matchId = 'rated-cancelled-match'
      await db.insert(players).values([
        { id: 'host', displayName: 'Host', avatarUrl: null, createdAt: 1 },
        { id: 'player-2', displayName: 'Player 2', avatarUrl: null, createdAt: 1 },
      ])
      await db.insert(matches).values({
        id: matchId,
        gameMode: '1v1',
        status: 'cancelled',
        createdAt: 1,
        completedAt: 2,
        seasonId: null,
        draftData: null,
      })
      await db.insert(matchParticipants).values([
        {
          matchId,
          playerId: 'host',
          team: 0,
          civId: null,
          placement: 1,
          ratingBeforeMu: 25,
          ratingBeforeSigma: 8.333,
          ratingAfterMu: 26,
          ratingAfterSigma: 8,
        },
        {
          matchId,
          playerId: 'player-2',
          team: 1,
          civId: null,
          placement: 2,
          ratingBeforeMu: 25,
          ratingBeforeSigma: 8.333,
          ratingAfterMu: 24,
          ratingAfterSigma: 8,
        },
      ])
      await db.insert(matchBans).values({ matchId, civId: 'rome', bannedBy: 'host', phase: 0 })
      await db.insert(playerRatingEvents).values({
        matchId,
        playerId: 'host',
        mode: 'duel',
        gameMode: '1v1',
        ratingBeforeMu: 25,
        ratingBeforeSigma: 8.333,
        ratingAfterMu: 26,
        ratingAfterSigma: 8,
        gamesDelta: 1,
        winsDelta: 1,
        importedGamesDelta: 0,
        effectiveGamesDelta: 1,
        winsVsTier1Delta: 0,
        winsVsTier2PlusDelta: 0,
        effectiveWinsVsTier1Delta: 0,
        effectiveWinsVsTier2PlusDelta: 0,
        matchCreatedAt: 1,
        matchCompletedAt: 2,
        updatedAt: 2,
      })

      const result = await pruneAbandonedMatches(db, kv, {
        staleCancelledMs: 0,
        allowDirectTerminalWriteForTests: true,
      })

      expect(result.removedMatchIds).toEqual([])
      expect(await db.select().from(matches).where(eq(matches.id, matchId))).toHaveLength(1)
      expect(await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, matchId))).toHaveLength(2)
      expect(await db.select().from(matchBans).where(eq(matchBans.matchId, matchId))).toHaveLength(1)
    } finally {
      sqlite.close()
    }
  })

  test.each(['drafting', 'active', 'cancelled'])(
    'preserves a %s match with a season report but no rating events',
    async status => {
      const { db, sqlite } = await createTestDatabase()
      const kv = createTestKv()

      try {
        const matchId = 'reported-match'
        await db
          .insert(seasons)
          .values({ id: 's9', seasonNumber: 9, name: 'Season 9', startsAt: 0, ratingSystem: 'rp' })
        await db.insert(players).values({ id: 'host', displayName: 'Host', createdAt: 0 })
        await db.insert(matches).values({
          id: matchId,
          seasonId: 's9',
          gameMode: '1v1',
          status,
          createdAt: 1,
          completedAt: 2,
        })
        await db.insert(matchParticipants).values({ matchId, playerId: 'host', placement: null })
        await db.insert(matchBans).values({ matchId, civId: 'rome', bannedBy: 'host', phase: 0 })
        await db.insert(seasonMatchReports).values({ matchId, seasonId: 's9', acceptedAt: 2, cancelledAt: 3 })
        const before = {
          matches: await db.select().from(matches),
          participants: await db.select().from(matchParticipants),
          bans: await db.select().from(matchBans),
          reports: await db.select().from(seasonMatchReports),
        }
        expect(await db.select().from(playerRatingEvents)).toEqual([])

        const result = await pruneAbandonedMatches(db, kv, {
          staleDraftingMs: 0,
          staleActiveMs: 0,
          staleCancelledMs: 0,
          allowDirectTerminalWriteForTests: true,
        })

        expect(result.removedMatchIds).toEqual([])
        expect(await db.select().from(matches)).toEqual(before.matches)
        expect(await db.select().from(matchParticipants)).toEqual(before.participants)
        expect(await db.select().from(matchBans)).toEqual(before.bans)
        expect(await db.select().from(seasonMatchReports)).toEqual(before.reports)
      } finally {
        sqlite.close()
      }
    },
  )

  test('batches rating-event checks and preserves season reports among many stale matches', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()

    try {
      const ratedMatchId = 'stale-match-085'
      const reportedMatchId = 'stale-match-160'
      const staleMatchRows = Array.from({ length: 161 }, (_, index) => ({
        id: `stale-match-${String(index).padStart(3, '0')}`,
        gameMode: '1v1',
        status: 'cancelled',
        createdAt: 1,
        completedAt: 2,
        seasonId: null,
        draftData: null,
      }))

      await db
        .insert(players)
        .values({ id: 'rated-player', displayName: 'Rated Player', avatarUrl: null, createdAt: 1 })
      await db.insert(matches).values(staleMatchRows)
      await db.insert(seasons).values({ id: 's9', seasonNumber: 9, name: 'Season 9', startsAt: 0 })
      await db.insert(seasonMatchReports).values({
        matchId: reportedMatchId,
        seasonId: 's9',
        acceptedAt: 2,
        cancelledAt: 3,
      })
      await db.insert(playerRatingEvents).values({
        matchId: ratedMatchId,
        playerId: 'rated-player',
        mode: 'duel',
        gameMode: '1v1',
        ratingBeforeMu: 25,
        ratingBeforeSigma: 8.333,
        ratingAfterMu: 26,
        ratingAfterSigma: 8,
        gamesDelta: 1,
        winsDelta: 1,
        importedGamesDelta: 0,
        effectiveGamesDelta: 1,
        winsVsTier1Delta: 0,
        winsVsTier2PlusDelta: 0,
        effectiveWinsVsTier1Delta: 0,
        effectiveWinsVsTier2PlusDelta: 0,
        matchCreatedAt: 1,
        matchCompletedAt: 2,
        updatedAt: 2,
      })

      const result = await pruneAbandonedMatches(db, kv, {
        staleCancelledMs: 0,
        allowDirectTerminalWriteForTests: true,
      })

      expect(result.removedMatchIds).toHaveLength(staleMatchRows.length - 2)
      expect(result.removedMatchIds).not.toContain(ratedMatchId)
      expect(result.removedMatchIds).not.toContain(reportedMatchId)
      const remaining = await db.select({ id: matches.id }).from(matches)
      expect(remaining).toEqual([{ id: ratedMatchId }, { id: reportedMatchId }])
    } finally {
      sqlite.close()
    }
  })

  test('serializes pruning stale unrated matches whose SessionDO record is missing', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()

    try {
      const matchId = 'orphan-stale-match'
      await db.insert(matches).values({
        id: matchId,
        gameMode: '1v1',
        status: 'cancelled',
        createdAt: 1,
        completedAt: 2,
        seasonId: null,
        draftData: null,
      })

      const result = await pruneAbandonedMatches(db, kv, {
        staleCancelledMs: 0,
        sessionNamespace: (await getTestLobbyRuntime(kv, db)).sessionNamespace,
      })

      expect(result.removedMatchIds).toEqual([matchId])
      expect(await db.select().from(matches).where(eq(matches.id, matchId))).toEqual([])
    } finally {
      sqlite.close()
    }
  })
})
