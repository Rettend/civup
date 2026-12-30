import type {
  GameSettingsAgreement,
  GamePlayType,
  GameRuleset,
  LeaderDataVersion,
  MapTypeId,
  MapScriptId,
  MapVoteMapId,
} from '@civup/game'

export type PublicPlayTypeFilter = 'all' | GamePlayType

export type PublicLeaderboardMode = 'duel' | 'duo' | 'squad' | 'ffa' | 'red-death'

/** A mode's leaderboard, or the overall one from Duel, Duo, Squad and FFA combined. */
export type PublicLadder = PublicLeaderboardMode | 'overall'

/** Tier, division and the guild's label for it. */
export interface PublicRank {
  tier: string | null
  divisionMinimum: number | null
  label: string | null
}

export interface PublicDraftSelection {
  leaderId: string
  playerId: string | null
  step: number
}

export interface PublicDraftSummary {
  formatId: string | null
  bans: PublicDraftSelection[] | null
  picks: PublicDraftSelection[] | null
}

export interface PublicSeason {
  selection: 'current' | 'all' | number
  id: string | null
  number: number | null
  label: string
}

export interface PublicPlayerIdentity {
  playerId: string
  displayName: string
  avatarUrl: string | null
}

export interface PublicMatchRating {
  provisional?: boolean
  system: 'rp' | 'legacy' | null
  before: number | null
  after: number | null
  delta: number | null
  ready: boolean
}

export type PublicMatchOutcome =
  | {
      type: 'victory'
      victoryType: 'science' | 'culture' | 'domination' | 'religious' | 'diplomatic' | 'score'
    }
  | { type: 'concession' }

export interface PublicMatch {
  id: string
  gameMode: string
  modeLabel: string
  seasonId: string | null
  createdAt: number
  completedAt: number | null
  legacy: boolean
  tournament: boolean
  playType: GamePlayType | null
  ruleset: GameRuleset | null
  gameSettings: GameSettingsAgreement | null
  resolvedMap: {
    mapType: MapTypeId
    mapScript: MapScriptId
    mapId: MapVoteMapId | null
    source: 'vote' | 'agreement'
  } | null
  draft: PublicDraftSummary | null
  /** How the match ended, when the game reported it. */
  outcome?: PublicMatchOutcome
  leaderDataVersion: LeaderDataVersion | null
  participants: Array<
    PublicPlayerIdentity & {
      leaderId: string | null
      team: number | null
      placement: number | null
      rating: PublicMatchRating
      /** Null when this player has no recorded analysis. */
      build: PublicBuildSummary | null
    }
  >
  /** "available" when the match has a recorded analysis; the match page loads the details. */
  analysis: { status: 'unavailable' | 'available' }
}

export interface PublicBuildSummary {
  /** Game type ids in the order they were completed, such as "DISTRICT_CAMPUS"; at most 12. */
  districts: string[]
  /** Most cities owned on any recorded turn. */
  maxCities: number | null
  /** Game type ids in order of first appointment, such as "GOVERNOR_THE_EDUCATOR". */
  governors: string[]
}

export interface PublicMatchPage {
  items: PublicMatch[]
  nextCursor: string | null
  season: PublicSeason
}

/** `GET /matches/summary`: the player's record in the filtered matches; no cursor. */
export interface PublicMatchSummary {
  season: PublicSeason
  games: number
  wins: number
  losses: number
  /** Percentage of decided games won; null when none are decided. */
  winRate: number | null
  byMode: PublicMatchSummaryMode[]
  /** The player's leaders, most played first; at most 5. */
  leaders: PublicMatchSummaryLeader[]
  firstAt: number | null
  lastAt: number | null
  /** True when more than 2,000 matches match; the counts cover the newest 2,000. */
  truncated: boolean
}

export interface PublicMatchSummaryMode {
  mode: string
  modeLabel: string
  games: number
  wins: number
  losses: number
}

export interface PublicMatchSummaryLeader {
  leaderId: string
  games: number
  wins: number
}

export interface PublicLeaderRecord {
  leaderId: string
  games: number
  wins: number
  /** Percentage of games finishing first; not FFA RP-gaining finishes. */
  firstPlaceRate: number | null
}

export interface PublicPlayerProfile {
  /** Filters descriptive records and leader samples; ratings remain the shared mode ladder. */
  playType: PublicPlayTypeFilter
  player: PublicPlayerIdentity
  season: PublicSeason
  ratingSeason: { id: string; number: number; label: string } | null
  record: { games: number; wins: number; firstPlaceRate: number | null }
  ratings: PublicModeRank[]
  overall: PublicRank & { rating?: number; provisional?: boolean }
  ratingsReady: boolean
  rankingsReady: boolean
  leaders: PublicLeaderRecord[]
  /** Last 20 games for the selected season, mode and play type. */
  recent: PublicRecentForm
  /** Last game for the selected season, mode and play type. */
  lastPlayedAt: number | null
  /** When the summaries behind record, leaders and recent were last rebuilt. */
  summaryUpdatedAt: number | null
  /** At most 3, for the selected mode, or the most played mode when all modes are selected. */
  tags: PublicPlayerTag[]
  /** Newest first, at most 50. */
  trophies: PublicTrophy[]
  analysis: { status: 'unavailable' }
}

export interface PublicTrophy {
  id: string
  event: string
  /** Final placement in the event, from 1. */
  placement: number
  awardedAt: number
  source: 'moderator' | 'tournament' | 'import'
  url: string | null
}

export type PlayerTagId =
  | 'main'
  | 'specialist'
  | 'flexible'
  | 'hot-streak'
  | 'cold-streak'
  | 'good-mood'
  | 'bad-mood'
  | 'back-after-break'
  | 'first-game-today'
  | 'new-to-ranked'
  | 'top-10'

/**
 * The client writes the label and tooltip from the id and values, so they can be translated.
 *
 * - `main`: `leaderId`, `games`
 * - `specialist`: `leaderId`, optional `secondLeaderId`, `share` (percent of games on them)
 * - `flexible`: `leaders` (different leaders), `games`
 * - `hot-streak`, `cold-streak`: `games` in a row
 * - `good-mood`, `bad-mood`: `matchId` of the last game
 * - `back-after-break`: `days` between the last two games, or since the last game in a lobby
 * - `first-game-today`: `lastPlayedAt`
 * - `new-to-ranked`: ranked `games` on the ladder
 * - `top-10`: ladder `position`
 */
export interface PublicPlayerTag {
  id: PlayerTagId
  values: Record<string, string | number>
  /** Recorded games behind the tag, for tags that need recordings; null otherwise. */
  sample: number | null
}

/** A scouting card for one player in a lobby or draft, for one ladder. */
export interface PublicPlayerSummary {
  player: PublicPlayerIdentity
  /** Null when the player has no rating on this ladder. */
  rank: PublicModeRank | null
  /** Ranked and normal games on this ladder in the selected season. */
  record: { games: number; wins: number }
  /** Last 10 games on this ladder, newest first. */
  recent: PublicRecentResult[]
  /** Top three leaders on this ladder in the selected season. */
  leaders: PublicLeaderRecord[]
  /** At most 3, about the game the player is about to play. */
  tags: PublicPlayerTag[]
}

export interface PublicPlayerSummaryPage {
  season: PublicSeason
  /** In the requested order; unknown players are left out. */
  items: PublicPlayerSummary[]
}

export interface PublicModeRank extends PublicRank {
  provisional?: boolean
  /** Carried RP with no games in this mode this season. */
  unplayed?: boolean
  needsModeRank?: boolean
  mode: PublicLeaderboardMode
  system: 'rp' | 'legacy'
  rating: number | null
  /** Position on this mode's ladder; null below the ladder's minimum games. */
  rank: number | null
  /** The player is one of the ladder's top Elite players by RP. `tier` and `label` stay Elite. Current seasons only. */
  champion: boolean
  games: number
  wins: number
  /** Highest RP after a match in the rating season. RP seasons only. */
  peak: { rating: number; matchId: string; at: number } | null
  /** Mean RP of opponents when each match started, each match counting once. RP seasons only. */
  averageEnemy: (PublicRank & { rating: number; games: number }) | null
}

export interface PublicRecentResult {
  matchId: string
  at: number
  /** Null only for matches with an unknown game mode. */
  mode: PublicLeaderboardMode | null
  leaderId: string | null
  /** FFA: first place counts as a win, as in every record. */
  result: 'win' | 'loss'
  placement: number | null
  /** RP change; null outside public RP seasons. */
  ratingChange: number | null
}

export interface PublicRecentForm {
  games: number
  wins: number
  /** Sum of RP changes in these games; null when none of them changed RP. */
  ratingChange: number | null
  streak: { result: 'win' | 'loss'; count: number } | null
  results: PublicRecentResult[]
  /** Top three leaders within these games. */
  leaders: PublicLeaderRecord[]
}

export interface PublicRatingPoint {
  matchId: string
  at: number
  /** Rating after the match. */
  rating: number
  /** Change from the match itself. */
  change: number
  /** RP lost to inactivity before this match (0 or negative). */
  decay: number
  /** RP change from games in other modes before this match, in combined seasons. */
  otherModes?: number
  leaderId: string | null
  result: 'win' | 'loss'
  placement: number | null
}

export interface PublicRatingHistory {
  player: PublicPlayerIdentity
  season: PublicSeason
  mode: PublicLeaderboardMode
  system: 'rp' | 'legacy'
  /** False while the season's RP is not public or the history is incomplete. */
  ready: boolean
  /** Rating before the first returned point. */
  start: number | null
  /** Includes inactivity decay since the last match. */
  current: number | null
  totalGames: number
  points: PublicRatingPoint[]
  /** RP bands with guild labels, lowest first; empty for legacy seasons. */
  bands: Array<PublicRank & { tier: string; divisionMinimum: number }>
}

export interface PublicPlayerLeader {
  playType: PublicPlayTypeFilter
  player: PublicPlayerIdentity
  leaderId: string
  season: PublicSeason
  gameMode: string
  record: PublicLeaderRecord
  /** As in `PublicLeaderDetail`, for one mode and season. */
  aboveExpected: number | null
  ratingContribution: {
    /** Only RP-era matches using this leader; not a separate rating balance. */
    games: number
    gained: number | null
    /** RP lost, as a positive amount. */
    lost: number | null
    net: number | null
    ready: boolean
  }
  ranking: {
    adjustedRank: number | null
    adjustedWinRate: number | null
    winRateRank: number | null
    gamesRank: number | null
    populationPicks: number
    populationWins: number
    minimumPlayerGames: number
    minimumPopulationPicks: number
    method: 'smoothed-record-rating-confidence-volume'
    ready: boolean
  }
  analysis: { status: 'unavailable' }
}

/** S is the best. Null below the ranking's minimum number of picks. */
export type PublicLeaderTier = 'S' | 'A' | 'B' | 'C' | 'D'

/** The modes the leader pages can be read for. `all` includes FFA. */
export type PublicLeaderScope = 'all' | 'duel' | 'duo' | 'squad' | 'ffa'

export interface PublicLeaderRanking {
  /** From `delta`; null below 30 picks. */
  tier: PublicLeaderTier | null
  /** First-place rate against every leader's in the same scope, in percentage points, shrunk with 20 average games. */
  delta: number | null
  leaderId: string
  leaderName: string
  picks: number
  bans: number
  wins: number
  poolGames: number
  pickRate: number | null
  firstPlaceRate: number | null
  banRate: number | null
}

export interface PublicLeaderPage {
  items: PublicLeaderRanking[]
  nextOffset: number | null
  period: { id: string | null; label: string; updatedAt: number | null }
  ready: boolean
  /** Wins over picks for every leader in the scope; below 50 when FFA counts. */
  averageFirstPlaceRate: number | null
  completedMatchCount: number
}

/**
 * A record in two-team games against the rate the players' RP predicted. A team's result says nothing about
 * one player's part in it.
 */
export interface PublicExpectedRecord {
  games: number
  wins: number
  /** Percentage; null unless every game has a usable RP prediction. */
  expectedRate: number | null
  /**
   * Percentage points above `expectedRate`, or above 50 without one, shrunk with 20 average games.
   */
  delta: number
}

/** `GET /players/:playerId/matchups?season=&mode=&playType=`: the player's newest 1,000 two-team games. */
export interface PublicPlayerMatchups {
  season: PublicSeason
  /** Two-team games counted. */
  games: number
  /** Games together or against needed to be listed. */
  minimumGames: number
  /** Most games first, at most 50. */
  players: Array<{
    player: PublicPlayerIdentity
    with: PublicExpectedRecord | null
    against: PublicExpectedRecord | null
    lastPlayedAt: number
  }>
  /** The player's leader with a teammate's leader, best first, at most 10. */
  pairs: Array<PublicExpectedRecord & { leaderId: string; partnerId: string }>
  /** Leaders on the other team, best first. */
  opponents: Array<PublicExpectedRecord & { leaderId: string }>
}

/** `GET /leaders/:leaderId?season=&scope=` */
export interface PublicLeaderDetail {
  leaderId: string
  scope: PublicLeaderScope
  season: PublicSeason
  /** Adjusted rank first, at most 100. Empty below 10 picks. */
  players: Array<{
    player: PublicPlayerIdentity
    games: number
    wins: number
    /** Games with a usable RP prediction. */
    ratedGames: number
    /**
     * Wins above expected per game in percentage points, shrunk with 20 average games. Null for all
     * modes, all seasons and FFA, and when any game has no usable prediction.
     */
    aboveExpected: number | null
  }>
  /** Two-team games counted for the lists below: the newest 1,500. */
  games: number
  minimumGames: number
  /** Leaders on the same team, best first. */
  partners: Array<PublicExpectedRecord & { leaderId: string }>
  /** Leaders on the other team, best first. */
  opponents: Array<PublicExpectedRecord & { leaderId: string }>
}

/** `GET /search/players?q=`: players whose display name starts with the query. */
export interface PublicPlayerSearchPage {
  query: string
  /** At most 8, alphabetical. */
  items: PublicPlayerIdentity[]
}

/** A player's place on the overall leaderboard: combined RP and the rank it gives, which is their role. */
export interface PublicOverallRank extends Omit<PublicModeRank, 'mode'> {
  mode: 'overall'
}

/** One player on a ladder. `rank` is the same value the player's profile shows for this season and ladder. */
export interface PublicLeaderboardRow {
  position: number
  player: PublicPlayerIdentity
  rank: PublicModeRank | PublicOverallRank
  /** Top three leaders on this ladder in the season, most played first. */
  leaders: PublicLeaderRecord[]
}

/** `GET /leaderboards/:mode?season=&offset=&limit=&player=` */
export interface PublicLeaderboardPage {
  mode: PublicLadder
  season: PublicSeason
  system: 'rp' | 'legacy'
  /** False while the season's RP is not public; there are no rows then. */
  ready: boolean
  /** Players with a position on this ladder. */
  total: number
  /** Rated games needed for a position. */
  minimumGames: number
  /** Whether `minimumGames` also counts games from earlier seasons, with imported games counting as half. */
  minimumIncludesEarlierSeasons?: boolean
  /** Rated games this season a position also needs: in this mode, or across Duel, Duo, Squad and FFA for Overall. */
  minimumSeasonGames?: number
  /** Whether the season has an Overall leaderboard of combined RP. */
  overallLeaderboard?: boolean
  /** Players per tier, highest tier first; null when the season keeps no tiers for the whole ladder. */
  distribution: Array<PublicRank & { tier: string; players: number }> | null
  /** When the ladder was last published; null for past seasons. */
  updatedAt: number | null
  offset: number
  items: PublicLeaderboardRow[]
  nextOffset: number | null
  /** The `player` query's position. Their page is returned instead of `offset`. Null without a position. */
  focus: { playerId: string; position: number } | null
}
