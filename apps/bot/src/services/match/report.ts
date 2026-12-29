import type { MatchRow, ParticipantRow, ReportInput, ReportProcessingClaim, ReportResult } from './types.ts'
import type { Database } from '@civup/db'
import type { LeaderboardMode } from '@civup/game'
import type { FfaEntry, RatingPolicy, RatingUpdate, TeamInput } from '@civup/rating'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { heldMatchReports, matchBans, matches, matchParticipants, playerRatingEvents, seasons } from '@civup/db'
import { allFactionIds, getLeaderIds, isTeamMode } from '@civup/game'
import { calculateRatings, createRating, IMPORTED_GAME_EFFECTIVE_WEIGHT } from '@civup/rating'
import {
  claimSessionReport,
  getSessionRecord,
  getSessionReportClaimStatus,
  readSessionReportStatus,
  releaseSessionReportClaim,
  runSessionTerminalLifecycleCommand,
  runSessionMatchMutation,
} from '../../session-runtime/session-do-client.ts'
import { readDbBatch, runDbBatch } from '../db/batch.ts'
import {
  reconcileCivLeaderboardMatchContribution,
  removeCivLeaderboardMatchContribution,
} from '../leaderboard/civ-snapshot.ts'
import { markResultLeaderboardsChanged } from '../leaderboard/message.ts'
import {
  reconcilePlayerCivStatMatchContribution,
  reconcilePlayerCivStatMatchContributionFromRows,
  removePlayerCivStatMatchContribution,
} from '../leaderboard/player-civ-stats.ts'
import { refreshPlayerSummariesForMatch } from '../player-summary/projection.ts'
import { loadMatchOpponentTiers } from '../ranked/match-tiers.ts'
import { RATING_MAINTENANCE_MESSAGE, runUnbufferedRatingMutation } from '../season/maintenance.ts'
import { getSeasonMutationError, PAST_SEASON_MATCH_MESSAGE } from '../season/policy.ts'
import { prepareSeasonReport, runAtomicSeasonBatch } from '../season/report.ts'
import {
  isMatchTournamentLinked,
  selectTournamentMatchByMatchId,
  syncTournamentMatchAfterReport,
} from '../tournament/index.ts'
import {
  getCompletedAtFromDraftData,
  getDraftStateFromDraftData,
  getHiddenDraftFromDraftData,
  getLeaderDataVersionFromDraftData,
  getRedDeathFromDraftData,
  getStoredGameModeContext,
  isManualReportDraftData,
} from './draft-data.ts'
import {
  buildPermanentAllyFfaEffectiveRows,
  buildPermanentAllyFfaPlacementByPlayerId,
  calculatePermanentAllyFfaRatingUpdates,
} from './permanent-ally.ts'
import {
  parseOrderedParticipantIds,
  parseOrderedTeamIndexes,
  parsePermanentAllyFfaPlacements,
  resolveWinningTeamIndex,
} from './placements.ts'
import { hydrateModeRatingSnapshotsFromEvents } from './rating-events.ts'

interface ReportMatchOptions {
  sessionNamespace?: DurableObjectNamespace | null
  allowDirectTerminalWriteForTests?: boolean
  rankedRoleGuildId?: string | null
  heldReportId?: number
  minimalResult?: boolean
  acceptedAt?: number
  /** When a held result was first reported. Only decides whether the season still takes it, never the rating time. */
  reportedAt?: number
  withinSession?: boolean
  /** Only the serialized automatic-report receipt may supply this claim and its complete derived result. */
  ownedReport?: { claim: ReportProcessingClaim; placements: Record<string, 1 | 2> }
}

interface RatedReportMatchContext {
  id: string
  gameMode: string
  draftData: string | null
  seasonId: string | null
  isOld: boolean
  createdAt: number
}

type RatingScope = LeaderboardMode | typeof GLOBAL_RATING_SCOPE

export interface StoredRatingSummaryRow {
  playerId: string
  mode: RatingScope
  mu: number
  sigma: number
  gamesPlayed: number
  wins: number
  lastPlayedAt: number | null
  importedGames: number
  effectiveGames: number
  winsVsTier1: number
  winsVsTier2Plus: number
  effectiveWinsVsTier1: number
  effectiveWinsVsTier2Plus: number
  updatedAt: number | null
}

interface MatchEvidenceDelta {
  importedGames: number
  effectiveGames: number
  winsVsTier1: number
  winsVsTier2Plus: number
  effectiveWinsVsTier1: number
  effectiveWinsVsTier2Plus: number
}

function requireRatingPolicy(input: Pick<RatingScopeUpdateInput, 'ratingPolicy'>): RatingPolicy {
  if (!input.ratingPolicy) throw new Error('Rating updates need a rating policy unless they are precomputed.')
  return input.ratingPolicy
}

interface RatingScopeUpdateInput {
  /** Missing when the combined rating already computed the updates. */
  ratingPolicy?: RatingPolicy
  scope: RatingScope
  match: RatedReportMatchContext
  gameMode: string
  permanentAlly: boolean
  participantRows: ParticipantRow[]
  existingRatingsByPlayerId: Map<string, StoredRatingSummaryRow>
  evidenceByPlayerId: Map<string, MatchEvidenceDelta>
  now: number
  /** Updates already computed by the combined rating, with imports already weighted; skips the rp math. */
  precomputedUpdates?: ReadonlyArray<Pick<RatingUpdate, 'playerId' | 'before' | 'after'>>
  collect: (update: {
    summary: StoredRatingSummaryRow
    event: typeof playerRatingEvents.$inferInsert
    rawAfterMu: number
  }) => void
}

const GLOBAL_RATING_SCOPE = 'global'

function withTournamentLinked(result: ReportResult, tournamentLinked: boolean): ReportResult {
  if ('error' in result) return result
  return { ...result, tournamentLinked }
}

export async function reportMatch(
  db: Database,
  kv: KVNamespace,
  input: ReportInput,
  options: ReportMatchOptions = {},
): Promise<ReportResult> {
  if (options.ownedReport && (!options.withinSession || options.ownedReport.claim.matchId !== input.matchId))
    return { error: 'This result can no longer be saved automatically. Check the match and report it manually.' }
  if (options.sessionNamespace && !options.withinSession && !options.allowDirectTerminalWriteForTests)
    return runSessionMatchMutation(options.sessionNamespace, input.matchId, {
      action: 'report',
      input,
      minimalResult: options.minimalResult,
      acceptedAt: options.acceptedAt,
      reportedAt: options.reportedAt,
      rankedRoleGuildId: options.rankedRoleGuildId,
      heldReportId: options.heldReportId,
    })
  const admit = () => runUnbufferedRatingMutation(db, input.matchId, () => processReport(db, kv, input, options))
  const result = await admit()
  if (
    !('error' in result) ||
    result.error !== RATING_MAINTENANCE_MESSAGE ||
    options.heldReportId != null ||
    options.ownedReport
  )
    return result
  return processReport(db, kv, input, options, admit)
}

async function processReport(
  db: Database,
  kv: KVNamespace,
  input: ReportInput,
  options: ReportMatchOptions,
  retryAdmission?: () => Promise<ReportResult>,
): Promise<ReportResult> {
  const invalid = (error: string) => (options.heldReportId == null ? { error } : { error, invalid: true })
  const selectMatch = () => db.select().from(matches).where(eq(matches.id, input.matchId)).limit(1)
  const selectParticipants = () =>
    db.select().from(matchParticipants).where(eq(matchParticipants.matchId, input.matchId))
  const selectDraftData = () =>
    db.select({ draftData: matches.draftData }).from(matches).where(eq(matches.id, input.matchId))

  let [[match], participantRows, tournamentRows, [existing]] = await readDbBatch(db, [
    selectMatch(),
    selectParticipants(),
    selectTournamentMatchByMatchId(db, input.matchId),
    selectHeldReport(db, input.matchId),
  ])

  if (!match) {
    return invalid(`Match **${input.matchId}** not found.`)
  }

  const tournamentLinked = tournamentRows.length > 0
  const isParticipant = participantRows.some(p => p.playerId === input.reporterId)
  if (!isParticipant) {
    return invalid('Only match participants can report results.')
  }

  // Check the match itself before season rules: a cancelled or unfinished
  // match is not a request to correct a previously reported result.
  if (match.status === 'cancelled') {
    return invalid('This match was cancelled. You cannot report a result for it.')
  }
  if (
    match.status === 'drafting' ||
    (match.status === 'active' && getCompletedAtFromDraftData(match.draftData) == null)
  ) {
    return invalid('Finish the draft before reporting the result.')
  }
  if (match.status !== 'active' && match.status !== 'completed') {
    return invalid('This match is not open for reporting.')
  }

  if (options.heldReportId != null && match.status === 'completed')
    return recoverCompletedHeldReport(db, match, options)
  if (retryAdmission && match.status === 'completed') return { error: RATING_MAINTENANCE_MESSAGE }
  if (!tournamentLinked && match.status === 'completed' && (await usesIsolatedSeasonRatings(db, match.seasonId))) {
    return finalizeIsolatedSeasonReport(db, match, participantRows, input.reporterId, options)
  }

  const seasonError = await getSeasonMutationError(
    db,
    match,
    match.status === 'active' ? 'first-report' : 'correction',
    Date.now(),
    options.reportedAt ?? options.acceptedAt,
  )
  if (seasonError) {
    if (match.status === 'completed')
      return { match, participants: participantRows, idempotent: true, tournamentLinked }
    return invalid(seasonError)
  }

  if (match.status === 'completed') {
    const processingResult = await buildReportProcessingResultIfClaimed(options, match, participantRows)
    if (processingResult) return withTournamentLinked(processingResult, tournamentLinked)

    const sessionValidationError = await validateReportableSession(options, input.matchId)
    if (sessionValidationError) return { error: sessionValidationError }

    return finishCompletedReport(db, match, participantRows, tournamentLinked, options)
  }

  if (options.heldReportId == null && (retryAdmission || existing)) {
    const held = await holdReport(db, match, participantRows, input, options, existing)
    if (held) return withTournamentLinked(held, tournamentLinked)
    return retryAdmission ? retryAdmission() : { error: RATING_MAINTENANCE_MESSAGE }
  }
  if (options.heldReportId != null && existing?.id !== options.heldReportId)
    return invalid('This report is no longer pending.')

  const reportClaim = await claimReportedMatchProcessing(options, input.matchId, input.reporterId)
  if ('error' in reportClaim) return reportClaim
  if (!reportClaim.claimed) {
    if (reportClaim.processing)
      return {
        match,
        participants: participantRows,
        idempotent: true,
        reportProcessing: true,
        reportFinalizing: reportClaim.finalizing,
        tournamentLinked,
      }

    const cleanupError = await ensureReportedMatchCleanup(db, options, input.matchId, Date.now(), null, false)
    if (cleanupError) return { error: cleanupError }

    const [updatedMatch] = await db.select().from(matches).where(eq(matches.id, input.matchId)).limit(1)
    const updatedParticipants = await db
      .select()
      .from(matchParticipants)
      .where(eq(matchParticipants.matchId, input.matchId))
    if (tournamentLinked) {
      await resetParticipantRatingSnapshots(db, input.matchId)
      await removeCivLeaderboardMatchContribution(db, input.matchId)
      await removePlayerCivStatMatchContribution(db, input.matchId)
      await syncTournamentMatchAfterReport(db, input.matchId)
      const refreshedParticipants = await db
        .select()
        .from(matchParticipants)
        .where(eq(matchParticipants.matchId, input.matchId))
      return {
        match: updatedMatch ?? match,
        participants: withNoLeaderboardRanks(refreshedParticipants),
        idempotent: true,
        tournamentLinked,
      }
    }

    await reconcileCivLeaderboardMatchContribution(db, input.matchId)
    await reconcilePlayerCivStatMatchContributionFromRows(db, updatedMatch ?? match, updatedParticipants)
    return {
      match: updatedMatch ?? match,
      participants: await hydrateParticipantRowsForRatingEvents(db, updatedMatch ?? match, updatedParticipants),
      idempotent: true,
      tournamentLinked,
    }
  }

  let reportCompleted = false
  try {
    let refreshedDraft: { draftData: string | null } | undefined
    if (reportClaim.finalized) {
      const [refreshedMatch] = await selectMatch()
      match = refreshedMatch
      if (!match) return { error: `Match **${input.matchId}** not found.` }

      const [rows, drafts] = await readDbBatch(db, [selectParticipants(), selectDraftData()])
      participantRows = rows
      refreshedDraft = drafts[0]
    }

    const gameContext = getStoredGameModeContext(match.gameMode, match.draftData)
    if (!gameContext) return invalid(`Match **${input.matchId}** has unsupported game mode: ${match.gameMode}.`)
    if (options.sessionNamespace) {
      const current = reportClaim.finalized ? refreshedDraft : (await selectDraftData())[0]
      if (!current || current.draftData !== match.draftData)
        return { error: 'The match roster changed while reporting. Please review the players and report again.' }
    }
    const hasPreparedRatedReport =
      !tournamentLinked &&
      gameContext.leaderboardMode != null &&
      (hasPreparedRatedReportParticipantMarkers(participantRows) ||
        (await hasPreparedRatedReportEvents(db, match.id, participantRows, gameContext.leaderboardMode)))
    if (hasPreparedRatedReport && gameContext.leaderboardMode != null) {
      const preparedReport = await buildPreparedRatedReportResultIfRatingEventsExist(
        db,
        match,
        participantRows,
        input.reporterId,
        options,
      )
      if (preparedReport) return withTournamentLinked(preparedReport, tournamentLinked)
      participantRows = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, input.matchId))
    }

    const parsed = parseReport(match, participantRows, input, options.ownedReport?.placements)
    if ('error' in parsed) return invalid(parsed.error)
    const hidden = getHiddenDraftFromDraftData(match.draftData)
    await runDbBatch(
      db,
      parsed.participants.map(({ playerId, placement, civId }) =>
        db
          .update(matchParticipants)
          .set({ placement, ...(hidden ? { civId } : {}) })
          .where(and(eq(matchParticipants.matchId, input.matchId), eq(matchParticipants.playerId, playerId))),
      ),
    )

    const updatedParticipants = await db
      .select()
      .from(matchParticipants)
      .where(eq(matchParticipants.matchId, input.matchId))

    if (updatedParticipants.some(participant => participant.placement === null)) {
      return { error: 'Some players are missing a finishing position. Check the result and report it again.' }
    }

    const finalized = await finalizeReportedMatch(
      db,
      kv,
      match,
      updatedParticipants,
      participantRows,
      input.reporterId,
      { ...options, acceptedAt: options.acceptedAt ?? reportClaim.claim?.acceptedAt ?? Date.now() },
      tournamentLinked,
    )
    if ('error' in finalized) {
      return finalized
    }

    reportCompleted = true
    return reportClaim.claim
      ? { ...finalized, reportClaim: reportClaim.claim, tournamentLinked }
      : { ...finalized, tournamentLinked }
  } finally {
    if (!reportCompleted && reportClaim.claim && !options.ownedReport) {
      await releaseReportedMatchProcessingClaim(options.sessionNamespace, reportClaim.claim).catch(error => {
        console.error(`Failed to release report claim for match ${input.matchId}:`, error)
      })
    }
  }
}

type ReportProcessingClaimAttempt =
  | { claimed: true; claim: ReportProcessingClaim | null; finalized?: boolean }
  | { claimed: false; processing?: boolean; alreadyReported?: boolean; finalizing?: boolean }
  | { error: string }

async function buildReportProcessingResultIfClaimed(
  options: ReportMatchOptions,
  match: MatchRow,
  participants: ParticipantRow[],
): Promise<ReportResult | null> {
  if (options.ownedReport?.claim.matchId === match.id) return null
  if (!options.sessionNamespace) return null
  try {
    const status = await getSessionReportClaimStatus(options.sessionNamespace, match.id, { matchId: match.id })
    if (!status.claimed && status.processing) {
      return { match, participants, idempotent: true, reportProcessing: true }
    }
  } catch {
    return null
  }
  return null
}

async function claimReportedMatchProcessing(
  options: ReportMatchOptions,
  matchId: string,
  reporterId: string,
): Promise<ReportProcessingClaimAttempt> {
  if (options.ownedReport) {
    if (!options.withinSession || options.ownedReport.claim.matchId !== matchId)
      return { error: 'This result can no longer be saved automatically. Check the match and report it manually.' }
    return { claimed: true, claim: options.ownedReport.claim }
  }
  if (options.sessionNamespace) {
    try {
      const result = await claimSessionReport(options.sessionNamespace, matchId, { matchId, reporterId })
      if (result.claimed) return { claimed: true, claim: result.claim, finalized: result.finalized }
      return {
        claimed: false,
        processing: result.processing,
        alreadyReported: result.alreadyReported,
        finalizing: result.finalizing,
      }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }

  const sessionValidationError = await validateReportableSession(options, matchId)
  if (sessionValidationError) return { error: sessionValidationError }
  return { claimed: true, claim: null }
}

export async function releaseReportedMatchProcessingClaim(
  sessionNamespace: DurableObjectNamespace | null | undefined,
  claim: ReportProcessingClaim,
): Promise<void> {
  if (!sessionNamespace) return
  await releaseSessionReportClaim(sessionNamespace, claim.matchId, claim)
}

/** Retryable result views/refresh signals only. Never calculates or replays ratings. */
export async function repairReportedMatchViews(db: Database, kv: KVNamespace, matchId: string): Promise<void> {
  const [match] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1)
  if (!match || match.status !== 'completed') throw new Error('Reported match views require a completed match.')
  await reconcileCivLeaderboardMatchContribution(db, matchId)
  await reconcilePlayerCivStatMatchContribution(db, matchId)
  await refreshPlayerSummariesForMatch(db, matchId)
  const context = getStoredGameModeContext(match.gameMode, match.draftData)
  if (!context || (await isMatchTournamentLinked(db, matchId))) return
  await markResultLeaderboardsChanged(db, kv, `report:${matchId}`, context)
}

/** Reuse first-report validation before accepting an automatic receipt that cannot ask for new leader choices. */
export function getAutomaticReportReadinessError(match: MatchRow, participants: ParticipantRow[]): string | null {
  if (getCompletedAtFromDraftData(match.draftData) == null) return 'This match is not ready for reporting.'
  if (!getStoredGameModeContext(match.gameMode, match.draftData)) return 'This match type is not supported.'
  if (getHiddenDraftFromDraftData(match.draftData)) {
    const validation = validateHiddenDraftLeaderAssignments(
      match.draftData,
      participants,
      Object.fromEntries(participants.map(row => [row.playerId, row.civId!])),
    )
    if ('error' in validation) return validation.error
  }
  return null
}

function validateHiddenDraftLeaderAssignments(
  draftData: string | null,
  participantRows: ParticipantRow[],
  input: Record<string, string> | undefined,
): { assignments: Map<string, string> } | { error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'Choose a leader for every player before reporting the result.' }
  }

  const participantIds = new Set(participantRows.map(participant => participant.playerId))
  const assignments = new Map<string, string>()
  for (const [playerId, civId] of Object.entries(input)) {
    if (!participantIds.has(playerId)) {
      return { error: `Player **${playerId}** is not in this match.` }
    }
    if (typeof civId !== 'string' || civId.trim().length === 0) {
      return { error: `Choose a leader for <@${playerId}>.` }
    }
    assignments.set(playerId, civId.trim())
  }

  for (const participant of participantRows) {
    if (!assignments.has(participant.playerId)) {
      return { error: 'Choose a leader for every player before reporting the result.' }
    }
  }

  const draftState = getDraftStateFromDraftData(draftData)
  const validCivIds = new Set(
    getRedDeathFromDraftData(draftData) ? allFactionIds : getLeaderIds(getLeaderDataVersionFromDraftData(draftData)),
  )
  for (const civId of draftState?.availableCivIds ?? []) validCivIds.add(civId)
  for (const ban of draftState?.bans ?? []) validCivIds.add(ban.civId)
  for (const pick of draftState?.picks ?? []) validCivIds.add(pick.civId)

  const assignedCivIds = [...assignments.values()]
  for (const civId of assignedCivIds) {
    if (!validCivIds.has(civId)) return { error: `Leader **${civId}** is not available in this match.` }
  }

  if (draftState?.duplicateFactions !== true && new Set(assignedCivIds).size !== assignedCivIds.length) {
    return { error: 'Each player must have a different leader.' }
  }

  return { assignments }
}

function parseParticipantPlacements(
  gameContext: NonNullable<ReturnType<typeof getStoredGameModeContext>>,
  placements: string,
  participantRows: ParticipantRow[],
) {
  const gameMode = gameContext.mode
  const placementsByPlayer = new Map<string, number>()
  if (gameContext.permanentAlly && gameMode === 'ffa') {
    const parsedPlacements = parsePermanentAllyFfaPlacements(placements, participantRows)
    if ('error' in parsedPlacements) return parsedPlacements
    for (const participant of participantRows) {
      const placement = parsedPlacements.placementsByPlayer.get(participant.playerId)
      if (placement == null) return { error: `Permanent Ally FFA placement missing for <@${participant.playerId}>.` }
      placementsByPlayer.set(participant.playerId, placement)
    }
  } else if (isTeamMode(gameMode) || gameMode === '1v1') {
    const uniqueTeams = new Set(
      participantRows.flatMap(participant => (participant.team == null ? [] : [participant.team])),
    )
    if (uniqueTeams.size > 2) {
      const parsedTeams = parseOrderedTeamIndexes(placements, participantRows)
      if ('error' in parsedTeams) return parsedTeams
      const remainingTeams = [...uniqueTeams].filter(teamIndex => !parsedTeams.orderedTeams.includes(teamIndex))
      const orderedTeams = [...parsedTeams.orderedTeams, ...remainingTeams]
      for (const participant of participantRows) {
        const placement = participant.team == null ? participant.placement : orderedTeams.indexOf(participant.team) + 1
        if (placement == null)
          return { error: 'Some players are missing a finishing position. Check the result and report it again.' }
        placementsByPlayer.set(participant.playerId, placement)
      }
    } else {
      const resolvedTeam = resolveWinningTeamIndex(placements, participantRows)
      if ('error' in resolvedTeam) return resolvedTeam
      for (const participant of participantRows) {
        placementsByPlayer.set(participant.playerId, participant.team === resolvedTeam.winningTeamIndex ? 1 : 2)
      }
    }
  } else {
    const parsedOrder = parseOrderedParticipantIds(placements, participantRows)
    if ('error' in parsedOrder) return parsedOrder
    const placementIds = parsedOrder.orderedIds
    for (let index = 0; index < placementIds.length; index++) {
      placementsByPlayer.set(placementIds[index]!, index + 1)
    }
    const lastPlace = placementIds.length + 1
    for (const participant of participantRows) {
      if (!placementsByPlayer.has(participant.playerId)) placementsByPlayer.set(participant.playerId, lastPlace)
    }
  }
  return { placementsByPlayer }
}

function parseReport(
  match: MatchRow,
  participants: ParticipantRow[],
  input: Pick<ReportInput, 'placements' | 'leaderAssignments'>,
  ownedPlacements?: Record<string, 1 | 2>,
) {
  const context = getStoredGameModeContext(match.gameMode, match.draftData)
  if (!context) return { error: `Match **${match.id}** has unsupported game mode: ${match.gameMode}.` }
  const leaders = getHiddenDraftFromDraftData(match.draftData)
    ? validateHiddenDraftLeaderAssignments(match.draftData, participants, input.leaderAssignments)
    : null
  if (leaders && 'error' in leaders) return leaders
  const parsed = ownedPlacements
    ? parseOwnedPlacements(participants, ownedPlacements)
    : parseParticipantPlacements(context, input.placements, participants)
  if ('error' in parsed) return parsed
  return {
    participants: participants.map(row => ({
      ...row,
      placement: parsed.placementsByPlayer.get(row.playerId)!,
      civId: leaders?.assignments.get(row.playerId) ?? row.civId,
    })),
  }
}

function parseOwnedPlacements(
  participants: ParticipantRow[],
  placements: Record<string, 1 | 2>,
): { placementsByPlayer: Map<string, number> } | { error: string } {
  if (
    Object.keys(placements).length !== participants.length ||
    participants.some(row => placements[row.playerId] !== 1 && placements[row.playerId] !== 2) ||
    !Object.values(placements).includes(1) ||
    !Object.values(placements).includes(2)
  )
    return { error: 'The saved result is incomplete. Check the result and report it manually.' }
  return { placementsByPlayer: new Map(participants.map(row => [row.playerId, placements[row.playerId]!])) }
}

function selectHeldReport(db: Database, matchId: string) {
  return db.select().from(heldMatchReports).where(eq(heldMatchReports.matchId, matchId))
}

export async function getHeldReport(db: Database, matchId: string) {
  const [held] = await selectHeldReport(db, matchId)
  return held
}

export function heldParticipants(
  match: MatchRow,
  participants: ParticipantRow[],
  saved: typeof heldMatchReports.$inferSelect,
) {
  return parseReport(match, participants, {
    placements: saved.placements,
    leaderAssignments: saved.leaderAssignments ?? undefined,
  })
}

async function holdReport(
  db: Database,
  match: MatchRow,
  participants: ParticipantRow[],
  input: ReportInput,
  options: ReportMatchOptions,
  existing: typeof heldMatchReports.$inferSelect | undefined,
): Promise<ReportResult | null> {
  const parsed = parseReport(match, participants, input)
  if ('error' in parsed) return parsed
  let stored = existing
  if (!stored) {
    if (options.sessionNamespace) {
      const { record, processing, substituting } = await readSessionReportStatus(options.sessionNamespace, match.id)
      if (substituting)
        return { error: 'A player substitution needs to finish. Retry the substitution before reporting.' }
      if (processing) return { match, participants, reportProcessing: true }
      if (!record || (record.id !== match.id && record.matchId !== match.id))
        return { error: "This match can't be reported right now." }
      if (record.phase === 'swap') return { error: 'Wait until leader swaps finish, then report the result.' }
      if (record.phase === 'cancelled') return { error: 'This match was cancelled. You cannot report a result for it.' }
      if (record.phase !== 'active') return { error: 'This match is not open for reporting.' }
      if (!record.roster.participants.some(member => member.playerId === input.reporterId))
        return { error: 'You are no longer a participant in this match.' }
    } else if (!options.allowDirectTerminalWriteForTests) {
      return { error: 'The bot cannot check this match. Ask a server admin to check it.' }
    }
    const leaders = getHiddenDraftFromDraftData(match.draftData) ? JSON.stringify(input.leaderAssignments) : null
    const inserted = await db.get<{ id: number }>(sql`
      INSERT INTO held_match_reports (match_id, reporter_id, guild_id, placements, leader_assignments, created_at)
      SELECT ${match.id}, ${input.reporterId}, ${options.rankedRoleGuildId ?? null}, ${input.placements}, ${leaders}, ${Date.now()}
      FROM rating_maintenance WHERE id = 1 AND state = 'paused'
        AND EXISTS (SELECT 1 FROM matches WHERE id = ${match.id} AND status = 'active' AND draft_data IS ${match.draftData})
      ON CONFLICT(match_id) DO NOTHING RETURNING id`)
    if (inserted) return { match, participants: parsed.participants, held: true }
    stored = await getHeldReport(db, match.id)
    if (!stored) return null
  }
  const saved = heldParticipants(match, participants, stored)
  if ('error' in saved) return saved
  if (
    saved.participants.some(
      (row, i) => row.placement !== parsed.participants[i]!.placement || row.civId !== parsed.participants[i]!.civId,
    )
  )
    return { error: 'A different result was already reported for this match.' }
  return { match, participants: saved.participants, held: true, idempotent: true }
}

async function finalizeReportedMatch(
  db: Database,
  kv: KVNamespace,
  match: RatedReportMatchContext,
  participantRows: ParticipantRow[],
  originalParticipantRows: ParticipantRow[],
  reporterId: string,
  options: ReportMatchOptions,
  tournamentLinked: boolean,
): Promise<ReportResult> {
  const gameContext = getStoredGameModeContext(match.gameMode, match.draftData)
  if (!gameContext) return { error: `Match **${match.id}** has unsupported game mode: ${match.gameMode}.` }

  if (tournamentLinked) {
    return finalizeReportedTournamentMatch(db, match, originalParticipantRows, reporterId, options)
  }

  const leaderboardMode = gameContext.leaderboardMode
  if (leaderboardMode == null) {
    return finalizeReportedUnrankedMatch(db, match, participantRows, originalParticipantRows, reporterId, options)
  }

  if (!(await usesIsolatedSeasonRatings(db, match.seasonId))) return { error: PAST_SEASON_MATCH_MESSAGE }
  const [stored] = await db.select().from(matches).where(eq(matches.id, match.id)).limit(1)
  if (!stored) return { error: 'Match disappeared before report preparation.' }
  return finalizeIsolatedSeasonReport(
    db,
    stored,
    participantRows,
    reporterId,
    options,
    await loadMatchOpponentTiers(
      db,
      kv,
      options.rankedRoleGuildId,
      participantRows.map(row => row.playerId),
    ),
  )
}

export async function hydrateParticipantRowsForRatingEvents<T extends ParticipantRow>(
  db: Database,
  match: { gameMode: string; draftData: string | null },
  participants: readonly T[],
): Promise<T[]> {
  const hydrated = await hydrateModeRatingSnapshotsFromEvents(
    db,
    participants.map(participant => ({
      ...participant,
      gameMode: match.gameMode,
      draftData: match.draftData,
    })),
  )
  return hydrated.map((row, index) => ({
    ...participants[index]!,
    ratingBeforeMu: row.ratingBeforeMu,
    ratingBeforeSigma: row.ratingBeforeSigma,
    ratingAfterMu: row.ratingAfterMu,
    ratingAfterSigma: row.ratingAfterSigma,
    ...(row.ratingSystem === 'rp'
      ? {
          ratingSystem: row.ratingSystem,
          publicRatingBefore: row.publicRatingBefore,
          publicRatingAfter: row.publicRatingAfter,
          publicRatingReady: row.publicRatingReady,
          ...(row.provisional != null ? { provisional: row.provisional } : {}),
        }
      : {}),
  }))
}

/** Calculates one scope's rating changes for a reported game and hands each player's result to `collect`. */
export function collectRatingScopeUpdates(input: RatingScopeUpdateInput): string | null {
  const placementByPlayerId =
    input.permanentAlly && input.gameMode === 'ffa'
      ? buildPermanentAllyFfaPlacementByPlayerId(input.participantRows)
      : new Map(input.participantRows.map(participant => [participant.playerId, participant.placement]))
  if ('error' in placementByPlayerId) return placementByPlayerId.error
  const playerRatingMap = new Map<string, { mu: number; sigma: number; gamesPlayed: number }>()

  for (const participant of input.participantRows) {
    const existing = input.existingRatingsByPlayerId.get(participant.playerId)
    if (existing) {
      playerRatingMap.set(participant.playerId, {
        mu: existing.mu,
        sigma: existing.sigma,
        gamesPlayed: existing.gamesPlayed,
      })
    } else {
      const fresh = createRating(participant.playerId)
      playerRatingMap.set(participant.playerId, { mu: fresh.mu, sigma: fresh.sigma, gamesPlayed: 0 })
    }
  }

  let ratingUpdates: ReadonlyArray<Pick<RatingUpdate, 'playerId' | 'before' | 'after'>>

  if (input.precomputedUpdates) {
    ratingUpdates = input.precomputedUpdates
  } else if (input.permanentAlly && input.gameMode === 'ffa') {
    const updates = calculatePermanentAllyFfaRatingUpdates(
      input.participantRows,
      playerId => {
        const rating = playerRatingMap.get(playerId)
        if (!rating) throw new Error(`Missing rating state for ${playerId}`)
        return rating
      },
      requireRatingPolicy(input),
    )
    if ('error' in updates) return updates.error
    ratingUpdates = updates
  } else if (isTeamMode(input.gameMode as Parameters<typeof isTeamMode>[0]) || input.gameMode === '1v1') {
    const teams = new Map<number, { playerId: string; mu: number; sigma: number; gamesPlayed: number }[]>()
    for (const participant of input.participantRows) {
      const team = participant.team ?? 0
      if (!teams.has(team)) teams.set(team, [])
      const rating = playerRatingMap.get(participant.playerId)
      if (!rating) return `Missing rating state for **${participant.playerId}**.`
      teams.get(team)?.push({
        playerId: participant.playerId,
        mu: rating.mu,
        sigma: rating.sigma,
        gamesPlayed: rating.gamesPlayed,
      })
    }

    const teamEntries = [...teams.entries()].sort((a, b) => {
      const aPlacement = input.participantRows.find(participant => participant.team === a[0])?.placement ?? 99
      const bPlacement = input.participantRows.find(participant => participant.team === b[0])?.placement ?? 99
      return aPlacement - bPlacement
    })

    const teamInputs: TeamInput[] = teamEntries.map(([, players]) => ({
      players: players.map(player => ({
        playerId: player.playerId,
        mu: player.mu,
        sigma: player.sigma,
        gamesPlayed: player.gamesPlayed,
      })),
    }))

    ratingUpdates = calculateRatings({ type: 'team', teams: teamInputs }, { policy: requireRatingPolicy(input) })
  } else {
    const ffaEntries: FfaEntry[] = input.participantRows.map(participant => {
      const rating = playerRatingMap.get(participant.playerId)
      if (!rating) throw new Error(`Missing rating state for ${participant.playerId}`)
      return {
        player: { playerId: participant.playerId, mu: rating.mu, sigma: rating.sigma },
        placement: participant.placement!,
      }
    })

    ratingUpdates = calculateRatings({ type: 'ffa', entries: ffaEntries }, { policy: requireRatingPolicy(input) })
  }

  for (const update of ratingUpdates) {
    const ratingBeforeMu = update.before.mu
    const ratingAfter = input.precomputedUpdates
      ? update.after
      : scaleRatingAfterForSource(update, input.match.isOld ? IMPORTED_GAME_EFFECTIVE_WEIGHT : 1)
    const ratingAfterMu = ratingAfter.mu
    const ratingAfterSigma = ratingAfter.sigma

    const existing = input.existingRatingsByPlayerId.get(update.playerId)
    const isWin = placementByPlayerId.get(update.playerId) === 1
    const evidence = input.evidenceByPlayerId.get(update.playerId) ?? createEmptyMatchEvidenceDelta()
    const qualityWins = input.scope === GLOBAL_RATING_SCOPE ? evidence : createEmptyMatchEvidenceDelta()
    const row = {
      playerId: update.playerId,
      mode: input.scope,
      mu: ratingAfterMu,
      sigma: ratingAfterSigma,
      gamesPlayed: (existing?.gamesPlayed ?? 0) + 1,
      wins: (existing?.wins ?? 0) + (isWin ? 1 : 0),
      importedGames: (existing?.importedGames ?? 0) + evidence.importedGames,
      effectiveGames: (existing?.effectiveGames ?? 0) + evidence.effectiveGames,
      winsVsTier1: (existing?.winsVsTier1 ?? 0) + qualityWins.winsVsTier1,
      winsVsTier2Plus: (existing?.winsVsTier2Plus ?? 0) + qualityWins.winsVsTier2Plus,
      effectiveWinsVsTier1: (existing?.effectiveWinsVsTier1 ?? 0) + qualityWins.effectiveWinsVsTier1,
      effectiveWinsVsTier2Plus: (existing?.effectiveWinsVsTier2Plus ?? 0) + qualityWins.effectiveWinsVsTier2Plus,
      lastPlayedAt: input.match.isOld
        ? (existing?.lastPlayedAt ?? null)
        : Math.max(existing?.lastPlayedAt ?? 0, input.now),
      updatedAt: input.now,
    }
    const eventRow = {
      matchId: input.match.id,
      playerId: update.playerId,
      mode: input.scope,
      gameMode: input.match.gameMode,
      ratingBeforeMu,
      ratingBeforeSigma: update.before.sigma,
      ratingAfterMu,
      ratingAfterSigma,
      gamesDelta: 1,
      winsDelta: isWin ? 1 : 0,
      importedGamesDelta: evidence.importedGames,
      effectiveGamesDelta: evidence.effectiveGames,
      winsVsTier1Delta: qualityWins.winsVsTier1,
      winsVsTier2PlusDelta: qualityWins.winsVsTier2Plus,
      effectiveWinsVsTier1Delta: qualityWins.effectiveWinsVsTier1,
      effectiveWinsVsTier2PlusDelta: qualityWins.effectiveWinsVsTier2Plus,
      matchCreatedAt: input.match.createdAt,
      matchCompletedAt: input.match.isOld ? input.match.createdAt : input.now,
      updatedAt: input.now,
    }

    input.collect({ summary: row, event: eventRow, rawAfterMu: update.after.mu })
  }

  return null
}

function hasPreparedRatedReportParticipantMarkers(participantRows: ParticipantRow[]): boolean {
  return participantRows.some(
    participant =>
      participant.placement != null ||
      participant.ratingBeforeMu != null ||
      participant.ratingBeforeSigma != null ||
      participant.ratingAfterMu != null ||
      participant.ratingAfterSigma != null,
  )
}

async function hasPreparedRatedReportEvents(
  db: Database,
  matchId: string,
  participantRows: ParticipantRow[],
  leaderboardMode: LeaderboardMode,
): Promise<boolean> {
  const playerIds = [
    ...new Set(participantRows.map(participant => participant.playerId).filter(playerId => playerId.length > 0)),
  ]
  if (playerIds.length === 0) return false
  const [event] = await db
    .select({ matchId: playerRatingEvents.matchId })
    .from(playerRatingEvents)
    .where(
      and(
        eq(playerRatingEvents.matchId, matchId),
        inArray(playerRatingEvents.playerId, playerIds),
        inArray(playerRatingEvents.mode, [leaderboardMode, GLOBAL_RATING_SCOPE]),
      ),
    )
    .limit(1)
  return event != null
}

async function buildPreparedRatedReportResultIfRatingEventsExist(
  db: Database,
  match: typeof matches.$inferSelect,
  participantRows: ParticipantRow[],
  reporterId: string,
  options: ReportMatchOptions,
): Promise<ReportResult | null> {
  if (!(await usesIsolatedSeasonRatings(db, match.seasonId))) return null
  const [event] = await db
    .select({ matchId: playerRatingEvents.matchId })
    .from(playerRatingEvents)
    .where(eq(playerRatingEvents.matchId, match.id))
    .limit(1)
  if (!event) return null
  return finalizeIsolatedSeasonReport(db, match, participantRows, reporterId, options)
}

export async function usesIsolatedSeasonRatings(db: Database, seasonId: string | null): Promise<boolean> {
  if (!seasonId) return false
  const [season] = await db
    .select({ enabled: seasons.isolatedRatingsEnabled, ratingSystem: seasons.ratingSystem })
    .from(seasons)
    .where(eq(seasons.id, seasonId))
    .limit(1)
  return season?.enabled === true && season.ratingSystem === 'rp'
}

export async function finalizeIsolatedSeasonReport(
  db: Database,
  match: typeof matches.$inferSelect,
  participants: ParticipantRow[],
  reporterId: string | null,
  options: ReportMatchOptions,
  opponentTiers: ReadonlyMap<string, string> = new Map(),
  allowCancelled = false,
): Promise<ReportResult> {
  let prepared
  try {
    prepared = await prepareSeasonReport(db, {
      match,
      participants,
      acceptedAt: options.acceptedAt ?? Date.now(),
      eligibleAt: options.reportedAt,
      now: Date.now(),
      opponentTierByPlayerId: opponentTiers,
      allowCancelled,
    })
    await runAtomicSeasonBatch(db, prepared.queries)
  } catch (error) {
    console.error(`Season report preparation/apply failed for ${match.id}:`, error)
    return { error: 'Could not confirm the result. Try reporting it again.' }
  }
  if (prepared.idempotent && prepared.late && match.status === 'completed') {
    await reconcileCivLeaderboardMatchContribution(db, match.id)
    await reconcilePlayerCivStatMatchContributionFromRows(db, match, participants)
    return {
      match,
      participants: await hydrateParticipantRowsForRatingEvents(db, match, participants),
      idempotent: true,
      historicalSeason: true,
    }
  }
  const cleanupError = await ensureReportedMatchCleanup(
    db,
    options,
    match.id,
    prepared.acceptedAt,
    reporterId,
    true,
    match,
  )
  if (cleanupError)
    return { error: 'Ratings are saved, but the match is not closed yet. Report the result again to finish.' }
  const [[updatedMatch], updatedParticipants] = await readDbBatch(db, [
    db.select().from(matches).where(eq(matches.id, match.id)).limit(1),
    db.select().from(matchParticipants).where(eq(matchParticipants.matchId, match.id)),
  ])
  await reconcileCivLeaderboardMatchContribution(db, match.id)
  await reconcilePlayerCivStatMatchContributionFromRows(db, updatedMatch!, updatedParticipants)
  return {
    match: updatedMatch!,
    participants: await hydrateParticipantRowsForRatingEvents(db, updatedMatch!, updatedParticipants),
    idempotent: prepared.idempotent,
    historicalSeason: prepared.late,
  }
}

function scaleRatingAfterForSource(
  update: Pick<RatingUpdate, 'before' | 'after'>,
  sourceWeight: number,
): { mu: number; sigma: number } {
  if (sourceWeight >= 1) return update.after
  return {
    mu: update.before.mu + (update.after.mu - update.before.mu) * sourceWeight,
    sigma: update.before.sigma + (update.after.sigma - update.before.sigma) * sourceWeight,
  }
}

export function buildMatchEvidence(
  participantRows: ParticipantRow[],
  isOld: boolean,
  opponentTierByPlayerId: ReadonlyMap<string, string>,
  permanentAlly = false,
): { evidenceByPlayerId: Map<string, MatchEvidenceDelta>; evidenceRows: ParticipantRow[] } {
  const sourceWeight = isOld ? IMPORTED_GAME_EFFECTIVE_WEIGHT : 1
  const effectiveRows = permanentAlly ? buildPermanentAllyFfaEffectiveRows(participantRows) : participantRows
  const evidenceRows = 'error' in effectiveRows ? participantRows : effectiveRows
  const evidenceByPlayerId = new Map<string, MatchEvidenceDelta>(
    evidenceRows.map(participant => {
      const qualityWins = countQualityWinsForParticipant(
        participant,
        evidenceRows,
        opponentTierByPlayerId,
        sourceWeight,
      )
      return [
        participant.playerId,
        {
          importedGames: isOld ? 1 : 0,
          effectiveGames: sourceWeight,
          winsVsTier1: qualityWins.winsVsTier1,
          winsVsTier2Plus: qualityWins.winsVsTier2Plus,
          effectiveWinsVsTier1: qualityWins.effectiveWinsVsTier1,
          effectiveWinsVsTier2Plus: qualityWins.effectiveWinsVsTier2Plus,
        },
      ]
    }),
  )
  return { evidenceByPlayerId, evidenceRows }
}

function createEmptyMatchEvidenceDelta(): MatchEvidenceDelta {
  return {
    importedGames: 0,
    effectiveGames: 0,
    winsVsTier1: 0,
    winsVsTier2Plus: 0,
    effectiveWinsVsTier1: 0,
    effectiveWinsVsTier2Plus: 0,
  }
}

function countQualityWinsForParticipant(
  participant: Pick<ParticipantRow, 'playerId' | 'team' | 'placement'>,
  participantRows: Array<Pick<ParticipantRow, 'playerId' | 'team' | 'placement'>>,
  opponentTierByPlayerId: ReadonlyMap<string, string>,
  sourceWeight = 1,
): { winsVsTier1: number; winsVsTier2Plus: number; effectiveWinsVsTier1: number; effectiveWinsVsTier2Plus: number } {
  let winsVsTier1 = 0
  let winsVsTier2Plus = 0
  let effectiveWinsVsTier1 = 0
  let effectiveWinsVsTier2Plus = 0
  const effectiveWinCredit = sourceWeight / participantTeamSize(participant, participantRows)

  for (const opponent of participantRows) {
    if (!didDefeatOpponent(participant, opponent)) continue
    const opponentTierNumber = rankedRoleTierNumber(opponentTierByPlayerId.get(opponent.playerId) ?? null)
    if (opponentTierNumber == null) continue
    if (opponentTierNumber <= 1) {
      winsVsTier1 += 1
      effectiveWinsVsTier1 += effectiveWinCredit
    }
    if (opponentTierNumber <= 2) {
      winsVsTier2Plus += 1
      effectiveWinsVsTier2Plus += effectiveWinCredit
    }
  }

  return { winsVsTier1, winsVsTier2Plus, effectiveWinsVsTier1, effectiveWinsVsTier2Plus }
}

function participantTeamSize(
  participant: Pick<ParticipantRow, 'playerId' | 'team'>,
  participantRows: Array<Pick<ParticipantRow, 'playerId' | 'team'>>,
): number {
  if (participant.team == null) return 1
  return Math.max(1, participantRows.filter(row => row.team === participant.team).length)
}

function didDefeatOpponent(
  participant: Pick<ParticipantRow, 'playerId' | 'team' | 'placement'>,
  opponent: Pick<ParticipantRow, 'playerId' | 'team' | 'placement'>,
): boolean {
  if (participant.playerId === opponent.playerId) return false
  if (participant.team != null && opponent.team != null && participant.team === opponent.team) return false
  if (participant.placement == null || opponent.placement == null) return false
  return participant.placement < opponent.placement
}

function rankedRoleTierNumber(tier: string | null): number | null {
  if (!tier) return null
  const match = /^tier(\d+)$/i.exec(tier.trim())
  if (!match) return null
  const value = Number(match[1])
  return Number.isFinite(value) ? Math.round(value) : null
}

export async function recoverCompletedHeldReport(
  db: Database,
  match: typeof matches.$inferSelect,
  options: ReportMatchOptions,
): Promise<ReportResult> {
  const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, match.id))
  const tournamentLinked = await isMatchTournamentLinked(db, match.id)
  const [season] = match.seasonId
    ? await db.select({ active: seasons.active }).from(seasons).where(eq(seasons.id, match.seasonId))
    : []
  const result = await finishCompletedReport(db, match, participants, tournamentLinked, options)
  return 'error' in result ? result : { ...result, historicalSeason: season?.active === false }
}

async function finishCompletedReport(
  db: Database,
  match: typeof matches.$inferSelect,
  participantRows: ParticipantRow[],
  tournamentLinked: boolean,
  options: ReportMatchOptions,
): Promise<ReportResult> {
  const cleanupError = await ensureReportedMatchCleanup(
    db,
    options,
    match.id,
    match.completedAt ?? Date.now(),
    null,
    false,
    match,
  )
  if (cleanupError) return { error: cleanupError }
  if (tournamentLinked) {
    await resetParticipantRatingSnapshots(db, match.id)
    await removeCivLeaderboardMatchContribution(db, match.id)
    await removePlayerCivStatMatchContribution(db, match.id)
    await syncTournamentMatchAfterReport(db, match.id)
    return { match, participants: withNoLeaderboardRanks(participantRows), idempotent: true, tournamentLinked }
  }

  await reconcileCivLeaderboardMatchContribution(db, match.id)
  await reconcilePlayerCivStatMatchContributionFromRows(db, match, participantRows)
  return {
    match,
    participants: await hydrateParticipantRowsForRatingEvents(db, match, participantRows),
    idempotent: true,
    tournamentLinked,
  }
}

async function ensureReportedMatchCleanup(
  db: Database,
  options: ReportMatchOptions,
  matchId: string,
  reportedAt = Date.now(),
  reportedById: string | null = null,
  updateMatch = true,
  match?: Pick<MatchRow, 'draftData'>,
): Promise<string | null> {
  const manual = match != null && isManualReportDraftData(match.draftData)
  const { sessionNamespace } = options
  if (sessionNamespace && !manual) {
    try {
      await runSessionTerminalLifecycleCommand(sessionNamespace, matchId, {
        type: 'mark-reported',
        matchId,
        at: reportedAt,
        reportedById,
      })
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
    return null
  }

  if (!manual && !options.allowDirectTerminalWriteForTests) {
    return 'The bot cannot finish saving this result. Ask a server admin to check it.'
  }

  if (updateMatch) {
    const values: { status: string; completedAt: number; draftData?: string | null } = {
      status: 'completed',
      completedAt: reportedAt,
    }
    if (reportedById) {
      const current =
        match ??
        (await db.select({ draftData: matches.draftData }).from(matches).where(eq(matches.id, matchId)).limit(1))[0]
      if (current) values.draftData = setReportedByInDraftData(current.draftData, reportedById)
    }
    await db.update(matches).set(values).where(eq(matches.id, matchId))
  }
  await db.delete(matchBans).where(eq(matchBans.matchId, matchId))
  return null
}

async function validateReportableSession(options: ReportMatchOptions, matchId: string): Promise<string | null> {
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
    if (record.phase === 'cancelled') return 'This match was cancelled. You cannot report a result for it.'
    if (record.phase !== 'active' && record.phase !== 'swap') return 'Finish the draft before reporting the result.'
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

async function rollbackParticipantRowsAfterLifecycleFailure(
  db: Database,
  options: ReportMatchOptions,
  matchId: string,
  participants: ParticipantRow[],
): Promise<string | null> {
  if (!(await shouldRollbackPreparedReportedMatch(options, matchId))) return null
  try {
    for (const participant of participants) {
      await db
        .update(matchParticipants)
        .set({
          civId: participant.civId,
          placement: participant.placement,
          ratingBeforeMu: participant.ratingBeforeMu,
          ratingBeforeSigma: participant.ratingBeforeSigma,
          ratingAfterMu: participant.ratingAfterMu,
          ratingAfterSigma: participant.ratingAfterSigma,
        })
        .where(and(eq(matchParticipants.matchId, matchId), eq(matchParticipants.playerId, participant.playerId)))
    }
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

async function shouldRollbackPreparedReportedMatch(options: ReportMatchOptions, matchId: string): Promise<boolean> {
  if (!options.sessionNamespace) return false
  try {
    const record = await getSessionRecord(options.sessionNamespace, matchId)
    if (!record) return false
    return record.phase === 'active' || record.phase === 'swap'
  } catch {
    return false
  }
}

async function finalizeReportedUnrankedMatch(
  db: Database,
  match: { id: string; draftData: string | null; gameMode: string; seasonId: string | null },
  participantRows: ParticipantRow[],
  originalParticipantRows: ParticipantRow[],
  reporterId: string,
  options: ReportMatchOptions,
): Promise<ReportResult> {
  const matchId = match.id
  const now = Date.now()

  await db
    .update(matchParticipants)
    .set({
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    })
    .where(eq(matchParticipants.matchId, matchId))

  const cleanupError = await ensureReportedMatchCleanup(db, options, matchId, now, reporterId, true)
  if (cleanupError) {
    if (options.ownedReport) return { error: cleanupError }
    const rollbackError = await rollbackParticipantRowsAfterLifecycleFailure(
      db,
      options,
      matchId,
      originalParticipantRows,
    )
    if (rollbackError) return { error: `${cleanupError} Automatic rollback also failed: ${rollbackError}` }
    return { error: cleanupError }
  }
  await reconcileCivLeaderboardMatchContribution(db, matchId)
  await reconcilePlayerCivStatMatchContributionFromRows(db, { ...match, status: 'completed' }, participantRows, {
    updatedAt: now,
    previous: 'empty',
  })

  const [updatedMatch] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1)

  const updatedParticipants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, matchId))

  return {
    match: updatedMatch!,
    participants: updatedParticipants,
  }
}

async function finalizeReportedTournamentMatch(
  db: Database,
  match: { id: string; draftData: string | null },
  originalParticipantRows: ParticipantRow[],
  reporterId: string,
  options: ReportMatchOptions,
): Promise<ReportResult> {
  const matchId = match.id
  const now = Date.now()

  await resetParticipantRatingSnapshots(db, matchId)

  const cleanupError = await ensureReportedMatchCleanup(db, options, matchId, now, reporterId, true)
  if (cleanupError) {
    if (options.ownedReport) return { error: cleanupError }
    const rollbackError = await rollbackParticipantRowsAfterLifecycleFailure(
      db,
      options,
      matchId,
      originalParticipantRows,
    )
    if (rollbackError) return { error: `${cleanupError} Automatic rollback also failed: ${rollbackError}` }
    return { error: cleanupError }
  }

  await removeCivLeaderboardMatchContribution(db, matchId)
  await removePlayerCivStatMatchContribution(db, matchId)
  await syncTournamentMatchAfterReport(db, matchId)

  const [updatedMatch] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1)

  const updatedParticipants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, matchId))

  return {
    match: updatedMatch!,
    participants: withNoLeaderboardRanks(updatedParticipants),
  }
}

async function resetParticipantRatingSnapshots(db: Database, matchId: string): Promise<void> {
  await db
    .update(matchParticipants)
    .set({
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    })
    .where(eq(matchParticipants.matchId, matchId))
}

function withNoLeaderboardRanks(participants: ParticipantRow[]): ParticipantRow[] {
  return participants.map(participant => ({
    ...participant,
    ratingBeforeMu: null,
    ratingBeforeSigma: null,
    ratingAfterMu: null,
    ratingAfterSigma: null,
  }))
}

function setReportedByInDraftData(draftData: string | null, reporterId: string): string | null {
  const normalizedReporterId = reporterId.trim()
  if (normalizedReporterId.length === 0) return draftData
  if (!draftData) return JSON.stringify({ reportedById: normalizedReporterId })

  try {
    const parsed = JSON.parse(draftData)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return draftData
    return JSON.stringify({
      ...(parsed as Record<string, unknown>),
      reportedById: normalizedReporterId,
    })
  } catch {
    return draftData
  }
}
