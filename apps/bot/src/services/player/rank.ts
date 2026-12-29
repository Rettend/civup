import type { CurrentRankAssignment, RankedRolePlayerPreview } from '../ranked/role-sync.ts'
import type { RankedRoleConfig } from '../ranked/roles.ts'
import type { PlacementRatings } from './provisional.ts'
import type { Database } from '@civup/db'
import type { CompetitiveTier, LeaderboardMode } from '@civup/game'
import type { resolveOverallRank } from '@civup/rating'
import { and, eq, getTableColumns } from 'drizzle-orm'
import { divisionRankStates, playerRatings } from '@civup/db'
import { LEADERBOARD_MODES, parseLeaderboardMode } from '@civup/game'
import {
  getLeaderboardMinGames,
  isOverallRankPolicyVersion,
  PUBLIC_RANK_REQUIREMENTS,
  visiblePublicRating,
} from '@civup/rating'
import { buildLeaderboardRankByPlayer, ladderBand } from '../leaderboard/rank.ts'
import { getStoredLeaderboardModeSnapshots } from '../leaderboard/snapshot.ts'
import { previewRankedRoles } from '../ranked/role-sync.ts'
import {
  getAssignedRankRoleId,
  getConfiguredDivisionLabel,
  getConfiguredRankedRoleId,
  getConfiguredRankedRoleLabel,
  getLowestRankedRoleTier,
} from '../ranked/roles.ts'
import { loadCombinedRating } from '../season/combined.ts'
import { projectPublicRatingDecay } from '../season/decay.ts'
import { getDisplaySeason } from '../season/index.ts'
import { isProvisional, loadPlacementRatings } from './provisional.ts'

export interface PlayerRatingSummary {
  playerId: string
  mode: string
  mu: number
  sigma: number
  gamesPlayed: number
  wins: number
  importedGames: number
  effectiveGames: number
  winsVsTier1: number
  winsVsTier2Plus: number
  effectiveWinsVsTier1: number
  effectiveWinsVsTier2Plus: number
  lastPlayedAt: number | null
  publicRating?: number | null
  lifetimeGamesPlayed?: number
}

export interface PlayerRankModeSummary {
  unplayed?: boolean
  needsModeRank?: boolean
  provisional?: boolean
  divisionMinimum?: number | null
  mode: LeaderboardMode
  tier: CompetitiveTier | null
  tierLabel: string | null
  tierRoleId: string | null
  rating: number | null
  gamesPlayed: number
  wins: number
  rank: number | null
  eligible: boolean
}

export interface PlayerRankProfile {
  overallRating?: number | null
  overallProvisional?: boolean
  divisionRoleIdsByMinimum?: Record<string, string>
  unrankedRoleId?: string | null
  roleIdsByTier?: Record<string, string | null>
  labelsByTier?: Record<string, string | null>
  overallTier: CompetitiveTier | null
  overallRoleId: string | null
  overallLabel: string | null
  modes: Record<LeaderboardMode, PlayerRankModeSummary>
}

export async function getPlayerStatsRankProfile(
  db: Database,
  kv: KVNamespace,
  guildId: string,
  playerId: string,
  now = Date.now(),
): Promise<{
  rankProfile: PlayerRankProfile
  ratingRows: PlayerRatingSummary[]
}> {
  const [preview, ratingRows, season] = await Promise.all([
    previewRankedRoles({ db, kv, guildId, playerIds: [playerId] }),
    db
      .select({ ...getTableColumns(playerRatings), divisionResult: divisionRankStates.resultJson })
      .from(playerRatings)
      .leftJoin(
        divisionRankStates,
        and(eq(divisionRankStates.playerId, playerRatings.playerId), eq(divisionRankStates.guildId, guildId)),
      )
      .where(eq(playerRatings.playerId, playerId)),
    getDisplaySeason(db),
  ])

  const previewPlayer = preview.playerPreviews.find(player => player.playerId === playerId) ?? null
  const ready = !season || season.publicReadsEnabled
  const displayRatings = await projectPublicRatingDecay(db, ratingRows, now, season)
  let displayPlayer = previewPlayer
  const coherent = ratingRows[0]?.divisionResult
    ? (JSON.parse(ratingRows[0].divisionResult) as ReturnType<typeof resolveOverallRank>)
    : null
  if (coherent && isOverallRankPolicyVersion(coherent.policyVersion) && displayPlayer)
    displayPlayer = {
      ...displayPlayer,
      managed: !!coherent.band,
      assignment: {
        ...displayPlayer.assignment,
        tier: coherent.band?.tier ?? 'tier5',
        unranked: !coherent.band,
        divisionMinimum: coherent.band?.minimum ?? null,
        sourceMode: coherent.sourceMode,
        policyVersion: coherent.policyVersion,
        overallRating: coherent.overallRating,
      },
    }
  const rankedSeason = ready ? season : null
  const placement =
    rankedSeason?.ratingSystem === 'rp' ? await loadPlacementRatings(db, rankedSeason.id, [playerId]) : null
  const rankProfile = buildPlayerRankProfile(
    displayPlayer,
    displayRatings,
    preview.config,
    ready,
    !!rankedSeason,
    placement,
  )
  if (rankedSeason) {
    const overall = placement?.(playerId, 'global')
    if (overall) {
      rankProfile.overallRating = overall.seasonGames > 0 ? overall.publicRating : null
      rankProfile.overallProvisional = isProvisional(overall.effectiveGames)
    } else {
      rankProfile.overallRating = await loadCombinedRating(db, rankedSeason.id, playerId)
    }
    await attachPublicLeaderboardPositions(kv, rankProfile, playerId, rankedSeason.seasonNumber, placement)
  }
  return { rankProfile, ratingRows: displayRatings }
}

export async function getPlayerRankProfile(
  db: Database,
  kv: KVNamespace,
  guildId: string,
  playerId: string,
  now = Date.now(),
): Promise<PlayerRankProfile> {
  return (await getPlayerStatsRankProfile(db, kv, guildId, playerId, now)).rankProfile
}

async function attachPublicLeaderboardPositions(
  kv: KVNamespace,
  profile: PlayerRankProfile,
  playerId: string,
  seasonNumber: number,
  placement: PlacementRatings | null,
) {
  const modes = LEADERBOARD_MODES.filter(
    mode =>
      mode !== 'red-death' &&
      profile.modes[mode].eligible &&
      (placement?.(playerId, mode) || profile.modes[mode].gamesPlayed >= getLeaderboardMinGames(mode)),
  )
  const snapshots = await getStoredLeaderboardModeSnapshots(kv, modes)
  for (const mode of LEADERBOARD_MODES) {
    const snapshot = snapshots.get(mode)
    profile.modes[mode].rank =
      snapshot?.seasonNumber === seasonNumber ? (buildLeaderboardRankByPlayer(snapshot).get(playerId) ?? null) : null
  }
}

function buildPlayerRankProfile(
  previewPlayer: RankedRolePlayerPreview | null,
  ratingRows: PlayerRatingSummary[],
  config: RankedRoleConfig,
  ready: boolean,
  requireRatings: boolean,
  placement: PlacementRatings | null,
): PlayerRankProfile {
  const ratingByMode = new Map(
    ratingRows.flatMap(row => {
      const mode = parseLeaderboardMode(row.mode)
      return mode ? [[mode, row] as const] : []
    }),
  )

  const modes = Object.fromEntries(
    LEADERBOARD_MODES.map(mode => {
      const ratingRow = ratingByMode.get(mode)
      const placed = ratingRow && placement?.(ratingRow.playerId, mode)
      const played = !placed || placed.seasonGames > 0
      const effectiveGames = placed?.effectiveGames ?? ratingRow?.effectiveGames ?? 0
      const modeBand =
        played && (placed || config.divisionPolicy)
          ? ladderBand({
              mode,
              publicRating: ratingRow?.publicRating,
              effectiveGames,
              placement: !!placed,
              seasonGames: placed?.seasonGames,
              seasonEffectiveGames: placed?.seasonEffectiveGames,
            })
          : null
      const tier = modeBand?.tier ?? null
      if (requireRatings && ratingRow && ratingRow.publicRating == null)
        throw new Error('Public rating data is incomplete.')

      return [
        mode,
        {
          mode,
          tier,
          ...(config.divisionPolicy || placed ? { divisionMinimum: modeBand?.minimum ?? null } : {}),
          tierLabel: modeBand
            ? getConfiguredDivisionLabel(config, modeBand.minimum)
            : tier
              ? getConfiguredRankedRoleLabel(config, tier)
              : 'Unranked',
          tierRoleId: modeBand
            ? (config.divisionPolicy?.roleIdsByMinimum[modeBand.minimum] ?? null)
            : tier
              ? getConfiguredRankedRoleId(config, tier)
              : null,
          rating:
            ready && played && ratingRow?.publicRating != null ? visiblePublicRating(ratingRow.publicRating) : null,
          gamesPlayed: placed?.seasonGames ?? ratingRow?.gamesPlayed ?? 0,
          wins: placed?.seasonWins ?? ratingRow?.wins ?? 0,
          rank: null,
          ...(placed && played && !modeBand ? { needsModeRank: true } : {}),
          ...(placed ? (played ? { provisional: isProvisional(effectiveGames) } : { unplayed: true }) : {}),
          eligible:
            placed || config.divisionPolicy
              ? !!modeBand
              : (ratingRow?.gamesPlayed ?? 0) >= getLeaderboardMinGames(mode) &&
                (mode === 'red-death' || !requireRatings || effectiveGames >= PUBLIC_RANK_REQUIREMENTS.qualification),
        } satisfies PlayerRankModeSummary,
      ]
    }),
  ) as Record<LeaderboardMode, PlayerRankModeSummary>

  const fallbackTier = getLowestRankedRoleTier(config)
  const overall = normalizeOverallAssignment(
    previewPlayer?.managed ? previewPlayer.assignment : null,
    previewPlayer?.managed ? fallbackTier : null,
  )

  return {
    divisionRoleIdsByMinimum: config.divisionPolicy?.roleIdsByMinimum,
    overallTier: overall?.tier ?? null,
    unrankedRoleId: config.unrankedRoleId,
    roleIdsByTier: Object.fromEntries(config.tiers.map((slot, index) => [`tier${index + 1}`, slot.roleId])),
    labelsByTier: Object.fromEntries(config.tiers.map((slot, index) => [`tier${index + 1}`, slot.label])),
    overallRoleId: previewPlayer?.managed
      ? getAssignedRankRoleId(config, previewPlayer.assignment)
      : (config.unrankedRoleId ?? null),
    overallLabel: config.divisionPolicy
      ? getConfiguredDivisionLabel(config, previewPlayer?.assignment.divisionMinimum ?? -1)
      : overall?.tier
        ? getConfiguredRankedRoleLabel(config, overall.tier)
        : 'Unranked',
    modes,
  }
}

function normalizeOverallAssignment(
  assignment: CurrentRankAssignment | null,
  fallbackTier: CompetitiveTier | null,
): { tier: CompetitiveTier } | null {
  if (assignment) return { tier: assignment.tier }
  if (fallbackTier) return { tier: fallbackTier }
  return null
}
