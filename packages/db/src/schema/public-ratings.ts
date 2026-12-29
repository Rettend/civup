import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import { matches } from './matches.ts'
import { players } from './players.ts'
import { seasons } from './seasons.ts'

export interface PublicRatingDecayState {
  version: string
  bankUntil: number
  checkedAt: number
  active: boolean
}

/** Combined-rank state of a global row: shared mean and variance, games, and the hybrid base. */
export interface GlobalEngineState {
  m: number
  v: number
  k: number
  e: number
  last: number
  bm: number
  bv: number
}

/** Combined-rank state of a mode row: the deviation from the hybrid base. */
export interface ModeEngineState {
  d: number
  w: number
  e: number
}

/** The mode's own shared-v1 rating alongside the deviation still used by the global engine. */
export type SharedModeEngineState = ModeEngineState & Pick<GlobalEngineState, 'm' | 'v' | 'k' | 'last'>

type PlacementEngineState = Pick<GlobalEngineState, 'm' | 'v' | 'k' | 'e' | 'last'>
export type RatingEngineState = GlobalEngineState | ModeEngineState | SharedModeEngineState | PlacementEngineState

export const publicRatingDecayPolicies = sqliteTable('public_rating_decay_policies', {
  version: text('version').primaryKey(),
  enabledAt: integer('enabled_at').notNull(),
})

export const leaderboardDecaySchedules = sqliteTable('leaderboard_decay_schedules', {
  mode: text('mode').primaryKey(),
  nextDecayAt: integer('next_decay_at'),
  updatedAt: integer('updated_at').notNull(),
})

export const publicRatingCalibrations = sqliteTable('public_rating_calibrations', {
  version: text('version').primaryKey(),
  scope: text('scope').notNull(),
  sourceDigest: text('source_digest').notNull(),
  calibration: text('calibration', { mode: 'json' })
    .$type<{
      version: string
      scope: string
      sourceDigest: string
      population: number
      anchors: readonly { hiddenScore: number; target: number }[]
    }>()
    .notNull(),
  createdAt: integer('created_at').notNull(),
})

export const publicRatingSeeds = sqliteTable(
  'public_rating_seeds',
  {
    seasonId: text('season_id')
      .notNull()
      .references(() => seasons.id),
    playerId: text('player_id')
      .notNull()
      .references(() => players.id),
    mode: text('mode').notNull(),
    rating: real('rating').notNull(),
    hiddenMu: real('hidden_mu').notNull(),
    hiddenSigma: real('hidden_sigma').notNull(),
    sourceMu: real('source_mu').notNull(),
    sourceSigma: real('source_sigma').notNull(),
    sourceHiddenScore: real('source_hidden_score').notNull(),
    effectiveAt: integer('effective_at').notNull(),
    lastPlayedAt: integer('last_played_at'),
    sourceSeasonId: text('source_season_id').references(() => seasons.id),
    formulaVersion: text('formula_version').notNull(),
    calibrationVersion: text('calibration_version')
      .notNull()
      .references(() => publicRatingCalibrations.version),
    seedVersion: text('seed_version').notNull(),
    closingTier: text('closing_tier'),
    guardReason: text('guard_reason'),
    evidence: text('evidence', { mode: 'json' }).$type<Record<string, number>>().notNull(),
    engineState: text('engine_state', { mode: 'json' }).$type<RatingEngineState>(),
  },
  table => [primaryKey({ columns: [table.seasonId, table.playerId, table.mode] })],
)

export const seasonRatingStates = sqliteTable(
  'season_rating_states',
  {
    seasonId: text('season_id')
      .notNull()
      .references(() => seasons.id),
    playerId: text('player_id')
      .notNull()
      .references(() => players.id),
    mode: text('mode').notNull(),
    mu: real('mu').notNull(),
    sigma: real('sigma').notNull(),
    publicRating: real('public_rating'),
    publicDecay: text('public_decay', { mode: 'json' }).$type<PublicRatingDecayState>(),
    managedTier: text('managed_tier'),
    seasonGames: integer('season_games').notNull().default(0),
    seasonWins: integer('season_wins').notNull().default(0),
    evidence: text('evidence', { mode: 'json' }).$type<Record<string, number>>().notNull(),
    lastPlayedAt: integer('last_played_at'),
    revision: integer('revision').notNull().default(0),
    updatedAt: integer('updated_at').notNull(),
    engineState: text('engine_state', { mode: 'json' }).$type<RatingEngineState>(),
  },
  table => [
    primaryKey({ columns: [table.seasonId, table.playerId, table.mode] }),
    index('season_rating_states_mode_idx').on(table.seasonId, table.mode),
  ],
)

/**
 * Wins in a mode's latest 30 games this season, each worth 1 / team size, against an opponent of
 * tier 1, tier 2 or better, and tier 3 or better. See summarizeRankProof in @civup/rating.
 * Mode rows only, never 'global'. A mode state without a row here has no recent strong wins.
 */
export const seasonRankProofs = sqliteTable(
  'season_rank_proofs',
  {
    seasonId: text('season_id')
      .notNull()
      .references(() => seasons.id),
    playerId: text('player_id')
      .notNull()
      .references(() => players.id),
    mode: text('mode').notNull(),
    recentTier1Wins: real('recent_tier1_wins').notNull().default(0),
    recentTier2Wins: real('recent_tier2_wins').notNull().default(0),
    recentTier3Wins: real('recent_tier3_wins').notNull().default(0),
  },
  table => [primaryKey({ columns: [table.seasonId, table.playerId, table.mode] })],
)

export const seasonMatchReports = sqliteTable(
  'season_match_reports',
  {
    sequence: integer('sequence').primaryKey({ autoIncrement: true }),
    matchId: text('match_id')
      .notNull()
      .references(() => matches.id),
    seasonId: text('season_id')
      .notNull()
      .references(() => seasons.id),
    acceptedAt: integer('accepted_at').notNull(),
    opponentTiers: text('opponent_tiers', { mode: 'json' }).$type<Record<string, string>>().notNull().default({}),
    cancelledAt: integer('cancelled_at'),
  },
  table => [
    uniqueIndex('season_match_reports_match_idx').on(table.matchId),
    index('season_match_reports_season_idx').on(table.seasonId, table.sequence),
  ],
)

export const seasonRatingConfigurations = sqliteTable(
  'season_rating_configurations',
  {
    seasonId: text('season_id')
      .notNull()
      .references(() => seasons.id),
    mode: text('mode').notNull(),
    formulaVersion: text('formula_version').notNull(),
    calibrationVersion: text('calibration_version')
      .notNull()
      .references(() => publicRatingCalibrations.version),
    /** Rating rules for this scope: 'rp-v3', 'shared-v1' (global) or 'hybrid-v1' (modes of a season switched before modes kept rp-v3). The SQL default is retired. */
    ratingPolicy: text('rating_policy').notNull(),
    /** RP added to every target in this scope, so a recalculated season keeps its old RP level. */
    publicRatingOffset: real('public_rating_offset').notNull().default(0),
  },
  table => [primaryKey({ columns: [table.seasonId, table.mode] })],
)
