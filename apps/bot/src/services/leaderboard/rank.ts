import type { LeaderboardModeSnapshot, LeaderboardSnapshotRow } from './snapshot.ts'
import type { LeaderboardMode } from '@civup/game'
import { competitiveTierNumber } from '@civup/game'
import {
  getLeaderboardMinGames,
  LEADERBOARD_MIN_GAMES,
  PUBLIC_RANK_REQUIREMENTS,
  PUBLIC_RATING_BANDS,
  publicRatingRank,
  resolveModeRank,
} from '@civup/rating'

export const LEADING_TIER_COUNT = 50

type PublicRankedRow = ModeParticipation &
  Pick<LeaderboardSnapshotRow, 'effectiveGames'> & {
    mode?: LeaderboardMode
    publicRating: number
  }

/** Position of the player's mode rank in the rank ladder: the RP band, limited by games played. */
export function leaderboardRankIndex(row: PublicRankedRow): number {
  const band = rankBand(row)
  return band ? PUBLIC_RATING_BANDS.indexOf(band) : -1
}

/** Red Death ladder order: rank first, then RP. */
export function compareLeaderboardRanks(left: PublicRankedRow, right: PublicRankedRow): number {
  return leaderboardRankIndex(right) - leaderboardRankIndex(left) || right.publicRating - left.publicRating
}

/** Effective games a Duel, Duo or Squad ladder position needs: the games of the top rank. */
export const MODE_LADDER_GAMES = PUBLIC_RANK_REQUIREMENTS.tier1Games

/** Rated games this season a board position needs: in the mode, or across Duel, Duo, Squad and FFA for Overall. */
export const BOARD_SEASON_GAMES = LEADERBOARD_MIN_GAMES

/** Seasons finalized before this keep the board positions they closed with. */
export const BOARD_SEASON_GAMES_SINCE = Date.UTC(2026, 11, 16)

/** The rated games this season a Duel, Duo, Squad, FFA or Overall position in this season needs, or 0 for none. */
export function boardSeasonGames(
  season: { ratingSystem: string; isolatedRatingsEnabled: boolean; finalizedAt: number | null } | null | undefined,
) {
  return season?.ratingSystem === 'rp' &&
    season.isolatedRatingsEnabled &&
    (season.finalizedAt == null || season.finalizedAt >= BOARD_SEASON_GAMES_SINCE)
    ? BOARD_SEASON_GAMES
    : 0
}

/** Whether a row has a position on its ladder. */
function hasLadderPosition(mode: LeaderboardMode, row: LadderOrderRow): boolean {
  if (mode !== 'red-death' && (row.seasonGamesMinimum ?? 0) > (row.seasonGames ?? 0)) return false
  if (row.gamesPlayed < getLeaderboardMinGames(mode)) return false
  if (mode === 'red-death') return true
  if (row.placement && (row.rankMinimum === null || modeRankGames(row) < PUBLIC_RANK_REQUIREMENTS.qualification))
    return false
  // Snapshots saved without effective games keep the rule they were made with.
  if (row.effectiveGames == null) return row.rankMinimum !== null
  if (mode === 'ffa') return row.effectiveGames >= PUBLIC_RANK_REQUIREMENTS.qualification && row.rankMinimum !== null
  return row.effectiveGames >= MODE_LADDER_GAMES
}

interface ModeParticipation {
  placement?: boolean
  seasonGames?: number
  seasonEffectiveGames?: number
  /** Rated games this season the row needs for a position. */
  seasonGamesMinimum?: number
}

interface LadderOrderRow extends ModeParticipation {
  playerId: string
  gamesPlayed: number
  publicRating?: number
  effectiveGames?: number
  rankMinimum?: number | null
}

/**
 * The players who have a ladder position, in position order. Duel, Duo and Squad need the games of the top rank;
 * FFA needs a mode rank.
 */
export function orderLadderRows<T extends LadderOrderRow>(
  ladder: Pick<LeaderboardModeSnapshot, 'mode' | 'publicReadsEnabled'>,
  rows: readonly T[],
): T[] {
  if (!ladder.publicReadsEnabled || rows.some(row => row.publicRating == null)) return []
  // Each mode has its own RP, so Duel, Duo, Squad and FFA are ordered by RP alone.
  const compare =
    ladder.mode === 'red-death'
      ? (left: T, right: T) =>
          compareLeaderboardRanks(
            { publicRating: left.publicRating!, effectiveGames: left.effectiveGames },
            { publicRating: right.publicRating!, effectiveGames: right.effectiveGames },
          )
      : (left: T, right: T) => right.publicRating! - left.publicRating!
  return rows
    .filter(row => hasLadderPosition(ladder.mode, row))
    .sort((left, right) => compare(left, right) || left.playerId.localeCompare(right.playerId))
}

export function buildLeaderboardRankByPlayer(snapshot: LeaderboardModeSnapshot): Map<string, number> {
  return new Map(orderLadderRows(snapshot, snapshot.rows).map((row, index) => [row.playerId, index + 1]))
}

/** What the player's own ladder row says about the rank held on that ladder. */
export interface LadderBandInput extends ModeParticipation {
  mode: LeaderboardMode
  publicRating?: number | null
  effectiveGames: number
}

/** The rank a player holds on one ladder, the same one /stats shows: the RP band, limited by games played. */
export function ladderBand(row: LadderBandInput) {
  if (row.publicRating == null || row.mode === 'red-death') return null
  return rankBand({ ...row, publicRating: row.publicRating })
}

function rankBand(row: PublicRankedRow) {
  const placement = row.placement && row.mode !== 'red-death'
  if (row.effectiveGames == null && !placement) return publicRatingRank(row.publicRating)
  const effectiveGames = placement ? modeRankGames(row) : (row.effectiveGames ?? 0)
  return resolveModeRank({ rating: row.publicRating, effectiveGames, proof: null }).band
}

function modeRankGames(row: ModeParticipation & { effectiveGames?: number }) {
  return Math.max(0, Math.min(row.seasonGames ?? 0, row.seasonEffectiveGames ?? row.effectiveGames ?? 0))
}

export interface LadderTierSummary {
  /** Players per tier, from the top tier (`tier1`) down, which is the order of the ladder positions. */
  tierCounts: Array<{ tier: string; players: number }>
  /** The tier of each of the first positions, in position order. */
  leadingTiers: Array<string | null>
}

/** Counts the tiers of the players who have a position. `rows` must carry the inputs of `ladderBand`. */
export function summarizeLadderTiers(
  ladder: Pick<LeaderboardModeSnapshot, 'mode' | 'publicReadsEnabled'>,
  rows: ReadonlyArray<LadderOrderRow & LadderBandInput>,
): LadderTierSummary | null {
  if (ladder.mode === 'red-death') return null
  const counts = new Map<string, number>()
  const leadingTiers: Array<string | null> = []
  for (const row of orderLadderRows(ladder, rows)) {
    const tier: string | null = ladderBand(row)?.tier ?? null
    if (leadingTiers.length < LEADING_TIER_COUNT) leadingTiers.push(tier)
    if (tier) counts.set(tier, (counts.get(tier) ?? 0) + 1)
  }
  return {
    tierCounts: [...counts]
      .map(([tier, players]) => ({ tier, players }))
      .sort((left, right) => (competitiveTierNumber(left.tier) ?? 0) - (competitiveTierNumber(right.tier) ?? 0)),
    leadingTiers,
  }
}
