import { sql } from 'drizzle-orm'
import { index, integer, primaryKey, sqliteTable, text, unique } from 'drizzle-orm/sqlite-core'
import { players } from './players.ts'

export const socialProfiles = sqliteTable(
  'social_profiles',
  {
    playerId: text('player_id')
      .primaryKey()
      .references(() => players.id),
    username: text('username'),
    displayName: text('display_name').notNull(),
    avatarUrl: text('avatar_url'),
    profileCheckedAt: integer('profile_checked_at').notNull().default(0),
    presenceVisibility: text('presence_visibility', { enum: ['everyone', 'friends', 'nobody'] })
      .notNull()
      .default('friends'),
    lastSeenAt: integer('last_seen_at').notNull().default(0),
    presenceState: text('presence_state').notNull().default('online'),
    presenceSessionId: text('presence_session_id'),
    presenceSessionPublic: integer('presence_session_public').notNull().default(0),
    preferencesJson: text('preferences_json').notNull().default('{}'),
  },
  table => [index('social_profiles_username').on(sql`${table.username} COLLATE NOCASE`, table.playerId)],
)
export const socialFriends = sqliteTable(
  'social_friends',
  {
    id: text('id').primaryKey(),
    lowId: text('low_id')
      .notNull()
      .references(() => players.id),
    highId: text('high_id')
      .notNull()
      .references(() => players.id),
    requestedBy: text('requested_by')
      .notNull()
      .references(() => players.id),
    state: text('state', { enum: ['pending', 'accepted'] }).notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  table => [
    unique().on(table.lowId, table.highId),
    index('social_friends_low').on(table.lowId, table.updatedAt, table.id),
    index('social_friends_high').on(table.highId, table.updatedAt, table.id),
  ],
)
export const socialControls = sqliteTable(
  'social_controls',
  {
    ownerId: text('owner_id')
      .notNull()
      .references(() => players.id),
    targetId: text('target_id')
      .notNull()
      .references(() => players.id),
    blocked: integer('blocked').notNull().default(0),
    muted: integer('muted').notNull().default(0),
  },
  table => [
    primaryKey({ columns: [table.ownerId, table.targetId] }),
    index('social_controls_target').on(table.targetId, table.ownerId),
  ],
)
export const socialInvites = sqliteTable(
  'social_invites',
  {
    id: text('id').primaryKey(),
    senderId: text('sender_id')
      .notNull()
      .references(() => players.id),
    recipientId: text('recipient_id')
      .notNull()
      .references(() => players.id),
    sessionId: text('session_id').notNull(),
    requestId: text('request_id').notNull(),
    state: text('state', { enum: ['pending', 'accepted', 'declined', 'withdrawn', 'expired'] })
      .notNull()
      .default('pending'),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    readAt: integer('read_at'),
  },
  table => [
    unique().on(table.senderId, table.requestId),
    index('social_invites_recipient').on(table.recipientId, table.state, table.createdAt),
  ],
)
export const socialInbox = sqliteTable(
  'social_inbox',
  {
    id: text('id').primaryKey(),
    recipientId: text('recipient_id')
      .notNull()
      .references(() => players.id),
    event: text('event').notNull(),
    dedupeKey: text('dedupe_key').notNull(),
    payloadJson: text('payload_json').notNull(),
    actionId: text('action_id'),
    expiresAt: integer('expires_at'),
    createdAt: integer('created_at').notNull(),
    readAt: integer('read_at'),
    resolvedAt: integer('resolved_at'),
  },
  table => [
    unique().on(table.recipientId, table.dedupeKey),
    index('social_inbox_page').on(table.recipientId, table.createdAt, table.id),
    index('social_inbox_unread')
      .on(table.recipientId, table.createdAt, table.id)
      .where(sql`${table.readAt} IS NULL`),
    index('social_inbox_actionable')
      .on(table.recipientId, table.createdAt, table.id)
      .where(sql`${table.actionId} IS NOT NULL AND ${table.resolvedAt} IS NULL`),
    index('social_inbox_action').on(table.actionId, table.recipientId),
    index('social_inbox_expiry')
      .on(table.expiresAt, table.id)
      .where(sql`${table.actionId} IS NOT NULL AND ${table.resolvedAt} IS NULL AND ${table.expiresAt} IS NOT NULL`),
  ],
)
export const socialLimits = sqliteTable(
  'social_limits',
  {
    playerId: text('player_id')
      .notNull()
      .references(() => players.id),
    bucket: text('bucket').notNull(),
    count: integer('count').notNull(),
    resetsAt: integer('resets_at').notNull(),
  },
  table => [primaryKey({ columns: [table.playerId, table.bucket] })],
)
