import type { PublicTier } from './public-rating.ts'
import { PUBLIC_RANK_REQUIREMENTS, PUBLIC_RATING_BANDS, publicRatingRank } from './public-rating.ts'

export const OVERALL_RANK_POLICY_VERSION = 'recent-wins-v4'
export const COMBINED_RANK_POLICY_VERSION = 'combined-v1'
/** Saved policies, role settings, and results can still carry an earlier version. */
const POLICY_VERSIONS = [
  COMBINED_RANK_POLICY_VERSION,
  OVERALL_RANK_POLICY_VERSION,
  'best-mode-v3',
  'best-mode-one-division-v2',
  'best-mode-quality-v1',
] as const
export type OverallRankPolicyVersion = (typeof POLICY_VERSIONS)[number]
export function isOverallRankPolicyVersion(value: unknown): value is OverallRankPolicyVersion {
  return (POLICY_VERSIONS as readonly unknown[]).includes(value)
}

type RankBand = (typeof PUBLIC_RATING_BANDS)[number]
type Mode = 'duel' | 'duo' | 'squad' | 'ffa'

/** Tiers whose ranks need recent wins against players of that tier, from the top. */
export const RANK_PROOF_TIERS = ['tier1', 'tier2', 'tier3'] as const
export type RankProofTier = (typeof RANK_PROOF_TIERS)[number]
export const RANK_PROOF_RULES = {
  /** Only a mode's latest games this season count. */
  window: 30,
  /** The check starts once a player has this many games in the mode this season. */
  minimumSeasonGames: 10,
} as const

/** One finished game in a mode, as the rank check sees it. */
export interface RankProofGame {
  won: boolean
  /** Players on the winner's team; 1 in Duel and FFA. */
  teamSize: number
  /** The strongest opponent's RP in this mode just before the game. Null when unknown. */
  opponentRating: number | null
}

/**
 * Wins in a mode's latest games this season, each worth 1 / team size, counted by the strongest opponent.
 * `tier1` counts wins with an opponent in tier 1, `tier2` in tier 2 or better, and so on.
 */
export interface RankProof {
  seasonGames: number
  tier1: number
  tier2: number
  tier3: number
}

export function tierMinimum(tier: PublicTier): number {
  return PUBLIC_RATING_BANDS.find(band => band.tier === tier)!.minimum
}

/** Sums the proof for one mode. `games` are this season's games in that mode, oldest first. */
export function summarizeRankProof(games: readonly RankProofGame[], seasonGames = games.length): RankProof {
  const recent = games.slice(-RANK_PROOF_RULES.window)
  const proof: RankProof = { seasonGames, tier1: 0, tier2: 0, tier3: 0 }
  for (const game of recent) {
    if (!game.won || game.opponentRating == null) continue
    if (!Number.isSafeInteger(game.teamSize) || game.teamSize < 1) throw new Error('Invalid team size.')
    for (const tier of RANK_PROOF_TIERS) if (game.opponentRating >= tierMinimum(tier)) proof[tier] += 1 / game.teamSize
  }
  return proof
}

export interface OverallModeStanding {
  mode: Mode
  rating: number
  effectiveGames: number
  /** Null skips the recent-wins check, for views without season history. */
  proof: RankProof | null
}

export interface ModeRank {
  band: RankBand | null
  /** Set when recent wins hold the rank below what the RP and games allow. */
  heldBy: RankProofTier | null
}

const EPSILON = 1e-9

/** The mode's rank: RP band, limited by games played and by recent wins against strong players. */
export function resolveModeRank(row: Omit<OverallModeStanding, 'mode'>): ModeRank {
  if (!Number.isFinite(row.effectiveGames) || row.effectiveGames < 0) throw new Error('Invalid effective games.')
  const natural = publicRatingRank(row.rating)
  let index = PUBLIC_RATING_BANDS.findLastIndex(
    band => band.minimum <= natural.minimum && row.effectiveGames >= minimumGames(band),
  )
  let heldBy: RankProofTier | null = null
  if (row.proof && row.proof.seasonGames >= RANK_PROOF_RULES.minimumSeasonGames) {
    for (const tier of RANK_PROOF_TIERS) {
      const first = PUBLIC_RATING_BANDS.findIndex(band => band.tier === tier)
      if (index < first) continue
      const credit = row.proof[tier] + EPSILON
      if (credit >= 1) continue
      // Each third of the requirement unlocks one division of a three-division tier.
      const divisions = PUBLIC_RATING_BANDS.filter(band => band.tier === tier).length
      const limit = first - 1 + (divisions > 1 ? Math.floor(credit * divisions) : 0)
      if (limit < index) {
        index = limit
        heldBy = tier
      }
    }
  }
  return { band: index >= 0 ? PUBLIC_RATING_BANDS[index]! : null, heldBy }
}

/** The overall rank is the best rank any single mode has earned. */
export function resolveOverallRank(input: { modes: readonly OverallModeStanding[] }): {
  policyVersion: OverallRankPolicyVersion
  band: RankBand | null
  sourceMode: Mode | null
  overallRating?: number | null
  ratingChangeAt?: number | null
} {
  const policyVersion = OVERALL_RANK_POLICY_VERSION
  if (new Set(input.modes.map(row => row.mode)).size !== input.modes.length)
    throw new Error('Duplicate overall mode standing.')
  const candidates = input.modes
    .map(row => ({ row, index: indexOf(resolveModeRank(row).band) }))
    .filter(candidate => candidate.index >= 0)
    .sort((a, b) => b.index - a.index || b.row.rating - a.row.rating || a.row.mode.localeCompare(b.row.mode))
  const best = candidates[0]
  if (!best) return { policyVersion, band: null, sourceMode: null }
  return {
    policyVersion,
    band: PUBLIC_RATING_BANDS[best.index]!,
    sourceMode: best.row.mode,
    overallRating: best.index === PUBLIC_RATING_BANDS.length - 1 ? best.row.rating : null,
  }
}

function indexOf(band: RankBand | null): number {
  return band ? PUBLIC_RATING_BANDS.indexOf(band) : -1
}

function minimumGames(band: RankBand): number {
  return band.tier === 'tier1'
    ? PUBLIC_RANK_REQUIREMENTS.tier1Games
    : band.tier === 'tier2'
      ? PUBLIC_RANK_REQUIREMENTS.tier2Games
      : band.tier === 'tier3'
        ? PUBLIC_RANK_REQUIREMENTS.tier3Games
        : PUBLIC_RANK_REQUIREMENTS.qualification
}
