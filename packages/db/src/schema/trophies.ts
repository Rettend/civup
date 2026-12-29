import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

// No player foreign key: a trophy and its audit trail outlive working-data cleanup.
export const playerTrophies = sqliteTable(
  'player_trophies',
  {
    id: text('id').primaryKey(),
    playerId: text('player_id').notNull(),
    event: text('event').notNull(),
    placement: integer('placement').notNull(),
    awardedAt: integer('awarded_at').notNull(),
    source: text('source').notNull().$type<'moderator' | 'tournament' | 'import'>(),
    tournamentId: text('tournament_id'),
    url: text('url'),
    createdBy: text('created_by').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  table => [index('player_trophies_player_idx').on(table.playerId, table.awardedAt)],
)

export const playerTrophyAudit = sqliteTable(
  'player_trophy_audit',
  {
    id: text('id').primaryKey(),
    trophyId: text('trophy_id').notNull(),
    playerId: text('player_id').notNull(),
    actorAccountId: text('actor_account_id').notNull(),
    action: text('action').notNull().$type<'add' | 'remove'>(),
    event: text('event').notNull(),
    placement: integer('placement').notNull(),
    awardedAt: integer('awarded_at').notNull(),
    reason: text('reason'),
    createdAt: integer('created_at').notNull(),
  },
  table => [index('player_trophy_audit_time').on(table.createdAt)],
)
