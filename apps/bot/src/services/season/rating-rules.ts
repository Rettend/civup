import type { PublicRatingCalibration, RatingPolicy } from '@civup/rating'
import { PLACEMENT_RATING_POLICY, newcomerRating, PUBLIC_RATING_START, publicRatingTarget } from '@civup/rating'

/** Combined-rank rules of the global scope and of each mode scope. */
export const COMBINED_RATING_POLICY = 'shared-v1'
export const PLACEMENT_POLICY = PLACEMENT_RATING_POLICY
export const PLACEMENT_OPENING_SEED_VERSION = 'placement-v1-s8'

export function placementRankScopePolicy(scope: string): SeasonRatingPolicy {
  return scope === 'red-death' ? 'rp-v3' : PLACEMENT_POLICY
}

export const MODE_RATING_POLICY = 'hybrid-v1'
export type SeasonRatingPolicy =
  | RatingPolicy
  | typeof PLACEMENT_POLICY
  | typeof COMBINED_RATING_POLICY
  | typeof MODE_RATING_POLICY

export const COMBINED_OPENING_SEED_VERSION = 'shared-v1-s8'
export const MODE_OPENING_SEED_VERSION = 'hybrid-v1-s8'

/** Every scope a season on the combined rank has settings for. */
export const COMBINED_RANK_SCOPES = ['global', 'duel', 'duo', 'squad', 'ffa', 'red-death'] as const

/** The same engine runs independently in each scope except Red Death. */
export function combinedRankScopePolicy(scope: string): SeasonRatingPolicy {
  return scope === 'red-death' ? 'rp-v3' : COMBINED_RATING_POLICY
}

export function independentRankScopePolicy(scope: string): SeasonRatingPolicy {
  return scope === 'global' ? COMBINED_RATING_POLICY : 'rp-v3'
}

/** The policies of a season switched while modes still moved to hybrid-v1. Its modes go back with independent-modes. */
export function hybridRankScopePolicy(scope: string): SeasonRatingPolicy {
  if (scope === 'global') return COMBINED_RATING_POLICY
  return scope === 'red-death' ? 'rp-v3' : MODE_RATING_POLICY
}

/** Hidden-rating rules and RP level a season scope was configured with. */
export interface SeasonScopeRules {
  ratingPolicy: RatingPolicy
  publicRatingOffset: number
}

export function parseRatingPolicy(value: unknown): RatingPolicy {
  if (value === 'rp-v3' || value === 'rp-v4') return value
  throw new Error('The season has an unknown rating policy.')
}

/** Any stored scope policy, including the combined-rank policies that parseRatingPolicy rejects. */
export function parseSeasonRatingPolicy(value: unknown): SeasonRatingPolicy {
  if (value === PLACEMENT_POLICY || value === COMBINED_RATING_POLICY || value === MODE_RATING_POLICY) return value
  return parseRatingPolicy(value)
}

/** The RP a hidden score points to in a scope, plus the scope's RP level adjustment. It never goes below 0. */
export function offsetPublicRatingTarget(
  hiddenScore: number,
  calibration: PublicRatingCalibration,
  offset: number,
): number {
  return Math.max(0, publicRatingTarget(hiddenScore, calibration) + offset)
}

export function newPlayerSeedVersion(policy: SeasonRatingPolicy | undefined): string {
  if (policy === PLACEMENT_POLICY) return 'new-player-v4'
  if (policy === COMBINED_RATING_POLICY || policy === MODE_RATING_POLICY) return 'new-player-v3'
  return policy === 'rp-v4' ? 'new-player-v2' : 'new-player-v1'
}

export function isNewPlayerSeedVersion(version: string): boolean {
  return version.startsWith('new-player-')
}

/** Hidden rating, RP and seed version for a player who joins a season scope after the season opened. */
export function newPlayerSeedFields(playerId: string, scope: string, policy: RatingPolicy | undefined) {
  const fresh = newcomerRating(playerId, scope, policy)
  return {
    rating: PUBLIC_RATING_START,
    hiddenMu: fresh.mu,
    hiddenSigma: fresh.sigma,
    sourceMu: fresh.mu,
    sourceSigma: fresh.sigma,
    sourceHiddenScore: fresh.mu - 0.75 * fresh.sigma,
    seedVersion: newPlayerSeedVersion(policy),
  }
}
