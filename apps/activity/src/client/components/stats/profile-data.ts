// Shapes for the stats pages. Types the server already returns come from @civup/session/public-statistics;
// the rest describe approved reads that don't exist yet (docs PLAYER-SUMMARY-DESIGN, "Endpoints"). Only the
// gallery fills those today, and the real pages hide each panel until its read exists.
import type { PlayerProfile, PublicMatch, PublicRead } from '../../client/public-data'
import type { RankInfo } from './rank-map'
import type { CivupAnalysisMetric } from '@civup/analyzer/postgame'
import type {
  PublicLeaderboardMode,
  PublicModeRank,
  PublicPlayerMatchups,
  PublicRatingHistory,
} from '@civup/session/public-statistics'

export type {
  PublicBuildSummary,
  PublicLeaderboardMode,
  PublicModeRank,
  PublicRank,
  PublicRatingHistory,
  PublicRatingPoint,
  PublicRecentForm,
  PublicRecentResult,
  PublicTrophy,
} from '@civup/session/public-statistics'

/** Every tag the client can show. The server sends the summary tags today; the recording tags come later. */
export const PLAYER_TAGS = [
  'main',
  'first-game-on-leader',
  'experienced',
  'specialist',
  'flexible',
  'wide',
  'tall',
  'fast-settler',
  'science-heavy',
  'culture-heavy',
  'faith-heavy',
  'hut-hunter',
  'hot-streak',
  'cold-streak',
  'good-mood',
  'bad-mood',
  'back-after-break',
  'first-game-today',
  'new-to-ranked',
  'top-10',
] as const
export type PlayerTagId = (typeof PLAYER_TAGS)[number]

/**
 * The client writes the label and tooltip from the id and values, so they can be translated. Values the
 * tooltips read: `leaderId` and `games` (leader tags), `share` (specialist, percent), `leaders` (flexible),
 * `cities` (wide, fast settler), `population` (tall), `percentile` (yield tags), `huts` (hut hunter),
 * `games` (streaks and new to Ranked), `days` (back after a break) and `position` (top 10).
 */
export interface PublicPlayerTag {
  id: PlayerTagId
  values: Record<string, string | number>
  /** Recorded games behind the tag, for tags that need recordings ("From 14 recorded Duel games"). */
  sample: number | null
}

export const PLAY_STYLE_AXES = ['aggression', 'expansion', 'tempo', 'economy', 'science', 'culture'] as const
export type PlayStyleAxis = (typeof PLAY_STYLE_AXES)[number]

export interface PublicPlayStyle {
  mode: PublicLeaderboardMode
  /** Recorded ranked games used, up to 20. */
  games: number
  /** Percentile 0–100 against the mode's players; null when the axis can't be measured yet. */
  axes: Record<PlayStyleAxis, number | null>
  population: number
}

export const GAME_KEYWORDS = [
  'unstoppable',
  'leader',
  'victorious',
  'late-bloomer',
  'comeback',
  'steady',
  'rollercoaster',
  'faded-late',
  'struggling',
  'best-in-defeat',
  'unlucky',
  'slow-starter',
] as const
export type GameKeywordId = (typeof GAME_KEYWORDS)[number]

export interface PublicGameKeyword {
  id: GameKeywordId
  fromTurn: number
  toTurn: number
}

export type ProfileRating = PublicModeRank

/** The profile read, plus the recording tags and play style that `GET /players/:playerId` gains later. */
export type ProfileData = Omit<PlayerProfile, 'tags'> & {
  tags: PublicPlayerTag[]
  /** Null below 5 recorded ranked games in the mode. */
  playStyle?: PublicPlayStyle | null
}

/** A match participant, plus the keywords that match rows gain later. */
export type MatchPlayerData = PublicMatch['participants'][number] & {
  /** Zero to two. */
  keywords?: PublicGameKeyword[]
}

export const playerData = (player: PublicMatch['participants'][number]): MatchPlayerData => player

export interface RatingHistoryQuery {
  mode: string
  /** One of the `seasons` values, or null for the first (current) one. */
  season: string | null
  games: '20' | '50' | '100' | 'all'
}

/** Starts a rating-history read that follows the query. Call it once while a component is being set up. */
export type RatingHistoryRead = (query: () => RatingHistoryQuery) => () => PublicRead<PublicRatingHistory>

/** Profile facts without a designed read yet, and the rating-history read. */
export interface ProfileExtras {
  username?: string
  pastSeasons?: { season: string; mode: string; tier: string | null; label: string | null; rating: number }[]
  /** Seasons the RP chart can switch to, newest first. */
  seasons?: { id: string; label: string }[]
  /** The RP chart stays hidden without it. */
  ratingHistory?: RatingHistoryRead
  /** Teammates, opponents and leader pairs in team games. Idle on tabs that don't show them. */
  matchups?: PublicRead<PublicPlayerMatchups>
}

/** Hover-card facts. Needs the player summary read; until then only the gallery provides it. */
export interface PlayerSummary {
  username?: string | null
  ranks: (RankInfo & { mode: string; rating: number | null; provisional?: boolean; needsModeRank?: boolean })[]
  /** Newest first. */
  recent: ('win' | 'loss')[]
  leaders: { leaderId: string; games: number; wins: number }[]
  tags?: PublicPlayerTag[]
}

/** A player's averages at one turn over their recent recorded games of the same mode. */
export interface OwnAverage {
  turn: number
  games: number
  values: Partial<Record<CivupAnalysisMetric, number>>
}

/** Match facts that no designed read provides yet: recordings, turns, the rank after the match and averages. */
export interface MatchExtras {
  turns?: number
  durationMinutes?: number
  recording?: boolean
  rankAfter?: Record<string, RankInfo>
  /** By player ID. */
  ownAverages?: Record<string, OwnAverage>
}
