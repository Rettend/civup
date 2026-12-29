/** Local-only compaction of compiled replay queries. This module never submits SQL. */
export interface ReplaySqlQuery {
  sql: string
  params: readonly unknown[]
}

export interface ReplaySqlLimits {
  maxStatements: number
  maxBodyBytes: number
  maxSqlBytes: number
  maxBindingBytes: number
  maxParameters: number
}

export const REPLAY_SQL_LIMITS: Readonly<ReplaySqlLimits> = Object.freeze({
  maxStatements: 999,
  maxBodyBytes: 9_999_999,
  maxSqlBytes: 100_000,
  maxBindingBytes: 2_000_000,
  maxParameters: 100,
})

const bytes = (value: string) => new TextEncoder().encode(value).length
const column = (table: string, name: string) => `"${table}"."${name}"`
export const guardSql = (condition: string) =>
  `select case when ${condition} then 1 else json_extract('Stale season rating source', '$') end from (select 1) as rating_guard`

// These are exact compiled Drizzle shapes, not a general SQL parser. Changes to a
// shape (including whitespace) deliberately fall back to the original query.
const eventGuardColumns = [
  'rating_before_mu',
  'rating_before_sigma',
  'rating_after_mu',
  'rating_after_sigma',
  'games_delta',
  'wins_delta',
  'imported_games_delta',
  'effective_games_delta',
  'wins_vs_tier_1_delta',
  'wins_vs_tier_2_plus_delta',
  'effective_wins_vs_tier_1_delta',
  'effective_wins_vs_tier_2_plus_delta',
  'public_rating_before',
  'public_rating_after',
  'public_sequence',
  'public_formula_version',
  'public_calibration_version',
  'public_decay_before',
  'public_decay_after',
  'public_decay_delta',
]
const ratingEvidenceColumns = [
  'games_played',
  'wins',
  'imported_games',
  'effective_games',
  'wins_vs_tier_1',
  'wins_vs_tier_2_plus',
  'effective_wins_vs_tier_1',
  'effective_wins_vs_tier_2_plus',
]
const guardConditions = [
  `coalesce((select revision from division_rank_sources where player_id=?),0)=?
        and (select result_json from division_rank_states where guild_id=? and player_id=?) is ?`,
  `exists(select 1 from "matches" where "matches"."id" = ?
    and "matches"."status" = ? and "matches"."season_id" = ? and "matches"."draft_data" is ?
    and "matches"."created_at" = ? and "matches"."game_mode" = ? and "matches"."is_old" = ?)
    and (select count(*) from "match_participants" where "match_participants"."match_id" = ?) = ?`,
  `exists(select 1 from "match_participants" where "match_participants"."match_id" = ?
    and "match_participants"."player_id" = ? and "match_participants"."team" is ?
    and "match_participants"."placement" is ? and "match_participants"."civ_id" is ?)`,
  `exists(select 1 from "season_match_reports" where "season_match_reports"."match_id" = ?
    and "season_match_reports"."sequence" = ? and "season_match_reports"."accepted_at" = ?
    and "season_match_reports"."cancelled_at" is ? and "season_match_reports"."opponent_tiers" = ?)`,
  `exists(select 1 from "season_rating_states" where "season_rating_states"."season_id" = ?
    and "season_rating_states"."player_id" = ? and "season_rating_states"."mode" = ?
    and "season_rating_states"."revision" = ? and "season_rating_states"."mu" = ? and "season_rating_states"."sigma" = ?
    and "season_rating_states"."public_rating" is ? and "season_rating_states"."public_decay" is ? and "season_rating_states"."evidence" = ?
    and "season_rating_states"."season_games" = ? and "season_rating_states"."season_wins" = ?
    and "season_rating_states"."last_played_at" is ? and "season_rating_states"."engine_state" is ?)`,
  `exists(select 1 from "player_ratings"
    where "player_ratings"."player_id" = ? and "player_ratings"."mode" = ?
    and "player_ratings"."mu" = ? and "player_ratings"."sigma" = ? and "player_ratings"."public_rating" is ?
    and "player_ratings"."public_decay" is ?
    and "player_ratings"."updated_at" is ? and "player_ratings"."last_played_at" is ?
    and (${ratingEvidenceColumns.map(name => `${column('player_ratings', name)} = ?`).join(' and ')}))`,
  `exists(select 1 from "player_rating_events" where "player_rating_events"."match_id" = ?
    and "player_rating_events"."player_id" = ? and "player_rating_events"."mode" = ?
    and (${eventGuardColumns.map(name => `${column('player_rating_events', name)} is ?`).join(' and ')}))`,
  // Opening seeds, as read before a recalculation moves them.
  `exists(select 1 from "public_rating_seeds" where "public_rating_seeds"."season_id" = ?
      and "public_rating_seeds"."player_id" = ? and "public_rating_seeds"."mode" = ?
      and "public_rating_seeds"."rating" = ? and "public_rating_seeds"."hidden_mu" = ?
      and "public_rating_seeds"."hidden_sigma" = ? and "public_rating_seeds"."seed_version" = ?
      and "public_rating_seeds"."engine_state" is null)`,
  // Mode seeds moving back to rp-v3 keep their hybrid state and take a rebuilt source rating.
  `exists(select 1 from "public_rating_seeds" where "public_rating_seeds"."season_id" = ?
      and "public_rating_seeds"."player_id" = ? and "public_rating_seeds"."mode" = ?
      and "public_rating_seeds"."rating" = ? and "public_rating_seeds"."hidden_mu" = ?
      and "public_rating_seeds"."hidden_sigma" = ? and "public_rating_seeds"."seed_version" = ?
      and "public_rating_seeds"."source_mu" = ? and "public_rating_seeds"."source_sigma" = ?
      and "public_rating_seeds"."source_hidden_score" = ?
      and "public_rating_seeds"."engine_state" is not null)`,
]
/**
 * Saved division result of one player, without the source revision. Rating events that are
 * rewritten during a multi-step recalculation raise that revision, so only the result is checked there.
 */
export const DIVISION_RESULT_GUARD_CONDITION =
  '(select result_json from division_rank_states where guild_id=? and player_id=?) is ?'
guardConditions.push(DIVISION_RESULT_GUARD_CONDITION)

interface Rule {
  kind: 'guard' | 'write'
  sql: string
  compactSql: string
  row: (params: readonly unknown[]) => readonly unknown[] | null
  sameGroup?: (params: readonly unknown[], first: readonly unknown[]) => boolean
  bindings?: (rows: string, first: readonly unknown[]) => readonly unknown[]
  uniqueKey?: (params: readonly unknown[]) => string
  /** Statements that already carry a JSON array of rows: the encoded rows of this statement. */
  encodedRows?: (params: readonly unknown[]) => string[] | null
}
const rules = new Map<string, Rule>()
const extract = (index: number) => `json_extract(replay_rows.value, '$[${index}]')`

for (const condition of guardConditions) {
  let count = 0
  // Replacement is restricted to the constant allowlist above; there are no
  // quoted question marks, named parameters, writes, or volatile expressions.
  const compactCondition = condition.replaceAll('?', () => extract(count++))
  const sql = guardSql(condition)
  rules.set(sql, {
    kind: 'guard',
    sql,
    compactSql: guardSql(
      `not exists(select 1 from json_each(?) as replay_rows where case when ${compactCondition} then 0 else 1 end)`,
    ),
    row: params => {
      if (params.length !== count) return null
      // The raw sql guard binds Drizzle's is_old boolean without a column
      // encoder. JSON extraction must compare its SQLite 0/1 representation.
      if (condition === guardConditions[1] && typeof params[6] === 'boolean')
        return params.map((value, index) => (index === 6 ? Number(value) : value))
      return params
    },
  })
}

interface InsertShape {
  table: string
  columns: string[]
  /** Parameter indexes in the original insert; null means the SQL literal NULL. */
  values?: (number | null)[]
  keys?: string[]
  updates?: string[]
  where?: string
  compactWhere?: string
  check?: (params: readonly unknown[]) => boolean
}

function addInsert(shape: InsertShape) {
  const { table, columns, keys, updates = [] } = shape
  const values = shape.values ?? columns.map((_, index) => index)
  const insertParams = values.filter(index => index !== null).length
  const prefix = `insert into "${table}" (${columns.map(name => `"${name}"`).join(', ')})`
  const conflict = keys ? ` on conflict (${keys.map(name => column(table, name)).join(', ')}) do update set ` : ''
  const sql = `${prefix} values (${values.map(index => (index === null ? 'null' : '?')).join(', ')})${conflict}${updates.map(name => `"${name}" = ?`).join(', ')}${shape.where ? ` where ${shape.where}` : ''}`
  const compactSql = `${prefix} select ${columns.map((_, index) => extract(index)).join(', ')} from json_each(?) as replay_rows where true order by cast(replay_rows.key as integer)${conflict}${updates.map(name => `"${name}" = excluded.${name}`).join(', ')}${shape.compactWhere ? ` where ${shape.compactWhere}` : ''}`
  const count = insertParams + updates.length + (shape.where ? 1 : 0)
  const rule: Rule = {
    kind: 'write',
    sql,
    compactSql,
    row: params => {
      if (params.length !== count || (shape.check && !shape.check(params))) return null
      const row = values.map(index => (index === null ? null : params[index]))
      // Do not assume update bindings match insert bindings: Drizzle supplies
      // both. Only rewrite to excluded after verifying every duplicated value.
      if (updates.some((name, index) => !Object.is(row[columns.indexOf(name)], params[insertParams + index])))
        return null
      return row
    },
  }
  rules.set(sql, rule)
  return rule
}

const eventColumns = [
  'match_id',
  'player_id',
  'mode',
  'game_mode',
  ...eventGuardColumns.slice(0, 12),
  'match_created_at',
  'match_completed_at',
  'updated_at',
  'season_id',
  'public_sequence',
  'public_rating_before',
  'public_rating_after',
  'public_formula_version',
  'public_calibration_version',
  'public_decay_before',
  'public_decay_after',
  'public_decay_delta',
  'team_size',
  'opponent_rating',
]
// Mode events bind their team size and strongest opponent; global events leave both as the literal NULL.
// The two shapes share one compact statement, in which the global rows carry JSON nulls.
const eventInsert = addInsert({ table: 'player_rating_events', columns: eventColumns })
const globalEventInsert = addInsert({
  table: 'player_rating_events',
  columns: eventColumns,
  values: eventColumns.map((_, index) => (index < eventColumns.length - 2 ? index : null)),
})

const playerRatingColumns = [
  'player_id',
  'mode',
  'mu',
  'sigma',
  ...ratingEvidenceColumns,
  'last_played_at',
  'updated_at',
  'public_rating',
  'public_decay',
]
const liveRatingInsert = addInsert({
  table: 'player_ratings',
  columns: playerRatingColumns,
  keys: ['player_id', 'mode'],
  updates: playerRatingColumns,
})

const seasonRatingColumns = [
  'season_id',
  'player_id',
  'mode',
  'mu',
  'sigma',
  'public_rating',
  'public_decay',
  'managed_tier',
  'season_games',
  'season_wins',
  'evidence',
  'last_played_at',
  'revision',
  'updated_at',
  'engine_state',
]
const seasonRatingInsert = addInsert({
  table: 'season_rating_states',
  columns: seasonRatingColumns,
  values: seasonRatingColumns.map((name, index) =>
    name === 'managed_tier' || name === 'engine_state' ? null : index > 7 ? index - 1 : index,
  ),
  keys: ['season_id', 'player_id', 'mode'],
  updates: seasonRatingColumns.filter(name => name !== 'managed_tier' && name !== 'engine_state'),
})
// Combined-rank seasons bind the exact engine state on insert and update.
const seasonRatingEngineInsert = addInsert({
  table: 'season_rating_states',
  columns: seasonRatingColumns,
  values: seasonRatingColumns.map((name, index) => (name === 'managed_tier' ? null : index > 7 ? index - 1 : index)),
  keys: ['season_id', 'player_id', 'mode'],
  updates: seasonRatingColumns.filter(name => name !== 'managed_tier'),
  check: params => typeof params[13] === 'string',
})
const rankProofInsert = addInsert({
  table: 'season_rank_proofs',
  columns: ['season_id', 'player_id', 'mode', 'recent_tier1_wins', 'recent_tier2_wins', 'recent_tier3_wins'],
  keys: ['season_id', 'player_id', 'mode'],
  updates: ['recent_tier1_wins', 'recent_tier2_wins', 'recent_tier3_wins'],
})
const divisionPeakInsert = addInsert({
  table: 'season_peak_division_ranks',
  columns: ['season_id', 'player_id', 'minimum', 'achieved_at'],
  keys: ['season_id', 'player_id'],
  updates: ['minimum', 'achieved_at'],
  where: '"season_peak_division_ranks"."minimum"<?',
  compactWhere: '"season_peak_division_ranks"."minimum"<excluded.minimum',
  check: params => Object.is(params[2], params[6]),
})
const rankPeakInsert = addInsert({
  table: 'season_peak_ranks',
  columns: ['season_id', 'player_id', 'tier', 'source_mode', 'achieved_at'],
  keys: ['season_id', 'player_id'],
  updates: ['tier', 'source_mode', 'achieved_at'],
  where: 'cast(substr("season_peak_ranks"."tier",5) as integer)>?',
  compactWhere: 'cast(substr("season_peak_ranks"."tier",5) as integer)>cast(substr(excluded.tier,5) as integer)',
  check: params =>
    typeof params[2] === 'string' &&
    /^tier[1-9]\d*$/.test(params[2]) &&
    Number.isSafeInteger(params[8]) &&
    Number(params[2].slice(4)) === params[8],
})

const participantSnapshotSql =
  'update "match_participants" set "rating_before_mu" = ?, "rating_before_sigma" = ?, "rating_after_mu" = ?, "rating_after_sigma" = ? where ("match_participants"."match_id" = ? and "match_participants"."player_id" = ?)'
const participantSnapshots: Rule = {
  kind: 'write',
  sql: participantSnapshotSql,
  compactSql: `update "match_participants" set ${['rating_before_mu', 'rating_before_sigma', 'rating_after_mu', 'rating_after_sigma'].map((name, index) => `"${name}" = ${extract(index)}`).join(', ')} from json_each(?) as replay_rows where "match_participants"."match_id" = ${extract(4)} and "match_participants"."player_id" = ${extract(5)}`,
  row: params =>
    params.length === 6 &&
    typeof params[4] === 'string' &&
    typeof params[5] === 'string' &&
    params.slice(0, 4).every(value => value === null || (typeof value === 'number' && Number.isFinite(value)))
      ? params
      : null,
  uniqueKey: params => JSON.stringify(params.slice(4)),
}
rules.set(participantSnapshots.sql, participantSnapshots)

const divisionStateInsert: Rule = {
  kind: 'write',
  sql: 'insert into "division_rank_states" ("guild_id", "player_id", "source_revision", "result_json", "next_check_at", "desired_role_id", "applied_role_id", "pending", "pending_since", "projection_pending", "retry_at", "last_error") values (?, ?, coalesce((select revision from division_rank_sources where player_id=?),0), ?, ?, ?, ?, ?, null, ?, ?, null) on conflict ("division_rank_states"."guild_id", "division_rank_states"."player_id") do update set "source_revision" = coalesce((select revision from division_rank_sources where player_id=?),0), "result_json" = ?, "next_check_at" = ?, "desired_role_id" = ?, "pending" = "division_rank_states"."pending" or ("division_rank_states"."applied_role_id" is not ?), "projection_pending" = ?, "retry_at" = ?, "last_error" = ?',
  compactSql: `insert into "division_rank_states" ("guild_id", "player_id", "source_revision", "result_json", "next_check_at", "desired_role_id", "applied_role_id", "pending", "pending_since", "projection_pending", "retry_at", "last_error") select ${extract(0)}, ${extract(1)}, coalesce((select revision from division_rank_sources where player_id=${extract(2)}),0), ${Array.from({ length: 5 }, (_, index) => extract(index + 3)).join(', ')}, null, ${extract(8)}, ${extract(9)}, null from json_each(?) as replay_rows where true order by cast(replay_rows.key as integer) on conflict ("division_rank_states"."guild_id", "division_rank_states"."player_id") do update set "source_revision" = excluded.source_revision, "result_json" = excluded.result_json, "next_check_at" = excluded.next_check_at, "desired_role_id" = excluded.desired_role_id, "pending" = "division_rank_states"."pending" or ("division_rank_states"."applied_role_id" is not excluded.desired_role_id), "projection_pending" = excluded.projection_pending, "retry_at" = excluded.retry_at, "last_error" = excluded.last_error`,
  row: params => {
    if (
      params.length !== 18 ||
      typeof params[0] !== 'string' ||
      typeof params[1] !== 'string' ||
      params[2] !== params[1] ||
      params[10] !== params[1]
    )
      return null
    if (
      ![
        [3, 11],
        [4, 12],
        [5, 13],
        [5, 14],
        [8, 15],
        [9, 16],
      ].every(([left, right]) => Object.is(params[left!], params[right!]))
    )
      return null
    if (![0, 1].includes(params[7] as number) || params[8] !== 1 || params[9] !== 0 || params[17] !== null) return null
    return params.slice(0, 10)
  },
}
rules.set(divisionStateInsert.sql, divisionStateInsert)

// A recalculation moves opening seeds, rewrites changed events and their checkpoints. Each rule below is the
// exact compiled shape from replay.ts / checkpoints.ts; any other text keeps its original statement.
const seedUpdateSql =
  'update "public_rating_seeds" set "rating" = ?, "hidden_mu" = ?, "hidden_sigma" = ?, "seed_version" = ?, "engine_state" = ? where ("public_rating_seeds"."season_id" = ? and "public_rating_seeds"."player_id" = ? and "public_rating_seeds"."mode" = ?)'
const seedUpdate: Rule = {
  kind: 'write',
  sql: seedUpdateSql,
  compactSql: `update "public_rating_seeds" set "rating" = ${extract(0)}, "hidden_mu" = ${extract(1)}, "hidden_sigma" = ${extract(2)}, "seed_version" = ${extract(3)}, "engine_state" = ${extract(4)} from json_each(?) as replay_rows where "public_rating_seeds"."season_id" = ${extract(5)} and "public_rating_seeds"."player_id" = ${extract(6)} and "public_rating_seeds"."mode" = ${extract(7)}`,
  row: params =>
    params.length === 8 &&
    params.slice(0, 3).every(value => typeof value === 'number' && Number.isFinite(value)) &&
    params.slice(3).every(value => typeof value === 'string')
      ? params
      : null,
  uniqueKey: params => JSON.stringify(params.slice(5)),
}
rules.set(seedUpdate.sql, seedUpdate)

const modeSeedUpdate: Rule = {
  kind: 'write',
  sql: 'update "public_rating_seeds" set "rating" = ?, "hidden_mu" = ?, "hidden_sigma" = ?, "source_mu" = ?, "source_sigma" = ?, "source_hidden_score" = ?, "seed_version" = ? where ("public_rating_seeds"."season_id" = ? and "public_rating_seeds"."player_id" = ? and "public_rating_seeds"."mode" = ?)',
  compactSql: `update "public_rating_seeds" set ${['rating', 'hidden_mu', 'hidden_sigma', 'source_mu', 'source_sigma', 'source_hidden_score', 'seed_version'].map((name, index) => `"${name}" = ${extract(index)}`).join(', ')} from json_each(?) as replay_rows where "public_rating_seeds"."season_id" = ${extract(7)} and "public_rating_seeds"."player_id" = ${extract(8)} and "public_rating_seeds"."mode" = ${extract(9)}`,
  row: params =>
    params.length === 10 &&
    params.slice(0, 6).every(value => typeof value === 'number' && Number.isFinite(value)) &&
    params.slice(6).every(value => typeof value === 'string')
      ? params
      : null,
  uniqueKey: params => JSON.stringify(params.slice(7)),
}
rules.set(modeSeedUpdate.sql, modeSeedUpdate)

/** Deletes already carry a JSON list of [match, player, mode] keys; consecutive lists are joined. */
const eventDeleteSql =
  'delete from "player_rating_events" where ("player_rating_events"."match_id", "player_rating_events"."player_id", "player_rating_events"."mode") in (select json_extract(value, \'$[0]\'), json_extract(value, \'$[1]\'), json_extract(value, \'$[2]\') from json_each(?))'
function parsedJsonList(value: unknown): unknown[] | null {
  if (typeof value !== 'string') return null
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed) && parsed.length ? parsed : null
  } catch {
    return null
  }
}
const eventDelete: Rule = {
  kind: 'write',
  sql: eventDeleteSql,
  compactSql: eventDeleteSql,
  row: () => null,
  encodedRows: params => {
    const list = params.length === 1 ? parsedJsonList(params[0]) : null
    if (!list) return null
    const rows: string[] = []
    for (const key of list) {
      if (!Array.isArray(key) || key.length !== 3 || key.some(part => typeof part !== 'string')) return null
      rows.push(JSON.stringify(key))
    }
    return rows
  },
}
rules.set(eventDelete.sql, eventDelete)

/** Checkpoint upserts bind a JSON list of { matchId, summary }; consecutive lists with the same settings are joined. */
const checkpointSql =
  'insert into "season_rating_checkpoints" ("season_id", "player_id", "mode", "sequence", "match_id", "summary", "version", "from_history") select ? as "season_id", json_extract(value, \'$.summary.playerId\') as "player_id", json_extract(value, \'$.summary.mode\') as "mode", (select sequence from season_match_reports where match_id=json_extract(value, \'$.matchId\') and season_id=?) as "sequence", json_extract(value, \'$.matchId\') as "match_id", json_extract(value, \'$.summary\') as "summary", 1 as "version", ? as "from_history" from json_each(?) where true on conflict ("season_rating_checkpoints"."season_id", "season_rating_checkpoints"."sequence", "season_rating_checkpoints"."player_id", "season_rating_checkpoints"."mode") do update set "match_id" = excluded.match_id, "summary" = excluded.summary, "version" = ?, "from_history" = excluded.from_history'
const checkpointUpsert: Rule = {
  kind: 'write',
  sql: checkpointSql,
  compactSql: checkpointSql,
  row: () => null,
  sameGroup: (params, first) => [0, 1, 2, 4].every(index => Object.is(params[index], first[index])),
  bindings: (rows, first) => [first[0], first[1], first[2], rows, first[4]],
  encodedRows: params => {
    const list = params.length === 5 && typeof params[0] === 'string' ? parsedJsonList(params[3]) : null
    if (!list || params[0] !== params[1] || ![0, 1].includes(params[2] as number) || typeof params[4] !== 'number')
      return null
    const rows: string[] = []
    for (const entry of list) {
      const item = entry as { matchId?: unknown; summary?: { playerId?: unknown; mode?: unknown } } | null
      if (
        !item ||
        typeof item !== 'object' ||
        typeof item.matchId !== 'string' ||
        !item.summary ||
        typeof item.summary !== 'object' ||
        typeof item.summary.playerId !== 'string' ||
        typeof item.summary.mode !== 'string'
      )
        return null
      rows.push(JSON.stringify(entry))
    }
    return rows
  },
}
rules.set(checkpointUpsert.sql, checkpointUpsert)

function encodeRow(row: readonly unknown[]): string | null {
  const parts: string[] = []
  for (const value of row) {
    if (value === null || typeof value === 'string') {
      parts.push(JSON.stringify(value))
    } else if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) {
      const number = JSON.stringify(value)
      // An unsafe integer is a double, not an exact SQLite int64. Force JSON's
      // REAL path so decimal formatting cannot silently change its value/type.
      parts.push(!Number.isSafeInteger(value) && !/[.eE]/.test(number) ? `${number}.0` : number)
    } else {
      return null
    }
  }
  return `[${parts.join(',')}]`
}

interface IndexedQuery {
  query: ReplaySqlQuery
  source: number
}

function valid(item: IndexedQuery | undefined, rule: Rule): item is IndexedQuery {
  if (!item || rules.get(item.query.sql) !== rule) return false
  const row = rule.row(item.query.params)
  return row !== null && encodeRow(row) !== null
}

/**
 * These are three grammars from replay.ts / atomic-divisions.ts, not a sort.
 * A complete maximal region must validate; any mutation/overlap keeps that
 * entire region in its original order. Guards and other SQL are hard barriers.
 *
 * Proof, against migrations 0028, 0029, 0035 and 0037_simplify_overall_rank (verified separately below):
 * - Participant snapshots touch no event fields and cannot affect event
 *   FKs. Event triggers never read participant snapshots. Event order is
 *   retained; keyed UPDATEs have unique input keys.
 * - Player summary triggers (0044) on events and participants only read the
 *   match status and add 1 to their match's player_summary_dirty revision.
 *   No operation in these regions changes match status or reads that queue,
 *   and the increments commute, so the queue ends identical in any order.
 * - Live summaries have no triggers. Season summaries only increment the
 *   owning season's standings_revision, without reading live summaries.
 *   Each table retains its original UPSERT order, including repeated keys.
 *   Rank proofs (migration 0038) have no triggers, no foreign key to a summary and are
 *   read by no operation in the region, so they commute with both summaries and keep
 *   their own row order. Event inserts for global and mode scopes differ only in two
 *   NULL columns and share one compact statement in their original order.
 * - Division blocks have distinct players and one guild. State subqueries
 *   read only their own player's source revision, which no operation in the
 *   region changes. Pending preserves the
 *   same row's existing pending flag or queues its applied-role mismatch; a
 *   matching saved role cannot erase queued drift/partial-delivery repair.
 *   Delivery clears occur outside these regions; recalculation never clears work.
 *   Peak triggers only add to standings_revision;
 *   those increments commute. Per-player step order and each table's row order
 *   are retained. Initial guards and the final policy increment never move.
 * - Queue-age triggers read only their own row and update only pending_since.
 *   Source invalidation changes neither pending nor its age. State INSERTs supply NULL
 *   age, and UPSERTs never replace it: the triggers preserve an existing pending
 *   period's age, clear it when pending clears, and capture the database clock
 *   only for newly pending work. Grouping can share one clock reading across rows
 *   rather than capture separate statement times; the transition and row order remain
 *   unchanged. Newly captured times describe execution, not replay's business
 *   clock. No later operation in these regions reads pending_since.
 */
function reorderReplayBlocks(input: readonly ReplaySqlQuery[]) {
  const original = input.map((query, source) => ({ query, source }))
  const items: IndexedQuery[] = []
  const eventRules = new Set([eventInsert, globalEventInsert, participantSnapshots])
  const ratingRules = new Set([seasonRatingInsert, seasonRatingEngineInsert, rankProofInsert, liveRatingInsert])
  const divisionRules = new Set([divisionStateInsert, divisionPeakInsert, rankPeakInsert])
  let reorderedBlocks = 0
  for (let start = 0; start < original.length;) {
    const firstRule = rules.get(original[start]!.query.sql)
    const family =
      firstRule &&
      (eventRules.has(firstRule)
        ? eventRules
        : ratingRules.has(firstRule)
          ? ratingRules
          : divisionRules.has(firstRule)
            ? divisionRules
            : null)
    if (!family) {
      items.push(original[start++]!)
      continue
    }
    let end = start
    while (end < original.length && family.has(rules.get(original[end]!.query.sql)!)) end++
    const region = original.slice(start, end)
    let phases: IndexedQuery[][] | null = null
    if (family === eventRules) {
      const events: IndexedQuery[] = [],
        snapshots: IndexedQuery[] = []
      const eventKeys = new Set<string>(),
        snapshotKeys = new Set<string>()
      let cursor = 0
      while (cursor < region.length) {
        const event = region[cursor++]
        if (!valid(event, eventInsert) && !valid(event, globalEventInsert)) break
        const p = event.query.params
        if (
          ![p[0], p[1], p[2]].every(value => typeof value === 'string') ||
          !['global', 'duel', 'duo', 'squad', 'ffa'].includes(p[2] as string) ||
          // Mode events carry their own team size and opponent; global events never do.
          valid(event, globalEventInsert) !== (p[2] === 'global')
        )
          break
        const key = JSON.stringify(p.slice(0, 3))
        if (eventKeys.has(key)) break
        eventKeys.add(key)
        events.push(event)
        if (p[2] !== 'global') {
          const update = region[cursor++]
          if (!valid(update, participantSnapshots)) break
          const u = update.query.params
          if (!u.slice(0, 4).every((value, index) => Object.is(value, p[index + 4])) || u[4] !== p[0] || u[5] !== p[1])
            break
          const updateKey = participantSnapshots.uniqueKey!(u)
          if (snapshotKeys.has(updateKey)) break
          snapshotKeys.add(updateKey)
          snapshots.push(update)
        }
      }
      if (events.length + snapshots.length === region.length) phases = [events, snapshots]
    } else if (family === ratingRules) {
      const states: IndexedQuery[] = [],
        proofs: IndexedQuery[] = [],
        live: IndexedQuery[] = []
      let cursor = 0
      while (cursor < region.length) {
        const state = region[cursor++]
        if (!valid(state, seasonRatingInsert) && !valid(state, seasonRatingEngineInsert)) break
        const [season, player, mode] = state.query.params
        if (typeof season !== 'string' || typeof player !== 'string' || typeof mode !== 'string') break
        // A mode state is followed by its own proof; the global state has none.
        let proof: IndexedQuery | undefined
        if (valid(region[cursor], rankProofInsert)) {
          proof = region[cursor++]
          const own = proof!.query.params
          if (mode === 'global' || own[0] !== season || own[1] !== player || own[2] !== mode) break
        }
        const rating = region[cursor++]
        if (!valid(rating, liveRatingInsert) || rating.query.params[0] !== player || rating.query.params[1] !== mode)
          break
        states.push(state)
        if (proof) proofs.push(proof)
        live.push(rating)
      }
      if (states.length + proofs.length + live.length === region.length) phases = [states, proofs, live]
    } else {
      const states: IndexedQuery[] = [],
        divisionPeaks: IndexedQuery[] = [],
        rankPeaks: IndexedQuery[] = []
      const players = new Set<string>()
      let guild: unknown
      let cursor = 0
      while (cursor < region.length) {
        const state = region[cursor++]
        if (!valid(state, divisionStateInsert)) break
        const [ownGuild, player] = state.query.params as [string, string]
        if (players.has(player) || (guild !== undefined && guild !== ownGuild)) break
        players.add(player)
        guild = ownGuild
        if (valid(region[cursor], divisionPeakInsert)) {
          const division = region[cursor++]!,
            rank = region[cursor++]
          if (
            !valid(rank, rankPeakInsert) ||
            division.query.params[1] !== player ||
            rank.query.params[1] !== player ||
            division.query.params[0] !== rank.query.params[0] ||
            typeof rank.query.params[0] !== 'string'
          )
            break
          divisionPeaks.push(division)
          rankPeaks.push(rank)
        }
        states.push(state)
      }
      const result = [states, divisionPeaks, rankPeaks]
      if (result.flat().length === region.length) phases = result
    }
    const ordered = phases?.flat()
    if (ordered && ordered.some((item, index) => item.source !== region[index]!.source)) {
      reorderedBlocks++
      items.push(...ordered)
    } else {
      items.push(...region)
    }
    start = end
  }
  return { items, reorderedBlocks }
}

export interface ReplaySqlSourceRange {
  /** Authoritative original coverage; end is exclusive. Never a bounding box. */
  sources: { start: number; end: number }[]
  kind: 'guard' | 'write' | 'unchanged'
}

function sourceCoverage(items: readonly IndexedQuery[]) {
  const sources: { start: number; end: number }[] = []
  for (const { source } of items) {
    const previous = sources.at(-1)
    if (previous?.end === source) previous.end++
    else sources.push({ start: source, end: source + 1 })
  }
  return sources
}

/** Query all deployed triggers on these tables, including empty result sets. */
export const SEASON_CANCELLATION_COMPACTION_TRIGGER_TABLES = Object.freeze([
  'player_rating_events',
  'match_participants',
  'season_rating_states',
  'season_rank_proofs',
  'player_ratings',
  'division_rank_sources',
  'division_rank_states',
  'season_peak_division_ranks',
  'season_peak_ranks',
  'seasons',
])

export interface ReplaySqlTrigger {
  name: string
  tbl_name: string
  sql: string | null
}

const expectedTriggers: ReplaySqlTrigger[] = [
  {
    name: 'division_rank_pending_age_insert',
    tbl_name: 'division_rank_states',
    sql: `CREATE TRIGGER division_rank_pending_age_insert AFTER INSERT ON division_rank_states
WHEN NEW.pending = 1 OR NEW.pending_since IS NOT NULL
BEGIN
  UPDATE division_rank_states
  SET pending_since = CASE WHEN NEW.pending = 1 THEN CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER) ELSE NULL END
  WHERE guild_id = NEW.guild_id AND player_id = NEW.player_id;
END;`,
  },
  {
    name: 'division_rank_pending_age_update',
    tbl_name: 'division_rank_states',
    sql: `CREATE TRIGGER division_rank_pending_age_update AFTER UPDATE OF pending ON division_rank_states
WHEN NEW.pending_since IS NOT CASE
  WHEN NEW.pending = 1 THEN CASE
    WHEN OLD.pending = 1 THEN COALESCE(OLD.pending_since, CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER))
    ELSE CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER)
  END
  ELSE NULL
END
BEGIN
  UPDATE division_rank_states
  SET pending_since = CASE
    WHEN NEW.pending = 1 THEN CASE
      WHEN OLD.pending = 1 THEN COALESCE(OLD.pending_since, CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER))
      ELSE CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER)
    END
    ELSE NULL
  END
  WHERE guild_id = NEW.guild_id AND player_id = NEW.player_id;
END;`,
  },
  {
    name: 'division_rank_event_insert',
    tbl_name: 'player_rating_events',
    sql: `CREATE TRIGGER division_rank_event_insert AFTER INSERT ON player_rating_events
WHEN NEW.mode = 'global' AND EXISTS(SELECT 1 FROM division_rank_policies)
BEGIN
  INSERT INTO division_rank_sources(player_id, revision) VALUES(NEW.player_id, 1)
    ON CONFLICT(player_id) DO UPDATE SET revision = revision + 1;
  INSERT INTO division_rank_states(guild_id, player_id, next_check_at)
    SELECT guild_id, NEW.player_id, 0 FROM division_rank_policies WHERE 1
    ON CONFLICT(guild_id, player_id) DO UPDATE SET next_check_at = 0;
END;`,
  },
  {
    name: 'division_rank_event_update',
    tbl_name: 'player_rating_events',
    sql: `CREATE TRIGGER division_rank_event_update AFTER UPDATE ON player_rating_events
WHEN (NEW.mode = 'global' OR OLD.mode = 'global') AND EXISTS(SELECT 1 FROM division_rank_policies)
BEGIN
  INSERT INTO division_rank_sources(player_id, revision)
    SELECT OLD.player_id, 1 WHERE OLD.player_id != NEW.player_id
    ON CONFLICT(player_id) DO UPDATE SET revision = revision + 1;
  UPDATE division_rank_states SET next_check_at = 0 WHERE player_id = OLD.player_id;
  INSERT INTO division_rank_sources(player_id, revision) VALUES(NEW.player_id, 1)
    ON CONFLICT(player_id) DO UPDATE SET revision = revision + 1;
  INSERT INTO division_rank_states(guild_id, player_id, next_check_at)
    SELECT guild_id, NEW.player_id, 0 FROM division_rank_policies WHERE 1
    ON CONFLICT(guild_id, player_id) DO UPDATE SET next_check_at = 0;
END;`,
  },
  {
    name: 'division_rank_event_delete',
    tbl_name: 'player_rating_events',
    sql: `CREATE TRIGGER division_rank_event_delete AFTER DELETE ON player_rating_events
WHEN OLD.mode = 'global' AND EXISTS(SELECT 1 FROM division_rank_policies)
BEGIN
  INSERT INTO division_rank_sources(player_id, revision) VALUES(OLD.player_id, 1)
    ON CONFLICT(player_id) DO UPDATE SET revision = revision + 1;
  UPDATE division_rank_states SET next_check_at = 0 WHERE player_id = OLD.player_id;
END;`,
  },
  {
    name: 'season_standings_metadata',
    tbl_name: 'seasons',
    sql: `CREATE TRIGGER season_standings_metadata AFTER UPDATE OF active, finalized_at, rating_system, public_reads_enabled ON seasons
WHEN OLD.active IS NOT NEW.active OR OLD.finalized_at IS NOT NEW.finalized_at OR OLD.rating_system IS NOT NEW.rating_system OR OLD.public_reads_enabled IS NOT NEW.public_reads_enabled
BEGIN
  UPDATE seasons SET standings_revision = standings_revision + 1 WHERE id = NEW.id;
END;`,
  },
]
for (const [prefix, table] of [
  ['rating', 'season_rating_states'],
  ['peak', 'season_peak_ranks'],
  ['division_peak', 'season_peak_division_ranks'],
]) {
  for (const action of ['insert', 'update', 'delete']) {
    const name = `season_standings_${prefix}_${action}`
    const scope =
      action === 'update'
        ? 'id IN (OLD.season_id, NEW.season_id)'
        : `id = ${action === 'insert' ? 'NEW' : 'OLD'}.season_id`
    expectedTriggers.push({
      name,
      tbl_name: table!,
      sql: `CREATE TRIGGER ${name} AFTER ${action.toUpperCase()} ON ${table} BEGIN
  UPDATE seasons SET standings_revision = standings_revision + 1 WHERE ${scope} AND active = 0;
END;`,
    })
  }
}
expectedTriggers.push(
  {
    name: 'player_summary_participant_insert',
    tbl_name: 'match_participants',
    sql: `CREATE TRIGGER player_summary_participant_insert AFTER INSERT ON match_participants
WHEN EXISTS(SELECT 1 FROM matches WHERE id = NEW.match_id AND status = 'completed')
BEGIN
  INSERT INTO player_summary_dirty(match_id) VALUES(NEW.match_id)
    ON CONFLICT(match_id) DO UPDATE SET revision = revision + 1;
END;`,
  },
  {
    name: 'player_summary_participant_update',
    tbl_name: 'match_participants',
    sql: `CREATE TRIGGER player_summary_participant_update AFTER UPDATE ON match_participants
WHEN EXISTS(SELECT 1 FROM matches WHERE id = OLD.match_id AND status = 'completed')
  OR EXISTS(SELECT 1 FROM matches WHERE id = NEW.match_id AND status = 'completed')
BEGIN
  INSERT INTO player_summary_dirty(match_id)
    SELECT value FROM json_each(json_array(OLD.match_id, NEW.match_id)) WHERE true
    ON CONFLICT(match_id) DO UPDATE SET revision = revision + 1;
END;`,
  },
  {
    name: 'player_summary_participant_delete',
    tbl_name: 'match_participants',
    sql: `CREATE TRIGGER player_summary_participant_delete AFTER DELETE ON match_participants
WHEN EXISTS(SELECT 1 FROM player_match_results WHERE match_id = OLD.match_id)
  OR EXISTS(SELECT 1 FROM matches WHERE id = OLD.match_id AND status = 'completed')
BEGIN
  INSERT INTO player_summary_dirty(match_id) VALUES(OLD.match_id)
    ON CONFLICT(match_id) DO UPDATE SET revision = revision + 1;
END;`,
  },
  {
    name: 'player_summary_event_insert',
    tbl_name: 'player_rating_events',
    sql: `CREATE TRIGGER player_summary_event_insert AFTER INSERT ON player_rating_events
WHEN NEW.mode != 'global' AND EXISTS(SELECT 1 FROM matches WHERE id = NEW.match_id AND status = 'completed')
BEGIN
  INSERT INTO player_summary_dirty(match_id) VALUES(NEW.match_id)
    ON CONFLICT(match_id) DO UPDATE SET revision = revision + 1;
END;`,
  },
  {
    name: 'player_summary_event_update',
    tbl_name: 'player_rating_events',
    sql: `CREATE TRIGGER player_summary_event_update AFTER UPDATE ON player_rating_events
WHEN (NEW.mode != 'global' OR OLD.mode != 'global')
  AND EXISTS(SELECT 1 FROM matches WHERE id IN (OLD.match_id, NEW.match_id) AND status = 'completed')
BEGIN
  INSERT INTO player_summary_dirty(match_id)
    SELECT value FROM json_each(json_array(OLD.match_id, NEW.match_id)) WHERE true
    ON CONFLICT(match_id) DO UPDATE SET revision = revision + 1;
END;`,
  },
  {
    name: 'player_summary_event_delete',
    tbl_name: 'player_rating_events',
    sql: `CREATE TRIGGER player_summary_event_delete AFTER DELETE ON player_rating_events
WHEN OLD.mode != 'global' AND EXISTS(SELECT 1 FROM matches WHERE id = OLD.match_id AND status = 'completed')
BEGIN
  INSERT INTO player_summary_dirty(match_id) VALUES(OLD.match_id)
    ON CONFLICT(match_id) DO UPDATE SET revision = revision + 1;
END;`,
  },
)

// Whitespace outside literals and the optional final semicolon are immaterial.
// Quoted content, tokens, punctuation and case must match the reviewed SQL.
function canonicalTrigger(sql: string) {
  return sql
    .replace(/'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\s+/g, token => (/^\s/.test(token) ? ' ' : token))
    .trim()
    .replace(/;$/, '')
}

/** A recalculation also rewrites season rating configurations and opening seeds, which migrations 0052 and 0058–0061 guard. */
export const SEASON_RECALCULATION_COMPACTION_TRIGGER_TABLES = Object.freeze([
  ...SEASON_CANCELLATION_COMPACTION_TRIGGER_TABLES,
  'season_rating_configurations',
  'public_rating_seeds',
])
const recalculationTriggers: ReplaySqlTrigger[] = [
  {
    name: 'season_rating_configurations_immutable_delete',
    tbl_name: 'season_rating_configurations',
    sql: `CREATE TRIGGER season_rating_configurations_immutable_delete BEFORE DELETE ON season_rating_configurations
BEGIN SELECT RAISE(ABORT, 'Season rating configuration is immutable'); END`,
  },
  {
    name: 'season_rating_configurations_immutable_update',
    tbl_name: 'season_rating_configurations',
    sql: `CREATE TRIGGER season_rating_configurations_immutable_update BEFORE UPDATE ON season_rating_configurations
WHEN NEW.season_id IS NOT OLD.season_id OR NEW.mode IS NOT OLD.mode
  OR NEW.formula_version IS NOT OLD.formula_version OR NEW.calibration_version IS NOT OLD.calibration_version
  OR NEW.public_rating_offset IS NOT 0
  OR NOT (
    (OLD.rating_policy IS 'rp-v3' AND OLD.mode = 'global' AND NEW.rating_policy IS 'shared-v1')
    OR (OLD.rating_policy IS 'rp-v3' AND NEW.rating_policy IS 'hybrid-v1' AND OLD.mode IN ('duel', 'duo', 'squad', 'ffa')
      AND NOT EXISTS (
        SELECT 1 FROM season_rating_configurations g
        WHERE g.season_id = OLD.season_id AND g.mode = 'global' AND g.rating_policy IN ('shared-v1', 'placement-v1')
      ))
    OR (OLD.rating_policy IS 'rp-v3' AND NEW.rating_policy IS 'shared-v1' AND OLD.mode IN ('duel', 'duo', 'squad', 'ffa')
      AND EXISTS (
        SELECT 1 FROM season_rating_configurations g JOIN seasons s ON s.id = g.season_id
        WHERE g.season_id = OLD.season_id AND g.mode = 'global' AND g.rating_policy = 'shared-v1' AND s.active = 1
      ))
    OR (OLD.rating_policy IS 'hybrid-v1' AND NEW.rating_policy IS 'rp-v3' AND OLD.mode IN ('duel', 'duo', 'squad', 'ffa')
      AND EXISTS (
        SELECT 1 FROM season_rating_configurations g
        WHERE g.season_id = OLD.season_id AND g.mode = 'global' AND g.rating_policy = 'shared-v1'
      ))
    OR (NEW.rating_policy IS 'placement-v1'
      AND EXISTS (SELECT 1 FROM seasons WHERE id = OLD.season_id AND active = 1)
      AND (
        (OLD.mode = 'global' AND OLD.rating_policy IS 'shared-v1'
          AND (SELECT count(*) FROM season_rating_configurations c
            WHERE c.season_id = OLD.season_id AND c.mode IN ('duel', 'duo', 'squad', 'ffa', 'red-death')
              AND c.rating_policy = 'rp-v3') = 5)
        OR (OLD.mode IN ('duel', 'duo', 'squad', 'ffa') AND OLD.rating_policy IS 'rp-v3'
          AND EXISTS (
            SELECT 1 FROM season_rating_configurations g
            WHERE g.season_id = OLD.season_id AND g.mode = 'global' AND g.rating_policy = 'placement-v1'
          ))
      ))
  )
BEGIN SELECT RAISE(ABORT, 'Season rating configuration is immutable'); END`,
  },
  {
    name: 'season_rating_configurations_retired_policy_insert',
    tbl_name: 'season_rating_configurations',
    sql: `CREATE TRIGGER season_rating_configurations_retired_policy_insert BEFORE INSERT ON season_rating_configurations
WHEN NEW.rating_policy IS 'rp-v4'
BEGIN SELECT RAISE(ABORT, 'The rp-v4 rating policy is retired'); END`,
  },
  {
    name: 'public_rating_seeds_immutable_delete',
    tbl_name: 'public_rating_seeds',
    sql: `CREATE TRIGGER public_rating_seeds_immutable_delete BEFORE DELETE ON public_rating_seeds
BEGIN SELECT RAISE(ABORT, 'Opening rating seeds are immutable'); END`,
  },
  {
    name: 'public_rating_seeds_immutable_update',
    tbl_name: 'public_rating_seeds',
    sql: `CREATE TRIGGER public_rating_seeds_immutable_update BEFORE UPDATE ON public_rating_seeds
WHEN NEW.season_id IS NOT OLD.season_id OR NEW.player_id IS NOT OLD.player_id OR NEW.mode IS NOT OLD.mode
  OR NEW.effective_at IS NOT OLD.effective_at OR NEW.last_played_at IS NOT OLD.last_played_at
  OR NEW.source_season_id IS NOT OLD.source_season_id OR NEW.formula_version IS NOT OLD.formula_version
  OR NEW.calibration_version IS NOT OLD.calibration_version OR NEW.closing_tier IS NOT OLD.closing_tier
  OR NEW.guard_reason IS NOT OLD.guard_reason OR NEW.evidence IS NOT OLD.evidence
  OR NOT (
    (OLD.engine_state IS NULL AND NEW.engine_state IS NOT NULL
      AND NEW.seed_version IN ('new-player-v3', CASE WHEN OLD.mode = 'global' THEN 'shared-v1-s8' ELSE 'hybrid-v1-s8' END)
      AND EXISTS (
        SELECT 1 FROM season_rating_configurations c
        WHERE c.season_id = OLD.season_id AND c.mode = OLD.mode AND c.rating_policy = CASE WHEN OLD.mode = 'global' THEN 'shared-v1' ELSE 'hybrid-v1' END
      ))
    OR (OLD.mode IN ('duel', 'duo', 'squad', 'ffa') AND NEW.engine_state IS NOT NULL
      AND OLD.seed_version IN ('new-player-v1', 'opening-compression-v1')
      AND NEW.seed_version IN ('new-player-v3', 'shared-v1-s8')
      AND NEW.source_mu IS OLD.source_mu AND NEW.source_sigma IS OLD.source_sigma
      AND NEW.source_hidden_score IS OLD.source_hidden_score
      AND EXISTS (
        SELECT 1 FROM season_rating_configurations c JOIN seasons s ON s.id = c.season_id
        WHERE c.season_id = OLD.season_id AND c.mode = OLD.mode AND c.rating_policy = 'shared-v1' AND s.active = 1
      ))
    OR (OLD.mode IN ('duel', 'duo', 'squad', 'ffa') AND OLD.engine_state IS NOT NULL
      AND NEW.engine_state IS OLD.engine_state
      AND OLD.seed_version IN ('new-player-v3', 'hybrid-v1-s8')
      AND NEW.seed_version IN ('new-player-v1', 'opening-compression-v1')
      AND EXISTS (
        SELECT 1 FROM season_rating_configurations c
        WHERE c.season_id = OLD.season_id AND c.mode = OLD.mode AND c.rating_policy = 'rp-v3'
      ))
    OR (OLD.mode IN ('duel', 'duo', 'squad', 'ffa') AND OLD.engine_state IS NULL AND NEW.engine_state IS NOT NULL
      AND NEW.seed_version IS OLD.seed_version AND NEW.rating IS OLD.rating
      AND NEW.hidden_mu IS OLD.hidden_mu AND NEW.hidden_sigma IS OLD.hidden_sigma
      AND EXISTS (
        SELECT 1 FROM season_rating_configurations c
        WHERE c.season_id = OLD.season_id AND c.mode = OLD.mode AND c.rating_policy = 'rp-v3'
      )
      AND EXISTS (
        SELECT 1 FROM season_rating_configurations g
        WHERE g.season_id = OLD.season_id AND g.mode = 'global' AND g.rating_policy = 'shared-v1'
      ))
    OR (OLD.engine_state IS NOT NULL AND NEW.engine_state IS NOT NULL
      AND ((OLD.mode = 'global' AND OLD.seed_version IN ('shared-v1-s8', 'new-player-v3'))
        OR (OLD.mode IN ('duel', 'duo', 'squad', 'ffa') AND OLD.seed_version IN ('opening-compression-v1', 'new-player-v1')))
      AND NEW.seed_version IN ('placement-v1-s8', 'new-player-v4')
      AND NEW.source_mu IS OLD.source_mu AND NEW.source_sigma IS OLD.source_sigma
      AND NEW.source_hidden_score IS OLD.source_hidden_score
      AND EXISTS (
        SELECT 1 FROM season_rating_configurations c JOIN seasons s ON s.id = c.season_id
        WHERE c.season_id = OLD.season_id AND c.mode = OLD.mode AND c.rating_policy = 'placement-v1' AND s.active = 1
      ))
  )
BEGIN SELECT RAISE(ABORT, 'Opening rating seeds are immutable'); END`,
  },
]

/** Fail closed on absent, edited or additional direct/transitive triggers. */
export function assertSeasonCancellationCompactionTriggers(actual: readonly ReplaySqlTrigger[]) {
  assertReviewedTriggers(actual, SEASON_CANCELLATION_COMPACTION_TRIGGER_TABLES, expectedTriggers)
}

/** The recalculation also depends on the season configuration and opening seed triggers of migrations 0052 and 0058–0061. */
export function assertSeasonRecalculationCompactionTriggers(actual: readonly ReplaySqlTrigger[]) {
  assertReviewedTriggers(actual, SEASON_RECALCULATION_COMPACTION_TRIGGER_TABLES, [
    ...expectedTriggers,
    ...recalculationTriggers,
  ])
}

function assertReviewedTriggers(
  actual: readonly ReplaySqlTrigger[],
  tables: readonly string[],
  expectedTriggers: readonly ReplaySqlTrigger[],
) {
  // SQLite identifiers ignore case, but the catalog preserves ON-clause casing.
  const relevant = actual.filter(trigger => tables.includes(trigger.tbl_name.toLowerCase()))
  if (
    relevant.length !== expectedTriggers.length ||
    new Set(relevant.map(trigger => trigger.name)).size !== relevant.length
  )
    throw new Error('The database triggers do not match the reviewed cancellation SQL rules.')
  for (const expected of expectedTriggers) {
    const found = relevant.find(trigger => trigger.name === expected.name)
    if (
      !found ||
      found.tbl_name !== expected.tbl_name ||
      found.sql === null ||
      canonicalTrigger(found.sql) !== canonicalTrigger(expected.sql!)
    )
      throw new Error('The database triggers do not match the reviewed cancellation SQL rules.')
  }
}

/**
 * Merge exact shapes after the three proven block transformations above.
 * Guards retain CASE's NULL failure behavior. Unsupported shapes and mutated
 * blocks retain their original order. The result is ONE atomic batch;
 * callers must refuse an oversized result, never split it into transactions.
 * Call assertSeasonCancellationCompactionTriggers against deployed triggers
 * before submitting; an extra/changed trigger invalidates the proof.
 * per-query result counts/last_row_id are intentionally not preserved.
 */
export function compactSeasonCancellationSql(input: readonly ReplaySqlQuery[], options: Partial<ReplaySqlLimits> = {}) {
  const limits = { ...REPLAY_SQL_LIMITS, ...options }
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error('SQL limits must be positive whole numbers.')
    if (value > REPLAY_SQL_LIMITS[key as keyof ReplaySqlLimits])
      throw new Error('SQL limits may only be reduced from the supported ceilings.')
  }
  const { items, reorderedBlocks } = reorderReplayBlocks(input)
  const queries: ReplaySqlQuery[] = []
  const sourceRanges: ReplaySqlSourceRange[] = []
  let groupedGuards = 0,
    groupedWrites = 0,
    unchangedStatements = 0
  for (let start = 0; start < items.length;) {
    const first = items[start]!.query
    const rule = rules.get(first.sql)
    const rows: string[] = []
    let length = 2,
      end = start
    const keys = new Set<string>()
    if (rule && bytes(rule.compactSql) <= limits.maxSqlBytes) {
      while (end < items.length) {
        // Shapes that compile to the same compact statement may share a group; each keeps its own row rules.
        const member = rules.get(items[end]!.query.sql)
        if (!member || member.compactSql !== rule.compactSql) break
        const params = items[end]!.query.params
        if (member.sameGroup && !member.sameGroup(params, first.params)) break
        const key = member.uniqueKey?.(params)
        if (key !== undefined && keys.has(key)) break
        let memberRows: string[]
        if (member.encodedRows) {
          const listed = member.encodedRows(params)
          if (!listed?.length) break
          memberRows = listed
        } else {
          const row = member.row(params)
          const encoded = row && encodeRow(row)
          if (!encoded) break
          memberRows = [encoded]
        }
        const added = memberRows.reduce((sum, item) => sum + bytes(item) + 1, 0) - (rows.length ? 0 : 1)
        if (length + added > limits.maxBindingBytes) break
        rows.push(...memberRows)
        if (key !== undefined) keys.add(key)
        length += added
        end++
      }
    }
    if (rule && end - start > 1) {
      const encoded = `[${rows.join(',')}]`
      queries.push({ sql: rule.compactSql, params: rule.bindings ? rule.bindings(encoded, first.params) : [encoded] })
      sourceRanges.push({ sources: sourceCoverage(items.slice(start, end)), kind: rule.kind })
      if (rule.kind === 'guard') groupedGuards++
      else groupedWrites++
      start = end
    } else {
      queries.push(first)
      sourceRanges.push({ sources: sourceCoverage(items.slice(start, start + 1)), kind: 'unchanged' })
      unchangedStatements++
      start++
    }
  }
  const bodyBytes = bytes(JSON.stringify({ batch: queries }))
  const violations: string[] = []
  let largestSqlBytes = 0,
    largestBindingBytes = 0,
    largestParameterCount = 0
  queries.forEach((query, index) => {
    const sqlBytes = bytes(query.sql)
    largestSqlBytes = Math.max(largestSqlBytes, sqlBytes)
    largestParameterCount = Math.max(largestParameterCount, query.params.length)
    if (sqlBytes > limits.maxSqlBytes) violations.push(`Statement ${index} exceeds the SQL byte limit.`)
    if (query.params.length > limits.maxParameters) violations.push(`Statement ${index} has too many parameters.`)
    for (const value of query.params) {
      if (value !== null && typeof value !== 'string' && (typeof value !== 'number' || !Number.isFinite(value)))
        violations.push(`Statement ${index} has an unsupported D1 parameter.`)
      const bindingBytes = typeof value === 'string' ? bytes(value) : 0
      largestBindingBytes = Math.max(largestBindingBytes, bindingBytes)
      if (bindingBytes > limits.maxBindingBytes) violations.push(`Statement ${index} exceeds the binding byte limit.`)
    }
  })
  if (queries.length > limits.maxStatements) violations.push('The atomic batch exceeds the statement limit.')
  if (bodyBytes > limits.maxBodyBytes) violations.push('The atomic batch exceeds the request body byte limit.')
  return {
    queries,
    sourceRanges,
    requiresTriggerVerification: groupedWrites > 0 || reorderedBlocks > 0,
    fitsLimits: violations.length === 0,
    violations,
    stats: {
      originalStatements: input.length,
      compactedStatements: queries.length,
      originalBodyBytes: bytes(JSON.stringify({ batch: input })),
      bodyBytes,
      groupedGuards,
      groupedWrites,
      reorderedBlocks,
      unchangedStatements,
      largestSqlBytes,
      largestBindingBytes,
      largestParameterCount,
    },
  }
}
