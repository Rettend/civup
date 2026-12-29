import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'

// No match foreign key: scrapped match history must survive working-data cleanup.
export const matchChangeAudit = sqliteTable(
  'match_change_audit',
  {
    matchId: text('match_id').notNull(),
    revision: integer('revision').notNull(),
    requestId: text('request_id').notNull(),
    actorId: text('actor_id'),
    authority: text('authority').notNull(),
    action: text('action').notNull(),
    reason: text('reason').notNull(),
    acceptedAt: integer('accepted_at').notNull(),
    before: text('before_json').notNull(),
    after: text('after_json').notNull(),
    appliedAt: integer('applied_at'),
    effectsAppliedAt: integer('effects_applied_at'),
  },
  table => [
    primaryKey({ columns: [table.matchId, table.revision] }),
    index('match_change_audit_time').on(table.acceptedAt),
  ],
)

export const matchChangeNotifications = sqliteTable(
  'match_change_notifications',
  {
    playerId: text('player_id').notNull(),
    matchId: text('match_id').notNull(),
    revision: integer('revision').notNull(),
    createdAt: integer('created_at').notNull(),
    readAt: integer('read_at'),
  },
  table => [
    primaryKey({ columns: [table.playerId, table.matchId, table.revision] }),
    index('match_change_notifications_inbox').on(table.playerId, table.createdAt),
  ],
)

export const appModeratorAudit = sqliteTable('app_moderator_audit', {
  id: text('id').primaryKey(),
  actorAccountId: text('actor_account_id').notNull(),
  targetAccountId: text('target_account_id').notNull(),
  oldRole: text('old_role').notNull(),
  newRole: text('new_role').notNull(),
  reason: text('reason').notNull(),
  createdAt: integer('created_at').notNull(),
})
