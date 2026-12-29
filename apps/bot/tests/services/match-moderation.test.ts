import type { Database } from '@civup/db'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import {
  matchBans,
  matchChangeAudit,
  matchPlayerCivStatContributions,
  matches,
  matchParticipants,
  playerCivStats,
  playerRatingEvents,
  playerMatchResults,
  playerRatings,
  players,
  seasonMatchReports,
  seasons,
  tournamentMatches,
  tournaments,
} from '@civup/db'
import { allLeaderIds, createDefaultGameSettingsAgreement, getLeaders } from '@civup/game'
import * as m from '@civup/i18n/messages'
import { displayRating } from '@civup/rating'
import { pruneAbandonedMatches } from '../../src/services/match/cleanup.ts'
import {
  cancelMatchByModerator,
  correctMatchLeadersByModerator,
  createManualReportedMatch,
  createRemapReportedMatch,
  getStoredGameModeContext,
  reportMatch,
  resolveMatchByModerator,
  substituteMatchPlayerByModerator,
} from '../../src/services/match/index.ts'
import { SEASON_REPORTING_WINDOW_MS } from '../../src/services/season/policy.ts'
import { getSessionRecord, runSessionDraftLifecycleCommand } from '../../src/session-runtime/session-do-client.ts'
import {
  createLobby,
  getTestLobbyRuntime,
  setLobbyMemberPlayerIds,
  startTestSessionDraft,
} from '../helpers/lobby-runtime.ts'
import { insertRunningRpSeason } from '../helpers/ranked-season.ts'
import { createTestDatabaseWithAtomicBatch, createTestKv } from '../helpers/test-env.ts'

describe('match moderation recalculation', () => {
  let clock: ReturnType<typeof spyOn>
  beforeEach(() => {
    clock = spyOn(Date, 'now').mockReturnValue(20_000)
  })
  afterEach(() => {
    clock.mockRestore()
  })
  const directTerminalOptions = { allowDirectTerminalWriteForTests: true }

  test('creates a manual completed team match with leaders and ratings', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      const result = await createManualReportedMatch(db, kv, {
        matchId: 'manual-2v2',
        mode: '2v2',
        reporterId: 'mod',
        reportedAt: 10_000,
        players: buildManualPlayers(
          getLeaders('live')
            .slice(0, 4)
            .map(leader => leader.id),
        ),
      })

      expect(result).not.toHaveProperty('error')
      if ('error' in result) return

      expect(result.match.status).toBe('completed')
      expect(JSON.parse(result.match.draftData ?? '{}')).toMatchObject({ manualReport: true, banCount: 0 })
      expect(result.recalculatedMatchIds).toEqual([])

      const firstTeam = result.participants.filter(participant => participant.team === 0)
      const secondTeam = result.participants.filter(participant => participant.team === 1)
      expect(firstTeam).toHaveLength(2)
      expect(secondTeam).toHaveLength(2)
      expect(firstTeam.every(participant => participant.placement === 1)).toBe(true)
      expect(secondTeam.every(participant => participant.placement === 2)).toBe(true)
      expect(
        result.participants.every(
          participant => participant.civId && participant.ratingBeforeMu != null && participant.ratingAfterMu != null,
        ),
      ).toBe(true)

      const ratingRows = await db.select().from(playerRatings).where(eq(playerRatings.mode, 'duo'))
      expect(ratingRows).toHaveLength(4)
      expect(ratingRows.every(row => row.gamesPlayed === 1)).toBe(true)
      const globalRatingRows = await db.select().from(playerRatings).where(eq(playerRatings.mode, 'global'))
      expect(globalRatingRows).toHaveLength(4)
      expect(globalRatingRows.every(row => row.gamesPlayed === 1)).toBe(true)
    } finally {
      sqlite.close()
    }
  })

  test('rates and closes a manual RP match without a session', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      const result = await createManualReportedMatch(db, kv, {
        matchId: 'manual-rp',
        mode: '1v1',
        reporterId: 'mod',
        reportedAt: 10_000,
        players: buildManualPlayers(
          getLeaders('live')
            .slice(0, 2)
            .map(leader => leader.id),
        ),
      })

      expect(result).toMatchObject({
        match: { status: 'completed', seasonId: 's9', createdAt: 10_000, completedAt: 10_000 },
        recalculatedMatchIds: [],
      })
      const reports = await db.select().from(seasonMatchReports)
      expect(reports).toMatchObject([{ matchId: 'manual-rp', seasonId: 's9', acceptedAt: 10_000 }])
      expect(await db.select().from(matchChangeAudit)).toMatchObject([
        {
          matchId: 'manual-rp',
          actorId: 'mod',
          authority: 'moderator',
          reason: 'Manual result reported by a moderator.',
        },
      ])
      expect(
        await db.select().from(playerMatchResults).where(eq(playerMatchResults.matchId, 'manual-rp')),
      ).toHaveLength(2)
      const events = await db.select().from(playerRatingEvents)
      expect(events.map(event => `${event.playerId}:${event.mode}`).sort()).toEqual([
        'p1:duel',
        'p1:global',
        'p2:duel',
        'p2:global',
      ])
      expect(
        events.every(
          event =>
            event.matchId === 'manual-rp' &&
            event.publicSequence === reports[0]!.sequence &&
            event.publicRatingAfter != null,
        ),
      ).toBe(true)
    } finally {
      sqlite.close()
    }
  })

  test('refuses a ranked manual report between seasons, but accepts a normal game', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      await endSeasonForTest(db, 5_000)
      const manualPlayers = buildManualPlayers(
        getLeaders('live')
          .slice(0, 2)
          .map(leader => leader.id),
      )

      const ranked = await createManualReportedMatch(db, kv, {
        matchId: 'manual-ranked-off',
        mode: '1v1',
        reporterId: 'mod',
        reportedAt: 10_000,
        players: manualPlayers,
      })
      expect(ranked).toEqual({ error: m.bot_match_manual_active_season() })
      expect(await db.select().from(matches)).toHaveLength(0)

      const normal = await createManualReportedMatch(db, kv, {
        matchId: 'manual-normal-off',
        mode: '1v1',
        playType: 'normal',
        reporterId: 'mod',
        reportedAt: 10_000,
        players: manualPlayers,
      })
      expect(normal).toMatchObject({ match: { status: 'completed', seasonId: null } })
      if ('error' in normal) return
      expect(getStoredGameModeContext('1v1', normal.match.draftData)).toMatchObject({ leaderboardMode: null })
      expect(await db.select().from(seasonMatchReports)).toHaveLength(0)
      expect(await db.select().from(playerRatingEvents)).toHaveLength(0)
    } finally {
      sqlite.close()
    }
  })

  test('reports a remap of a ranked game after its season ends, until the reporting window closes', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      await seedActiveRemapSource(db)
      const source = await resolveMatchByModerator(
        db,
        kv,
        { matchId: 'first-game', placements: '<@p1>', resolvedAt: Date.now() },
        directTerminalOptions,
      )
      expect(source).toMatchObject({ match: { status: 'completed' } })
      await endSeasonForTest(db, 15_000)
      clock.mockReturnValue(21_000)
      const ratingsBefore = await db.select().from(playerRatings)

      const remap = await createRemapReportedMatch(db, kv, {
        sourceMatchId: 'first-game',
        matchId: 'second-game',
        placements: '<@p2>',
        reporterId: 'mod',
        reportedAt: Date.now(),
      })
      expect(remap).toMatchObject({ match: { status: 'completed', seasonId: 's9', createdAt: 14_999 } })
      const [report] = await db.select().from(seasonMatchReports).where(eq(seasonMatchReports.matchId, 'second-game'))
      expect(report).toMatchObject({ seasonId: 's9' })
      // A late result only changes the ended season's own ratings, never the live ones.
      expect(await db.select().from(playerRatings)).toEqual(ratingsBefore)

      // Another remap of the same game is refused once the reporting window has closed.
      clock.mockReturnValue(15_000 + SEASON_REPORTING_WINDOW_MS + 1)
      const tooLate = await createRemapReportedMatch(db, kv, {
        sourceMatchId: 'first-game',
        matchId: 'third-game',
        placements: '<@p1>',
        reporterId: 'mod',
        reportedAt: Date.now(),
      })
      expect(tooLate).toEqual({ error: m.bot_match_remap_current_season() })
      expect(await db.select().from(matches).where(eq(matches.id, 'third-game'))).toEqual([])
    } finally {
      sqlite.close()
    }
  })

  test('reports a remap of a normal game that has no season between seasons', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      await endSeasonForTest(db, 5_000)
      const civIds = getLeaders('live')
        .slice(0, 2)
        .map(leader => leader.id)
      const seats = [
        { playerId: 'p1', displayName: 'P1', avatarUrl: null, team: 0 },
        { playerId: 'p2', displayName: 'P2', avatarUrl: null, team: 1 },
      ]
      await db
        .insert(players)
        .values(seats.map(seat => ({ id: seat.playerId, displayName: seat.displayName, createdAt: 1 })))
      await db.insert(matches).values({
        id: 'normal-first',
        gameMode: '1v1',
        status: 'completed',
        createdAt: 10_000,
        seasonId: null,
        draftData: JSON.stringify({
          ...JSON.parse(buildStoredDraftData('normal-first', seats, civIds)),
          gameSettings: createDefaultGameSettingsAgreement({ playType: 'normal' }),
        }),
      })
      await db.insert(matchParticipants).values(
        seats.map((seat, index) => ({
          matchId: 'normal-first',
          playerId: seat.playerId,
          team: seat.team,
          civId: civIds[index],
          placement: index + 1,
        })),
      )

      const remap = await createRemapReportedMatch(db, kv, {
        sourceMatchId: 'normal-first',
        matchId: 'normal-second',
        placements: '<@p2>',
        reporterId: 'mod',
        reportedAt: 20_000,
      })
      expect(remap).toMatchObject({ match: { status: 'completed', seasonId: null } })
      if ('error' in remap) return
      expect(getStoredGameModeContext('1v1', remap.match.draftData)).toMatchObject({ leaderboardMode: null })
      expect(await db.select().from(seasonMatchReports)).toHaveLength(0)
    } finally {
      sqlite.close()
    }
  })

  test('reports an RP remap with the same roster and a new winner without changing the first result', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      await seedActiveRemapSource(db)
      const source = await resolveMatchByModerator(
        db,
        kv,
        { matchId: 'first-game', placements: '<@p1>', resolvedAt: Date.now() },
        directTerminalOptions,
      )
      expect(source).toMatchObject({ match: { status: 'completed' } })
      if ('error' in source) return
      const sourceParticipants = await db
        .select()
        .from(matchParticipants)
        .where(eq(matchParticipants.matchId, 'first-game'))
      const [sourceReport] = await db.select().from(seasonMatchReports)
      const sourceEvents = await db
        .select()
        .from(playerRatingEvents)
        .where(eq(playerRatingEvents.matchId, 'first-game'))
      clock.mockReturnValue(21_000)

      const result = await createRemapReportedMatch(db, kv, {
        sourceMatchId: 'first-game',
        matchId: 'second-game',
        placements: '<@p2>',
        reporterId: 'mod',
        reportedAt: Date.now(),
      })

      expect(result).toMatchObject({
        match: { status: 'completed', id: 'second-game', gameMode: '1v1', seasonId: 's9' },
        sourceMatchId: 'first-game',
      })
      if ('error' in result) return
      expect(
        result.participants
          .map(({ playerId, team, civId, placement }) => ({ playerId, team, civId, placement }))
          .sort((a, b) => a.playerId.localeCompare(b.playerId)),
      ).toEqual(
        sourceParticipants
          .map(({ playerId, team, civId }) => ({ playerId, team, civId, placement: team === 1 ? 1 : 2 }))
          .sort((a, b) => a.playerId.localeCompare(b.playerId)),
      )
      const sourceDraft = JSON.parse(source.match.draftData!)
      expect(JSON.parse(result.match.draftData!)).not.toHaveProperty('bbgBetaVersion')
      expect(JSON.parse(result.match.draftData!)).toMatchObject({
        remapOfMatchId: 'first-game',
        reportedById: 'mod',
        hostId: sourceDraft.hostId,
        leaderDataVersion: sourceDraft.leaderDataVersion,
        mapVoteResult: sourceDraft.mapVoteResult,
        state: { seats: sourceDraft.state.seats },
      })

      const [remapReport] = await db
        .select()
        .from(seasonMatchReports)
        .where(eq(seasonMatchReports.matchId, 'second-game'))
      expect(remapReport!.sequence).toBeGreaterThan(sourceReport!.sequence)
      expect(await db.select().from(matchChangeAudit).where(eq(matchChangeAudit.matchId, 'second-game'))).toMatchObject(
        [{ actorId: 'mod', authority: 'moderator', reason: 'Remap reported by a moderator.' }],
      )
      expect(await db.select().from(matches).where(eq(matches.id, 'first-game'))).toEqual([source.match])
      expect(await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, 'first-game'))).toEqual(
        sourceParticipants,
      )
      expect(await db.select().from(seasonMatchReports).where(eq(seasonMatchReports.matchId, 'first-game'))).toEqual([
        sourceReport!,
      ])
      expect(await db.select().from(playerRatingEvents).where(eq(playerRatingEvents.matchId, 'first-game'))).toEqual(
        sourceEvents,
      )

      const duplicate = await createRemapReportedMatch(db, kv, {
        sourceMatchId: 'first-game',
        matchId: 'third-game',
        placements: '<@p1>',
        reporterId: 'other-mod',
        reportedAt: Date.now(),
      })
      expect(duplicate).toEqual({ error: 'Match **first-game** already has a remap: **second-game**.' })
      expect(await db.select().from(matches).where(eq(matches.id, 'third-game'))).toEqual([])
    } finally {
      sqlite.close()
    }
  })

  test('rejects a remap of an unreported match without creating a result', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      await seedActiveRemapSource(db)
      const originalMatches = await db.select().from(matches)
      const originalParticipants = await db.select().from(matchParticipants)
      const originalPlayers = await db.select().from(players)

      const result = await createRemapReportedMatch(db, kv, {
        sourceMatchId: 'first-game',
        matchId: 'second-game',
        placements: '<@p2>',
        reporterId: 'mod',
        reportedAt: Date.now(),
      })

      expect(result).toHaveProperty('error')
      expect(await db.select().from(matches)).toEqual(originalMatches)
      expect(await db.select().from(matchParticipants)).toEqual(originalParticipants)
      expect(await db.select().from(players)).toEqual(originalPlayers)
      expect(await db.select().from(seasonMatchReports)).toEqual([])
      expect(await db.select().from(playerRatingEvents)).toEqual([])
    } finally {
      sqlite.close()
    }
  })

  test('creates a manual match with a former beta leader using live leader data', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      const leaderId = 'taino-anacaona'
      const liveLeaderIdsForMatch = getLeaders('live')
        .slice(0, 3)
        .map(leader => leader.id)
      const result = await createManualReportedMatch(db, kv, {
        matchId: 'manual-beta-leader',
        mode: '2v2',
        reporterId: 'mod',
        reportedAt: 10_000,
        players: buildManualPlayers([leaderId, ...liveLeaderIdsForMatch]),
      })

      expect(result).not.toHaveProperty('error')
      if ('error' in result) return

      expect(JSON.parse(result.match.draftData ?? '{}').leaderDataVersion).toBe('live')
      expect(result.participants.map(participant => participant.civId)).toContain(leaderId)
    } finally {
      sqlite.close()
    }
  })

  test('creates a manual odd-player FFA match', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      const result = await createManualReportedMatch(db, kv, {
        matchId: 'manual-ffa-9',
        mode: 'ffa',
        reporterId: 'mod',
        reportedAt: 10_000,
        players: buildManualPlayers(
          getLeaders('live')
            .slice(0, 9)
            .map(leader => leader.id),
        ),
      })

      expect(result).not.toHaveProperty('error')
      if ('error' in result) return

      expect(result.match.status).toBe('completed')
      expect(result.recalculatedMatchIds).toEqual([])
      expect(result.participants).toHaveLength(9)
      expect(result.participants.map(participant => participant.placement)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
      expect(result.participants.every(participant => participant.team == null)).toBe(true)
      const globalRatingRows = await db.select().from(playerRatings).where(eq(playerRatings.mode, 'global'))
      expect(globalRatingRows).toHaveLength(9)
    } finally {
      sqlite.close()
    }
  })

  test('creates a manual Permanent Ally FFA match', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      const result = await createManualReportedMatch(db, kv, {
        matchId: 'manual-pa-ffa',
        mode: 'ffa',
        permanentAlly: true,
        reporterId: 'mod',
        reportedAt: 10_000,
        players: buildManualPlayers(
          getLeaders('live')
            .slice(0, 8)
            .map(leader => leader.id),
        ),
      })

      expect(result).not.toHaveProperty('error')
      if ('error' in result) return

      expect(JSON.parse(result.match.draftData ?? '{}').permanentAlly).toBe(true)
      expect(result.participants).toHaveLength(8)
      expect(result.participants.map(participant => participant.placement)).toEqual([1, 1, 2, 2, 3, 3, 4, 4])
      expect(result.participants.every(participant => participant.team == null)).toBe(true)
    } finally {
      sqlite.close()
    }
  })

  test('resolves a manual match without a session aggregate', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      const created = await createManualReportedMatch(db, kv, {
        matchId: 'manual-resolve',
        mode: '2v2',
        reporterId: 'mod',
        reportedAt: 10_000,
        players: buildManualPlayers(
          getLeaders('live')
            .slice(0, 4)
            .map(leader => leader.id),
        ),
      })
      expect(created).not.toHaveProperty('error')
      if ('error' in created) return

      const resolved = await resolveMatchByModerator(
        db,
        kv,
        {
          matchId: 'manual-resolve',
          placements: '<@p3>',
          resolvedAt: 11_000,
        },
        directTerminalOptions,
      )

      expect(resolved).not.toHaveProperty('error')
      if ('error' in resolved) return
      expect(resolved.recalculatedMatchIds).toEqual(['manual-resolve'])

      const p1 = resolved.participants.find(participant => participant.playerId === 'p1')
      const p3 = resolved.participants.find(participant => participant.playerId === 'p3')
      expect(p1?.placement).toBe(2)
      expect(p3?.placement).toBe(1)
    } finally {
      sqlite.close()
    }
  })

  test('mod leader correction sets a reported participant to a live leader outside the original draft', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()

    try {
      await insertRunningRpSeason(db)
      await seedThreeCompletedDuels(db)
      const leaderId = allLeaderIds.find(id => id !== 'rome' && id !== 'greece') ?? allLeaderIds[0]!

      const result = await correctMatchLeadersByModerator(
        db,
        {
          matchId: 'm1',
          playerId: 'p1',
          leaderId,
          correctedAt: 10_000,
        },
        directTerminalOptions,
      )

      expect(result).not.toHaveProperty('error')
      if ('error' in result) return
      expect(result.corrections).toEqual([{ playerId: 'p1', previousCivId: 'rome', nextCivId: leaderId }])

      const p1 = result.participants.find(participant => participant.playerId === 'p1')
      const p2 = result.participants.find(participant => participant.playerId === 'p2')
      expect(p1?.civId).toBe(leaderId)
      expect(p1?.placement).toBe(1)
      expect(p2?.civId).toBe('greece')
      expect(result.recalculatedMatchIds).toEqual([])
    } finally {
      sqlite.close()
    }
  })

  test('mod leader correction swaps two reported participants leaders', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()

    try {
      await insertRunningRpSeason(db)
      await seedThreeCompletedDuels(db)

      const result = await correctMatchLeadersByModerator(
        db,
        {
          matchId: 'm1',
          playerId: 'p1',
          swapWithPlayerId: 'p2',
          correctedAt: 10_000,
        },
        directTerminalOptions,
      )

      expect(result).not.toHaveProperty('error')
      if ('error' in result) return
      expect(result.corrections).toEqual([
        { playerId: 'p1', previousCivId: 'rome', nextCivId: 'greece' },
        { playerId: 'p2', previousCivId: 'greece', nextCivId: 'rome' },
      ])

      const p1 = result.participants.find(participant => participant.playerId === 'p1')
      const p2 = result.participants.find(participant => participant.playerId === 'p2')
      expect(p1?.civId).toBe('greece')
      expect(p2?.civId).toBe('rome')
      expect(p1?.ratingAfterMu).toBe(27)
      expect(p2?.ratingAfterMu).toBe(23)
    } finally {
      sqlite.close()
    }
  })

  test('mod player sub replaces a reported participant and removes the old player from its ratings', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      await seedCompletedDuelWithRatingEvents(db)

      const result = await substituteMatchPlayerByModerator(
        db,
        kv,
        {
          matchId: 'sub-duel',
          playerId: 'p1',
          subPlayer: { playerId: 'p3', displayName: 'P3', avatarUrl: null },
          correctedAt: 20_000,
        },
        directTerminalOptions,
      )

      expect(result).not.toHaveProperty('error')
      if ('error' in result) return
      expect(result.recalculatedMatchIds).toEqual(['sub-duel'])
      expect(result.substitutions).toEqual([
        { seatIndex: 0, previousPlayerId: 'p1', nextPlayerId: 'p3', team: 0, civId: 'rome', placement: 1 },
      ])

      const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, 'sub-duel'))
      expect(participants.find(participant => participant.playerId === 'p1')).toBeUndefined()
      const p3 = participants.find(participant => participant.playerId === 'p3')
      expect(p3?.team).toBe(0)
      expect(p3?.civId).toBe('rome')
      expect(p3?.placement).toBe(1)
      expect(p3?.ratingBeforeMu).not.toBeNull()
      expect(p3?.ratingAfterMu).not.toBeNull()

      const [match] = await db.select().from(matches).where(eq(matches.id, 'sub-duel')).limit(1)
      const draftData = JSON.parse(match?.draftData ?? '{}')
      expect(draftData.hostId).toBe('p3')
      expect(draftData.state.seats.map((seat: any) => seat.playerId)).toEqual(['p3', 'p2'])

      const bans = await db.select().from(matchBans).where(eq(matchBans.matchId, 'sub-duel'))
      expect(bans).toEqual([{ matchId: 'sub-duel', civId: 'aztec', bannedBy: 'p3', phase: 0 }])

      const duelRatings = await db.select().from(playerRatings).where(eq(playerRatings.mode, 'duel'))
      expect(duelRatings.find(row => row.playerId === 'p1')?.gamesPlayed).toBe(0)
      expect(duelRatings.find(row => row.playerId === 'p3')?.gamesPlayed).toBe(1)

      const p1Events = await db.select().from(playerRatingEvents).where(eq(playerRatingEvents.playerId, 'p1'))
      expect(p1Events).toEqual([])
    } finally {
      sqlite.close()
    }
  })

  test('mod player sub swaps existing participants across teams by draft seat', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      await seedCompletedDuoForSub(db)

      const result = await substituteMatchPlayerByModerator(
        db,
        kv,
        {
          matchId: 'sub-duo',
          playerId: 'p1',
          subPlayer: { playerId: 'p3', displayName: 'P3', avatarUrl: null },
          correctedAt: 20_000,
        },
        directTerminalOptions,
      )

      expect(result).not.toHaveProperty('error')
      if ('error' in result) return
      expect(result.substitutions).toEqual([
        { seatIndex: 0, previousPlayerId: 'p1', nextPlayerId: 'p3', team: 0, civId: 'rome', placement: 1 },
        { seatIndex: 1, previousPlayerId: 'p3', nextPlayerId: 'p1', team: 1, civId: 'india', placement: 2 },
      ])

      const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, 'sub-duo'))
      const p1 = participants.find(participant => participant.playerId === 'p1')
      const p3 = participants.find(participant => participant.playerId === 'p3')
      expect(p3?.team).toBe(0)
      expect(p3?.civId).toBe('rome')
      expect(p3?.placement).toBe(1)
      expect(p1?.team).toBe(1)
      expect(p1?.civId).toBe('india')
      expect(p1?.placement).toBe(2)

      const [match] = await db.select().from(matches).where(eq(matches.id, 'sub-duo')).limit(1)
      const draftData = JSON.parse(match?.draftData ?? '{}')
      expect(draftData.hostId).toBe('p1')
      expect(draftData.state.seats.map((seat: any) => [seat.playerId, seat.team])).toEqual([
        ['p3', 0],
        ['p1', 1],
        ['p2', 0],
        ['p4', 1],
      ])
    } finally {
      sqlite.close()
    }
  })

  test('mod player sub replaces a player in a started ranked match before it is reported', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      await seedActiveDraftCompleteDuelForSub(db)

      const result = await substituteMatchPlayerByModerator(
        db,
        kv,
        {
          matchId: 'sub-active',
          playerId: 'p1',
          subPlayer: { playerId: 'p3', displayName: 'P3', avatarUrl: null },
          correctedAt: 20_000,
        },
        directTerminalOptions,
      )

      expect(result).not.toHaveProperty('error')
      if ('error' in result) return
      expect(result.match.status).toBe('active')
      expect(result.recalculatedMatchIds).toEqual([])
      const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, 'sub-active'))
      expect(participants.map(participant => participant.playerId).sort()).toEqual(['p2', 'p3'])
      const p3 = participants.find(participant => participant.playerId === 'p3')
      expect(p3?.civId).toBe('rome')
      expect(p3?.placement).toBeNull()
      expect(await db.select().from(playerRatings)).toEqual([])
    } finally {
      sqlite.close()
    }
  })

  test('mod leader correction keeps tournament matches out of player leader aggregates', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()

    try {
      await insertRunningRpSeason(db)
      await seedThreeCompletedDuels(db)
      await db.insert(tournaments).values({
        id: 'tournament-1',
        name: 'Tournament 1',
        mode: '1v1',
        status: 'qualifier',
        scoring: 'open_win_rate',
        rematchPolicy: 'warn',
        minGames: 1,
        topCut: 2,
        roleId: null,
        createdById: 'mod',
        createdAt: 1,
        updatedAt: 1,
      })
      await db.insert(tournamentMatches).values({
        sessionId: 'tournament-session-1',
        tournamentId: 'tournament-1',
        matchId: 'm1',
        stage: 'qualifier',
        status: 'reported',
        playerOneId: 'p1',
        playerTwoId: 'p2',
        winnerId: 'p1',
        createdAt: 1,
        updatedAt: 1,
      })

      const leaderId = allLeaderIds.find(id => id !== 'rome' && id !== 'greece') ?? allLeaderIds[0]!
      const result = await correctMatchLeadersByModerator(
        db,
        {
          matchId: 'm1',
          playerId: 'p1',
          leaderId,
          correctedAt: 10_000,
        },
        directTerminalOptions,
      )

      expect(result).not.toHaveProperty('error')
      expect(await db.select().from(playerCivStats)).toEqual([])
      expect(await db.select().from(matchPlayerCivStatContributions)).toEqual([])
    } finally {
      sqlite.close()
    }
  })

  test('reporting a 5v5 match records squad ratings', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      const playerIds = Array.from({ length: 10 }, (_, index) => `p${index + 1}`)
      await db.insert(players).values(
        playerIds.map(playerId => ({
          id: playerId,
          displayName: playerId,
          avatarUrl: null,
          createdAt: 1,
        })),
      )
      await db.insert(matches).values({
        id: '5v5-1',
        gameMode: '5v5',
        status: 'active',
        createdAt: 1,
        completedAt: null,
        seasonId: 's9',
        draftData: JSON.stringify({
          completedAt: 1,
          state: {
            seats: playerIds.map((playerId, index) => ({
              playerId,
              team: index < 5 ? 0 : 1,
            })),
          },
        }),
      })
      await db.insert(matchParticipants).values(
        playerIds.map((playerId, index) => ({
          matchId: '5v5-1',
          playerId,
          team: index < 5 ? 0 : 1,
          civId: null,
          placement: null,
          ratingBeforeMu: null,
          ratingBeforeSigma: null,
          ratingAfterMu: null,
          ratingAfterSigma: null,
        })),
      )

      const result = await reportMatch(
        db,
        kv,
        {
          matchId: '5v5-1',
          reporterId: 'p1',
          placements: '<@p1>',
        },
        directTerminalOptions,
      )

      expect(result).not.toHaveProperty('error')
      if ('error' in result) return

      expect(result.match.status).toBe('completed')
      expect(
        result.participants.every(
          participant => participant.ratingBeforeMu != null && participant.ratingAfterMu != null,
        ),
      ).toBe(true)

      const ratingRows = await db.select().from(playerRatings).where(eq(playerRatings.mode, 'squad'))

      expect(ratingRows).toHaveLength(10)
      expect(ratingRows.every(row => row.gamesPlayed === 1)).toBe(true)
    } finally {
      sqlite.close()
    }
  })

  test('cancel on a reported SessionDO clears completed participant results', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      await db.insert(players).values([
        { id: 'p1', displayName: 'P1', avatarUrl: null, createdAt: 1 },
        { id: 'p2', displayName: 'P2', avatarUrl: null, createdAt: 1 },
      ])
      const lobby = await createLobby(kv, {
        mode: '1v1',
        hostId: 'p1',
        channelId: 'channel-1',
        messageId: 'message-1',
        db,
        queueEntries: [{ playerId: 'p1', displayName: 'P1', avatarUrl: null, joinedAt: 1 }],
      })
      const runtime = await getTestLobbyRuntime(kv, db)
      const withMembers = await setLobbyMemberPlayerIds(kv, lobby.id, ['p1', 'p2'], lobby, {
        db,
        sessionNamespace: runtime.sessionNamespace,
        queueEntries: [
          { playerId: 'p1', displayName: 'P1', avatarUrl: null, joinedAt: 1 },
          { playerId: 'p2', displayName: 'P2', avatarUrl: null, joinedAt: 1 },
        ],
      })
      await startTestSessionDraft(kv, lobby.id, withMembers ?? lobby, {
        db,
        sessionNamespace: runtime.sessionNamespace,
      })
      await runSessionDraftLifecycleCommand(runtime.sessionNamespace, lobby.id, { type: 'draft-completed', at: 2 })
      await db
        .update(matches)
        .set({ status: 'active', draftData: JSON.stringify({ completedAt: 2 }) })
        .where(eq(matches.id, lobby.id))
      const reported = await resolveMatchByModerator(
        db,
        kv,
        { matchId: lobby.id, placements: '<@p1>', resolvedAt: Date.now() },
        { sessionNamespace: runtime.sessionNamespace },
      )
      expect(reported).not.toHaveProperty('error')
      expect((await getSessionRecord(runtime.sessionNamespace, lobby.id))?.phase).toBe('reported')

      const result = await cancelMatchByModerator(
        db,
        kv,
        {
          matchId: lobby.id,
          cancelledAt: Date.now(),
        },
        {
          sessionNamespace: runtime.sessionNamespace,
        },
      )

      expect(result).not.toHaveProperty('error')
      if ('error' in result) return
      expect(result.previousStatus).toBe('completed')
      expect(result.match.status).toBe('cancelled')
      expect(result.recalculatedMatchIds).toEqual([lobby.id])
      expect((await getSessionRecord(runtime.sessionNamespace, lobby.id))?.phase).toBe('cancelled')

      const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, lobby.id))
      expect(participants.every(participant => participant.placement == null)).toBe(true)
      expect(
        participants.every(participant => participant.ratingBeforeMu == null && participant.ratingAfterMu == null),
      ).toBe(true)
    } finally {
      sqlite.close()
    }
  })

  test('resolve reports a scrubbed match after cleanup', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await db.insert(players).values([
        { id: 'p1', displayName: 'P1', avatarUrl: null, createdAt: 1 },
        { id: 'p2', displayName: 'P2', avatarUrl: null, createdAt: 1 },
      ])
      await insertRunningRpSeason(db)
      const lobby = await createLobby(kv, {
        mode: '1v1',
        hostId: 'p1',
        channelId: 'channel-1',
        messageId: 'message-1',
        db,
        queueEntries: [{ playerId: 'p1', displayName: 'P1', avatarUrl: null, joinedAt: 1 }],
      })
      const runtime = await getTestLobbyRuntime(kv, db)
      const withMembers = await setLobbyMemberPlayerIds(kv, lobby.id, ['p1', 'p2'], lobby, {
        db,
        sessionNamespace: runtime.sessionNamespace,
        queueEntries: [
          { playerId: 'p1', displayName: 'P1', avatarUrl: null, joinedAt: 1 },
          { playerId: 'p2', displayName: 'P2', avatarUrl: null, joinedAt: 1 },
        ],
      })
      await startTestSessionDraft(kv, lobby.id, withMembers ?? lobby, {
        db,
        sessionNamespace: runtime.sessionNamespace,
      })
      await runSessionDraftLifecycleCommand(runtime.sessionNamespace, lobby.id, { type: 'draft-completed', at: 2 })
      await db
        .update(matches)
        .set({ status: 'active', draftData: JSON.stringify({ completedAt: 2 }) })
        .where(eq(matches.id, lobby.id))

      const cancelled = await cancelMatchByModerator(
        db,
        kv,
        {
          matchId: lobby.id,
          cancelledAt: 3,
        },
        {
          sessionNamespace: runtime.sessionNamespace,
        },
      )
      expect(cancelled).not.toHaveProperty('error')
      if ('error' in cancelled) return
      expect((await getSessionRecord(runtime.sessionNamespace, lobby.id))?.phase).toBe('cancelled')
      expect(cancelled.match.status).toBe('cancelled')

      expect(await db.select().from(seasonMatchReports)).toEqual([])
      expect(await db.select().from(playerRatingEvents)).toEqual([])
      clock.mockReturnValue(Date.now() + 2 * 24 * 60 * 60 * 1000)
      const cleanup = await pruneAbandonedMatches(db, kv, { sessionNamespace: runtime.sessionNamespace })
      expect(cleanup.removedMatchIds).toEqual([])
      expect(await db.select().from(matches).where(eq(matches.id, lobby.id))).toEqual([cancelled.match])
      expect(await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, lobby.id))).toHaveLength(2)

      const result = await resolveMatchByModerator(
        db,
        kv,
        {
          matchId: lobby.id,
          placements: '<@p2>',
          resolvedAt: Date.now(),
        },
        {
          sessionNamespace: runtime.sessionNamespace,
        },
      )

      expect(result).not.toHaveProperty('error')
      if ('error' in result) return
      expect(result.previousStatus).toBe('cancelled')
      expect(result.recalculatedMatchIds).toEqual([lobby.id])
      expect((await getSessionRecord(runtime.sessionNamespace, lobby.id))?.phase).toBe('reported')
      expect(result.match.status).toBe('completed')

      const p1 = result.participants.find(participant => participant.playerId === 'p1')
      const p2 = result.participants.find(participant => participant.playerId === 'p2')
      expect(p1?.placement).toBe(2)
      expect(p2?.placement).toBe(1)
      expect(p1?.ratingBeforeMu).not.toBeNull()
      expect(p2?.ratingAfterMu).not.toBeNull()
      {
        const reports = await db.select().from(seasonMatchReports)
        expect(reports).toHaveLength(1)
        expect(reports[0]!.cancelledAt).toBeNull()
        expect(await db.select().from(playerRatingEvents)).toHaveLength(4)
        const ratings = await db.select().from(playerRatings)
        const retry = await resolveMatchByModerator(
          db,
          kv,
          { matchId: lobby.id, placements: '<@p2>', resolvedAt: Date.now() },
          { sessionNamespace: runtime.sessionNamespace },
        )
        expect(retry).not.toHaveProperty('error')
        expect(await db.select().from(seasonMatchReports)).toEqual(reports)
        expect(await db.select().from(playerRatings)).toEqual(ratings)
        const cancelledAgain = await cancelMatchByModerator(
          db,
          kv,
          { matchId: lobby.id, cancelledAt: Date.now() },
          { sessionNamespace: runtime.sessionNamespace },
        )
        expect(cancelledAgain).toMatchObject({ match: { status: 'cancelled' } })
        expect(await db.select().from(playerRatingEvents)).toHaveLength(0)
        const restored = await resolveMatchByModerator(
          db,
          kv,
          { matchId: lobby.id, placements: '<@p1>', resolvedAt: Date.now() },
          { sessionNamespace: runtime.sessionNamespace },
        )
        expect(restored).toMatchObject({ match: { status: 'completed' }, previousStatus: 'cancelled' })
        expect((await getSessionRecord(runtime.sessionNamespace, lobby.id))?.phase).toBe('reported')
        expect(await db.select().from(seasonMatchReports)).toEqual(reports)
        expect(await db.select().from(playerRatingEvents)).toHaveLength(4)
        expect(
          (await db.select().from(matchParticipants).where(eq(matchParticipants.playerId, 'p1')))[0]!.placement,
        ).toBe(1)
      }
    } finally {
      sqlite.close()
    }
  })

  test.each([
    { source: 'Discord', channelId: 'channel-1', messageId: 'message-1' },
    { source: 'standalone', channelId: null, messageId: null },
  ])(
    'cleanup scrubs an unreported $source match and keeps it for moderator resolution',
    async ({ channelId, messageId }) => {
      const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
      const kv = createTestKv()
      const originalFetch = globalThis.fetch
      const discordEdits: string[] = []
      globalThis.fetch = (async (input, init) => {
        if (init?.method === 'PATCH') discordEdits.push(`${String(input)} ${String(init.body)}`)
        return new Response('{"id":"message-1"}', { headers: { 'Content-Type': 'application/json' } })
      }) as typeof fetch

      try {
        await insertRunningRpSeason(db)
        await db.insert(players).values([
          { id: 'p1', displayName: 'P1', avatarUrl: null, createdAt: 1 },
          { id: 'p2', displayName: 'P2', avatarUrl: null, createdAt: 1 },
        ])
        const lobby = await createLobby(kv, {
          mode: '1v1',
          hostId: 'p1',
          channelId,
          messageId,
          db,
          queueEntries: [{ playerId: 'p1', displayName: 'P1', avatarUrl: null, joinedAt: 1 }],
        })
        const runtime = await getTestLobbyRuntime(kv, db)
        const withMembers = await setLobbyMemberPlayerIds(kv, lobby.id, ['p1', 'p2'], lobby, {
          db,
          sessionNamespace: runtime.sessionNamespace,
          queueEntries: [
            { playerId: 'p1', displayName: 'P1', avatarUrl: null, joinedAt: 1 },
            { playerId: 'p2', displayName: 'P2', avatarUrl: null, joinedAt: 1 },
          ],
        })
        await startTestSessionDraft(kv, lobby.id, withMembers ?? lobby, {
          db,
          sessionNamespace: runtime.sessionNamespace,
        })
        await runSessionDraftLifecycleCommand(runtime.sessionNamespace, lobby.id, { type: 'draft-completed', at: 2 })
        await db
          .update(matches)
          .set({ status: 'active', draftData: JSON.stringify({ completedAt: 2 }) })
          .where(eq(matches.id, lobby.id))

        clock.mockReturnValue(Date.now() + 2 * 24 * 60 * 60 * 1000)
        const cleanup = await pruneAbandonedMatches(db, kv, {
          sessionNamespace: runtime.sessionNamespace,
        })
        expect(cleanup.removedMatchIds).toEqual([])
        expect(cleanup.scrubbedMatchIds).toEqual([lobby.id])
        expect((await db.select().from(matches).where(eq(matches.id, lobby.id)))[0]?.status).toBe('cancelled')
        expect(await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, lobby.id))).toHaveLength(2)
        expect((await getSessionRecord(runtime.sessionNamespace, lobby.id))?.phase).toBe('cancelled')
        if (messageId)
          expect(discordEdits.some(edit => edit.includes(messageId) && edit.includes('MATCH SCRUBBED'))).toBe(true)
        else expect(discordEdits).toEqual([])
        expect(await db.select().from(matchChangeAudit).where(eq(matchChangeAudit.matchId, lobby.id))).toMatchObject([
          { actorId: null, authority: 'maintenance', action: 'scrap', reason: 'Unreported match timed out.' },
        ])

        const result = await resolveMatchByModerator(
          db,
          kv,
          { matchId: lobby.id, placements: '<@p2>', resolvedAt: Date.now() },
          { sessionNamespace: runtime.sessionNamespace },
        )
        expect(result).toMatchObject({ match: { status: 'completed' }, previousStatus: 'cancelled' })
        expect((await getSessionRecord(runtime.sessionNamespace, lobby.id))?.phase).toBe('reported')
      } finally {
        globalThis.fetch = originalFetch
        sqlite.close()
      }
    },
  )

  test('resolve corrects results when SessionDO is already reported', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      await db.insert(players).values([
        { id: 'p1', displayName: 'P1', avatarUrl: null, createdAt: 1 },
        { id: 'p2', displayName: 'P2', avatarUrl: null, createdAt: 1 },
      ])
      const lobby = await createLobby(kv, {
        mode: '1v1',
        hostId: 'p1',
        channelId: 'channel-1',
        messageId: 'message-1',
        db,
        queueEntries: [{ playerId: 'p1', displayName: 'P1', avatarUrl: null, joinedAt: 1 }],
      })
      const runtime = await getTestLobbyRuntime(kv, db)
      const withMembers = await setLobbyMemberPlayerIds(kv, lobby.id, ['p1', 'p2'], lobby, {
        db,
        sessionNamespace: runtime.sessionNamespace,
        queueEntries: [
          { playerId: 'p1', displayName: 'P1', avatarUrl: null, joinedAt: 1 },
          { playerId: 'p2', displayName: 'P2', avatarUrl: null, joinedAt: 1 },
        ],
      })
      await startTestSessionDraft(kv, lobby.id, withMembers ?? lobby, {
        db,
        sessionNamespace: runtime.sessionNamespace,
      })
      await runSessionDraftLifecycleCommand(runtime.sessionNamespace, lobby.id, { type: 'draft-completed', at: 2 })
      await db
        .update(matches)
        .set({ status: 'active', draftData: JSON.stringify({ completedAt: 2 }) })
        .where(eq(matches.id, lobby.id))
      const reported = await resolveMatchByModerator(
        db,
        kv,
        { matchId: lobby.id, placements: '<@p1>', resolvedAt: Date.now() },
        { sessionNamespace: runtime.sessionNamespace },
      )
      expect(reported).not.toHaveProperty('error')
      expect((await getSessionRecord(runtime.sessionNamespace, lobby.id))?.phase).toBe('reported')

      const result = await resolveMatchByModerator(
        db,
        kv,
        {
          matchId: lobby.id,
          placements: '<@p2>',
          resolvedAt: Date.now(),
        },
        {
          sessionNamespace: runtime.sessionNamespace,
        },
      )

      expect(result).not.toHaveProperty('error')
      if ('error' in result) return
      expect(result.recalculatedMatchIds).toEqual([lobby.id])
      expect((await getSessionRecord(runtime.sessionNamespace, lobby.id))?.phase).toBe('reported')
      expect(result.match.status).toBe('completed')

      const p1 = result.participants.find(participant => participant.playerId === 'p1')
      const p2 = result.participants.find(participant => participant.playerId === 'p2')
      expect(p1?.placement).toBe(2)
      expect(p2?.placement).toBe(1)
      expect(p1?.ratingBeforeMu).not.toBeNull()
      expect(p2?.ratingAfterMu).not.toBeNull()
    } finally {
      sqlite.close()
    }
  })

  test('resolve keeps saved ratings and asks to finish when SessionDO cannot close the match', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      await db.insert(players).values([
        { id: 'p1', displayName: 'P1', avatarUrl: null, createdAt: 1 },
        { id: 'p2', displayName: 'P2', avatarUrl: null, createdAt: 1 },
      ])
      const lobby = await createLobby(kv, {
        mode: '1v1',
        hostId: 'p1',
        channelId: 'channel-1',
        messageId: 'message-1',
        db,
        queueEntries: [{ playerId: 'p1', displayName: 'P1', avatarUrl: null, joinedAt: 1 }],
      })
      const runtime = await getTestLobbyRuntime(kv, db)
      const withMembers = await setLobbyMemberPlayerIds(kv, lobby.id, ['p1', 'p2'], lobby, {
        db,
        sessionNamespace: runtime.sessionNamespace,
        queueEntries: [
          { playerId: 'p1', displayName: 'P1', avatarUrl: null, joinedAt: 1 },
          { playerId: 'p2', displayName: 'P2', avatarUrl: null, joinedAt: 1 },
        ],
      })
      await startTestSessionDraft(kv, lobby.id, withMembers ?? lobby, {
        db,
        sessionNamespace: runtime.sessionNamespace,
      })
      await runSessionDraftLifecycleCommand(runtime.sessionNamespace, lobby.id, { type: 'draft-completed', at: 2 })
      await db
        .update(matches)
        .set({ status: 'active', draftData: JSON.stringify({ completedAt: 2 }) })
        .where(eq(matches.id, lobby.id))

      const result = await resolveMatchByModerator(
        db,
        kv,
        {
          matchId: lobby.id,
          placements: '<@p2>',
          resolvedAt: Date.now(),
        },
        {
          sessionNamespace: failTerminalLifecycleForSession(runtime.sessionNamespace, lobby.id),
          withinSession: true,
        },
      )

      expect(result).toEqual({
        error: 'Ratings are saved, but the match is not closed yet. Report the result again to finish.',
      })
      expect((await getSessionRecord(runtime.sessionNamespace, lobby.id))?.phase).toBe('active')
      expect(await db.select().from(seasonMatchReports)).toHaveLength(1)

      const retried = await resolveMatchByModerator(
        db,
        kv,
        { matchId: lobby.id, placements: '<@p2>', resolvedAt: Date.now() },
        { sessionNamespace: runtime.sessionNamespace },
      )
      expect(retried).toMatchObject({ match: { status: 'completed' } })
      expect((await getSessionRecord(runtime.sessionNamespace, lobby.id))?.phase).toBe('reported')
      expect(await db.select().from(playerRatingEvents)).toHaveLength(4)
    } finally {
      sqlite.close()
    }
  })

  test('resolve accepts winner mention for 1v1 moderation', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      await seedThreeCompletedDuels(db)
      await db.update(matches).set({ status: 'active', completedAt: null }).where(eq(matches.id, 'm1'))
      await db
        .update(matchParticipants)
        .set({
          placement: null,
          ratingBeforeMu: null,
          ratingBeforeSigma: null,
          ratingAfterMu: null,
          ratingAfterSigma: null,
        })
        .where(eq(matchParticipants.matchId, 'm1'))

      const result = await resolveMatchByModerator(
        db,
        kv,
        {
          matchId: 'm1',
          placements: '<@p2>',
          resolvedAt: 10_000,
        },
        directTerminalOptions,
      )

      expect(result).not.toHaveProperty('error')
      if ('error' in result) return

      const resolvedM1 = await db
        .select({ playerId: matchParticipants.playerId, placement: matchParticipants.placement })
        .from(matchParticipants)
        .where(eq(matchParticipants.matchId, 'm1'))

      const m1P1 = resolvedM1.find(row => row.playerId === 'p1')
      const m1P2 = resolvedM1.find(row => row.playerId === 'p2')
      expect(m1P1?.placement).toBe(2)
      expect(m1P2?.placement).toBe(1)
    } finally {
      sqlite.close()
    }
  })

  test('report rejects FFA users not in the match', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      await seedActiveFfaMatch(db)

      const result = await reportMatch(
        db,
        kv,
        {
          matchId: 'ffa1',
          reporterId: 'p1',
          placements: '<@p1>\n<@p2>\n<@p3>\n<@p4>\n<@p5>\n<@p6>\n<@outsider>',
        },
        directTerminalOptions,
      )

      expect('error' in result).toBe(true)
      if (!('error' in result)) return
      expect(result.error).toContain('is not part of match')
    } finally {
      sqlite.close()
    }
  })

  test('report allows a non-host participant to report an active match', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      await seedActiveFfaMatch(db)

      const result = await reportMatch(
        db,
        kv,
        {
          matchId: 'ffa1',
          reporterId: 'p2',
          placements: '<@p1>\n<@p2>\n<@p3>\n<@p4>\n<@p5>\n<@p6>',
        },
        directTerminalOptions,
      )

      expect(result).not.toHaveProperty('error')
      if ('error' in result) return
      expect(result.match.status).toBe('completed')
    } finally {
      sqlite.close()
    }
  })

  test('report resolves Permanent Ally FFA placements from adjacent player clicks', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      await seedActivePermanentAllyFfaMatch(db)

      const result = await reportMatch(
        db,
        kv,
        {
          matchId: 'ffa-pa',
          reporterId: 'p2',
          placements: '<@p3>\n<@p4>\n<@p1>\n<@p2>\n<@p5>\n<@p6>',
        },
        directTerminalOptions,
      )

      expect(result).not.toHaveProperty('error')
      if ('error' in result) return

      const placementByPlayer = new Map(
        result.participants.map(participant => [participant.playerId, participant.placement]),
      )
      expect(placementByPlayer.get('p3')).toBe(1)
      expect(placementByPlayer.get('p4')).toBe(1)
      expect(placementByPlayer.get('p1')).toBe(2)
      expect(placementByPlayer.get('p2')).toBe(2)
      expect(placementByPlayer.get('p5')).toBe(3)
      expect(placementByPlayer.get('p6')).toBe(3)
      expect(result.participants.every(participant => participant.team == null)).toBe(true)

      expect(displayDelta(result.participants, 'p1')).toBeCloseTo(displayDelta(result.participants, 'p2'), 10)
      expect(displayDelta(result.participants, 'p3')).toBeCloseTo(displayDelta(result.participants, 'p4'), 10)
      expect(displayDelta(result.participants, 'p5')).toBeCloseTo(displayDelta(result.participants, 'p6'), 10)
    } finally {
      sqlite.close()
    }
  })

  test('report rejects one-click-per-team Permanent Ally FFA placements', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      await seedActivePermanentAllyFfaMatch(db)

      const result = await reportMatch(
        db,
        kv,
        {
          matchId: 'ffa-pa',
          reporterId: 'p2',
          placements: '<@p3>\n<@p1>\n<@p5>',
        },
        directTerminalOptions,
      )

      expect('error' in result).toBe(true)
      if (!('error' in result)) return
      expect(result.error).toContain('include every player exactly once')
    } finally {
      sqlite.close()
    }
  })

  test('report resolves ordered team placements for multi-team 2v2 matches', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()

    try {
      await insertRunningRpSeason(db)
      await seedActiveMultiTeamDuoMatch(db)

      const result = await reportMatch(
        db,
        kv,
        {
          matchId: 'duo-multi-active',
          reporterId: 'p1',
          placements: '<@p5>\n<@p1>\n<@p3>',
        },
        directTerminalOptions,
      )

      expect(result).not.toHaveProperty('error')
      if ('error' in result) return
      expect(result.match.status).toBe('completed')

      const resolved = await db
        .select({ playerId: matchParticipants.playerId, placement: matchParticipants.placement })
        .from(matchParticipants)
        .where(eq(matchParticipants.matchId, 'duo-multi-active'))

      expect(resolved.find(row => row.playerId === 'p5')?.placement).toBe(1)
      expect(resolved.find(row => row.playerId === 'p6')?.placement).toBe(1)
      expect(resolved.find(row => row.playerId === 'p1')?.placement).toBe(2)
      expect(resolved.find(row => row.playerId === 'p2')?.placement).toBe(2)
      expect(resolved.find(row => row.playerId === 'p3')?.placement).toBe(3)
      expect(resolved.find(row => row.playerId === 'p4')?.placement).toBe(3)
    } finally {
      sqlite.close()
    }
  })
})

async function seedThreeCompletedDuels(db: any): Promise<void> {
  await db.insert(players).values([
    { id: 'p1', displayName: 'P1', avatarUrl: null, createdAt: 1 },
    { id: 'p2', displayName: 'P2', avatarUrl: null, createdAt: 1 },
  ])

  await db.insert(matches).values([
    {
      id: 'm1',
      gameMode: '1v1',
      status: 'completed',
      createdAt: 1000,
      completedAt: 2000,
      seasonId: 's9',
      draftData: null,
    },
    {
      id: 'm2',
      gameMode: '1v1',
      status: 'completed',
      createdAt: 3000,
      completedAt: 4000,
      seasonId: 's9',
      draftData: null,
    },
    {
      id: 'm3',
      gameMode: '1v1',
      status: 'completed',
      createdAt: 5000,
      completedAt: 6000,
      seasonId: 's9',
      draftData: null,
    },
  ])

  await db.insert(matchParticipants).values([
    // m1: p1 beats p2
    {
      matchId: 'm1',
      playerId: 'p1',
      team: 0,
      civId: 'rome',
      placement: 1,
      ratingBeforeMu: 25,
      ratingBeforeSigma: 8.333,
      ratingAfterMu: 27,
      ratingAfterSigma: 7.9,
    },
    {
      matchId: 'm1',
      playerId: 'p2',
      team: 1,
      civId: 'greece',
      placement: 2,
      ratingBeforeMu: 25,
      ratingBeforeSigma: 8.333,
      ratingAfterMu: 23,
      ratingAfterSigma: 7.9,
    },

    // m2: p1 beats p2 again
    {
      matchId: 'm2',
      playerId: 'p1',
      team: 0,
      civId: 'india',
      placement: 1,
      ratingBeforeMu: 27,
      ratingBeforeSigma: 7.9,
      ratingAfterMu: 28,
      ratingAfterSigma: 7.5,
    },
    {
      matchId: 'm2',
      playerId: 'p2',
      team: 1,
      civId: 'japan',
      placement: 2,
      ratingBeforeMu: 23,
      ratingBeforeSigma: 7.9,
      ratingAfterMu: 22,
      ratingAfterSigma: 7.5,
    },

    // m3: p2 beats p1
    {
      matchId: 'm3',
      playerId: 'p1',
      team: 0,
      civId: 'france',
      placement: 2,
      ratingBeforeMu: 28,
      ratingBeforeSigma: 7.5,
      ratingAfterMu: 26,
      ratingAfterSigma: 7.2,
    },
    {
      matchId: 'm3',
      playerId: 'p2',
      team: 1,
      civId: 'china',
      placement: 1,
      ratingBeforeMu: 22,
      ratingBeforeSigma: 7.5,
      ratingAfterMu: 24,
      ratingAfterSigma: 7.2,
    },
  ])
}

async function seedCompletedDuelWithRatingEvents(db: any): Promise<void> {
  const seats = [
    { playerId: 'p1', displayName: 'P1', avatarUrl: null, team: 0 },
    { playerId: 'p2', displayName: 'P2', avatarUrl: null, team: 1 },
  ]
  await db.insert(players).values([
    { id: 'p1', displayName: 'P1', avatarUrl: null, createdAt: 1 },
    { id: 'p2', displayName: 'P2', avatarUrl: null, createdAt: 1 },
  ])
  await db.insert(matches).values({
    id: 'sub-duel',
    gameMode: '1v1',
    status: 'active',
    createdAt: 1_000,
    seasonId: 's9',
    draftData: buildStoredDraftData(
      'sub-duel',
      seats,
      ['rome', 'greece'],
      [{ civId: 'aztec', seatIndex: 0, stepIndex: 0 }],
    ),
  })
  await db.insert(matchParticipants).values([
    { matchId: 'sub-duel', playerId: 'p1', team: 0, civId: 'rome' },
    { matchId: 'sub-duel', playerId: 'p2', team: 1, civId: 'greece' },
  ])
  await db.insert(matchBans).values({ matchId: 'sub-duel', civId: 'aztec', bannedBy: 'p1', phase: 0 })
  await reportForFixture(db, 'sub-duel', 'p1')
}

async function reportForFixture(db: any, matchId: string, winnerId: string): Promise<void> {
  const reported = await reportMatch(
    db,
    createTestKv(),
    { matchId, reporterId: winnerId, placements: `<@${winnerId}>` },
    { allowDirectTerminalWriteForTests: true },
  )
  if ('error' in reported) throw new Error(reported.error)
}

async function seedCompletedDuoForSub(db: any): Promise<void> {
  const seats = [
    { playerId: 'p1', displayName: 'P1', avatarUrl: null, team: 0 },
    { playerId: 'p3', displayName: 'P3', avatarUrl: null, team: 1 },
    { playerId: 'p2', displayName: 'P2', avatarUrl: null, team: 0 },
    { playerId: 'p4', displayName: 'P4', avatarUrl: null, team: 1 },
  ]
  await db.insert(players).values(
    ['p1', 'p2', 'p3', 'p4'].map(playerId => ({
      id: playerId,
      displayName: playerId.toUpperCase(),
      avatarUrl: null,
      createdAt: 1,
    })),
  )
  await db.insert(matches).values({
    id: 'sub-duo',
    gameMode: '2v2',
    status: 'active',
    createdAt: 1_000,
    seasonId: 's9',
    draftData: buildStoredDraftData('sub-duo', seats, ['rome', 'india', 'greece', 'china']),
  })
  await db.insert(matchParticipants).values([
    { matchId: 'sub-duo', playerId: 'p1', team: 0, civId: 'rome' },
    { matchId: 'sub-duo', playerId: 'p3', team: 1, civId: 'india' },
    { matchId: 'sub-duo', playerId: 'p2', team: 0, civId: 'greece' },
    { matchId: 'sub-duo', playerId: 'p4', team: 1, civId: 'china' },
  ])
  await reportForFixture(db, 'sub-duo', 'p1')
}

async function seedActiveDraftCompleteDuelForSub(db: any): Promise<void> {
  const seats = [
    { playerId: 'p1', displayName: 'P1', avatarUrl: null, team: 0 },
    { playerId: 'p2', displayName: 'P2', avatarUrl: null, team: 1 },
  ]
  await db.insert(players).values([
    { id: 'p1', displayName: 'P1', avatarUrl: null, createdAt: 1 },
    { id: 'p2', displayName: 'P2', avatarUrl: null, createdAt: 1 },
  ])
  await db.insert(matches).values({
    id: 'sub-active',
    gameMode: '1v1',
    status: 'active',
    createdAt: 1_000,
    completedAt: null,
    seasonId: 's9',
    draftData: buildStoredDraftData('sub-active', seats, ['rome', 'greece']),
  })
  await db.insert(matchParticipants).values([
    {
      matchId: 'sub-active',
      playerId: 'p1',
      team: 0,
      civId: 'rome',
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    },
    {
      matchId: 'sub-active',
      playerId: 'p2',
      team: 1,
      civId: 'greece',
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    },
  ])
}

function buildStoredDraftData(
  matchId: string,
  seats: Array<{ playerId: string; displayName: string; avatarUrl: string | null; team?: number }>,
  civIds: string[],
  bans: Array<{ civId: string; seatIndex: number; stepIndex: number }> = [],
): string {
  return JSON.stringify({
    completedAt: 2_000,
    hostId: seats[0]?.playerId,
    leaderDataVersion: 'live',
    mapVoteResult: null,
    redDeath: false,
    civBlitz: false,
    permanentAlly: false,
    hiddenDraft: false,
    state: {
      matchId,
      formatId: 'test-draft',
      seats,
      steps: [],
      currentStepIndex: -1,
      submissions: {},
      bans,
      picks: civIds.map((civId, seatIndex) => ({ civId, seatIndex, stepIndex: seatIndex })),
      availableCivIds: [],
      duplicateFactions: false,
      status: 'complete',
      cancelReason: null,
      pendingBlindBans: [],
    },
  })
}

async function endSeasonForTest(db: Database, endsAt: number) {
  await db
    .update(seasons)
    .set({ active: false, endsAt, reportingDeadline: endsAt + SEASON_REPORTING_WINDOW_MS })
    .where(eq(seasons.id, 's9'))
}

async function seedActiveRemapSource(db: Database) {
  const civIds = getLeaders('live')
    .slice(0, 2)
    .map(leader => leader.id)
  const seats = [
    { playerId: 'p2', displayName: 'P2', avatarUrl: null, team: 1 },
    { playerId: 'p1', displayName: 'P1', avatarUrl: null, team: 0 },
  ]
  await db
    .insert(players)
    .values(seats.map(seat => ({ id: seat.playerId, displayName: seat.displayName, createdAt: 1 })))
  await db.insert(matches).values({
    id: 'first-game',
    gameMode: '1v1',
    status: 'active',
    createdAt: 1_000,
    seasonId: 's9',
    draftData: JSON.stringify({
      ...JSON.parse(buildStoredDraftData('first-game', seats, civIds)),
      hostId: 'p1',
      leaderDataVersion: 'beta',
      mapVoteResult: { mapType: 'continents', mapScript: 'continents', winningSeatCount: 2 },
    }),
  })
  await db.insert(matchParticipants).values(
    seats
      .map((seat, index) => ({
        matchId: 'first-game',
        playerId: seat.playerId,
        team: seat.team,
        civId: civIds[index],
      }))
      .reverse(),
  )
}

function buildManualPlayers(leaderIds: string[]) {
  return leaderIds.map((civId, index) => ({
    playerId: `p${index + 1}`,
    displayName: `P${index + 1}`,
    avatarUrl: null,
    civId,
  }))
}

function displayDelta(
  participants: Array<{
    playerId: string
    ratingBeforeMu: number | null
    ratingBeforeSigma: number | null
    ratingAfterMu: number | null
    ratingAfterSigma: number | null
  }>,
  playerId: string,
): number {
  const participant = participants.find(row => row.playerId === playerId)
  expect(typeof participant?.ratingBeforeMu).toBe('number')
  expect(typeof participant?.ratingBeforeSigma).toBe('number')
  expect(typeof participant?.ratingAfterMu).toBe('number')
  expect(typeof participant?.ratingAfterSigma).toBe('number')
  return (
    displayRating(participant!.ratingAfterMu!, participant!.ratingAfterSigma!) -
    displayRating(participant!.ratingBeforeMu!, participant!.ratingBeforeSigma!)
  )
}

async function seedActiveFfaMatch(db: any): Promise<void> {
  await db.insert(players).values([
    { id: 'p1', displayName: 'P1', avatarUrl: null, createdAt: 1 },
    { id: 'p2', displayName: 'P2', avatarUrl: null, createdAt: 1 },
    { id: 'p3', displayName: 'P3', avatarUrl: null, createdAt: 1 },
    { id: 'p4', displayName: 'P4', avatarUrl: null, createdAt: 1 },
    { id: 'p5', displayName: 'P5', avatarUrl: null, createdAt: 1 },
    { id: 'p6', displayName: 'P6', avatarUrl: null, createdAt: 1 },
  ])

  await db.insert(matches).values({
    id: 'ffa1',
    gameMode: 'ffa',
    status: 'active',
    createdAt: 1000,
    completedAt: null,
    seasonId: 's9',
    draftData: JSON.stringify({ completedAt: 1000, permanentAlly: false }),
  })

  await db.insert(matchParticipants).values([
    {
      matchId: 'ffa1',
      playerId: 'p1',
      team: null,
      civId: 'rome',
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    },
    {
      matchId: 'ffa1',
      playerId: 'p2',
      team: null,
      civId: 'greece',
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    },
    {
      matchId: 'ffa1',
      playerId: 'p3',
      team: null,
      civId: 'india',
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    },
    {
      matchId: 'ffa1',
      playerId: 'p4',
      team: null,
      civId: 'china',
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    },
    {
      matchId: 'ffa1',
      playerId: 'p5',
      team: null,
      civId: 'japan',
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    },
    {
      matchId: 'ffa1',
      playerId: 'p6',
      team: null,
      civId: 'france',
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    },
  ])
}

async function seedActivePermanentAllyFfaMatch(db: any): Promise<void> {
  await db.insert(players).values([
    { id: 'p1', displayName: 'P1', avatarUrl: null, createdAt: 1 },
    { id: 'p2', displayName: 'P2', avatarUrl: null, createdAt: 1 },
    { id: 'p3', displayName: 'P3', avatarUrl: null, createdAt: 1 },
    { id: 'p4', displayName: 'P4', avatarUrl: null, createdAt: 1 },
    { id: 'p5', displayName: 'P5', avatarUrl: null, createdAt: 1 },
    { id: 'p6', displayName: 'P6', avatarUrl: null, createdAt: 1 },
  ])

  await db.insert(matches).values({
    id: 'ffa-pa',
    gameMode: 'ffa',
    status: 'active',
    createdAt: 1000,
    completedAt: null,
    seasonId: 's9',
    draftData: JSON.stringify({ completedAt: 1000, permanentAlly: true }),
  })

  await db.insert(matchParticipants).values([
    {
      matchId: 'ffa-pa',
      playerId: 'p1',
      team: null,
      civId: 'rome',
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    },
    {
      matchId: 'ffa-pa',
      playerId: 'p2',
      team: null,
      civId: 'greece',
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    },
    {
      matchId: 'ffa-pa',
      playerId: 'p3',
      team: null,
      civId: 'india',
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    },
    {
      matchId: 'ffa-pa',
      playerId: 'p4',
      team: null,
      civId: 'china',
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    },
    {
      matchId: 'ffa-pa',
      playerId: 'p5',
      team: null,
      civId: 'japan',
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    },
    {
      matchId: 'ffa-pa',
      playerId: 'p6',
      team: null,
      civId: 'france',
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    },
  ])
}

async function seedActiveMultiTeamDuoMatch(db: any): Promise<void> {
  await db.insert(players).values([
    { id: 'p1', displayName: 'P1', avatarUrl: null, createdAt: 1 },
    { id: 'p2', displayName: 'P2', avatarUrl: null, createdAt: 1 },
    { id: 'p3', displayName: 'P3', avatarUrl: null, createdAt: 1 },
    { id: 'p4', displayName: 'P4', avatarUrl: null, createdAt: 1 },
    { id: 'p5', displayName: 'P5', avatarUrl: null, createdAt: 1 },
    { id: 'p6', displayName: 'P6', avatarUrl: null, createdAt: 1 },
  ])

  await db.insert(matches).values({
    id: 'duo-multi-active',
    gameMode: '2v2',
    status: 'active',
    createdAt: 1000,
    completedAt: null,
    seasonId: 's9',
    draftData: JSON.stringify({ completedAt: 1000 }),
  })

  await db.insert(matchParticipants).values([
    {
      matchId: 'duo-multi-active',
      playerId: 'p1',
      team: 0,
      civId: 'rome',
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    },
    {
      matchId: 'duo-multi-active',
      playerId: 'p2',
      team: 0,
      civId: 'greece',
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    },
    {
      matchId: 'duo-multi-active',
      playerId: 'p3',
      team: 1,
      civId: 'india',
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    },
    {
      matchId: 'duo-multi-active',
      playerId: 'p4',
      team: 1,
      civId: 'china',
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    },
    {
      matchId: 'duo-multi-active',
      playerId: 'p5',
      team: 2,
      civId: 'japan',
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    },
    {
      matchId: 'duo-multi-active',
      playerId: 'p6',
      team: 2,
      civId: 'france',
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    },
  ])
}

function failTerminalLifecycleForSession(namespace: DurableObjectNamespace, sessionId: string): DurableObjectNamespace {
  return {
    idFromName(name: string) {
      return namespace.idFromName(name)
    },
    get(id: DurableObjectId) {
      const stub = namespace.get(id)
      return {
        fetch(input: RequestInfo | URL, init?: RequestInit) {
          const request = input instanceof Request ? input : new Request(input, init)
          if (String(id) === sessionId && new URL(request.url).pathname === '/commands/session-lifecycle') {
            return Promise.resolve(
              new Response(JSON.stringify({ error: 'terminal lifecycle failed' }), {
                status: 503,
                headers: { 'Content-Type': 'application/json' },
              }),
            )
          }
          return stub.fetch(request)
        },
      } as DurableObjectStub
    },
  } as unknown as DurableObjectNamespace
}
