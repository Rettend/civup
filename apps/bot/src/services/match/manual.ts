import type {
  CreateManualReportedMatchInput,
  CreateManualReportedMatchResult,
  CreateRemapReportedMatchInput,
  CreateRemapReportedMatchResult,
  ManualReportedMatchPlayerInput,
} from './types.ts'
import type { Database } from '@civup/db'
import type { DraftState, GameMode, LeaderDataVersion, ResolvedMapVoteResult } from '@civup/game'
import { and, eq, isNull, ne, notExists, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { matches, matchParticipants, players, seasonMatchReports, seasons } from '@civup/db'
import {
  createDefaultGameSettingsAgreement,
  getLeaders,
  maxPlayerCount,
  playerCountOptions,
  slotToTeamIndex,
  startPlayerCountOptions,
} from '@civup/game'
import * as m from '@civup/i18n/messages'
import { notifyInitialMatchResult } from '../../session-runtime/match-changes.ts'
import { runDbBatch } from '../db/batch.ts'
import { reconcileCivLeaderboardMatchContribution } from '../leaderboard/civ-snapshot.ts'
import { reconcilePlayerCivStatMatchContributionFromRows } from '../leaderboard/player-civ-stats.ts'
import { refreshPlayerSummariesForMatch } from '../player-summary/projection.ts'
import { loadMatchOpponentTiers } from '../ranked/match-tiers.ts'
import { getActiveSeason, getRankedSeason } from '../season/index.ts'
import { runUnbufferedRatingMutation } from '../season/maintenance.ts'
import { matchCorrectionAgeError } from '../season/policy.ts'
import { isMatchTournamentLinked } from '../tournament/index.ts'
import {
  draftLeaderData,
  getDraftStateFromDraftData,
  getHostIdFromDraftData,
  getMapVoteResultFromDraftData,
  getStoredGameModeContext,
} from './draft-data.ts'
import { splitValuesForD1InsertLimit } from './draft.ts'
import { buildPermanentAllyFfaEffectiveRows } from './permanent-ally.ts'
import { parseModerationPlacements } from './placements.ts'
import { finalizeIsolatedSeasonReport, usesIsolatedSeasonRatings } from './report.ts'

const MANUAL_MATCH_ID_LENGTH = 10
const MATCH_PARTICIPANT_INSERT_COLUMN_COUNT = 9
const LIVE_LEADER_IDS = new Set(getLeaders('live').map(leader => leader.id))
const BETA_LEADER_IDS = new Set(getLeaders('beta').map(leader => leader.id))

interface CreateReportedMatchOptions {
  rankedRoleGuildId?: string | null
}

interface ReportedMatchPlayer extends Omit<ManualReportedMatchPlayerInput, 'civId'> {
  civId: string | null
  team: number | null
  placement: number
}

interface ReportedMatchInput {
  matchId?: string
  gameMode: string
  seasonId: string | null
  /** When the match record is dated, if not at the time it was reported. */
  createdAt?: number
  /** Normal games are never rated and do not need a running season. */
  playType?: 'ranked' | 'normal'
  permanentAlly: boolean
  players: ReportedMatchPlayer[]
  reporterId: string
  reportedAt: number
  leaderDataVersion: LeaderDataVersion
  bbgBetaVersion?: string | null
  hostId: string | null
  mapVoteResult?: ResolvedMapVoteResult | null
  remapOfMatchId?: string
}

export function createManualReportedMatch(
  ...args: Parameters<typeof createManualReportedMatchImpl>
): Promise<CreateManualReportedMatchResult> {
  return runUnbufferedRatingMutation(args[0], args[2].matchId ?? 'manual-report', () =>
    createManualReportedMatchImpl(...args),
  )
}

async function createManualReportedMatchImpl(
  db: Database,
  kv: KVNamespace,
  input: CreateManualReportedMatchInput,
  options: CreateReportedMatchOptions = {},
): Promise<CreateManualReportedMatchResult> {
  const validationError = validateManualReportedMatchInput(input)
  if (validationError) return { error: validationError }

  const playerCount = input.players.length
  const permanentAlly = input.mode === 'ffa' && input.permanentAlly === true
  return saveModeratorReport(
    db,
    kv,
    {
      ...input,
      gameMode: input.mode,
      seasonId:
        input.playType === 'normal'
          ? ((await getRankedSeason(db))?.id ?? null)
          : ((await getActiveSeason(db))?.id ?? null),
      permanentAlly,
      ...draftLeaderData(input.leaderDataVersion ?? resolveManualReportLeaderDataVersion(input.players)),
      hostId: input.players[0]?.playerId ?? input.reporterId,
      players: input.players.map((player, index) => {
        const team = resolveManualReportTeam(input.mode, index, playerCount)
        return {
          ...player,
          team,
          placement: input.mode === 'ffa' ? resolveManualFfaPlacement(index, permanentAlly) : (team ?? 0) + 1,
        }
      }),
    },
    options,
  )
}

export function createRemapReportedMatch(
  ...args: Parameters<typeof createRemapReportedMatchImpl>
): Promise<CreateRemapReportedMatchResult> {
  return runUnbufferedRatingMutation(args[0], args[2].matchId ?? args[2].sourceMatchId, () =>
    createRemapReportedMatchImpl(...args),
  )
}

async function createRemapReportedMatchImpl(
  db: Database,
  kv: KVNamespace,
  input: CreateRemapReportedMatchInput,
  options: CreateReportedMatchOptions = {},
): Promise<CreateRemapReportedMatchResult> {
  const { sourceMatchId } = input
  const [source] = await db.select().from(matches).where(eq(matches.id, sourceMatchId)).limit(1)
  if (!source) return { error: m.bot_match_not_found({ matchId: sourceMatchId }) }
  if (source.status !== 'completed') return { error: m.bot_match_remap_report_original({ matchId: sourceMatchId }) }
  if (await isMatchTournamentLinked(db, sourceMatchId)) return { error: m.bot_match_remap_tournament() }

  const context = getStoredGameModeContext(source.gameMode, source.draftData)
  if (!context || context.redDeath || context.civBlitz) return { error: m.bot_match_remap_unsupported_mode() }

  const normal = context.leaderboardMode == null
  const activeSeason = await getActiveSeason(db)
  let seasonId: string | null
  let remapCreatedAt = input.reportedAt
  if (normal && source.seasonId == null) {
    // Normal games played off-season never had a season, and the remap does not get one either.
    seasonId = null
  } else if (activeSeason && source.seasonId === activeSeason.id) {
    seasonId = activeSeason.id
  } else if (!normal && source.seasonId) {
    // A ranked result from a season that just ended can still be reported until the reporting window closes.
    const [season] = await db.select().from(seasons).where(eq(seasons.id, source.seasonId)).limit(1)
    const open =
      season != null &&
      !season.active &&
      season.endsAt != null &&
      season.finalizedAt == null &&
      season.reportingDeadline != null &&
      input.reportedAt < season.reportingDeadline
    if (!open) return { error: m.bot_match_remap_current_season() }
    seasonId = season.id
    // The remap belongs to the game that was played during the season, not to the time it was reported.
    remapCreatedAt = Math.min(input.reportedAt, season.endsAt! - 1)
  } else {
    return { error: m.bot_match_remap_current_season() }
  }
  if (matchCorrectionAgeError(source, input.reportedAt)) return { error: m.bot_match_remap_too_old() }

  const roster = await db
    .select({ participant: matchParticipants, displayName: players.displayName, avatarUrl: players.avatarUrl })
    .from(matchParticipants)
    .innerJoin(players, eq(players.id, matchParticipants.playerId))
    .where(eq(matchParticipants.matchId, sourceMatchId))
  if (roster.length === 0) return { error: m.bot_match_no_players({ matchId: sourceMatchId }) }

  const sourceParticipants = roster.map(row => row.participant)
  const parsedPlacements = parseModerationPlacements(context.mode, input.placements, sourceParticipants, {
    permanentAlly: context.permanentAlly,
  })
  if ('error' in parsedPlacements) return parsedPlacements

  if (context.permanentAlly) {
    // FFA teammates are recorded by shared placement rather than a team number.
    const originalTeams = buildPermanentAllyFfaEffectiveRows(sourceParticipants)
    if ('error' in originalTeams) return { error: m.bot_match_remap_invalid_ally_teams() }
    const remapPlacementByTeam = new Map<number, number>()
    for (const player of originalTeams) {
      const placement = parsedPlacements.placementsByPlayer.get(player.playerId)!
      const teammatePlacement = remapPlacementByTeam.get(player.team)
      if (teammatePlacement != null && teammatePlacement !== placement)
        return { error: m.bot_match_remap_keep_ally_teams() }
      remapPlacementByTeam.set(player.team, placement)
    }
  }

  const seats = getDraftStateFromDraftData(source.draftData)?.seats
  if (Array.isArray(seats)) {
    const seatOrder = new Map(seats.map((seat, index) => [seat?.playerId, index]))
    roster.sort(
      (a, b) =>
        (seatOrder.get(a.participant.playerId) ?? seats.length) -
        (seatOrder.get(b.participant.playerId) ?? seats.length),
    )
  }

  const remapPlayers: ReportedMatchPlayer[] = []
  for (const { participant, displayName, avatarUrl } of roster) {
    const placement = parsedPlacements.placementsByPlayer.get(participant.playerId)
    if (placement == null) return { error: m.bot_match_remap_player_placement({ playerId: participant.playerId }) }
    remapPlayers.push({
      playerId: participant.playerId,
      civId: participant.civId,
      team: participant.team,
      placement,
      displayName,
      avatarUrl,
    })
  }

  const result = await saveModeratorReport(
    db,
    kv,
    {
      ...input,
      gameMode: source.gameMode,
      seasonId,
      playType: normal ? 'normal' : 'ranked',
      createdAt: remapCreatedAt,
      permanentAlly: context.permanentAlly,
      leaderDataVersion: context.leaderDataVersion,
      bbgBetaVersion: context.bbgBetaVersion,
      hostId: getHostIdFromDraftData(source.draftData),
      mapVoteResult: getMapVoteResultFromDraftData(source.draftData),
      remapOfMatchId: sourceMatchId,
      players: remapPlayers,
    },
    options,
  )
  return 'error' in result ? result : { ...result, sourceMatchId }
}

async function saveModeratorReport(
  db: Database,
  kv: KVNamespace,
  input: ReportedMatchInput,
  options: CreateReportedMatchOptions,
): Promise<CreateManualReportedMatchResult> {
  const result = await insertReportedMatch(db, kv, input, options)
  if ('error' in result) return result
  try {
    await notifyInitialMatchResult(db, result.match.id, input.reporterId, input.reportedAt, {
      reason: input.remapOfMatchId ? 'Remap reported by a moderator.' : 'Manual result reported by a moderator.',
    })
  } catch (error) {
    console.error(`Failed to save moderator report audit for match ${result.match.id}:`, error)
    return { error: m.bot_match_saved_incomplete({ matchId: result.match.id }) }
  }
  await refreshPlayerSummariesForMatch(db, result.match.id)
  return result
}

async function insertReportedMatch(
  db: Database,
  kv: KVNamespace,
  input: ReportedMatchInput,
  options: CreateReportedMatchOptions,
): Promise<CreateManualReportedMatchResult> {
  const isolatedSeason = await usesIsolatedSeasonRatings(db, input.seasonId)
  if (!isolatedSeason && input.playType !== 'normal')
    return {
      error: input.remapOfMatchId ? m.bot_match_remap_rating_unavailable() : m.bot_match_manual_active_season(),
    }

  const matchId = input.matchId ?? (await createUniqueManualMatchId(db))
  const [existingMatch] = await db.select({ id: matches.id }).from(matches).where(eq(matches.id, matchId)).limit(1)
  if (existingMatch) return { error: `Match **${matchId}** already exists.` }

  const draftData = buildManualReportedDraftData(matchId, input)
  const leaderboardMode = getStoredGameModeContext(input.gameMode, draftData)?.leaderboardMode
  const isolatedReport = isolatedSeason && leaderboardMode != null
  const match = {
    id: matchId,
    gameMode: input.gameMode,
    status: isolatedReport ? 'active' : 'completed',
    isOld: false,
    seasonId: input.seasonId,
    draftData,
    createdAt: input.createdAt ?? input.reportedAt,
    completedAt: isolatedReport ? null : input.reportedAt,
  }
  const participantRows = input.players.map(player => ({
    matchId,
    playerId: player.playerId,
    team: player.team,
    civId: player.civId,
    placement: player.placement,
    ratingBeforeMu: null,
    ratingBeforeSigma: null,
    ratingAfterMu: null,
    ratingAfterSigma: null,
  }))

  let inserted = false
  try {
    if (input.remapOfMatchId == null) await upsertManualReportPlayers(db, input.players, input.reportedAt)

    if (input.remapOfMatchId) {
      // Check and insert in one statement so simultaneous reports cannot rate the same remap twice.
      const existingRemap = db
        .select({ id: matches.id })
        .from(matches)
        .where(
          and(
            input.seasonId ? eq(matches.seasonId, input.seasonId) : isNull(matches.seasonId),
            ne(matches.status, 'cancelled'),
            sql`instr(${matches.draftData}, ${`"remapOfMatchId":${JSON.stringify(input.remapOfMatchId)}`}) > 0`,
          ),
        )
        .limit(1)
      const added = await db.get<{ id: string }>(sql`
        INSERT INTO ${matches} (id, game_mode, status, is_old, season_id, draft_data, created_at, completed_at)
        SELECT ${match.id}, ${match.gameMode}, ${match.status}, 0, ${match.seasonId}, ${match.draftData}, ${match.createdAt}, ${match.completedAt}
        WHERE ${notExists(existingRemap)}
        RETURNING id
      `)
      if (!added) {
        const [existing] = await existingRemap
        return {
          error: existing
            ? m.bot_match_remap_duplicate({ matchId: input.remapOfMatchId, remapId: existing.id })
            : m.bot_match_result_failed(),
        }
      }
    } else {
      await db.insert(matches).values(match)
    }
    inserted = true

    for (const chunk of splitValuesForD1InsertLimit(participantRows, MATCH_PARTICIPANT_INSERT_COLUMN_COUNT)) {
      await db.insert(matchParticipants).values(chunk)
    }

    if (isolatedReport) {
      const result = await finalizeIsolatedSeasonReport(
        db,
        match,
        participantRows,
        input.reporterId,
        { acceptedAt: input.reportedAt },
        await loadMatchOpponentTiers(
          db,
          kv,
          options.rankedRoleGuildId,
          participantRows.map(row => row.playerId),
        ),
      )
      if ('error' in result) return handleFailedSeasonReport(db, matchId, result)
      return {
        match: result.match,
        participants: result.participants,
        previousStatus: 'manual',
        recalculatedMatchIds: [],
      }
    }

    await reconcileCivLeaderboardMatchContribution(db, matchId)
    await reconcilePlayerCivStatMatchContributionFromRows(db, match, participantRows, {
      updatedAt: input.reportedAt,
      previous: 'empty',
    })

    const [updatedMatch] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1)
    const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, matchId))
    if (!updatedMatch) return { error: `Could not find the new match **${matchId}**.` }

    return {
      match: updatedMatch,
      participants,
      previousStatus: 'manual',
      recalculatedMatchIds: [],
    }
  } catch (error) {
    if (inserted && isolatedReport) {
      console.error(`Failed to report match ${matchId}:`, error)
      return handleFailedSeasonReport(db, matchId, { error: m.bot_match_result_failed() })
    }
    if (inserted) {
      await rollbackManualReportedMatch(db, matchId).catch(rollbackError => {
        console.error(`Failed to roll back match ${matchId}:`, rollbackError)
      })
    }
    throw error
  }
}

async function upsertManualReportPlayers(db: Database, roster: ReportedMatchPlayer[], reportedAt: number) {
  for (const player of roster) {
    const profile = { displayName: player.displayName, avatarUrl: player.avatarUrl ?? null }
    await db
      .insert(players)
      .values({ id: player.playerId, ...profile, createdAt: reportedAt })
      .onConflictDoUpdate({ target: players.id, set: profile })
  }
}

function validateManualReportedMatchInput(input: CreateManualReportedMatchInput): string | null {
  const permanentAlly = input.mode === 'ffa' && input.permanentAlly === true
  const allowedCounts =
    input.mode === 'ffa'
      ? startPlayerCountOptions(input.mode, maxPlayerCount(input.mode), { permanentAlly })
      : playerCountOptions(input.mode)
  if (!allowedCounts.includes(input.players.length)) {
    return `${input.mode} manual reports require ${formatAllowedCounts(allowedCounts)} players.`
  }

  const playerIds = new Set<string>()
  const civIds = new Set<string>()
  for (const player of input.players) {
    if (!player.playerId.trim()) return 'Manual reports require every player slot to have a player.'
    if (!player.displayName.trim()) return `Manual report player **${player.playerId}** is missing a display name.`
    if (!LIVE_LEADER_IDS.has(player.civId) && !BETA_LEADER_IDS.has(player.civId))
      return `Unknown leader: **${player.civId}**.`
    if (playerIds.has(player.playerId)) return `<@${player.playerId}> is listed more than once.`
    if (civIds.has(player.civId)) return `Leader **${player.civId}** is listed more than once.`
    playerIds.add(player.playerId)
    civIds.add(player.civId)
  }

  return null
}

async function createUniqueManualMatchId(db: Database): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const matchId = nanoid(MANUAL_MATCH_ID_LENGTH)
    const [existingMatch] = await db.select({ id: matches.id }).from(matches).where(eq(matches.id, matchId)).limit(1)
    if (!existingMatch) return matchId
  }
  throw new Error('Failed to allocate a manual match id.')
}

function buildManualReportedDraftData(matchId: string, input: ReportedMatchInput): string {
  const state: DraftState = {
    matchId,
    formatId: 'manual-report',
    seats: input.players.map(player => ({
      playerId: player.playerId,
      displayName: player.displayName,
      avatarUrl: player.avatarUrl ?? null,
      team: player.team ?? undefined,
    })),
    steps: [],
    currentStepIndex: -1,
    submissions: {},
    bans: [],
    picks: input.players.flatMap((player, index) =>
      player.civId == null ? [] : [{ civId: player.civId, seatIndex: index, stepIndex: index }],
    ),
    availableCivIds: [],
    duplicateFactions: false,
    status: 'complete',
    cancelReason: null,
    pendingBlindBans: [],
  }

  return JSON.stringify({
    manualReport: true,
    banCount: 0,
    completedAt: input.reportedAt,
    hostId: input.hostId,
    reportedById: input.reporterId,
    leaderDataVersion: input.leaderDataVersion,
    bbgBetaVersion: input.bbgBetaVersion ?? undefined,
    mapVoteResult: input.mapVoteResult ?? null,
    remapOfMatchId: input.remapOfMatchId,
    ...(input.playType === 'normal'
      ? { gameSettings: createDefaultGameSettingsAgreement({ playType: 'normal' }) }
      : {}),
    redDeath: false,
    permanentAlly: input.permanentAlly,
    hiddenDraft: false,
    state,
  })
}

function resolveManualReportLeaderDataVersion(players: ManualReportedMatchPlayerInput[]): LeaderDataVersion {
  return players.some(player => !LIVE_LEADER_IDS.has(player.civId) && BETA_LEADER_IDS.has(player.civId))
    ? 'beta'
    : 'live'
}

function resolveManualFfaPlacement(index: number, permanentAlly: boolean): number {
  return permanentAlly ? Math.floor(index / 2) + 1 : index + 1
}

function resolveManualReportTeam(mode: GameMode, slot: number, playerCount: number): number | null {
  return mode === 'ffa' ? null : slotToTeamIndex(mode, slot, playerCount)
}

async function rollbackManualReportedMatch(db: Database, matchId: string): Promise<void> {
  await db.delete(matchParticipants).where(eq(matchParticipants.matchId, matchId))
  await db.delete(matches).where(eq(matches.id, matchId))
}

async function handleFailedSeasonReport(
  db: Database,
  matchId: string,
  failure: { error: string },
): Promise<{ error: string }> {
  const reportQuery = db
    .select({ matchId: seasonMatchReports.matchId })
    .from(seasonMatchReports)
    .where(eq(seasonMatchReports.matchId, matchId))
    .limit(1)
  const unreported = notExists(reportQuery)
  await runDbBatch(db, [
    db.delete(matchParticipants).where(and(eq(matchParticipants.matchId, matchId), unreported)),
    db.delete(matches).where(and(eq(matches.id, matchId), unreported)),
  ])
  const [report] = await reportQuery
  return report ? { error: m.bot_match_ratings_saved_report_incomplete({ matchId }) } : failure
}

export function formatAllowedCounts(counts: readonly number[]): string {
  if (counts.length === 1) return String(counts[0])
  return `${counts.slice(0, -1).join(', ')} or ${counts[counts.length - 1]}`
}
