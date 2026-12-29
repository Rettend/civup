import type { SessionRecord } from '../../session-runtime/session-record.ts'
import type { DbBatchItem } from '../db/batch.ts'
import type {
  CancelMatchInput,
  CancelMatchResult,
  CorrectMatchLeadersInput,
  CorrectMatchLeadersResult,
  MatchLeaderCorrection,
  MatchPlayerSubstitution,
  ParticipantRow,
  ResolveMatchInput,
  ResolveMatchResult,
  SubstituteMatchPlayerInput,
  SubstituteMatchPlayerResult,
} from './types.ts'
import type { Database } from '@civup/db'
import type { DraftState } from '@civup/game'
import { and, eq, sql } from 'drizzle-orm'
import {
  matchBans,
  matches,
  matchParticipants,
  playerRatingEvents,
  players,
  seasonMatchReports,
  seasons,
} from '@civup/db'
import { allFactionIds, getLeaderIds, isTeamMode, parseGameMode } from '@civup/game'
import {
  claimSessionReport,
  getSessionRecord,
  releaseSessionReportClaim,
  runSessionTerminalLifecycleCommand,
  runSessionMatchMutation,
  substituteActiveSessionPlayer,
} from '../../session-runtime/session-do-client.ts'
import { runDbBatch } from '../db/batch.ts'
import {
  reconcileCivLeaderboardMatchContribution,
  removeCivLeaderboardMatchContribution,
} from '../leaderboard/civ-snapshot.ts'
import {
  reconcilePlayerCivStatMatchContribution,
  reconcilePlayerCivStatMatchContributionFromRows,
  removePlayerCivStatMatchContribution,
} from '../leaderboard/player-civ-stats.ts'
import { rebuildLeaderboardModeSnapshot } from '../leaderboard/snapshot.ts'
import { loadMatchOpponentTiers } from '../ranked/match-tiers.ts'
import { RATING_MAINTENANCE_MESSAGE, runUnbufferedRatingMutation } from '../season/maintenance.ts'
import { getSeasonMutationError, PAST_SEASON_MATCH_MESSAGE } from '../season/policy.ts'
import { prepareSeasonReplay } from '../season/replay.ts'
import { runAtomicSeasonBatch, seasonSourceGuard } from '../season/report.ts'
import {
  isMatchTournamentLinked,
  syncTournamentMatchAfterCancel,
  syncTournamentMatchAfterReport,
} from '../tournament/index.ts'
import {
  getLeaderDataVersionFromDraftData,
  getRedDeathFromDraftData,
  getStoredGameModeContext,
  isManualReportDraftData,
} from './draft-data.ts'
import { getPendingResultError } from './held-guard.ts'
import { parseModerationPlacements } from './placements.ts'
import {
  finalizeIsolatedSeasonReport,
  hydrateParticipantRowsForRatingEvents,
  usesIsolatedSeasonRatings,
} from './report.ts'

export interface MatchSessionLifecycleOptions {
  sessionNamespace?: DurableObjectNamespace | null
  allowDirectTerminalWriteForTests?: boolean
  rankedRoleGuildId?: string | null
  withinSession?: boolean
  admittedAt?: number
  preparedReplay?: Awaited<ReturnType<typeof prepareSeasonReplay>>
  effectReceipt?: { isApplied: () => Promise<boolean>; queries: DbBatchItem[] }
  localSession?: {
    read: () => Promise<SessionRecord | null>
    terminal: (command: { type: 'mark-reported' | 'cancel-session'; at: number }) => Promise<string | null>
    substitute: (input: SubstituteMatchPlayerInput, admittedAt?: number) => Promise<SubstituteMatchPlayerResult>
  }
}

interface MatchBanRow {
  matchId: string
  civId: string
  bannedBy: string
  phase: number
}

async function withRatingMutation<T>(
  db: Database,
  matchId: string,
  task: () => Promise<T>,
): Promise<T | { error: string }> {
  // Read the pending row before any match state: the drain deletes it after committing the result.
  const result = await runUnbufferedRatingMutation(
    db,
    matchId,
    async () => (await getPendingResultError(db, matchId)) ?? task(),
  )
  if (result && typeof result === 'object' && 'error' in result && result.error === RATING_MAINTENANCE_MESSAGE)
    return (await getPendingResultError(db, matchId)) ?? result
  return result
}

export function resolveMatchByModerator(
  ...args: Parameters<typeof resolveMatchByModeratorImpl>
): Promise<ResolveMatchResult> {
  const options = args[3]
  if (!options?.sessionNamespace && !options?.withinSession && !options?.allowDirectTerminalWriteForTests)
    return Promise.resolve({ error: 'Match changes are unavailable right now.' })
  if (options?.sessionNamespace && !options.withinSession && !options.allowDirectTerminalWriteForTests)
    return runSessionMatchMutation(options.sessionNamespace, args[2].matchId, {
      action: 'resolve',
      input: args[2],
      rankedRoleGuildId: options.rankedRoleGuildId,
    })
  return withRatingMutation(args[0], args[2].matchId, () => resolveMatchByModeratorImpl(...args))
}
export function cancelMatchByModerator(
  ...args: Parameters<typeof cancelMatchByModeratorImpl>
): Promise<CancelMatchResult> {
  const options = args[3]
  if (!options?.sessionNamespace && !options?.withinSession && !options?.allowDirectTerminalWriteForTests)
    return Promise.resolve({ error: 'Match changes are unavailable right now.' })
  if (options?.sessionNamespace && !options.withinSession && !options.allowDirectTerminalWriteForTests)
    return runSessionMatchMutation(options.sessionNamespace, args[2].matchId, {
      action: 'cancel',
      input: args[2],
      rankedRoleGuildId: options.rankedRoleGuildId,
    })
  return withRatingMutation(args[0], args[2].matchId, () => cancelMatchByModeratorImpl(...args))
}
export function correctMatchLeadersByModerator(
  ...args: Parameters<typeof correctMatchLeadersByModeratorImpl>
): Promise<CorrectMatchLeadersResult> {
  const options = args[2]
  if (!options?.sessionNamespace && !options?.withinSession && !options?.allowDirectTerminalWriteForTests)
    return Promise.resolve({ error: 'Match changes are unavailable right now.' })
  if (options?.sessionNamespace && !options.withinSession && !options.allowDirectTerminalWriteForTests)
    return runSessionMatchMutation(options.sessionNamespace, args[1].matchId, {
      action: 'leaders',
      input: args[1],
      rankedRoleGuildId: options.rankedRoleGuildId,
    })
  return withRatingMutation(args[0], args[1].matchId, () => correctMatchLeadersByModeratorImpl(...args))
}
export function substituteMatchPlayerByModerator(
  ...args: Parameters<typeof substituteMatchPlayerByModeratorImpl>
): Promise<SubstituteMatchPlayerResult> {
  const options = args[3]
  if (!options?.sessionNamespace && !options?.withinSession && !options?.allowDirectTerminalWriteForTests)
    return Promise.resolve({ error: 'Match changes are unavailable right now.' })
  if (options?.sessionNamespace && !options.withinSession && !options.allowDirectTerminalWriteForTests)
    return runSessionMatchMutation(options.sessionNamespace, args[2].matchId, {
      action: 'substitute',
      input: args[2],
      rankedRoleGuildId: options.rankedRoleGuildId,
    })
  return withRatingMutation(args[0], args[2].matchId, () => substituteMatchPlayerByModeratorImpl(...args))
}

async function resolveMatchByModeratorImpl(
  db: Database,
  kv: KVNamespace,
  input: ResolveMatchInput,
  options: MatchSessionLifecycleOptions = {},
): Promise<ResolveMatchResult> {
  const [match] = await db.select().from(matches).where(eq(matches.id, input.matchId)).limit(1)

  if (!match) return { error: `Match **${input.matchId}** not found.` }
  if (match.status === 'drafting') {
    return { error: `Match **${input.matchId}** is still drafting and cannot be resolved yet.` }
  }
  const seasonError = await getSeasonMutationError(
    db,
    match,
    match.status === 'active' ? 'first-report' : 'correction',
    options.admittedAt ?? Date.now(),
    null,
    true,
  )
  if (seasonError) return { error: seasonError }

  const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, input.matchId))

  if (participants.length === 0) return { error: `Match **${input.matchId}** has no participants.` }

  const gameContext = getStoredGameModeContext(match.gameMode, match.draftData)
  if (!gameContext) return { error: `Match **${input.matchId}** has unsupported game mode: ${match.gameMode}.` }
  const tournamentLinked = await isMatchTournamentLinked(db, input.matchId)

  const previousStatus = match.status

  const sessionValidationError = await validateReportableSession(db, options, input.matchId)
  if (sessionValidationError) return { error: sessionValidationError }

  const parsedPlacements = parseModerationPlacements(gameContext.mode, input.placements, participants, {
    permanentAlly: gameContext.permanentAlly,
  })
  if ('error' in parsedPlacements) return parsedPlacements

  const leaderboardMode = gameContext.leaderboardMode
  if (leaderboardMode && !tournamentLinked) {
    if (!match.seasonId || !(await usesIsolatedSeasonRatings(db, match.seasonId)))
      return { error: PAST_SEASON_MATCH_MESSAGE }
    const [priorReport] = await db
      .select()
      .from(seasonMatchReports)
      .where(eq(seasonMatchReports.matchId, match.id))
      .limit(1)
    const restoring = priorReport?.cancelledAt != null
    if ((match.status === 'active' || match.status === 'cancelled') && !restoring) {
      // Cancelled sessions reject participant report claims. Moderator resolution
      // uses the guarded first-report transaction and terminal lifecycle command.
      const claim =
        options.sessionNamespace && match.status === 'active' && !isManualReportDraftData(match.draftData)
          ? await claimSessionReport(options.sessionNamespace, match.id, { matchId: match.id })
          : null
      if (claim && !claim.claimed) return { error: 'The match already has a report in progress or has been reported.' }
      try {
        const [current] = await db
          .select({ draftData: matches.draftData })
          .from(matches)
          .where(eq(matches.id, match.id))
        if (!current || current.draftData !== match.draftData)
          return { error: 'The match roster changed. Review the players and resolve again.' }
        const [savedReport] = await db
          .select()
          .from(seasonMatchReports)
          .where(eq(seasonMatchReports.matchId, match.id))
          .limit(1)
        if (savedReport) {
          const reported = await finalizeIsolatedSeasonReport(db, match, participants, null, options)
          if ('error' in reported) return reported
          return {
            match: reported.match,
            participants: reported.participants,
            previousStatus,
            recalculatedMatchIds: [],
            historicalSeason: reported.historicalSeason,
          }
        }
        const corrected = participants.map(row => ({
          ...row,
          placement: parsedPlacements.placementsByPlayer.get(row.playerId)!,
        }))
        await runAtomicSeasonBatch(
          db,
          corrected.map(row =>
            db
              .update(matchParticipants)
              .set({ placement: row.placement })
              .where(and(eq(matchParticipants.matchId, row.matchId), eq(matchParticipants.playerId, row.playerId))),
          ),
        )
        const reported = await finalizeIsolatedSeasonReport(
          db,
          match,
          corrected,
          null,
          { ...options, acceptedAt: claim?.claim.acceptedAt ?? Date.now() },
          await loadMatchOpponentTiers(
            db,
            kv,
            options.rankedRoleGuildId,
            corrected.map(row => row.playerId),
          ),
          match.status === 'cancelled',
        )
        if ('error' in reported) return reported
        return {
          match: reported.match,
          participants: reported.participants,
          previousStatus,
          recalculatedMatchIds: [match.id],
          historicalSeason: reported.historicalSeason,
        }
      } finally {
        if (claim?.claimed) await releaseSessionReportClaim(options.sessionNamespace, claim.claim.matchId, claim.claim)
      }
    }
    try {
      const replay =
        options.preparedReplay ??
        (await prepareSeasonReplay(
          db,
          match.seasonId,
          {
            matchId: match.id,
            restore: restoring,
            participants: participants.map(row => ({
              ...row,
              placement: parsedPlacements.placementsByPlayer.get(row.playerId)!,
            })),
          },
          input.resolvedAt,
        ))
      await runAtomicSeasonBatch(db, replay.queries)
      const updatedParticipants = await db
        .select()
        .from(matchParticipants)
        .where(eq(matchParticipants.matchId, match.id))
      if (restoring) {
        const reported = await finalizeIsolatedSeasonReport(db, match, updatedParticipants, null, options)
        if ('error' in reported) return reported
        await rebuildLeaderboardModeSnapshot(db, kv, leaderboardMode)
        return {
          match: reported.match,
          participants: reported.participants,
          previousStatus,
          recalculatedMatchIds: replay.matchIds,
        }
      }
      await reconcileCivLeaderboardMatchContribution(db, match.id)
      await reconcilePlayerCivStatMatchContributionFromRows(db, match, updatedParticipants)
      await rebuildLeaderboardModeSnapshot(db, kv, leaderboardMode)
      return {
        match,
        participants: await hydrateParticipantRowsForRatingEvents(db, match, updatedParticipants),
        previousStatus,
        recalculatedMatchIds: replay.matchIds,
      }
    } catch (error) {
      console.error(`Failed to correct season result for ${match.id}:`, error)
      return { error: 'Could not confirm the result change. Check the match before trying again.' }
    }
  }
  const applyQueries: DbBatchItem[] = []
  for (const participant of participants) {
    const placement = parsedPlacements.placementsByPlayer.get(participant.playerId)
    if (placement == null) return { error: `Failed to resolve placement for <@${participant.playerId}>.` }

    applyQueries.push(
      db
        .update(matchParticipants)
        .set(
          tournamentLinked
            ? {
                placement,
                ratingBeforeMu: null,
                ratingBeforeSigma: null,
                ratingAfterMu: null,
                ratingAfterSigma: null,
              }
            : { placement },
        )
        .where(and(eq(matchParticipants.matchId, input.matchId), eq(matchParticipants.playerId, participant.playerId))),
    )
  }

  await runDbBatch(db, applyQueries)
  const lifecycleError = await runTerminalSessionCommand(db, options, input.matchId, {
    type: 'mark-reported',
    at: input.resolvedAt,
  })
  if (lifecycleError) {
    const rollbackError = await rollbackParticipantRowsAfterLifecycleFailure(db, options, input.matchId, participants)
    if (rollbackError) return { error: `${lifecycleError} Automatic rollback also failed: ${rollbackError}` }
    return { error: lifecycleError }
  }
  if (tournamentLinked) await syncTournamentMatchAfterReport(db, input.matchId)

  const [updatedMatch] = await db.select().from(matches).where(eq(matches.id, input.matchId)).limit(1)
  if (!updatedMatch) return { error: `Match **${input.matchId}** not found after resolving.` }

  const updatedParticipants = await db
    .select()
    .from(matchParticipants)
    .where(eq(matchParticipants.matchId, input.matchId))

  if (tournamentLinked) {
    await removeCivLeaderboardMatchContribution(db, input.matchId)
    await removePlayerCivStatMatchContribution(db, input.matchId)
  } else {
    await reconcileCivLeaderboardMatchContribution(db, input.matchId)
    await reconcilePlayerCivStatMatchContributionFromRows(db, updatedMatch, updatedParticipants)
  }

  return {
    match: updatedMatch,
    participants: updatedParticipants,
    previousStatus,
    recalculatedMatchIds: [],
  }
}

async function correctMatchLeadersByModeratorImpl(
  db: Database,
  input: CorrectMatchLeadersInput,
  options: MatchSessionLifecycleOptions = {},
): Promise<CorrectMatchLeadersResult> {
  const [match] = await db.select().from(matches).where(eq(matches.id, input.matchId)).limit(1)

  if (!match) return { error: `Match **${input.matchId}** not found.` }
  if (match.status !== 'completed')
    return { error: `Match **${input.matchId}** must be reported before leaders can be corrected.` }
  const seasonError = await getSeasonMutationError(
    db,
    match,
    'correction',
    options.admittedAt ?? Date.now(),
    null,
    true,
  )
  if (seasonError) return { error: seasonError }

  const hasLeader = typeof input.leaderId === 'string' && input.leaderId.trim().length > 0
  const hasSwapWith = typeof input.swapWithPlayerId === 'string' && input.swapWithPlayerId.trim().length > 0
  if (hasLeader === hasSwapWith) return { error: 'Provide exactly one of `leader` or `swap_with`.' }

  const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, input.matchId))

  if (participants.length === 0) return { error: `Match **${input.matchId}** has no participants.` }

  const participant = participants.find(candidate => candidate.playerId === input.playerId)
  if (!participant) return { error: `<@${input.playerId}> is not a participant in match **${input.matchId}**.` }

  const corrections: MatchLeaderCorrection[] = []
  if (hasLeader) {
    const leaderId = input.leaderId!.trim()
    const validCivIds = new Set(
      getRedDeathFromDraftData(match.draftData)
        ? allFactionIds
        : getLeaderIds(getLeaderDataVersionFromDraftData(match.draftData)),
    )
    if (!validCivIds.has(leaderId)) return { error: `Unknown leader: **${leaderId}**.` }
    corrections.push({
      playerId: participant.playerId,
      previousCivId: participant.civId,
      nextCivId: leaderId,
    })
  } else {
    const swapWithPlayerId = input.swapWithPlayerId!.trim()
    if (swapWithPlayerId === participant.playerId) return { error: '`swap_with` must be a different participant.' }
    const swapParticipant = participants.find(candidate => candidate.playerId === swapWithPlayerId)
    if (!swapParticipant) return { error: `<@${swapWithPlayerId}> is not a participant in match **${input.matchId}**.` }
    if (!participant.civId || !swapParticipant.civId)
      return { error: 'Both participants must already have leaders to swap.' }
    corrections.push(
      { playerId: participant.playerId, previousCivId: participant.civId, nextCivId: swapParticipant.civId },
      { playerId: swapParticipant.playerId, previousCivId: swapParticipant.civId, nextCivId: participant.civId },
    )
  }

  const applyQueries: DbBatchItem[] = []
  for (const correction of corrections) {
    if (correction.previousCivId === correction.nextCivId) continue
    applyQueries.push(
      db
        .update(matchParticipants)
        .set({ civId: correction.nextCivId })
        .where(and(eq(matchParticipants.matchId, input.matchId), eq(matchParticipants.playerId, correction.playerId))),
    )
  }

  const nextDraftData = applyLeaderCorrectionsToDraftData(match.draftData, match.gameMode, participants, corrections)
  if (nextDraftData !== match.draftData) {
    applyQueries.push(db.update(matches).set({ draftData: nextDraftData }).where(eq(matches.id, input.matchId)))
  }

  if (match.seasonId && (await usesIsolatedSeasonRatings(db, match.seasonId))) {
    await runAtomicSeasonBatch(db, [
      seasonSourceGuard(
        db,
        sql`exists(select 1 from ${seasons} where ${seasons.id} = ${match.seasonId} and ${seasons.active} = 1 and ${seasons.endsAt} is null and ${seasons.finalizedAt} is null)
        and exists(select 1 from ${matches} where ${matches.id} = ${match.id} and ${matches.status} = 'completed' and ${matches.draftData} is ${match.draftData})`,
      ),
      ...participants.map(row =>
        seasonSourceGuard(
          db,
          sql`exists(select 1 from ${matchParticipants} where ${matchParticipants.matchId} = ${match.id} and ${matchParticipants.playerId} = ${row.playerId} and ${matchParticipants.civId} is ${row.civId})`,
        ),
      ),
      ...applyQueries,
    ])
  } else await runDbBatch(db, applyQueries)

  const [updatedMatch] = await db.select().from(matches).where(eq(matches.id, input.matchId)).limit(1)
  if (!updatedMatch) return { error: `Match **${input.matchId}** not found after correcting leaders.` }

  const updatedParticipants = await db
    .select()
    .from(matchParticipants)
    .where(eq(matchParticipants.matchId, input.matchId))

  if (await isMatchTournamentLinked(db, input.matchId)) {
    await removeCivLeaderboardMatchContribution(db, input.matchId)
    await removePlayerCivStatMatchContribution(db, input.matchId)
  } else {
    await reconcileCivLeaderboardMatchContribution(db, input.matchId)
    await reconcilePlayerCivStatMatchContributionFromRows(db, updatedMatch, updatedParticipants)
  }

  return {
    match: updatedMatch,
    participants: updatedParticipants,
    previousStatus: match.status,
    recalculatedMatchIds: [],
    corrections,
  }
}

async function substituteMatchPlayerByModeratorImpl(
  db: Database,
  kv: KVNamespace,
  input: SubstituteMatchPlayerInput,
  options: MatchSessionLifecycleOptions = {},
): Promise<SubstituteMatchPlayerResult> {
  const playerId = input.playerId.trim()
  const subPlayer = {
    playerId: input.subPlayer.playerId.trim(),
    displayName: input.subPlayer.displayName.trim() || input.subPlayer.playerId.trim(),
    avatarUrl: input.subPlayer.avatarUrl ?? null,
  }
  if (!playerId) return { error: 'Provide a player to substitute.' }
  if (!subPlayer.playerId) return { error: 'Provide a substitute player.' }
  if (playerId === subPlayer.playerId) return { error: '`sub` must be a different player.' }

  const [match] = await db.select().from(matches).where(eq(matches.id, input.matchId)).limit(1)

  if (!match) return { error: `Match **${input.matchId}** not found.` }
  if (match.status !== 'active' && match.status !== 'completed') {
    return { error: `Match **${input.matchId}** must be draft-complete or reported before players can be substituted.` }
  }
  if (match.status === 'active' && !options.allowDirectTerminalWriteForTests) {
    if (options.localSession)
      return options.localSession.substitute({ ...input, playerId, subPlayer }, options.admittedAt)
    if (!options.sessionNamespace) return { error: 'Session runtime is required to substitute an active player.' }
    return substituteActiveSessionPlayer(options.sessionNamespace, input.matchId, { ...input, playerId, subPlayer })
  }
  const seasonError = await getSeasonMutationError(
    db,
    match,
    'correction',
    options.admittedAt ?? Date.now(),
    null,
    true,
  )
  if (seasonError) return { error: seasonError }

  const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, input.matchId))

  if (participants.length === 0) return { error: `Match **${input.matchId}** has no participants.` }
  const participant = participants.find(candidate => candidate.playerId === playerId)
  if (!participant) return { error: `<@${playerId}> is not a participant in match **${input.matchId}**.` }

  const draftSubstitution = buildDraftPlayerSubstitution(match.draftData, {
    matchId: input.matchId,
    playerId,
    subPlayer,
  })
  if ('error' in draftSubstitution) return draftSubstitution

  const participantRows = buildSubstitutedParticipantRows(input.matchId, participants, draftSubstitution)
  if ('error' in participantRows) return participantRows

  const substitutions = buildPlayerSubstitutionSummaries(draftSubstitution, participantRows.rows)
  const nextBanRows = buildMatchBanRowsFromDraftState(draftSubstitution.nextState)
  const tournamentLinked = await isMatchTournamentLinked(db, input.matchId)
  const gameContext = getStoredGameModeContext(match.gameMode, draftSubstitution.nextDraftData)
  if (!gameContext) return { error: `Match **${input.matchId}** has unsupported game mode: ${match.gameMode}.` }

  // An unreported match has no ratings yet, so only a reported one replays its season.
  if (!tournamentLinked && gameContext.leaderboardMode && match.status === 'completed') {
    if (!match.seasonId || !(await usesIsolatedSeasonRatings(db, match.seasonId)))
      return { error: PAST_SEASON_MATCH_MESSAGE }
    try {
      const replay =
        options.preparedReplay ??
        (await prepareSeasonReplay(
          db,
          match.seasonId,
          { matchId: match.id, participants: participantRows.rows },
          input.correctedAt,
        ))
      await runAtomicSeasonBatch(db, [
        db
          .insert(players)
          .values({
            id: subPlayer.playerId,
            displayName: subPlayer.displayName,
            avatarUrl: subPlayer.avatarUrl,
            createdAt: input.correctedAt,
          })
          .onConflictDoNothing(),
        ...replay.queries,
        db.delete(matchBans).where(eq(matchBans.matchId, match.id)),
        ...nextBanRows.map(row => db.insert(matchBans).values(row)),
        db.update(matches).set({ draftData: draftSubstitution.nextDraftData }).where(eq(matches.id, match.id)),
      ])
      const [updatedMatch] = await db.select().from(matches).where(eq(matches.id, match.id))
      const updatedParticipants = await db
        .select()
        .from(matchParticipants)
        .where(eq(matchParticipants.matchId, match.id))
      if (match.status === 'completed') {
        await reconcileCivLeaderboardMatchContribution(db, match.id)
        await reconcilePlayerCivStatMatchContributionFromRows(db, updatedMatch!, updatedParticipants)
        await rebuildLeaderboardModeSnapshot(db, kv, gameContext.leaderboardMode)
      }
      return {
        match: updatedMatch!,
        participants: updatedParticipants,
        previousStatus: match.status,
        recalculatedMatchIds: replay.matchIds,
        substitutions,
      }
    } catch (error) {
      console.error(`Failed to substitute player in season match ${match.id}:`, error)
      return { error: 'Could not confirm the player change. Check the player list before trying again.' }
    }
  }

  await runDbBatch(db, [
    seasonSourceGuard(
      db,
      sql`EXISTS(SELECT 1 FROM ${matches} WHERE id = ${match.id} AND status = ${match.status} AND draft_data IS ${match.draftData})`,
    ),
    db
      .insert(players)
      .values({
        id: subPlayer.playerId,
        displayName: subPlayer.displayName,
        avatarUrl: subPlayer.avatarUrl,
        createdAt: input.correctedAt,
      })
      .onConflictDoUpdate({
        target: players.id,
        set: { displayName: subPlayer.displayName, avatarUrl: subPlayer.avatarUrl },
      }),
    db.delete(matchParticipants).where(eq(matchParticipants.matchId, match.id)),
    ...participantRows.rows.map(row => db.insert(matchParticipants).values(toParticipantInsertRow(row))),
    db.delete(matchBans).where(eq(matchBans.matchId, match.id)),
    ...nextBanRows.map(row => db.insert(matchBans).values(row)),
    db.update(matches).set({ draftData: draftSubstitution.nextDraftData }).where(eq(matches.id, match.id)),
  ])

  const [updatedMatch] = await db.select().from(matches).where(eq(matches.id, input.matchId)).limit(1)
  if (!updatedMatch) return { error: `Match **${input.matchId}** not found after substituting player.` }

  const updatedParticipants = await db
    .select()
    .from(matchParticipants)
    .where(eq(matchParticipants.matchId, input.matchId))

  if (tournamentLinked) {
    await removeCivLeaderboardMatchContribution(db, input.matchId)
    await removePlayerCivStatMatchContribution(db, input.matchId)
  } else {
    await reconcileCivLeaderboardMatchContribution(db, input.matchId)
    await reconcilePlayerCivStatMatchContribution(db, input.matchId)
  }

  return {
    match: updatedMatch,
    participants: updatedParticipants,
    previousStatus: match.status,
    recalculatedMatchIds: [],
    substitutions,
  }
}

async function rollbackParticipantRowsAfterLifecycleFailure(
  db: Database,
  options: MatchSessionLifecycleOptions,
  matchId: string,
  participants: ParticipantRow[],
): Promise<string | null> {
  if (!(await shouldRollbackPreparedReportedMatch(options, matchId))) return null
  try {
    await runDbBatch(
      db,
      participants.map(participant =>
        db
          .update(matchParticipants)
          .set({
            placement: participant.placement,
            ratingBeforeMu: participant.ratingBeforeMu,
            ratingBeforeSigma: participant.ratingBeforeSigma,
            ratingAfterMu: participant.ratingAfterMu,
            ratingAfterSigma: participant.ratingAfterSigma,
          })
          .where(and(eq(matchParticipants.matchId, matchId), eq(matchParticipants.playerId, participant.playerId))),
      ),
    )
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

async function shouldRollbackPreparedReportedMatch(
  options: MatchSessionLifecycleOptions,
  matchId: string,
): Promise<boolean> {
  if (!options.sessionNamespace) return false
  try {
    const record = await getSessionRecord(options.sessionNamespace, matchId)
    if (!record) return false
    return record.phase === 'active' || record.phase === 'swap' || record.phase === 'cancelled'
  } catch {
    return false
  }
}

function applyLeaderCorrectionsToDraftData(
  draftData: string | null,
  gameMode: string,
  participants: ParticipantRow[],
  corrections: MatchLeaderCorrection[],
): string | null {
  if (!draftData || corrections.length === 0) return draftData

  let parsed: unknown
  try {
    parsed = JSON.parse(draftData)
  } catch {
    return draftData
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return draftData
  const state = (parsed as { state?: unknown }).state
  if (!state || typeof state !== 'object' || Array.isArray(state)) return draftData
  const draftState = state as DraftState
  if (!Array.isArray(draftState.seats) || !Array.isArray(draftState.picks)) return draftData

  const mode = parseGameMode(gameMode)
  if (!mode) return draftData

  const nextState: DraftState = {
    ...draftState,
    picks: draftState.picks.map(pick => ({ ...pick })),
  }
  const nextLeaderByPlayer = new Map(corrections.map(correction => [correction.playerId, correction.nextCivId]))
  let changed = false

  if (isTeamMode(mode)) {
    const playerToSeatIndex = new Map<string, number>()
    nextState.seats.forEach((seat, index) => playerToSeatIndex.set(seat.playerId, index))
    const orderedParticipants = [...participants].sort((left, right) => {
      const leftSeat = playerToSeatIndex.get(left.playerId) ?? Number.MAX_SAFE_INTEGER
      const rightSeat = playerToSeatIndex.get(right.playerId) ?? Number.MAX_SAFE_INTEGER
      return leftSeat - rightSeat
    })
    const picksByTeam = new Map<number, DraftState['picks']>()
    for (const pick of nextState.picks) {
      const team = nextState.seats[pick.seatIndex]?.team
      if (team == null) continue
      const picks = picksByTeam.get(team) ?? []
      picks.push(pick)
      picksByTeam.set(team, picks)
    }
    const teamPickOffsets = new Map<number, number>()
    for (const participant of orderedParticipants) {
      const team = participant.team
      if (team == null) continue
      const offset = teamPickOffsets.get(team) ?? 0
      const pick = picksByTeam.get(team)?.[offset]
      const nextLeaderId = nextLeaderByPlayer.get(participant.playerId)
      if (pick && nextLeaderId && pick.civId !== nextLeaderId) {
        pick.civId = nextLeaderId
        changed = true
      }
      teamPickOffsets.set(team, offset + 1)
    }
  } else {
    const pickBySeat = new Map(nextState.picks.map(pick => [pick.seatIndex, pick]))
    nextState.seats.forEach((seat, seatIndex) => {
      const nextLeaderId = nextLeaderByPlayer.get(seat.playerId)
      const pick = pickBySeat.get(seatIndex)
      if (pick && nextLeaderId && pick.civId !== nextLeaderId) {
        pick.civId = nextLeaderId
        changed = true
      }
    })
  }

  return changed ? JSON.stringify({ ...parsed, state: nextState }) : draftData
}

interface DraftPlayerSubstitutionUpdate {
  previousState: DraftState
  nextState: DraftState
  nextDraftData: string
  changedSeatIndexes: number[]
  removedPlayerIds: string[]
}

interface SubstitutePlayerIdentity {
  playerId: string
  displayName: string
  avatarUrl?: string | null
}

export function buildDraftPlayerSubstitution(
  draftData: string | null,
  input: {
    matchId: string
    playerId: string
    subPlayer: SubstitutePlayerIdentity
  },
): DraftPlayerSubstitutionUpdate | { error: string } {
  if (!draftData) return { error: `Match **${input.matchId}** has no stored draft data to substitute.` }

  let parsed: unknown
  try {
    parsed = JSON.parse(draftData)
  } catch {
    return { error: `Match **${input.matchId}** has invalid stored draft data.` }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: `Match **${input.matchId}** has invalid stored draft data.` }
  }

  const parsedRecord = parsed as Record<string, unknown>
  const state = parsedRecord.state
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    return { error: `Match **${input.matchId}** has no stored draft state to substitute.` }
  }

  const draftState = state as DraftState
  if (!Array.isArray(draftState.seats)) {
    return { error: `Match **${input.matchId}** has invalid stored draft seats.` }
  }

  const sourceSeatIndex = draftState.seats.findIndex(seat => seat.playerId === input.playerId)
  if (sourceSeatIndex < 0)
    return { error: `<@${input.playerId}> is not in the stored draft for match **${input.matchId}**.` }

  const subSeatIndex = draftState.seats.findIndex(seat => seat.playerId === input.subPlayer.playerId)
  if (subSeatIndex === sourceSeatIndex) return { error: '`sub` must be a different player.' }

  const nextSeats = draftState.seats.map(seat => ({ ...seat }))
  const sourceSeat = nextSeats[sourceSeatIndex]!
  const changedSeatIndexes = [sourceSeatIndex]
  const removedPlayerIds: string[] = []

  if (subSeatIndex >= 0) {
    const subSeat = nextSeats[subSeatIndex]!
    nextSeats[sourceSeatIndex] = withSeatPlayer(sourceSeat, subSeat)
    nextSeats[subSeatIndex] = withSeatPlayer(subSeat, sourceSeat)
    changedSeatIndexes.push(subSeatIndex)
  } else {
    nextSeats[sourceSeatIndex] = withSeatPlayer(sourceSeat, input.subPlayer)
    removedPlayerIds.push(input.playerId)
  }

  const duplicatePlayerId = findDuplicateSeatPlayerId(nextSeats)
  if (duplicatePlayerId) return { error: `<@${duplicatePlayerId}> would appear in the draft more than once.` }

  const nextState: DraftState = {
    ...draftState,
    seats: nextSeats,
  }
  const nextRecord: Record<string, unknown> = {
    ...parsedRecord,
    state: nextState,
  }
  if (parsedRecord.hostId === input.playerId && subSeatIndex < 0) {
    nextRecord.hostId = input.subPlayer.playerId
  }

  return {
    previousState: draftState,
    nextState,
    nextDraftData: JSON.stringify(nextRecord),
    changedSeatIndexes,
    removedPlayerIds,
  }
}

export function buildSubstitutedParticipantRows(
  matchId: string,
  participants: ParticipantRow[],
  substitution: DraftPlayerSubstitutionUpdate,
): { rows: ParticipantRow[] } | { error: string } {
  const previousSeatPlayerIds = new Set(substitution.previousState.seats.map(seat => seat.playerId))
  for (const participant of participants) {
    if (!previousSeatPlayerIds.has(participant.playerId)) {
      return { error: `<@${participant.playerId}> is a match participant but is missing from the stored draft.` }
    }
  }

  const participantByPlayerId = new Map<string, ParticipantRow>()
  for (const participant of participants) {
    if (participantByPlayerId.has(participant.playerId))
      return { error: `<@${participant.playerId}> appears in match **${matchId}** more than once.` }
    participantByPlayerId.set(participant.playerId, participant)
  }

  const rows: ParticipantRow[] = []
  for (let seatIndex = 0; seatIndex < substitution.previousState.seats.length; seatIndex++) {
    const previousSeat = substitution.previousState.seats[seatIndex]!
    const nextSeat = substitution.nextState.seats[seatIndex]!
    const participant = participantByPlayerId.get(previousSeat.playerId)
    if (!participant)
      return { error: `<@${previousSeat.playerId}> is in the stored draft but is missing from match participants.` }

    rows.push({
      matchId,
      playerId: nextSeat.playerId,
      team: nextSeat.team ?? null,
      civId: participant.civId,
      placement: participant.placement,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    })
  }

  const duplicatePlayerId = findDuplicateParticipantPlayerId(rows)
  if (duplicatePlayerId)
    return { error: `<@${duplicatePlayerId}> would appear in match **${matchId}** more than once.` }

  return { rows }
}

export function buildPlayerSubstitutionSummaries(
  substitution: DraftPlayerSubstitutionUpdate,
  rows: ParticipantRow[],
): MatchPlayerSubstitution[] {
  const uniqueSeatIndexes = [...new Set(substitution.changedSeatIndexes)]
  return uniqueSeatIndexes.map(seatIndex => {
    const previousSeat = substitution.previousState.seats[seatIndex]!
    const nextSeat = substitution.nextState.seats[seatIndex]!
    const row = rows[seatIndex]!
    return {
      seatIndex,
      previousPlayerId: previousSeat.playerId,
      nextPlayerId: nextSeat.playerId,
      team: row.team,
      civId: row.civId,
      placement: row.placement,
    }
  })
}

export function buildMatchBanRowsFromDraftState(state: DraftState): MatchBanRow[] {
  return state.bans
    .map(ban => {
      const seat = state.seats[ban.seatIndex]
      if (!seat) return null
      return {
        matchId: state.matchId,
        civId: ban.civId,
        bannedBy: seat.playerId,
        phase: ban.stepIndex,
      }
    })
    .filter((row): row is MatchBanRow => row != null)
}

function withSeatPlayer(
  seat: DraftState['seats'][number],
  player: SubstitutePlayerIdentity,
): DraftState['seats'][number] {
  return {
    ...seat,
    playerId: player.playerId,
    displayName: player.displayName,
    avatarUrl: player.avatarUrl ?? null,
  }
}

function findDuplicateSeatPlayerId(seats: DraftState['seats']): string | null {
  const seen = new Set<string>()
  for (const seat of seats) {
    if (seen.has(seat.playerId)) return seat.playerId
    seen.add(seat.playerId)
  }
  return null
}

function findDuplicateParticipantPlayerId(participants: ParticipantRow[]): string | null {
  const seen = new Set<string>()
  for (const participant of participants) {
    if (seen.has(participant.playerId)) return participant.playerId
    seen.add(participant.playerId)
  }
  return null
}

function toParticipantInsertRow(participant: ParticipantRow): typeof matchParticipants.$inferInsert {
  return {
    matchId: participant.matchId,
    playerId: participant.playerId,
    team: participant.team,
    civId: participant.civId,
    placement: participant.placement,
    ratingBeforeMu: participant.ratingBeforeMu,
    ratingBeforeSigma: participant.ratingBeforeSigma,
    ratingAfterMu: participant.ratingAfterMu,
    ratingAfterSigma: participant.ratingAfterSigma,
  }
}

async function validateReportableSession(
  db: Database,
  options: MatchSessionLifecycleOptions,
  matchId: string,
): Promise<string | null> {
  if (await isManualReportedMatch(db, matchId)) return null
  if (options.localSession) {
    const record = await options.localSession.read()
    return record && ['active', 'swap', 'reported', 'cancelled'].includes(record.phase)
      ? null
      : 'Finish the draft before changing the result.'
  }

  const { sessionNamespace } = options
  if (!sessionNamespace) {
    return options.allowDirectTerminalWriteForTests
      ? null
      : 'The bot cannot check this match. Ask a server admin to check it.'
  }
  try {
    const record = await getSessionRecord(sessionNamespace, matchId)
    if (!record) return `Session **${matchId}** not found.`
    if (record.phase === 'reported') return null
    if (record.phase !== 'active' && record.phase !== 'swap' && record.phase !== 'cancelled')
      return 'Finish the draft before changing the result.'
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

async function cancelMatchByModeratorImpl(
  db: Database,
  kv: KVNamespace,
  input: CancelMatchInput,
  options: MatchSessionLifecycleOptions = {},
): Promise<CancelMatchResult> {
  const [match] = await db.select().from(matches).where(eq(matches.id, input.matchId)).limit(1)

  if (!match) return { error: `Match **${input.matchId}** not found.` }
  const effectsApplied = (await options.effectReceipt?.isApplied()) ?? false
  if (!effectsApplied) {
    const seasonError = await getSeasonMutationError(
      db,
      match,
      match.status === 'active' ? 'unreported-cancellation' : 'correction',
      options.admittedAt ?? Date.now(),
      null,
      true,
    )
    if (seasonError) return { error: seasonError }
  }

  const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, input.matchId))

  if (participants.length === 0) return { error: `Match **${input.matchId}** has no participants.` }

  const previousStatus = match.status
  const tournamentLinked = await isMatchTournamentLinked(db, input.matchId)
  const context = getStoredGameModeContext(match.gameMode, match.draftData)
  if (!context) return { error: 'This match type is not supported.' }
  const clearParticipants = db
    .update(matchParticipants)
    .set({
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    })
    .where(eq(matchParticipants.matchId, match.id))
  if (!tournamentLinked && context.ranked && match.seasonId && (await usesIsolatedSeasonRatings(db, match.seasonId))) {
    let replayed: string[] = []
    try {
      const [report] = await db
        .select()
        .from(seasonMatchReports)
        .where(eq(seasonMatchReports.matchId, match.id))
        .limit(1)
      if (!effectsApplied && match.status === 'active') {
        if (
          report ||
          participants.some(row => row.placement != null || row.ratingAfterMu != null) ||
          (await matchHasRatingEvents(db, match.id))
        )
          return { error: 'Finish the saved report before cancelling its ratings.' }
      }
      if (
        !effectsApplied &&
        (match.status === 'completed' || match.status === 'cancelled') &&
        report?.cancelledAt == null
      ) {
        const replay =
          options.preparedReplay ??
          (await prepareSeasonReplay(db, match.seasonId, { matchId: match.id, cancel: true }, input.cancelledAt))
        await runAtomicSeasonBatch(db, [
          ...replay.queries,
          clearParticipants,
          ...(options.effectReceipt?.queries ?? []),
        ])
        replayed = replay.matchIds
      } else if (!effectsApplied)
        await runAtomicSeasonBatch(db, [clearParticipants, ...(options.effectReceipt?.queries ?? [])])
      const lifecycleError = await runTerminalSessionCommand(db, options, match.id, {
        type: 'cancel-session',
        at: input.cancelledAt,
        actorId: input.actorId,
        reason: input.reason,
      })
      if (lifecycleError) return { error: `${lifecycleError} Retry cancellation to finish the saved rating change.` }
      await removeCivLeaderboardMatchContribution(db, match.id)
      await removePlayerCivStatMatchContribution(db, match.id)
      const [updated] = await db.select().from(matches).where(eq(matches.id, match.id))
      const rows = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, match.id))
      if (replayed.length > 0 && context?.leaderboardMode)
        await rebuildLeaderboardModeSnapshot(db, kv, context.leaderboardMode)
      return { match: updated!, participants: rows, previousStatus, recalculatedMatchIds: replayed }
    } catch (error) {
      console.error(`Failed to cancel season match ${match.id}:`, error)
      return { error: 'Could not confirm the cancellation. Check the match before trying again.' }
    }
  }
  // Ratings only change inside a ranked season, so a reported ranked game outside one stays as it is.
  if (!tournamentLinked && context.leaderboardMode != null && previousStatus === 'completed')
    return { error: PAST_SEASON_MATCH_MESSAGE }

  if (!effectsApplied) await runDbBatch(db, [clearParticipants, ...(options.effectReceipt?.queries ?? [])])

  const lifecycleError = await runTerminalSessionCommand(db, options, input.matchId, {
    type: 'cancel-session',
    at: input.cancelledAt,
    actorId: input.actorId,
    reason: input.reason,
  })
  if (lifecycleError) return { error: lifecycleError }

  if (previousStatus === 'completed') {
    await removeCivLeaderboardMatchContribution(db, input.matchId)
    await removePlayerCivStatMatchContribution(db, input.matchId)
  }
  if (tournamentLinked) await syncTournamentMatchAfterCancel(db, input.matchId)

  const [updatedMatch] = await db.select().from(matches).where(eq(matches.id, input.matchId)).limit(1)

  const updatedParticipants = await db
    .select()
    .from(matchParticipants)
    .where(eq(matchParticipants.matchId, input.matchId))

  return {
    match: updatedMatch!,
    participants: updatedParticipants,
    previousStatus,
    recalculatedMatchIds: [],
  }
}

async function matchHasRatingEvents(db: Database, matchId: string): Promise<boolean> {
  const [event] = await db
    .select({ matchId: playerRatingEvents.matchId })
    .from(playerRatingEvents)
    .where(eq(playerRatingEvents.matchId, matchId))
    .limit(1)
  return event != null
}

async function runTerminalSessionCommand(
  db: Database,
  options: MatchSessionLifecycleOptions,
  matchId: string,
  command: { type: 'mark-reported' | 'cancel-session'; at: number; actorId?: string | null; reason?: string },
): Promise<string | null> {
  if (await isManualReportedMatch(db, matchId)) {
    await applyDirectTerminalCommand(db, matchId, command)
    return null
  }
  if (options.localSession) return options.localSession.terminal(command)

  const { sessionNamespace } = options
  if (sessionNamespace) {
    try {
      await runSessionTerminalLifecycleCommand(sessionNamespace, matchId, { ...command, matchId })
      return null
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }

  if (!options.allowDirectTerminalWriteForTests) {
    return 'The bot cannot close this match. Ask a server admin to check it.'
  }

  await applyDirectTerminalCommand(db, matchId, command)
  return null
}

async function isManualReportedMatch(db: Database, matchId: string): Promise<boolean> {
  const [match] = await db
    .select({ draftData: matches.draftData })
    .from(matches)
    .where(eq(matches.id, matchId))
    .limit(1)
  return isManualReportDraftData(match?.draftData ?? null)
}

async function applyDirectTerminalCommand(
  db: Database,
  matchId: string,
  command: { type: 'mark-reported' | 'cancel-session'; at: number },
): Promise<void> {
  const [match] = await db
    .select({ completedAt: matches.completedAt })
    .from(matches)
    .where(eq(matches.id, matchId))
    .limit(1)

  await db
    .update(matches)
    .set(
      command.type === 'mark-reported'
        ? { status: 'completed', completedAt: match?.completedAt ?? command.at }
        : { status: 'cancelled', completedAt: match?.completedAt ?? command.at },
    )
    .where(eq(matches.id, matchId))
  await db.delete(matchBans).where(eq(matchBans.matchId, matchId))
}
