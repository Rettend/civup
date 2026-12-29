import { sql } from 'drizzle-orm'
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

export const gameAttempts = sqliteTable(
  'game_attempts',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    matchId: text('match_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    previousAttemptId: text('previous_attempt_id'),
    current: integer('current').notNull().default(1),
    sessionVersion: integer('session_version').notNull(),
    settingsRevision: integer('settings_revision').notNull(),
    rosterHash: text('roster_hash').notNull(),
    settingsHash: text('settings_hash').notNull(),
    mappingJson: text('mapping_json').notNull(),
    approvedBy: text('approved_by').notNull(),
    commandKey: text('command_key').notNull(),
    commandHash: text('command_hash').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  table => [
    uniqueIndex('game_attempts_current_idx')
      .on(table.sessionId)
      .where(sql`${table.current} = 1`),
    uniqueIndex('game_attempts_current_match_idx')
      .on(table.matchId)
      .where(sql`${table.current} = 1`),
    uniqueIndex('game_attempts_command_idx').on(table.sessionId, table.commandKey),
    uniqueIndex('game_attempts_ordinal_idx').on(table.sessionId, table.ordinal),
    index('game_attempts_match_idx').on(table.matchId, table.current),
  ],
)

export const externalGames = sqliteTable(
  'external_games',
  {
    id: text('id').primaryKey(),
    uploaderPlayerId: text('uploader_player_id').notNull(),
    uploaderAccountId: text('uploader_account_id'),
    commandKey: text('command_key').notNull(),
    completionKind: text('completion_kind').notNull(),
    completionAttestedAt: integer('completion_attested_at').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  table => [uniqueIndex('external_games_command_idx').on(table.uploaderPlayerId, table.commandKey)],
)

export const gameArtifacts = sqliteTable(
  'game_artifacts',
  {
    id: text('id').primaryKey(),
    attemptId: text('attempt_id').references(() => gameAttempts.id),
    externalGameId: text('external_game_id').references(() => externalGames.id),
    uploadId: text('upload_id').notNull().unique(),
    contributedBy: text('contributed_by').notNull(),
    expectedSha256: text('expected_sha256').notNull(),
    verifiedSha256: text('verified_sha256'),
    byteLength: integer('byte_length').notNull(),
    sourceKind: text('source_kind').notNull(),
    captureVersion: text('capture_version').notNull(),
    state: text('state').notNull().default('uploading'),
    createdAt: integer('created_at').notNull(),
  },
  table => [
    index('game_artifacts_attempt_idx').on(table.attemptId, table.state, table.id),
    index('game_artifacts_external_idx').on(table.externalGameId, table.state, table.id),
    index('game_artifacts_canonical_source_idx')
      .on(table.expectedSha256, table.contributedBy)
      .where(sql`${table.attemptId} IS NOT NULL`),
    index('game_artifacts_verified_source_idx')
      .on(table.verifiedSha256)
      .where(sql`${table.attemptId} IS NOT NULL AND ${table.verifiedSha256} IS NOT NULL`),
    index('game_artifacts_waiting_for_job_idx')
      .on(table.createdAt, table.id)
      .where(sql`${table.state} = 'uploading'`),
    check(
      'game_artifacts_destination',
      sql`(${table.attemptId} IS NOT NULL AND ${table.externalGameId} IS NULL) OR (${table.attemptId} IS NULL AND ${table.externalGameId} IS NOT NULL)`,
    ),
  ],
)

export const gameAnalysisJobs = sqliteTable(
  'game_analysis_jobs',
  {
    id: text('id').primaryKey(),
    artifactId: text('artifact_id')
      .notNull()
      .references(() => gameArtifacts.id),
    parserVersion: text('parser_version').notNull(),
    state: text('state').notNull().default('pending'),
    generation: integer('generation').notNull().default(1),
    attempts: integer('attempts').notNull().default(0),
    leaseToken: text('lease_token'),
    leaseUntil: integer('lease_until'),
    retryAt: integer('retry_at').notNull().default(0),
    failureCode: text('failure_code'),
    reportKey: text('report_key'),
    publicKey: text('public_key'),
    summaryJson: text('summary_json'),
    turnCount: integer('turn_count').notNull().default(0),
    completedAt: integer('completed_at'),
    createdAt: integer('created_at').notNull(),
  },
  table => [
    uniqueIndex('game_analysis_jobs_artifact_version_idx').on(table.artifactId, table.parserVersion),
    index('game_analysis_jobs_claim_idx').on(table.state, table.retryAt, table.leaseUntil),
  ],
)

export const gameAnalysisSources = sqliteTable(
  'game_analysis_sources',
  {
    attemptId: text('attempt_id').references(() => gameAttempts.id),
    externalGameId: text('external_game_id').references(() => externalGames.id),
    sha256: text('sha256').notNull(),
    parserVersion: text('parser_version').notNull(),
    jobId: text('job_id')
      .notNull()
      .references(() => gameAnalysisJobs.id),
  },
  table => [
    uniqueIndex('game_analysis_sources_canonical_idx')
      .on(table.attemptId, table.sha256, table.parserVersion)
      .where(sql`${table.attemptId} IS NOT NULL`),
    uniqueIndex('game_analysis_sources_external_idx')
      .on(table.externalGameId, table.sha256, table.parserVersion)
      .where(sql`${table.externalGameId} IS NOT NULL`),
    check(
      'game_analysis_sources_destination',
      sql`(${table.attemptId} IS NOT NULL AND ${table.externalGameId} IS NULL) OR (${table.attemptId} IS NULL AND ${table.externalGameId} IS NOT NULL)`,
    ),
  ],
)
