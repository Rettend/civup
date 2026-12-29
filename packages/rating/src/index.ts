import type { Rating as OSRating } from 'openskill'
import { predictWin, rate, rating } from 'openskill'
import { bradleyTerryFull } from 'openskill/models'

export * from './public-rating.ts'

// ── Constants ───────────────────────────────────────────────

/** Default mu for new players (how good the system thinks you are) */
export const DEFAULT_MU = 25.0

/** Default sigma for new players (how unsure the system is about your skill) */
export const DEFAULT_SIGMA = 25 / 3 // ~8.333

/** Default share of uncertainty restored between seasons */
export const DEFAULT_SEASON_RESET_FACTOR = 0.5

/** Starting elo for display */
export const DISPLAY_RATING_BASE = 1000

/** Scale multiplier for display rating deltas and spread */
export const DISPLAY_RATING_SCALE = 36

/** Visible Elo intentionally ignores sigma; uncertainty stays internal. */
export const Z_MULTIPLIER = 0

/** Conservative uncertainty penalty used for official ranked role placement. */
export const RANKED_ROLE_Z_MULTIPLIER = 0.75

/** Core openskill parameters tweaked for Civ 6 */
export const RATING_OPTIONS = {
  beta: 3.0, // Trust game outcomes more (less luck)
  tau: 0.3, // Adds back some uncertainty to prevent stagnation
}

/** Hidden-rating rule sets for ranked seasons. rp-v4 adds team-size luck and a lower starting rating. */
export type RatingPolicy = 'rp-v3' | 'rp-v4'

/**
 * rp-v4 luck (beta) for two-team games, by the player count of the larger team.
 * Bigger teams are noisier, so a single result says less about each player. Teams of five or more use the last value.
 */
export const RP_V4_TWO_TEAM_BETA = { 1: 3, 2: 5, 3: 6, 4: 20, 5: 30 } as const

/** Hidden mu a new player starts from under rp-v4 in duel, duo, squad and overall ratings. */
export const RP_V4_NEWCOMER_MU = 17

const RP_V4_NEWCOMER_SCOPES: ReadonlySet<string> = new Set(['duel', 'duo', 'squad', 'global'])

/** Beta for a two-team game under the given policy. */
export function getTwoTeamBeta(largestTeamSize: number, policy?: RatingPolicy): number {
  if (policy !== 'rp-v4') return RATING_OPTIONS.beta
  const size = Math.max(1, Math.min(5, Math.floor(largestTeamSize)))
  return RP_V4_TWO_TEAM_BETA[size as keyof typeof RP_V4_TWO_TEAM_BETA]
}

function getTwoTeamRatingOptions(teams: ReadonlyArray<{ length: number }>, policy?: RatingPolicy) {
  const largest = Math.max(...teams.map(team => team.length))
  return { ...RATING_OPTIONS, beta: getTwoTeamBeta(largest, policy) }
}

/** All 3+ side placement modes */
function getPlacementRatingOptions(sides: number) {
  return {
    ...RATING_OPTIONS,
    model: bradleyTerryFull,
    beta: Math.max(3, sides - 2),
  }
}

/** Placement games contain more variance, so 3+ side outcomes are scaled down uniformly. */
const PLACEMENT_UPDATE_WEIGHT = 0.1

function scaleRatingUpdate(update: RatingUpdate, weight: number): RatingUpdate {
  if (weight >= 1) return update

  const afterMu = update.before.mu + (update.after.mu - update.before.mu) * weight
  const afterSigma = update.before.sigma + (update.after.sigma - update.before.sigma) * weight
  const displayAfter = displayRating(afterMu, afterSigma)

  return {
    ...update,
    after: { mu: afterMu, sigma: afterSigma },
    displayAfter,
    displayDelta: displayAfter - update.displayBefore,
  }
}

function scaleRatingUpdates(updates: RatingUpdate[], weight: number): RatingUpdate[] {
  if (weight >= 1) return updates

  return updates.map(update => scaleRatingUpdate(update, weight))
}

/** Minimum games required to appear on player leaderboards. */
export const LEADERBOARD_MIN_GAMES = 5

/** Minimum weighted evidence required before ranked roles are managed. */
export const RANKED_ROLE_MIN_EFFECTIVE_GAMES = 8

/** Imported games count as partial qualification evidence. */
export const IMPORTED_GAME_EFFECTIVE_WEIGHT = 0.5

/** Sigma below this is treated as established for provisional loss protection. */
const PROVISIONAL_ESTABLISHED_SIGMA = 5

export type LeaderboardMode = 'duel' | 'duo' | 'squad' | 'ffa' | 'red-death'

export function getLeaderboardMinGames(_mode: LeaderboardMode): number {
  return LEADERBOARD_MIN_GAMES
}

// ── Player Rating ───────────────────────────────────────────

export interface PlayerRating {
  /** Discord user ID */
  playerId: string
  mu: number
  sigma: number
  /** Pre-match games in the current rating scope, when available. */
  gamesPlayed?: number
}

/**
 * Create a fresh rating for a new player.
 */
export function createRating(playerId: string): PlayerRating {
  const r = rating({ mu: DEFAULT_MU, sigma: DEFAULT_SIGMA })
  return { playerId, mu: r.mu, sigma: r.sigma }
}

/**
 * Rating a player starts a season scope with when they have no rating there yet.
 * Under rp-v4 new players start lower in duel, duo, squad and overall, where they settle below the default.
 */
export function newcomerRating(playerId: string, scope: string, policy?: RatingPolicy): PlayerRating {
  const fresh = createRating(playerId)
  if (policy !== 'rp-v4' || !RP_V4_NEWCOMER_SCOPES.has(scope)) return fresh
  return { ...fresh, mu: RP_V4_NEWCOMER_MU }
}

/**
 * Visible Elo derived from skill.
 */
export function displayRating(mu: number, sigma: number): number {
  const anchoredSkill = mu - Z_MULTIPLIER * sigma - (DEFAULT_MU - Z_MULTIPLIER * DEFAULT_SIGMA)
  return DISPLAY_RATING_BASE + DISPLAY_RATING_SCALE * anchoredSkill
}

export * from './decay.ts'
export * from './overall-rank.ts'
export * from './combined.ts'
export * from './placement.ts'
export * from './placement-conversion.ts'
export * from './shared-skill.ts'

/** Conservative Elo-like score used for global ranked role bands. */
export function roleRating(mu: number, sigma: number): number {
  const conservativeSkill = mu - RANKED_ROLE_Z_MULTIPLIER * sigma
  return DISPLAY_RATING_BASE + DISPLAY_RATING_SCALE * (conservativeSkill - DEFAULT_MU)
}

// ── Rating Calculation ──────────────────────────────────────

/**
 * Result of a rating calculation for a single player.
 */
export interface RatingUpdate {
  playerId: string
  before: { mu: number; sigma: number }
  after: { mu: number; sigma: number }
  displayBefore: number
  displayAfter: number
  displayDelta: number
}

export interface RatingCalculationOptions {
  policy: RatingPolicy
}

// ── Team / Duel Ratings ─────────────────────────────────────

/**
 * A team of players with their current ratings, used for team and duel modes.
 */
export interface TeamInput {
  players: PlayerRating[]
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function knownGamesPlayed(player: PlayerRating): number | null {
  if (typeof player.gamesPlayed !== 'number' || !Number.isFinite(player.gamesPlayed)) return null
  return Math.max(0, player.gamesPlayed)
}

/** An established loser beaten by an uncertain newcomer side loses less. */
function applyProvisionalLossProtection(teams: TeamInput[], updates: RatingUpdate[]): RatingUpdate[] {
  if (teams.length !== 2) return updates

  const winnerTeam = teams[0]
  const loserTeam = teams[1]
  if (!winnerTeam || !loserTeam) return updates
  const uncertainty =
    winnerTeam.players.reduce((sum, player) => {
      const games = knownGamesPlayed(player)
      if (games == null) return sum
      return sum + clamp((player.sigma - 3) / (DEFAULT_SIGMA - 3), 0, 1) * clamp(1 - games / 18, 0, 1)
    }, 0) / winnerTeam.players.length
  const maximumReduction = winnerTeam.players.length === 1 && loserTeam.players.length === 1 ? 0.5 : 0.25
  return updates.map(update => {
    const loser = loserTeam.players.find(player => player.playerId === update.playerId)
    if (
      !loser ||
      (knownGamesPlayed(loser) ?? 0) < 18 ||
      loser.sigma > PROVISIONAL_ESTABLISHED_SIGMA ||
      update.displayDelta >= 0
    )
      return update
    return scaleRatingUpdate(update, 1 - maximumReduction * uncertainty)
  })
}

/**
 * Calculate rating updates for team-based games (duel, 2v2, 3v3, 4v4, 5v5, 6v6, multi-team e.g. RD 2v2v2v2).
 *
 * Teams are ordered by placement: index 0 = 1st place (winner), index 1 = 2nd place, etc.
 * For a duel, each "team" has exactly 1 player.
 * For 2v2, each team has 2 players; for 3v3, each team has 3; for 4v4, each team has 4; and so on.
 *
 * Two-team matchups use the policy's beta and protect established losers against uncertain winners.
 * Three or more sides use one shared placement curve, whether those sides are solo FFA players or teams.
 *
 * OpenSkill's `rate()` takes teams in placement order by default.
 *
 * @param teams - Teams ordered by placement (winner first).
 * @returns Rating updates for every player across all teams.
 */
export function calculateTeamRatings(teams: TeamInput[], options: RatingCalculationOptions): RatingUpdate[] {
  const osTeams: OSRating[][] = teams.map(t => t.players.map(p => ({ mu: p.mu, sigma: p.sigma })))

  // rank = [1, 2] means first team won, second lost
  // For multi-team (e.g. 3+ teams), rank corresponds to placement
  const rank = teams.map((_, i) => i + 1)

  const ratingOptions =
    teams.length > 2
      ? getPlacementRatingOptions(teams.length)
      : getTwoTeamRatingOptions(
          teams.map(team => team.players),
          options.policy,
        )

  const updatedTeams = rate(osTeams, { rank, ...ratingOptions })

  const updates: RatingUpdate[] = []

  for (let teamIdx = 0; teamIdx < teams.length; teamIdx++) {
    const team = teams[teamIdx]!
    const updatedRatings = updatedTeams[teamIdx]!

    for (let playerIdx = 0; playerIdx < team.players.length; playerIdx++) {
      const player = team.players[playerIdx]!
      const updated = updatedRatings[playerIdx]!
      const displayBefore = displayRating(player.mu, player.sigma)
      const displayAfter = displayRating(updated.mu, updated.sigma)

      updates.push({
        playerId: player.playerId,
        before: { mu: player.mu, sigma: player.sigma },
        after: { mu: updated.mu, sigma: updated.sigma },
        displayBefore,
        displayAfter,
        displayDelta: displayAfter - displayBefore,
      })
    }
  }

  if (teams.length !== 2) return scaleRatingUpdates(updates, PLACEMENT_UPDATE_WEIGHT)
  return applyProvisionalLossProtection(teams, updates)
}

// ── FFA Ratings ─────────────────────────────────────────────

export interface FfaEntry {
  player: PlayerRating
  /** 1-based placement (1 = winner). Players can share placement (tie). */
  placement: number
}

/**
 * Calculate rating updates for FFA games.
 *
 * OpenSkill natively supports N-player rankings. Each player is treated as
 * their own "team" of 1. The `rank` option specifies the placement order.
 *
 * @param entries - All FFA players with their placements (1 = winner).
 * @returns Rating updates for every player.
 */
export function calculateFfaRatings(entries: FfaEntry[]): RatingUpdate[] {
  const sorted = [...entries].sort((a, b) => a.placement - b.placement)

  // Each player is a "team" of 1
  const osTeams: OSRating[][] = sorted.map(e => [{ mu: e.player.mu, sigma: e.player.sigma }])
  const rank = sorted.map(e => e.placement)

  const updatedTeams = rate(osTeams, { rank, ...getPlacementRatingOptions(sorted.length) })

  const updates = sorted.map((entry, i) => {
    const updated = updatedTeams[i]![0]!
    const displayBefore = displayRating(entry.player.mu, entry.player.sigma)
    const displayAfter = displayRating(updated.mu, updated.sigma)

    return {
      playerId: entry.player.playerId,
      before: { mu: entry.player.mu, sigma: entry.player.sigma },
      after: { mu: updated.mu, sigma: updated.sigma },
      displayBefore,
      displayAfter,
      displayDelta: displayAfter - displayBefore,
    }
  })

  return scaleRatingUpdates(updates, PLACEMENT_UPDATE_WEIGHT)
}

// ── Unified Calculation ────────────────────────────────────

export type MatchResult = { type: 'team'; teams: TeamInput[] } | { type: 'ffa'; entries: FfaEntry[] }

/**
 * Calculate rating updates for any match type.
 *
 * For team/duel: `teams` ordered by placement (winner first).
 * For FFA: `entries` with placement values.
 */
export function calculateRatings(result: MatchResult, options: RatingCalculationOptions): RatingUpdate[] {
  if (result.type === 'team') {
    return calculateTeamRatings(result.teams, options)
  }
  return calculateFfaRatings(result.entries)
}

// ── Win Probability ─────────────────────────────────────────

/**
 * Predict win probabilities for teams (or individual players in FFA/duel).
 *
 * @param teams - Array of teams (each team is an array of PlayerRatings).
 * @returns Array of win probabilities (one per team, sums to ~1.0).
 */
export function predictWinProbabilities(teams: PlayerRating[][], options?: { policy?: RatingPolicy }): number[] {
  const osTeams: OSRating[][] = teams.map(t => t.map(p => ({ mu: p.mu, sigma: p.sigma })))
  if (options?.policy === 'rp-v4' && teams.length === 2) {
    // The chance OpenSkill's PlackettLuce update itself uses for a two-team game, with the rp-v4 beta.
    const beta = getTwoTeamBeta(Math.max(teams[0]!.length, teams[1]!.length), 'rp-v4')
    const sum = (team: OSRating[], pick: (player: OSRating) => number) =>
      team.reduce((total, player) => total + pick(player), 0)
    const [a, b] = osTeams as [OSRating[], OSRating[]]
    const c = Math.sqrt(sum(a, p => p.sigma ** 2) + sum(b, p => p.sigma ** 2) + 2 * beta ** 2)
    const winnerA = 1 / (1 + Math.exp(-(sum(a, p => p.mu) - sum(b, p => p.mu)) / c))
    return [winnerA, 1 - winnerA]
  }
  const ratingOptions = teams.length > 2 ? getPlacementRatingOptions(teams.length) : RATING_OPTIONS
  return predictWin(osTeams, ratingOptions)
}

// ── Season Reset ────────────────────────────────────────────

/**
 * Reset a player's rating for a new season.
 * Keeps mu as-is (preserve skill estimate) but increases sigma
 * to reintroduce uncertainty. Returning players recalibrate faster
 * than brand new players since their mu is already reasonable.
 *
 * @param mu - Current mu
 * @param sigma - Current sigma
 * @param resetFactor - How much to increase sigma (0-1, default 0.5).
 *   0 = no reset, 1 = full reset to default sigma.
 */
export function seasonReset(
  mu: number,
  sigma: number,
  resetFactor: number = DEFAULT_SEASON_RESET_FACTOR,
): { mu: number; sigma: number } {
  const newSigma = sigma + (DEFAULT_SIGMA - sigma) * resetFactor
  return { mu, sigma: newSigma }
}
