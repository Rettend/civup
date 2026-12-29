import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const ratingMaintenance = sqliteTable('rating_maintenance', {
  id: integer('id').primaryKey(),
  state: text('state', { enum: ['open', 'paused'] })
    .notNull()
    .default('open'),
  generation: integer('generation').notNull().default(0),
  updatedAt: integer('updated_at').notNull(),
})

export const ratingMutationLeases = sqliteTable('rating_mutation_leases', {
  id: text('id').primaryKey(),
  matchId: text('match_id').notNull(),
  generation: integer('generation').notNull(),
  createdAt: integer('created_at').notNull(),
})

export const heldMatchReports = sqliteTable('held_match_reports', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  matchId: text('match_id').notNull().unique(),
  reporterId: text('reporter_id').notNull(),
  guildId: text('guild_id'),
  placements: text('placements').notNull(),
  leaderAssignments: text('leader_assignments', { mode: 'json' }).$type<Record<string, string>>(),
  createdAt: integer('created_at').notNull(),
  attempts: integer('attempts').notNull().default(0),
  lastAttemptAt: integer('last_attempt_at'),
  lastError: text('last_error'),
  archiveChannelId: text('archive_channel_id'),
  archiveId: text('archive_id'),
})
