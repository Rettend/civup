/**
 * Splits the recalculation replay (replay.ts, prepareSeasonPolicyChange) into steps that fit D1's limits.
 * A season is too large for one atomic batch, so each step is its own batch. Nothing here submits SQL.
 *
 * Safety does not come from one transaction. It comes from the rating pause (no match, correction or role
 * sync can write ratings), an owned lease, and a guard in every step. Each step also carries read-only
 * checks generated from its own writes. A step whose checks pass is already saved and is skipped on a rerun.
 */
import type { CloudflareD1Statement } from '../../../scripts/cloudflare-client.ts'
import type { SeasonPolicyChange } from '../src/services/season/replay.ts'
import type { ReplaySqlLimits, ReplaySqlQuery } from './season-cancellation-sql.ts'
import {
  COMBINED_RANK_SCOPES,
  combinedRankScopePolicy,
  independentRankScopePolicy,
  placementRankScopePolicy,
} from '../src/services/season/rating-rules.ts'
import { balancedSqlAnd } from './season-cancellation-predicates.ts'
import {
  compactSeasonCancellationSql,
  DIVISION_RESULT_GUARD_CONDITION,
  guardSql,
  REPLAY_SQL_LIMITS,
} from './season-cancellation-sql.ts'

export type RecalculationStepKind = 'start' | 'open' | 'seeds' | 'events' | 'ratings' | 'divisions' | 'projection'

export interface RecalculationStep {
  id: string
  kind: RecalculationStepKind
  /** Read-only guards that only hold before the recalculation has started. */
  startGuards: CloudflareD1Statement[]
  /** Guards that hold whenever this step's writes run. */
  guards: CloudflareD1Statement[]
  writes: CloudflareD1Statement[]
  /** Each returns one row with "mismatches": 0 once the writes of this step are saved. */
  checks: CloudflareD1Statement[]
}

export interface RecalculationStepOptions {
  queries: readonly ReplaySqlQuery[]
  operation: { id: string; generation: number; createdAt: number }
  /** The division projection revision read before the plan was made, per guild with a division policy. */
  projectionRevisions: Readonly<Record<string, number>>
  limits?: Partial<ReplaySqlLimits>
  /** Rows per step, by kind of work. */
  chunk?: Partial<{ events: number; chains: number; seeds: number; players: number }>
  /** What the database held when the plan was made. */
  saved: SavedSeasonState
  ratingPolicy?: SeasonPolicyChange['ratingPolicy']
}

export const DIVISION_STATE_COLUMNS = [
  'guild_id',
  'player_id',
  'source_revision',
  'result_json',
  'next_check_at',
  'desired_role_id',
  'applied_role_id',
  'pending',
  'pending_since',
  'projection_pending',
  'retry_at',
  'last_error',
] as const

export interface SavedSeasonState {
  seasonId: string
  /** division_rank_states rows, values in DIVISION_STATE_COLUMNS order. */
  divisions: Array<Array<string | number | null>>
  /** Saved season peaks: player and division minimum, player and tier. */
  divisionPeaks: Array<[string, number]>
  rankPeaks: Array<[string, string]>
  /** The season's rating events by scope. */
  eventCounts: Record<string, number>
  /** Players and scopes with a saved rank proof this season. */
  proofs: Array<[string, string]>
}

export const RECALCULATION_RESERVED_STATEMENTS = 4
export const RECALCULATION_RESERVED_BODY_BYTES = 150_000
const CHECK_ROW_BYTES = 300_000

type Kind =
  | 'seasonGuard'
  | 'reportsGuard'
  | 'decayGuard'
  | 'matchGuard'
  | 'participantGuard'
  | 'reportGuard'
  | 'stateGuard'
  | 'liveGuard'
  | 'eventCountGuard'
  | 'eventGuard'
  | 'configCountGuard'
  | 'configGuard'
  | 'configUpdate'
  | 'seedGuard'
  | 'seedInsertGuard'
  | 'seedUpdate'
  | 'seedInsert'
  | 'eventDelete'
  | 'checkpointDelete'
  | 'checkpoint'
  | 'eventInsert'
  | 'snapshot'
  | 'stateWrite'
  | 'liveWrite'
  | 'proofWrite'
  | 'divisionRatingGuard'
  | 'divisionPolicyGuard'
  | 'divisionPlayerGuard'
  | 'divisionState'
  | 'divisionPeak'
  | 'rankPeak'
  | 'policyBump'

// Order matters: the first matching test names the statement. Each test is a distinctive piece of the
// compiled shape; anything that matches none of them stops the plan instead of being guessed at.
const classifiers: Array<[Kind, (sql: string) => boolean]> = [
  ['divisionRatingGuard', sql => sql.includes('(select count(*) from player_ratings where player_id in')],
  ['divisionPolicyGuard', sql => sql.includes('from division_rank_policies where guild_id=?')],
  ['divisionPlayerGuard', sql => sql.includes('from division_rank_sources where player_id=?')],
  ['seasonGuard', sql => sql.includes('exists(select 1 from "seasons"')],
  ['reportsGuard', sql => sql.includes('(select count(*) from "season_match_reports"')],
  ['decayGuard', sql => sql.includes('from public_rating_decay_policies')],
  ['matchGuard', sql => sql.includes('exists(select 1 from "matches"')],
  ['participantGuard', sql => sql.includes('exists(select 1 from "match_participants"')],
  ['reportGuard', sql => sql.includes('exists(select 1 from "season_match_reports"')],
  ['stateGuard', sql => sql.includes('exists(select 1 from "season_rating_states"')],
  ['liveGuard', sql => sql.includes('exists(select 1 from "player_ratings"')],
  ['eventCountGuard', sql => sql.includes('(select count(*) from "player_rating_events"')],
  ['eventGuard', sql => sql.includes('exists(select 1 from "player_rating_events"')],
  ['configCountGuard', sql => sql.includes('(select count(*) from "public_rating_seeds"')],
  ['configGuard', sql => sql.includes('exists(select 1 from "season_rating_configurations"')],
  ['seedInsertGuard', sql => sql.includes('not exists(select 1 from "public_rating_seeds"')],
  ['seedGuard', sql => sql.includes('exists(select 1 from "public_rating_seeds"')],
  ['configUpdate', sql => sql.startsWith('update "season_rating_configurations"')],
  ['seedUpdate', sql => sql.startsWith('update "public_rating_seeds"')],
  ['seedInsert', sql => sql.startsWith('insert into "public_rating_seeds"')],
  ['eventDelete', sql => sql.startsWith('delete from "player_rating_events"')],
  ['checkpointDelete', sql => sql.startsWith('delete from "season_rating_checkpoints"')],
  ['checkpoint', sql => sql.startsWith('insert into "season_rating_checkpoints"')],
  ['eventInsert', sql => sql.startsWith('insert into "player_rating_events"')],
  ['snapshot', sql => sql.startsWith('update "match_participants"')],
  ['stateWrite', sql => sql.startsWith('insert into "season_rating_states"')],
  ['liveWrite', sql => sql.startsWith('insert into "player_ratings"')],
  ['proofWrite', sql => sql.startsWith('insert into "season_rank_proofs"')],
  ['divisionState', sql => sql.startsWith('insert into "division_rank_states"')],
  ['divisionPeak', sql => sql.startsWith('insert into "season_peak_division_ranks"')],
  ['rankPeak', sql => sql.startsWith('insert into "season_peak_ranks"')],
  ['policyBump', sql => sql.startsWith('update "division_rank_policies"')],
]

interface Item {
  kind: Kind
  query: ReplaySqlQuery
}

const text = (value: unknown, what: string) => {
  if (typeof value !== 'string' || !value) throw new Error(`The recalculation has an unexpected ${what}.`)
  return value
}
const number = (value: unknown, what: string) => {
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new Error(`The recalculation has an unexpected ${what}.`)
  return value
}
const dbParam = (value: unknown): string | number | null => {
  if (typeof value === 'boolean') return Number(value)
  if (value === null || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) return value
  throw new Error('The recalculation has a value the database cannot take.')
}
const statement = (query: ReplaySqlQuery): CloudflareD1Statement => ({
  sql: query.sql,
  params: query.params.map(dbParam),
})
const bytes = (value: string) => new TextEncoder().encode(value).length
const unique = <T>(values: Iterable<T>) => [...new Set(values)]

/** Expected rows are compared column by column; a missing or different row counts as one mismatch. */
export function rowsCheck(
  table: string,
  columns: readonly string[],
  rows: readonly (readonly unknown[])[],
  where = '',
): CloudflareD1Statement[] {
  const checks: CloudflareD1Statement[] = []
  const sql = `SELECT count(*) AS mismatches FROM json_each(?) expected WHERE NOT EXISTS(SELECT 1 FROM "${table}" actual WHERE ${balancedSqlAnd([...columns.map((name, index) => `actual."${name}" IS json_extract(expected.value,'$[${index}]')`), ...(where ? [where] : [])])})`
  let batch: string[] = []
  let size = 2
  const flush = () => {
    if (batch.length) checks.push({ sql, params: [`[${batch.join(',')}]`] })
    batch = []
    size = 2
  }
  for (const row of rows) {
    const encoded = JSON.stringify(row)
    if (size + bytes(encoded) + 1 > CHECK_ROW_BYTES) flush()
    batch.push(encoded)
    size += bytes(encoded) + 1
  }
  flush()
  return checks
}

/** Keys the recalculation removes without writing them again must be gone. */
export function absentEventsCheck(keys: readonly (readonly [string, string, string])[]): CloudflareD1Statement[] {
  const checks: CloudflareD1Statement[] = []
  const sql =
    "SELECT count(*) AS mismatches FROM json_each(?) k WHERE EXISTS(SELECT 1 FROM player_rating_events e WHERE e.match_id=json_extract(k.value,'$[0]') AND e.player_id=json_extract(k.value,'$[1]') AND e.mode=json_extract(k.value,'$[2]'))"
  for (let offset = 0; offset < keys.length; offset += 2000)
    checks.push({ sql, params: [JSON.stringify(keys.slice(offset, offset + 2000))] })
  return checks
}

function absentCheckpointsCheck(
  seasonId: unknown,
  keys: readonly (readonly [string, string, string])[],
): CloudflareD1Statement[] {
  const checks: CloudflareD1Statement[] = []
  const sql =
    "SELECT count(*) AS mismatches FROM json_each(?) k WHERE EXISTS(SELECT 1 FROM season_rating_checkpoints c WHERE c.season_id=? AND c.match_id=json_extract(k.value,'$[0]') AND c.player_id=json_extract(k.value,'$[1]') AND c.mode=json_extract(k.value,'$[2]'))"
  for (let offset = 0; offset < keys.length; offset += 2000)
    checks.push({ sql, params: [JSON.stringify(keys.slice(offset, offset + 2000)), dbParam(seasonId)] })
  return checks
}

const tierNumber = (tier: string) => Number(tier.slice(4))

/** A peak only improves: the saved one stays unless the rebuilt one is higher (a larger minimum, a smaller tier number). */
function expectedPeaks(saved: SavedSeasonState, division: Map<string, number>, rank: Map<string, number>) {
  const minimum = new Map(saved.divisionPeaks)
  for (const [player, rebuilt] of division) minimum.set(player, Math.max(minimum.get(player) ?? rebuilt, rebuilt))
  const tier = new Map(saved.rankPeaks.map(([player, value]) => [player, tierNumber(value)]))
  for (const [player, rebuilt] of rank) tier.set(player, Math.min(tier.get(player) ?? rebuilt, rebuilt))
  return { minimum, tier }
}

const countIs = (sql: string, params: unknown[], expected: number): CloudflareD1Statement => ({
  sql: `SELECT CASE WHEN (${sql})=? THEN 0 ELSE 1 END AS mismatches`,
  params: [...params.map(dbParam), expected],
})

/** A mismatch check that a start guard can run: 1 when nothing differs. */
const asStartGuard = (check: CloudflareD1Statement): CloudflareD1Statement => ({
  sql: `SELECT CASE WHEN (${check.sql})=0 THEN 1 ELSE 0 END AS valid`,
  params: check.params,
})

export const EVENT_COLUMNS = [
  'match_id',
  'player_id',
  'mode',
  'game_mode',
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
] as const
export const SEASON_STATE_COLUMNS = [
  'season_id',
  'player_id',
  'mode',
  'mu',
  'sigma',
  'public_rating',
  'public_decay',
  'season_games',
  'season_wins',
  'evidence',
  'last_played_at',
  'revision',
  'updated_at',
  'engine_state',
] as const
export const LIVE_RATING_COLUMNS = [
  'player_id',
  'mode',
  'mu',
  'sigma',
  'games_played',
  'wins',
  'imported_games',
  'effective_games',
  'wins_vs_tier_1',
  'wins_vs_tier_2_plus',
  'effective_wins_vs_tier_1',
  'effective_wins_vs_tier_2_plus',
  'last_played_at',
  'updated_at',
  'public_rating',
  'public_decay',
] as const
export const PROOF_COLUMNS = [
  'season_id',
  'player_id',
  'mode',
  'recent_tier1_wins',
  'recent_tier2_wins',
  'recent_tier3_wins',
] as const
const SNAPSHOT_COLUMNS = [
  'match_id',
  'player_id',
  'rating_before_mu',
  'rating_before_sigma',
  'rating_after_mu',
  'rating_after_sigma',
] as const

/** The rows a replay's writes expect to find, read from the statements themselves. */
export function eventRows(items: readonly ReplaySqlQuery[]) {
  const events: unknown[][] = []
  const snapshots: unknown[][] = []
  for (const query of items) {
    const kind = classify(query)
    if (kind === 'eventInsert') {
      const params = query.params
      if (params.length !== 30 && params.length !== 28) throw new Error('The recalculation has an unexpected event.')
      events.push(params.length === 28 ? [...params, null, null] : [...params])
    } else if (kind === 'snapshot') {
      const p = query.params
      snapshots.push([p[4], p[5], p[0], p[1], p[2], p[3]])
    }
  }
  return { events, snapshots }
}
export const stateRow = (params: readonly unknown[]) => params.slice(0, 14)

export function classify(query: ReplaySqlQuery): Kind {
  // Guards are SELECT statements; a write can mention the same tables inside its own subqueries.
  const guard = query.sql.startsWith('select case when')
  const found = classifiers.find(([kind, test]) => kind.endsWith('Guard') === guard && test(query.sql))
  if (!found) throw new Error('The recalculation contains a statement this tool does not know how to apply safely.')
  return found[0]
}

/** Exact rows of a replay's rating writes, for comparison with what the database holds. */
export function ratingChecks(
  queries: readonly ReplaySqlQuery[],
  options: { ignoreColumns?: readonly string[] } = {},
): CloudflareD1Statement[] {
  const ignore = new Set(options.ignoreColumns ?? [])
  const keep = (columns: readonly string[], rows: readonly (readonly unknown[])[]) => {
    const indexes = columns.map((name, index) => (ignore.has(name) ? -1 : index)).filter(index => index >= 0)
    return { columns: indexes.map(index => columns[index]!), rows: rows.map(row => indexes.map(index => row[index])) }
  }
  const states: unknown[][] = []
  const live: unknown[][] = []
  const proofs: unknown[][] = []
  for (const query of queries) {
    const kind = classify(query)
    if (kind === 'stateWrite') states.push(stateRow(query.params))
    else if (kind === 'liveWrite') live.push(query.params.slice(0, 16))
    else if (kind === 'proofWrite') proofs.push(query.params.slice(0, 6))
  }
  const events = eventRows(queries)
  const checked = [
    ['player_rating_events', EVENT_COLUMNS, events.events],
    ['match_participants', SNAPSHOT_COLUMNS, events.snapshots],
    ['season_rating_states', SEASON_STATE_COLUMNS, states],
    ['player_ratings', LIVE_RATING_COLUMNS, live],
    ['season_rank_proofs', PROOF_COLUMNS, proofs],
  ] as const
  return checked.flatMap(([table, columns, rows]) => {
    const kept = keep(columns, rows)
    return rowsCheck(table, kept.columns, kept.rows)
  })
}

interface Built {
  guards: CloudflareD1Statement[]
  writes: CloudflareD1Statement[]
  fits: boolean
  detail: string
}

function compactStep(
  guards: readonly ReplaySqlQuery[],
  writes: readonly ReplaySqlQuery[],
  limits: ReplaySqlLimits,
  extra: { statements: number; bodyBytes: number },
): Built {
  const compactedGuards = compactSeasonCancellationSql(guards, limits)
  const compactedWrites = compactSeasonCancellationSql(writes, limits)
  const own = [...compactedGuards.violations, ...compactedWrites.violations].filter(
    violation => !violation.startsWith('The atomic batch'),
  )
  const guardStatements = compactedGuards.queries.map(statement)
  const writeStatements = compactedWrites.queries.map(statement)
  const statements =
    guardStatements.length + writeStatements.length + RECALCULATION_RESERVED_STATEMENTS + extra.statements
  const body = bytes(JSON.stringify({ batch: [...guardStatements, ...writeStatements] })) + extra.bodyBytes
  const problems = [
    ...own,
    ...(statements > limits.maxStatements ? ['The step has too many statements.'] : []),
    ...(body > limits.maxBodyBytes - RECALCULATION_RESERVED_BODY_BYTES ? ['The step is too large.'] : []),
  ]
  return { guards: guardStatements, writes: writeStatements, fits: !problems.length, detail: problems.join('; ') }
}

function fitted<T>(
  items: readonly T[],
  build: (items: readonly T[]) => Built,
): Array<{ items: readonly T[]; built: Built }> {
  const built = build(items)
  if (built.fits) return [{ items, built }]
  if (items.length <= 1)
    throw new Error(`A single group of the recalculation does not fit the database limits: ${built.detail}`)
  const middle = Math.ceil(items.length / 2)
  return [...fitted(items.slice(0, middle), build), ...fitted(items.slice(middle), build)]
}

function groups<T>(items: readonly T[], weight: (item: T) => number, target: number): T[][] {
  const result: T[][] = []
  let current: T[] = []
  let size = 0
  for (const item of items) {
    const own = Math.max(1, weight(item))
    if (current.length && size + own > target) {
      result.push(current)
      current = []
      size = 0
    }
    current.push(item)
    size += own
  }
  if (current.length) result.push(current)
  return result
}

/** Players in one rating guard. The original guard names every player and rating row in one statement. */
const DIVISION_GUARD_PLAYERS = 200

/**
 * The replay guards the ratings of every ranked player in a single statement: the list of players, the number of rating
 * rows, and every expected row. With thousands of players that is far larger than the database accepts for one statement,
 * so it is split into guards over a few players each. Together they check the same players and rows.
 */
export function splitDivisionRatingGuard(query: ReplaySqlQuery): ReplaySqlQuery[] {
  const [ids, count, expected, ...rest] = query.params
  if (rest.length || typeof ids !== 'string' || typeof expected !== 'string' || !Number.isSafeInteger(count))
    throw new Error('The recalculation has an unexpected rating guard.')
  const players = JSON.parse(ids) as unknown
  const rows = JSON.parse(expected) as unknown
  if (!Array.isArray(players) || !Array.isArray(rows))
    throw new Error('The recalculation has an unexpected rating guard.')
  if (players.length <= DIVISION_GUARD_PLAYERS) return [query]
  const chunks = new Map<string, unknown[]>(players.map(player => [String(player), []]))
  for (const row of rows) {
    const list = chunks.get(String((row as { playerId?: unknown }).playerId))
    if (!list) throw new Error('The recalculation has an unexpected rating guard.')
    list.push(row)
  }
  const result: ReplaySqlQuery[] = []
  for (let start = 0; start < players.length; start += DIVISION_GUARD_PLAYERS) {
    const own = players.slice(start, start + DIVISION_GUARD_PLAYERS).map(String)
    const ownRows = own.flatMap(player => chunks.get(player)!)
    result.push({ sql: query.sql, params: [JSON.stringify(own), ownRows.length, JSON.stringify(ownRows)] })
  }
  if (result.reduce((sum, item) => sum + (item.params[1] as number), 0) !== count)
    throw new Error('The recalculation has an unexpected rating guard.')
  return result
}

const mapOf = <K, V>(): Map<K, V[]> => new Map()
function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key)
  if (list) list.push(value)
  else map.set(key, [value])
}

function listParam(value: unknown): unknown[] {
  const parsed = typeof value === 'string' ? (JSON.parse(value) as unknown) : null
  if (!Array.isArray(parsed)) throw new Error('The recalculation has an unexpected list.')
  return parsed
}

export function buildRecalculationSteps(options: RecalculationStepOptions) {
  const limits = { ...REPLAY_SQL_LIMITS, ...options.limits }
  const target = { events: 1000, chains: 1200, seeds: 2000, players: 600, ...options.chunk }
  const items: Item[] = options.queries.map(query => ({ kind: classify(query), query }))
  const of = (...kinds: Kind[]) => items.filter(item => kinds.includes(item.kind)).map(item => item.query)
  const stepsOut: RecalculationStep[] = []
  const preflight: ReplaySqlQuery[] = []
  const startOnly: ReplaySqlQuery[] = []
  const stats = { statementsByKind: {} as Record<string, number> }
  for (const item of items) stats.statementsByKind[item.kind] = (stats.statementsByKind[item.kind] ?? 0) + 1

  // Guards on rows that no step changes hold before, during and after the recalculation.
  preflight.push(...of('seasonGuard', 'reportsGuard', 'decayGuard', 'matchGuard', 'participantGuard', 'reportGuard'))

  // ---- opening: configurations first, then seeds (migration 0039's triggers require this order)
  const scopePolicy =
    options.ratingPolicy === 'placement'
      ? placementRankScopePolicy
      : options.ratingPolicy === 'independent-modes'
        ? independentRankScopePolicy
        : combinedRankScopePolicy
  const configs = of('configUpdate')
  const configGuards = of('configGuard')
  startOnly.push(...of('configCountGuard'))
  {
    const writes = configs.map(query => query)
    const built = compactStep(configGuards, writes, limits, { statements: 1, bodyBytes: 500 })
    if (!built.fits) throw new Error(`The season configurations do not fit the database limits: ${built.detail}`)
    const lease: CloudflareD1Statement = {
      sql: 'INSERT INTO rating_mutation_leases(id,match_id,generation,created_at) VALUES(?,?,?,?)',
      params: [options.operation.id, options.operation.id, options.operation.generation, options.operation.createdAt],
    }
    stepsOut.push({
      id: 'open',
      kind: 'open',
      startGuards: [],
      guards: built.guards,
      writes: [lease, ...built.writes],
      // The lease is not part of what is saved: it is released once the whole plan is verified.
      checks: [
        ...rowsCheck(
          'season_rating_configurations',
          ['season_id', 'mode', 'rating_policy', 'public_rating_offset'],
          configs.map(query => [query.params[2], query.params[3], query.params[0], query.params[1]]),
        ),
        // Every scope has its settings, on the rules this plan moves it to, and nothing else.
        countIs(
          'SELECT count(*) FROM season_rating_configurations WHERE season_id=?',
          [options.saved.seasonId],
          COMBINED_RANK_SCOPES.length,
        ),
        {
          sql: "SELECT count(*) AS mismatches FROM json_each(?) e WHERE NOT EXISTS(SELECT 1 FROM season_rating_configurations c WHERE c.season_id=? AND c.mode=json_extract(e.value,'$[0]') AND c.rating_policy=json_extract(e.value,'$[1]'))",
          params: [
            JSON.stringify(COMBINED_RANK_SCOPES.map(scope => [scope, scopePolicy(scope)])),
            options.saved.seasonId,
          ],
        },
      ],
    })
  }

  // ---- seeds
  {
    const guards = new Map<string, ReplaySqlQuery>()
    for (const query of of('seedGuard')) guards.set(JSON.stringify(query.params.slice(0, 3)), query)
    const seedWrites = of('seedUpdate')
    // Seed updates end with the season, player and mode they move.
    const keyOf = (query: ReplaySqlQuery) => JSON.stringify(query.params.slice(-3))
    const writtenKeys = new Set(seedWrites.map(keyOf))
    const unwritten = [...guards.keys()].filter(key => !writtenKeys.has(key))
    startOnly.push(...unwritten.map(key => guards.get(key)!))
    const written = seedWrites.map(write => {
      const guard = guards.get(keyOf(write))
      if (!guard) throw new Error('A changed opening seed was not guarded.')
      return { guard, write }
    })
    // Mode seeds for previous-season games that had none are inserted, each with a guard that it is still missing.
    const insertGuards = new Map(of('seedInsertGuard').map(query => [JSON.stringify(query.params.slice(0, 3)), query]))
    const inserted = of('seedInsert').map(write => {
      if (write.params.length !== 19) throw new Error('The recalculation has an unexpected opening seed.')
      const guard = insertGuards.get(JSON.stringify(write.params.slice(0, 3)))
      if (!guard) throw new Error('A new opening seed was not guarded.')
      return { guard, write, inserted: true }
    })
    if (inserted.length !== insertGuards.size) throw new Error('A new opening seed was not guarded.')
    const seedColumns = ['season_id', 'player_id', 'mode', 'rating', 'hidden_mu', 'hidden_sigma', 'seed_version']
    // Mode seeds moving back to rp-v3 keep their hybrid state and take a rebuilt source rating.
    const modeSeed = (entry: { write: ReplaySqlQuery; inserted?: boolean }) =>
      !entry.inserted && entry.write.params.length === 10
    const seedRow = (entry: { write: ReplaySqlQuery; inserted?: boolean }) => {
      const p = entry.write.params
      if (entry.inserted) return [p[0], p[1], p[2], p[3], p[4], p[5], p[14], p[18]]
      if (modeSeed(entry)) return [...p.slice(7, 10), p[0], p[1], p[2], p[6], p[3], p[4], p[5]]
      if (p.length !== 8) throw new Error('The recalculation has an unexpected opening seed.')
      return [...p.slice(5, 8), ...p.slice(0, 5)]
    }
    let part = 0
    for (const chunk of groups([...written, ...inserted], () => 1, target.seeds)) {
      for (const { items: list, built: step } of fitted(chunk, entries =>
        compactStep(
          entries.map(entry => entry.guard),
          entries.map(entry => entry.write),
          limits,
          { statements: 0, bodyBytes: 0 },
        ),
      )) {
        stepsOut.push({
          id: `seeds-${String(part++).padStart(3, '0')}`,
          kind: 'seeds',
          startGuards: [],
          guards: step.guards,
          writes: step.writes,
          checks: [
            ...rowsCheck(
              'public_rating_seeds',
              [...seedColumns, 'engine_state'],
              list.filter(entry => !modeSeed(entry)).map(seedRow),
            ),
            ...rowsCheck(
              'public_rating_seeds',
              [...seedColumns, 'source_mu', 'source_sigma', 'source_hidden_score'],
              list.filter(modeSeed).map(seedRow),
            ),
          ],
        })
      }
    }
  }

  // ---- events
  {
    const deletes = of('eventDelete')
    const checkpointDeletes = of('checkpointDelete')
    const checkpoints = of('checkpoint')
    const eventGuards = items.filter(item => item.kind === 'eventGuard').map(item => item.query)
    const countGuard = of('eventCountGuard')
    if (countGuard.length !== 1) throw new Error('The recalculation has an unexpected event count guard.')
    if (number(countGuard[0]!.params[1], 'event count') !== eventGuards.length)
      throw new Error('The event guards do not cover every saved event of the season.')
    // A write belongs to the match it is for.
    const writesByMatch = mapOf<string, ReplaySqlQuery>()
    const guardsByMatch = mapOf<string, ReplaySqlQuery>()
    const deleteByMatch = mapOf<string, [string, string, string]>()
    const checkpointByMatch = mapOf<string, unknown>()
    const checkpointDeleteByMatch = mapOf<string, [string, string, string]>()
    for (const query of eventGuards) push(guardsByMatch, text(query.params[0], 'event'), query)
    for (const query of deletes) {
      for (const key of listParam(query.params[0])) {
        const [match, player, mode] = key as [unknown, unknown, unknown]
        push(deleteByMatch, text(match, 'event key'), [
          text(match, 'event key'),
          text(player, 'event key'),
          text(mode, 'event key'),
        ])
      }
    }
    for (const query of checkpointDeletes) {
      if (query.params.length !== 2 || query.params[0] !== checkpointDeletes[0]!.params[0])
        throw new Error('The recalculation has an unexpected checkpoint removal.')
      for (const key of listParam(query.params[1])) {
        const [match, player, mode] = key as [unknown, unknown, unknown]
        push(checkpointDeleteByMatch, text(match, 'checkpoint key'), [
          text(match, 'checkpoint key'),
          text(player, 'checkpoint key'),
          text(mode, 'checkpoint key'),
        ])
      }
    }
    for (const query of checkpoints) {
      if (query.params.length !== 5) throw new Error('The recalculation has an unexpected checkpoint.')
      for (const entry of listParam(query.params[3]))
        push(checkpointByMatch, text((entry as { matchId?: unknown }).matchId, 'checkpoint'), entry)
    }
    // Events are written as an event followed, for a mode, by its participant snapshot.
    const eventItems = items.filter(item => item.kind === 'eventInsert' || item.kind === 'snapshot')
    for (let index = 0; index < eventItems.length;) {
      const event = eventItems[index++]!
      if (event.kind !== 'eventInsert') throw new Error('The recalculation has an unexpected participant snapshot.')
      const match = text(event.query.params[0], 'event')
      push(writesByMatch, match, event.query)
      if (event.query.params[2] !== 'global') {
        const snapshot = eventItems[index++]
        if (snapshot?.kind !== 'snapshot') throw new Error('The recalculation has an unexpected participant snapshot.')
        push(writesByMatch, match, snapshot.query)
      }
    }
    const writeMatches = unique([
      ...writesByMatch.keys(),
      ...deleteByMatch.keys(),
      ...checkpointDeleteByMatch.keys(),
      ...checkpointByMatch.keys(),
    ])
    // A match whose events are all new has no old events; its count guard still has to read zero.
    for (const match of writeMatches) if (!guardsByMatch.has(match)) guardsByMatch.set(match, [])
    const writeSet = new Set(writeMatches)
    const quiet = [...guardsByMatch.keys()].filter(match => !writeSet.has(match))
    const countRaw = (matches: readonly string[]): ReplaySqlQuery => ({
      sql: countGuard[0]!.sql,
      params: [
        JSON.stringify(matches),
        matches.reduce((sum, match) => sum + (guardsByMatch.get(match)?.length ?? 0), 0),
      ],
    })
    if (quiet.length) preflight.push(countRaw(quiet), ...quiet.flatMap(match => guardsByMatch.get(match)!))

    const checkpointShape = checkpoints[0]
    const deleteShape = deletes[0]
    const checkpointDeleteShape = checkpointDeletes[0]
    const weigh = (match: string) =>
      (guardsByMatch.get(match)?.length ?? 0) +
      (writesByMatch.get(match)?.length ?? 0) +
      (deleteByMatch.get(match)?.length ?? 0) +
      (checkpointDeleteByMatch.get(match)?.length ?? 0)
    const build = (matches: readonly string[]): Built => {
      const guards = [countRaw(matches), ...matches.flatMap(match => guardsByMatch.get(match)!)]
      const writes: ReplaySqlQuery[] = []
      const keys = matches.flatMap(match => deleteByMatch.get(match) ?? [])
      for (let offset = 0; offset < keys.length; offset += 100)
        writes.push({ sql: deleteShape!.sql, params: [JSON.stringify(keys.slice(offset, offset + 100))] })
      const staleCheckpoints = matches.flatMap(match => checkpointDeleteByMatch.get(match) ?? [])
      for (let offset = 0; offset < staleCheckpoints.length; offset += 100)
        writes.push({
          sql: checkpointDeleteShape!.sql,
          params: [checkpointDeleteShape!.params[0], JSON.stringify(staleCheckpoints.slice(offset, offset + 100))],
        })
      const entries = matches.flatMap(match => checkpointByMatch.get(match) ?? [])
      for (let offset = 0; offset < entries.length; offset += 50) {
        writes.push({
          sql: checkpointShape!.sql,
          params: [
            checkpointShape!.params[0],
            checkpointShape!.params[1],
            checkpointShape!.params[2],
            JSON.stringify(entries.slice(offset, offset + 50)),
            checkpointShape!.params[4],
          ],
        })
      }
      for (const match of matches) writes.push(...(writesByMatch.get(match) ?? []))
      return compactStep(guards, writes, limits, { statements: 0, bodyBytes: 0 })
    }
    let part = 0
    for (const chunk of groups(writeMatches, weigh, target.events)) {
      for (const { items: matches, built } of fitted(chunk, build)) {
        const written = matches.flatMap(match => writesByMatch.get(match) ?? [])
        const rows = eventRows(written)
        const removed = matches
          .flatMap(match => deleteByMatch.get(match) ?? [])
          .filter(key => !rows.events.some(event => event[0] === key[0] && event[1] === key[1] && event[2] === key[2]))
        const checkpointRows = matches.flatMap(match => checkpointByMatch.get(match) ?? [])
        const checkpointCheck = (entries: unknown[]): CloudflareD1Statement => ({
          sql: "SELECT count(*) AS mismatches FROM json_each(?) e WHERE NOT EXISTS(SELECT 1 FROM season_rating_checkpoints c WHERE c.season_id=? AND c.sequence=(SELECT sequence FROM season_match_reports WHERE match_id=json_extract(e.value,'$.matchId') AND season_id=?) AND c.match_id=json_extract(e.value,'$.matchId') AND c.player_id=json_extract(e.value,'$.summary.playerId') AND c.mode=json_extract(e.value,'$.summary.mode') AND c.summary IS json_extract(e.value,'$.summary') AND c.version IS ? AND c.from_history IS ?)",
          params: [
            JSON.stringify(entries),
            dbParam(checkpoints[0]?.params[0]) as string,
            dbParam(checkpoints[0]?.params[0]) as string,
            dbParam(checkpoints[0]?.params[4]),
            dbParam(checkpoints[0]?.params[2]),
          ],
        })
        const checkpointChecks: CloudflareD1Statement[] = []
        for (let offset = 0; offset < checkpointRows.length; offset += 300)
          checkpointChecks.push(checkpointCheck(checkpointRows.slice(offset, offset + 300)))
        stepsOut.push({
          id: `events-${String(part++).padStart(4, '0')}`,
          kind: 'events',
          startGuards: [],
          guards: built.guards,
          writes: built.writes,
          checks: [
            ...rowsCheck('player_rating_events', EVENT_COLUMNS, rows.events),
            ...rowsCheck('match_participants', SNAPSHOT_COLUMNS, rows.snapshots),
            ...absentEventsCheck(removed),
            ...absentCheckpointsCheck(
              checkpointDeleteShape?.params[0],
              matches.flatMap(match => checkpointDeleteByMatch.get(match) ?? []),
            ),
            ...checkpointChecks,
          ],
        })
      }
    }
  }

  // ---- ratings
  {
    const chainKey = (player: unknown, mode: unknown) => JSON.stringify([player, mode])
    const stateGuards = new Map(of('stateGuard').map(query => [chainKey(query.params[1], query.params[2]), query]))
    const liveGuards = new Map(of('liveGuard').map(query => [chainKey(query.params[0], query.params[1]), query]))
    const states = new Map(of('stateWrite').map(query => [chainKey(query.params[1], query.params[2]), query]))
    const lives = new Map(of('liveWrite').map(query => [chainKey(query.params[0], query.params[1]), query]))
    const proofs = new Map(of('proofWrite').map(query => [chainKey(query.params[1], query.params[2]), query]))
    if (stateGuards.size !== of('stateGuard').length || states.size !== of('stateWrite').length)
      throw new Error('A rating chain appears twice in the recalculation.')
    for (const key of states.keys()) if (!stateGuards.has(key)) throw new Error('A rating chain was not guarded.')
    for (const key of lives.keys()) if (!liveGuards.has(key)) throw new Error('A rating chain was not guarded.')
    const written = unique([...states.keys(), ...lives.keys(), ...proofs.keys()])
    const writtenSet = new Set(written)
    const quiet = unique([...stateGuards.keys(), ...liveGuards.keys()]).filter(key => !writtenSet.has(key))
    preflight.push(
      ...quiet.flatMap(key => (stateGuards.has(key) ? [stateGuards.get(key)!] : [])),
      ...quiet.flatMap(key => (liveGuards.has(key) ? [liveGuards.get(key)!] : [])),
    )
    const build = (keys: readonly string[]): Built => {
      // Guards of one shape sit together so that they pack into a few statements.
      const guards = [
        ...keys.flatMap(key => (stateGuards.has(key) ? [stateGuards.get(key)!] : [])),
        ...keys.flatMap(key => (liveGuards.has(key) ? [liveGuards.get(key)!] : [])),
      ]
      const writes = [
        ...keys.flatMap(key => (proofs.has(key) ? [proofs.get(key)!] : [])),
        ...keys.flatMap(key => (states.has(key) ? [states.get(key)!] : [])),
        ...keys.flatMap(key => (lives.has(key) ? [lives.get(key)!] : [])),
      ]
      return compactStep(guards, writes, limits, { statements: 0, bodyBytes: 0 })
    }
    let part = 0
    for (const chunk of groups(written, () => 1, target.chains)) {
      for (const { items: keys, built } of fitted(chunk, build)) {
        stepsOut.push({
          id: `ratings-${String(part++).padStart(4, '0')}`,
          kind: 'ratings',
          startGuards: [],
          guards: built.guards,
          writes: built.writes,
          checks: [
            ...rowsCheck(
              'season_rating_states',
              SEASON_STATE_COLUMNS,
              keys.filter(k => states.has(k)).map(k => stateRow(states.get(k)!.params)),
            ),
            ...rowsCheck(
              'player_ratings',
              LIVE_RATING_COLUMNS,
              keys.filter(k => lives.has(k)).map(k => lives.get(k)!.params.slice(0, 16)),
            ),
            ...rowsCheck(
              'season_rank_proofs',
              PROOF_COLUMNS,
              keys.filter(k => proofs.has(k)).map(k => proofs.get(k)!.params.slice(0, 6)),
            ),
          ],
        })
      }
    }
  }

  let peaks = expectedPeaks(options.saved, new Map(), new Map())
  const writtenDivisions = new Set<string>()
  // ---- divisions
  {
    startOnly.push(...of('divisionRatingGuard').flatMap(splitDivisionRatingGuard))
    const policyGuards = of('divisionPolicyGuard')
    const playerGuards = new Map(
      of('divisionPlayerGuard').map(query => [text(query.params[3], 'division player'), query]),
    )
    const blocks: Array<{ player: string; writes: ReplaySqlQuery[] }> = []
    const divisionItems = items.filter(item => ['divisionState', 'divisionPeak', 'rankPeak'].includes(item.kind))
    for (let index = 0; index < divisionItems.length;) {
      const state = divisionItems[index++]!
      if (state.kind !== 'divisionState') throw new Error('The recalculation has an unexpected division write.')
      const block = [state.query]
      if (divisionItems[index]?.kind === 'divisionPeak') {
        block.push(divisionItems[index++]!.query)
        if (divisionItems[index]?.kind !== 'rankPeak')
          throw new Error('The recalculation has an unexpected division peak.')
        block.push(divisionItems[index++]!.query)
      }
      blocks.push({ player: text(state.query.params[1], 'division player'), writes: block })
    }
    const writtenPlayers = new Set(blocks.map(block => block.player))
    const rebuiltMinimum = new Map<string, number>()
    const rebuiltTier = new Map<string, number>()
    for (const query of of('divisionPeak')) {
      const player = text(query.params[1], 'peak')
      rebuiltMinimum.set(player, Math.max(rebuiltMinimum.get(player) ?? -Infinity, number(query.params[2], 'peak')))
    }
    for (const query of of('rankPeak')) {
      const player = text(query.params[1], 'peak')
      rebuiltTier.set(player, Math.min(rebuiltTier.get(player) ?? Infinity, number(query.params[8], 'peak')))
    }
    peaks = expectedPeaks(options.saved, rebuiltMinimum, rebuiltTier)
    const savedDivision = new Map(options.saved.divisions.map(row => [JSON.stringify([row[0], row[1]]), row]))
    // A role change that was waiting to be delivered stays pending, and so does every role the recalculation changes.
    const pendingAfter = (query: ReplaySqlQuery) => {
      if (query.params.length < 10) throw new Error('The recalculation has an unexpected division write.')
      const saved = savedDivision.get(JSON.stringify([query.params[0], query.params[1]]))
      return saved?.[7] === 1 || Number(query.params[7]) === 1 ? 1 : 0
    }
    for (const query of of('divisionState')) writtenDivisions.add(JSON.stringify([query.params[0], query.params[1]]))
    for (const block of blocks)
      if (!playerGuards.has(block.player)) throw new Error('A division change was not guarded.')
    // Players whose division is not rewritten keep their revision-aware guard, checked once before the start.
    startOnly.push(...[...playerGuards].filter(([player]) => !writtenPlayers.has(player)).map(([, query]) => query))
    // Rewritten players: at the start the full original guard; later only the saved result, because the rating
    // events written by earlier steps raise the source revision.
    const resultGuard = (query: ReplaySqlQuery): ReplaySqlQuery => ({
      sql: guardSql(DIVISION_RESULT_GUARD_CONDITION),
      params: [query.params[2], query.params[3], query.params[4]],
    })
    if (!blocks.length) startOnly.push(...policyGuards, ...playerGuards.values())
    const build = (list: readonly (typeof blocks)[number][]): Built =>
      compactStep(
        [...policyGuards, ...list.map(block => resultGuard(playerGuards.get(block.player)!))],
        list.flatMap(block => block.writes),
        limits,
        { statements: 0, bodyBytes: 0 },
      )
    let part = 0
    for (const chunk of groups(blocks, () => 1, target.players)) {
      for (const { items: list, built } of fitted(chunk, build)) {
        const written = list.flatMap(block => block.writes)
        const states = written.filter(query => classify(query) === 'divisionState')
        const ranks = written.filter(query => classify(query) === 'rankPeak')
        const startBuilt = compactStep(
          list.map(block => playerGuards.get(block.player)!),
          [],
          limits,
          { statements: 0, bodyBytes: 0 },
        )
        stepsOut.push({
          id: `divisions-${String(part++).padStart(4, '0')}`,
          kind: 'divisions',
          startGuards: startBuilt.guards,
          guards: built.guards,
          writes: built.writes,
          checks: [
            ...rowsCheck(
              'division_rank_states',
              [
                'guild_id',
                'player_id',
                'result_json',
                'next_check_at',
                'desired_role_id',
                'projection_pending',
                'retry_at',
                'applied_role_id',
                'pending',
              ],
              states.map(query => [
                query.params[0],
                query.params[1],
                query.params[3],
                query.params[4],
                query.params[5],
                query.params[8],
                query.params[9],
                query.params[6],
                pendingAfter(query),
              ]),
              'actual.source_revision IS coalesce((SELECT revision FROM division_rank_sources WHERE player_id=actual.player_id),0) AND actual.last_error IS NULL',
            ),
            ...rowsCheck(
              'season_peak_division_ranks',
              ['season_id', 'player_id', 'minimum'],
              unique(
                written.filter(query => classify(query) === 'divisionPeak').map(query => text(query.params[1], 'peak')),
              ).map(player => [options.saved.seasonId, player, peaks.minimum.get(player)!]),
            ),
            ...rowsCheck(
              'season_peak_ranks',
              ['season_id', 'player_id', 'tier'],
              unique(ranks.map(query => text(query.params[1], 'peak'))).map(player => [
                options.saved.seasonId,
                player,
                `tier${peaks.tier.get(player)!}`,
              ]),
            ),
          ],
        })
      }
    }
    const bump = of('policyBump')
    if (bump.length > 1) throw new Error('The recalculation has more than one division policy update.')
    if (bump.length === 1) {
      const guild = text(bump[0]!.params[0], 'division policy')
      const before = options.projectionRevisions[guild]
      if (!Number.isSafeInteger(before))
        throw new Error('Read the division projection revision before making the plan.')
      stepsOut.push({
        id: 'projection',
        kind: 'projection',
        startGuards: [],
        guards: [
          {
            sql: "SELECT CASE WHEN EXISTS(SELECT 1 FROM division_rank_policies WHERE guild_id=? AND projection_revision=?) THEN 1 ELSE json_extract('Stale season rating source','$') END AS valid",
            params: [guild, before!],
          },
        ],
        writes: [
          {
            sql: 'UPDATE division_rank_policies SET projection_revision=? WHERE guild_id=? AND projection_revision=?',
            params: [before! + 1, guild, before!],
          },
        ],
        checks: [
          {
            sql: 'SELECT CASE WHEN EXISTS(SELECT 1 FROM division_rank_policies WHERE guild_id=? AND projection_revision=?) THEN 0 ELSE 1 END AS mismatches',
            params: [guild, before! + 1],
          },
        ],
      })
    }
  }

  // ---- what the recalculation leaves alone or only adds to, checked before the first write and after the last
  const totals = (() => {
    const saved = options.saved
    const season = saved.seasonId
    const idle = saved.divisions.filter(row => !writtenDivisions.has(JSON.stringify([row[0], row[1]])))
    const changedBefore = saved.divisions
      .filter(row => writtenDivisions.has(JSON.stringify([row[0], row[1]])))
      .map(row => [row[0], row[1], row[6], row[7]])
    const events = { ...saved.eventCounts }
    const deleted = new Set<string>()
    for (const query of of('eventDelete'))
      for (const key of listParam(query.params[0])) {
        const [match, player, mode] = key as [unknown, unknown, unknown]
        const id = JSON.stringify([match, player, mode])
        if (deleted.has(id)) continue
        deleted.add(id)
        events[text(mode, 'event key')] = (events[text(mode, 'event key')] ?? 0) - 1
      }
    for (const query of of('eventInsert'))
      events[text(query.params[2], 'event')] = (events[text(query.params[2], 'event')] ?? 0) + 1
    // Deleting or adding an overall event asks the bot to check that player's division again (migration 0037).
    const recheck = new Set<unknown>()
    for (const query of of('eventDelete'))
      for (const key of listParam(query.params[0]))
        if ((key as unknown[])[2] === 'global') recheck.add((key as unknown[])[1])
    for (const query of of('eventInsert')) if (query.params[2] === 'global') recheck.add(query.params[1])
    const nextCheck = DIVISION_STATE_COLUMNS.indexOf('next_check_at')
    const idleAfter = idle.map(row =>
      recheck.has(row[1]) ? row.map((value, index) => (index === nextCheck ? 0 : value)) : row,
    )
    const savedProofs = new Set(saved.proofs.map(key => JSON.stringify(key)))
    const proofsAfter =
      saved.proofs.length +
      unique(of('proofWrite').map(query => JSON.stringify([query.params[1], query.params[2]]))).filter(
        key => !savedProofs.has(key),
      ).length
    const eventChecks = (counts: Record<string, number>) => {
      const modes = Object.entries(counts).filter(([, count]) => count !== 0)
      return [
        {
          sql: "SELECT count(*) AS mismatches FROM json_each(?) e WHERE (SELECT count(*) FROM player_rating_events WHERE season_id=? AND mode=json_extract(e.value,'$[0]')) IS NOT json_extract(e.value,'$[1]')",
          params: [JSON.stringify(modes), season],
        },
        countIs(
          'SELECT count(*) FROM player_rating_events WHERE season_id=?',
          [season],
          modes.reduce((sum, [, count]) => sum + count, 0),
        ),
      ]
    }
    const peakRows = (minimum: Map<string, number>, tier: Map<string, number>) => [
      ...rowsCheck(
        'season_peak_division_ranks',
        ['season_id', 'player_id', 'minimum'],
        [...minimum].map(([player, value]) => [season, player, value]),
      ),
      countIs('SELECT count(*) FROM season_peak_division_ranks WHERE season_id=?', [season], minimum.size),
      ...rowsCheck(
        'season_peak_ranks',
        ['season_id', 'player_id', 'tier'],
        [...tier].map(([player, value]) => [season, player, `tier${value}`]),
      ),
      countIs('SELECT count(*) FROM season_peak_ranks WHERE season_id=?', [season], tier.size),
    ]
    const together: CloudflareD1Statement[] = [
      {
        sql: 'SELECT count(*) AS mismatches FROM season_rating_states s WHERE s.season_id=? AND NOT EXISTS(SELECT 1 FROM public_rating_seeds p WHERE p.season_id=s.season_id AND p.player_id=s.player_id AND p.mode=s.mode)',
        params: [season],
      },
      {
        sql: 'SELECT count(*) AS mismatches FROM season_rating_states s LEFT JOIN player_ratings l ON l.player_id=s.player_id AND l.mode=s.mode WHERE s.season_id=? AND (l.player_id IS NULL OR l.mu IS NOT s.mu OR l.sigma IS NOT s.sigma OR l.public_rating IS NOT s.public_rating OR l.last_played_at IS NOT s.last_played_at)',
        params: [season],
      },
    ]
    const before = [
      ...rowsCheck('division_rank_states', DIVISION_STATE_COLUMNS, idle),
      ...together,
      ...rowsCheck('division_rank_states', ['guild_id', 'player_id', 'applied_role_id', 'pending'], changedBefore),
      ...peakRows(
        new Map(saved.divisionPeaks),
        new Map(saved.rankPeaks.map(([player, tier]) => [player, tierNumber(tier)])),
      ),
      ...eventChecks(saved.eventCounts),
      countIs('SELECT count(*) FROM season_rank_proofs WHERE season_id=?', [season], saved.proofs.length),
    ]
    const after = [
      ...rowsCheck('division_rank_states', DIVISION_STATE_COLUMNS, idleAfter),
      ...together,
      ...peakRows(peaks.minimum, peaks.tier),
      ...eventChecks(events),
      countIs('SELECT count(*) FROM season_rank_proofs WHERE season_id=?', [season], proofsAfter),
    ]
    return { before: before.map(asStartGuard), after }
  })()

  // ---- the start step: guards that only hold on unmodified data, and preflight
  const preflightSteps: CloudflareD1Statement[][] = []
  for (const chunk of groups(preflight, () => 1, 3000)) {
    for (const { built } of fitted(chunk, list => compactStep(list, [], limits, { statements: 0, bodyBytes: 0 })))
      preflightSteps.push(built.guards)
  }
  const startSteps: RecalculationStep[] = []
  let startPart = 0
  for (const chunk of groups(startOnly, () => 1, 3000)) {
    for (const { built } of fitted(chunk, list => compactStep(list, [], limits, { statements: 0, bodyBytes: 0 })))
      startSteps.push({
        id: `start-${String(startPart++).padStart(3, '0')}`,
        kind: 'start',
        startGuards: built.guards,
        guards: [],
        writes: [],
        checks: [],
      })
  }
  startSteps.push({
    id: 'start-totals',
    kind: 'start',
    startGuards: totals.before,
    guards: [],
    writes: [],
    checks: totals.after,
  })
  const order: Record<RecalculationStepKind, number> = {
    start: 0,
    open: 1,
    seeds: 2,
    events: 3,
    ratings: 4,
    divisions: 5,
    projection: 6,
  }
  const steps = [...startSteps, ...stepsOut].sort((a, b) => order[a.kind] - order[b.kind])
  return { preflight: preflightSteps, steps, stats }
}
