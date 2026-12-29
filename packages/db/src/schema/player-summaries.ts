import { index, integer, primaryKey, real, sqliteTable, text } from 'drizzle-orm/sqlite-core'

/** One row per participant in a completed match; rebuilt from `player_summary_dirty`. */
export const playerMatchResults = sqliteTable(
  'player_match_results',
  {
    matchId: text('match_id').notNull(),
    playerId: text('player_id').notNull(),
    /** '' when the match has no season. */
    seasonId: text('season_id').notNull().default(''),
    gameMode: text('game_mode').notNull(),
    variant: text('variant').notNull().$type<'standard' | 'red-death' | 'civblitz'>(),
    /** '' when the match has no valid settings agreement. */
    playType: text('play_type').notNull().$type<'ranked' | 'normal' | ''>(),
    /** Ladder the game belongs to for display. */
    mode: text('mode'),
    /** Ladder whose rating events apply. */
    ratingMode: text('rating_mode'),
    rated: integer('rated', { mode: 'boolean' }).notNull(),
    tournament: integer('tournament', { mode: 'boolean' }).notNull(),
    ordinaryLeader: integer('ordinary_leader', { mode: 'boolean' }).notNull(),
    finishedAt: integer('finished_at').notNull(),
    leaderId: text('leader_id'),
    team: integer('team'),
    placement: integer('placement'),
    won: integer('won', { mode: 'boolean' }).notNull(),
    ratingBefore: real('rating_before'),
    ratingAfter: real('rating_after'),
    decay: real('decay').notNull().default(0),
    enemyRating: real('enemy_rating'),
    analysisJson: text('analysis_json'),
  },
  table => [
    primaryKey({ columns: [table.matchId, table.playerId] }),
    index('player_match_results_bucket_idx').on(
      table.playerId,
      table.seasonId,
      table.gameMode,
      table.variant,
      table.playType,
      table.finishedAt,
    ),
    index('player_match_results_mode_idx').on(table.playerId, table.ratingMode, table.finishedAt),
    index('player_match_results_leader_idx').on(table.leaderId, table.seasonId, table.mode, table.finishedAt),
  ],
)

/**
 * Record, recent form, leaders, peak and average-enemy sums for one player, season, game mode,
 * variant and play type. `season_id` '*' merges every season. Rebuilt with `player_match_results`.
 */
export const playerSummaries = sqliteTable(
  'player_summaries',
  {
    playerId: text('player_id').notNull(),
    seasonId: text('season_id').notNull(),
    gameMode: text('game_mode').notNull(),
    variant: text('variant').notNull().$type<'standard' | 'red-death' | 'civblitz'>(),
    playType: text('play_type').notNull().$type<'ranked' | 'normal' | ''>(),
    games: integer('games').notNull(),
    wins: integer('wins').notNull(),
    ratedGames: integer('rated_games').notNull(),
    ratedWins: integer('rated_wins').notNull(),
    enemyRatingSum: real('enemy_rating_sum').notNull(),
    enemyRatingGames: integer('enemy_rating_games').notNull(),
    peakRating: real('peak_rating'),
    peakMatchId: text('peak_match_id'),
    peakAt: integer('peak_at'),
    lastPlayedAt: integer('last_played_at'),
    recentJson: text('recent_json', { mode: 'json' }).notNull().$type<
      Array<{
        matchId: string
        at: number
        seasonId: string
        mode: string | null
        leaderId: string | null
        won: boolean
        placement: number | null
        ratingChange: number | null
      }>
    >(),
    /** [leaderId, games, wins] for ordinary-leader matches. */
    leadersJson: text('leaders_json', { mode: 'json' }).notNull().$type<Array<[string, number, number]>>(),
    updatedAt: integer('updated_at').notNull(),
  },
  table => [primaryKey({ columns: [table.playerId, table.seasonId, table.gameMode, table.variant, table.playType] })],
)

export const playerSummaryDirty = sqliteTable('player_summary_dirty', {
  matchId: text('match_id').primaryKey(),
  revision: integer('revision').notNull().default(1),
})
