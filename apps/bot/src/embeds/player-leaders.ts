import type { PlayerCivRankingSummary, PlayerCivStatSummary } from '../services/leaderboard/player-civ-stats.ts'
import type { PlayerRankProfile, PlayerRatingSummary } from '../services/player/rank.ts'
import type { SeasonSelection } from '../services/season/selection.ts'
import type { Database } from '@civup/db'
import type { GameMode, LeaderboardMode } from '@civup/game'
import { Embed } from 'discord-hono'
import { and, eq } from 'drizzle-orm'
import { matches, matchParticipants, players } from '@civup/db'
import { formatLeaderboardModeLabel, formatModeLabel, getLeader, LEADERBOARD_MODES } from '@civup/game'
import { leaderEmojiMention } from '../constants/leader-emojis.ts'
import { listPlayerCivStats, loadPlayerCivRankingSummaries } from '../services/leaderboard/player-civ-stats.ts'
import { hydrateModeRatingSnapshotsFromEvents } from '../services/match/rating-events.ts'
import { loadPlacementRatings } from '../services/player/provisional.ts'
import { loadSelectedSeasonRatings } from '../services/season/ratings.ts'
import { resolveSeasonSelection } from '../services/season/selection.ts'
import { historicalModeRankLabel, loadSeasonStandings } from '../services/season/standings.ts'
import { formatRecord } from './format.ts'
import { buildPlayerCardDescription, countFfaRatingWins, formatModeStats, getRatingModes } from './player-card.ts'

export type LeadersModeFilter = 'all' | GameMode

const TOP_LEADER_LIMIT = 10
const BEST_LEADER_LIMIT = 10
const FIELD_VALUE_LIMIT = 1024
const NOT_ENOUGH_LEADER_DATA = 'Not enough leader data'
const TOP_PLAYED_NOTE = '-# Ranked by number of games played'
const BEST_LEADERS_NOTE = '-# Ranked by leader performance'

interface LeaderRankRow {
  stat: PlayerCivStatSummary
  ranking: PlayerCivRankingSummary
}

export async function playerLeadersEmbed(
  db: Database,
  playerId: string,
  modeFilter: LeadersModeFilter = 'all',
  options: {
    rankProfile?: PlayerRankProfile | null
    ratingRows?: readonly PlayerRatingSummary[]
    visibleModes?: readonly LeaderboardMode[]
    season?: SeasonSelection
    kv?: KVNamespace
    historicalRoleIds?: Record<string, string | null>
    historicalRoleLabels?: Record<string, string>
    unrankedRoleId?: string | null
  } = {},
): Promise<Embed> {
  const selected = await resolveSeasonSelection(db, options.season ?? 'current')
  const displaySeason = selected.season
  const historical = displaySeason != null && !displaySeason.active
  const [player, ratings, placement] = await Promise.all([
    db
      .select()
      .from(players)
      .where(eq(players.id, playerId))
      .limit(1)
      .then(rows => rows[0] ?? null),
    !displaySeason && !selected.allTime && options.ratingRows
      ? Promise.resolve(options.ratingRows)
      : loadSelectedSeasonRatings(db, selected, [playerId]),
    (historical || !options.rankProfile) && selected.ratingSeason?.ratingSystem === 'rp'
      ? loadPlacementRatings(db, selected.ratingSeason.id, [playerId])
      : null,
  ])

  const requestedModeLabel = modeFilter === 'all' ? null : formatModeLabel(modeFilter, modeFilter)
  const rankProfile = historical ? null : (options.rankProfile ?? null)
  const historicalStandings = historical ? await loadSeasonStandings(db, options.kv, displaySeason.id) : null
  const historicalPositions = Object.fromEntries(
    (historicalStandings?.modes ?? []).flatMap(row =>
      row.playerId === playerId && row.position != null ? [[row.mode, row.position]] : [],
    ),
  )
  const visibleModes = options.visibleModes ?? LEADERBOARD_MODES
  const playerCivFilter = {
    seasonId: displaySeason?.id ?? null,
    mode: modeFilter === 'all' ? null : modeFilter,
  }

  const leaderStats = await listPlayerCivStats(db, playerCivFilter, playerId)
  const topPlayedLeaders = sortLeaderStatsByGames(leaderStats).slice(0, TOP_LEADER_LIMIT)
  const rankings = await loadPlayerCivRankingSummaries(
    db,
    playerCivFilter,
    playerId,
    leaderStats.map(stat => stat.civId),
  )
  const rankRows = buildRankRows(leaderStats, rankings)

  const fields: Array<{ name: string; value: string; inline?: boolean }> = []
  const ratingModes = getRatingModes(modeFilter, visibleModes)
  const ffaRatingWins = ratingModes.includes('ffa')
    ? await countPlayerFfaRatingWins(db, playerId, modeFilter, displaySeason?.id ?? null)
    : 0

  const legacySeason = displaySeason?.ratingSystem === 'legacy'
  for (const mode of ratingModes) {
    const ratingRow = ratings.find(row => row.mode === mode)
    if (!ratingRow || (!legacySeason && ratingRow.publicRating == null)) continue
    if (ratingRow.gamesPlayed === 0 && ratingRow.effectiveGames === 0 && ratingRow.publicRating == null) continue

    fields.push({
      name: formatLeaderboardModeLabel(mode, mode),
      value: formatModeStats(rankProfile?.modes[mode], ratingRow, mode, {
        placement: placement?.(playerId, mode),
        labelsByTier: rankProfile?.labelsByTier,
        ffaRatingWins,
        position: historicalPositions[mode],
        historicalRankLabel: historical
          ? historicalModeRankLabel(
              historicalStandings?.modes.find(row => row.playerId === playerId && row.mode === mode),
              displaySeason.seasonNumber,
              options.historicalRoleIds,
              options.unrankedRoleId,
              options.historicalRoleLabels,
            )
          : undefined,
        publicEra: !legacySeason,
        currentRatingLabel: selected.allTime,
        roleIdsByTier: rankProfile?.roleIdsByTier,
        unrankedRoleId: rankProfile?.unrankedRoleId,
      }),
      inline: true,
    })
  }

  const topPlayedValue = formatTopPlayedLeaderList(topPlayedLeaders, rankings)
  if (topPlayedValue) {
    fields.push({
      name: requestedModeLabel ? `Most Played Leaders (${requestedModeLabel})` : 'Most Played Leaders',
      value: topPlayedValue,
      inline: false,
    })
  }

  const bestValue = formatBestLeaderList(rankRows.slice(0, BEST_LEADER_LIMIT))
  if (bestValue) {
    fields.push({
      name: requestedModeLabel ? `Best Leaders (${requestedModeLabel})` : 'Best Leaders',
      value: bestValue,
      inline: false,
    })
  }

  if (!topPlayedValue && !bestValue) {
    fields.push({
      name: requestedModeLabel ? `Leaders (${requestedModeLabel})` : 'Leaders',
      value: NOT_ENOUGH_LEADER_DATA,
      inline: false,
    })
  }

  const displayName = player?.displayName ?? `<@${playerId}>`
  return new Embed()
    .title(`Leaders${displaySeason || selected.allTime ? `, ${selected.label}` : ''}`)
    .description(buildLeadersDescription(playerId, requestedModeLabel, rankProfile))
    .color(0xc8aa6e)
    .footer({ text: displayName, icon_url: player?.avatarUrl ?? undefined })
    .fields(...fields)
}

function buildLeadersDescription(
  playerId: string,
  requestedModeLabel: string | null,
  rankProfile: PlayerRankProfile | null,
): string {
  return buildPlayerCardDescription(playerId, requestedModeLabel, rankProfile)
}

function sortLeaderStatsByGames(stats: readonly PlayerCivStatSummary[]): PlayerCivStatSummary[] {
  return [...stats].sort((a, b) => {
    const gamesDiff = b.picks - a.picks
    if (gamesDiff !== 0) return gamesDiff

    const winsDiff = b.wins - a.wins
    if (winsDiff !== 0) return winsDiff

    return a.civId.localeCompare(b.civId)
  })
}

function buildRankRows(
  leaderStats: readonly PlayerCivStatSummary[],
  rankings: Map<string, PlayerCivRankingSummary>,
): LeaderRankRow[] {
  return leaderStats
    .flatMap(stat => {
      const ranking = rankings.get(stat.civId)
      if (!ranking || ranking.playerAdjustedWinRateRank == null || ranking.playerAdjustedWinRatePct == null) return []
      return [{ stat, ranking }]
    })
    .sort((left, right) => {
      const rankDiff = left.ranking.playerAdjustedWinRateRank! - right.ranking.playerAdjustedWinRateRank!
      if (rankDiff !== 0) return rankDiff

      const adjustedDiff = (right.ranking.playerAdjustedWinRatePct ?? 0) - (left.ranking.playerAdjustedWinRatePct ?? 0)
      if (adjustedDiff !== 0) return adjustedDiff

      const gamesDiff = right.stat.picks - left.stat.picks
      if (gamesDiff !== 0) return gamesDiff

      const winsDiff = right.stat.wins - left.stat.wins
      if (winsDiff !== 0) return winsDiff

      return left.stat.civId.localeCompare(right.stat.civId)
    })
}

function formatTopPlayedLeaderList(
  stats: readonly PlayerCivStatSummary[],
  rankings: Map<string, PlayerCivRankingSummary>,
): string {
  const lines = stats.map(stat => {
    const ranking = rankings.get(stat.civId)
    const rank = ranking?.playerGamesRank
    return `${formatRank(rank)} ${formatRecord(stat.wins, stat.picks)} ${formatLeaderName(stat.civId)}`
  })
  return lines.length > 0 ? limitFieldLines([...lines, TOP_PLAYED_NOTE]) : ''
}

function formatBestLeaderList(rows: readonly LeaderRankRow[]): string {
  const lines = rows.map(row => {
    const rank = row.ranking.playerAdjustedWinRateRank
    return `${formatRank(rank)} ${formatRecord(row.stat.wins, row.stat.picks)} ${formatLeaderName(row.stat.civId)}`
  })
  return lines.length > 0 ? limitFieldLines([...lines, BEST_LEADERS_NOTE]) : ''
}

function formatRank(rank: number | null | undefined): string {
  return rank == null ? '`#? `' : `\`${`#${rank}`.padEnd(3, ' ')}\``
}

function formatLeaderName(civId: string): string {
  try {
    const leader = getLeader(civId)
    const emoji = leaderEmojiMention(civId)
    return emoji ? `${emoji} ${leader.name}` : leader.name
  } catch {
    try {
      const leader = getLeader(civId, 'beta')
      const emoji = leaderEmojiMention(civId)
      return emoji ? `${emoji} ${leader.name}` : leader.name
    } catch {
      return civId
    }
  }
}

function limitFieldLines(lines: readonly string[]): string {
  const kept: string[] = []
  let length = 0
  for (const line of lines) {
    const nextLength = length + (kept.length > 0 ? 1 : 0) + line.length
    if (nextLength > FIELD_VALUE_LIMIT) break
    kept.push(line)
    length = nextLength
  }
  return kept.join('\n')
}

async function countPlayerFfaRatingWins(
  db: Database,
  playerId: string,
  modeFilter: LeadersModeFilter,
  seasonId: string | null,
): Promise<number> {
  const rowsRaw = await db
    .select({
      matchId: matchParticipants.matchId,
      playerId: matchParticipants.playerId,
      ratingBeforeMu: matchParticipants.ratingBeforeMu,
      ratingBeforeSigma: matchParticipants.ratingBeforeSigma,
      ratingAfterMu: matchParticipants.ratingAfterMu,
      ratingAfterSigma: matchParticipants.ratingAfterSigma,
      gameMode: matches.gameMode,
      draftData: matches.draftData,
    })
    .from(matchParticipants)
    .innerJoin(matches, eq(matchParticipants.matchId, matches.id))
    .where(buildCompletedMatchesWhereClause(playerId, modeFilter, seasonId))

  return countFfaRatingWins(await hydrateModeRatingSnapshotsFromEvents(db, rowsRaw))
}

function buildCompletedMatchesWhereClause(playerId: string, modeFilter: LeadersModeFilter, seasonId: string | null) {
  const conditions = [eq(matchParticipants.playerId, playerId), eq(matches.status, 'completed')]

  if (seasonId) conditions.push(eq(matches.seasonId, seasonId))
  if (modeFilter !== 'all') conditions.push(eq(matches.gameMode, modeFilter))
  return and(...conditions)
}
