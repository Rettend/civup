import { sql } from 'drizzle-orm'
import { check, foreignKey, index, integer, primaryKey, sqliteTable, text, unique } from 'drizzle-orm/sqlite-core'
import { players } from './players.ts'

export const authUsers = sqliteTable(
  'auth_users',
  {
    id: text('id').primaryKey(),
    name: text('name'),
    image: text('image'),
    role: text('role', { enum: ['user', 'moderator'] })
      .notNull()
      .default('user'),
    sessionVersion: integer('session_version').notNull().default(0),
    createdAt: integer('created_at').notNull(),
  },
  table => [check('auth_user_role', sql`${table.role} IN ('user', 'moderator')`)],
)

export const authAccounts = sqliteTable(
  'auth_accounts',
  {
    userId: text('user_id')
      .notNull()
      .references(() => authUsers.id),
    provider: text('provider', { enum: ['discord', 'steam'] }).notNull(),
    providerAccountId: text('provider_account_id').notNull(),
  },
  table => [
    primaryKey({ columns: [table.provider, table.providerAccountId] }),
    unique().on(table.userId, table.provider),
    unique().on(table.userId, table.provider, table.providerAccountId),
    check('auth_account_provider', sql`${table.provider} IN ('discord', 'steam')`),
  ],
)

export const accountPlayers = sqliteTable(
  'account_players',
  {
    accountId: text('account_id')
      .primaryKey()
      .references(() => authUsers.id),
    playerId: text('player_id')
      .notNull()
      .unique()
      .references(() => players.id),
    discordId: text('discord_id').notNull().unique(),
    discordProvider: text('discord_provider').notNull().default('discord'),
  },
  table => [
    check('account_discord_provider', sql`${table.discordProvider} = 'discord'`),
    check('account_stable_player', sql`${table.playerId} = ${table.discordId}`),
    foreignKey({
      columns: [table.accountId, table.discordProvider, table.discordId],
      foreignColumns: [authAccounts.userId, authAccounts.provider, authAccounts.providerAccountId],
    }),
  ],
)

export const discordProfiles = sqliteTable('discord_profiles', {
  discordId: text('discord_id')
    .primaryKey()
    .references(() => accountPlayers.discordId),
  username: text('username').notNull(),
  globalName: text('global_name'),
  avatarUrl: text('avatar_url'),
  locale: text('locale'),
  updatedAt: integer('updated_at').notNull(),
})

export const authVerifications = sqliteTable(
  'auth_verifications',
  {
    id: text('id').primaryKey(),
    value: text('value').notNull(),
    expiresAt: integer('expires_at').notNull(),
    version: integer('version').notNull(),
  },
  table => [index('auth_verifications_expiry').on(table.expiresAt)],
)
