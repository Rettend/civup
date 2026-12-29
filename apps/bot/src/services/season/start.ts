import type { SeasonRow } from './lifecycle.ts'
import type { SeasonOpeningPlayer } from './opening.ts'
import type { Database } from '@civup/db'
import type { PlacementState, PublicRatingCalibration, PublicTier } from '@civup/rating'
import { desc, eq, sql } from 'drizzle-orm'
import {
  divisionRankPolicies,
  playerRatings,
  publicRatingCalibrations,
  ratingMaintenance,
  seasonRatingConfigurations,
  seasonRatingStates,
  seasons,
} from '@civup/db'
import {
  placementPrior,
  placementRP,
  calibratePublicRatings,
  getLeaderboardMinGames,
  PUBLIC_RANK_REQUIREMENTS,
  PUBLIC_RATING_FORMULA_VERSION,
  publicRatingRank,
  RANKED_ROLE_MIN_EFFECTIVE_GAMES,
} from '@civup/rating'
import { resetLeaderboards } from '../leaderboard/message.ts'
import { loadOpeningRounds, replayOpeningRounds, sharedOpeningFields } from './combined-opening.ts'
import { readPlacementState } from './combined-state.ts'
import {
  CUTOVER_EVIDENCE,
  CUTOVER_SCOPES,
  maintenanceGuard,
  maintenanceInsert,
  maintenanceQuote,
  pausedMaintenanceGuard,
} from './cutover.ts'
import { formatSeasonName } from './index.ts'
import { runRawSeasonBatch } from './lifecycle.ts'
import { changeRatingMaintenanceState } from './maintenance.ts'
import { prepareSeasonOpening } from './opening.ts'
import {
  PLACEMENT_POLICY,
  placementRankScopePolicy,
  COMBINED_RATING_POLICY,
  combinedRankScopePolicy,
} from './rating-rules.ts'

export const SEASON_START_ALARM_ID = 'season-start'
export const SCHEDULED_START_KEY = 'season-lifecycle:scheduled-start'
export const OPENING_RECORD_KEY = 'season-lifecycle:opening'
export const DEFAULT_NEW_SEASON_RESET_FACTOR = 0.5

/** The admin asked for something that cannot be done right now. The message is written for the admin. */
export class SeasonStartRefused extends Error {}

export interface StartSeasonRequest {
  seasonNumber?: number | null
  /** When the season begins. Defaults to now. */
  startsAt?: number | null
  resetFactor?: number | null
  now?: number
}

export interface ScheduledSeasonStart {
  seasonNumber: number
  startsAt: number
  resetFactor: number
  createdBy: string | null
}

interface OpeningRecord {
  seasonId: string
  seasonNumber: number
  startsAt: number
  resetFactor: number
  /** The maintenance generation while the opening is paused. */
  pausedGeneration: number
}

const discordTime = (at: number) => `<t:${Math.floor(at / 1000)}:f>`

export const seasonIdForNumber = (seasonNumber: number) => `s${seasonNumber}`

/** Checks that a new season can open now (or at `startsAt`) and returns its number and the season it follows. */
export async function checkSeasonStart(
  db: Database,
  request: StartSeasonRequest & { scheduling?: boolean; ignoreMaintenance?: boolean },
): Promise<{ seasonNumber: number; startsAt: number; resetFactor: number; previous: SeasonRow | null }> {
  const now = request.now ?? Date.now()
  const startsAt = request.startsAt ?? now
  if (!Number.isSafeInteger(startsAt) || startsAt < 0) throw new SeasonStartRefused('Choose a valid start time.')
  if (request.scheduling && startsAt <= now) throw new SeasonStartRefused('Choose a start time in the future.')
  const resetFactor = request.resetFactor ?? DEFAULT_NEW_SEASON_RESET_FACTOR
  if (!Number.isFinite(resetFactor) || resetFactor < 0 || resetFactor > 1)
    throw new SeasonStartRefused('The reset factor must be between 0 and 1.')
  const [active] = await db.select().from(seasons).where(eq(seasons.active, true)).limit(1)
  if (active) throw new SeasonStartRefused('A season is already running. End it first.')
  const [previous] = await db.select().from(seasons).orderBy(desc(seasons.seasonNumber)).limit(1)
  const nextNumber = (previous?.seasonNumber ?? 0) + 1
  const seasonNumber = request.seasonNumber ?? nextNumber
  if (!Number.isSafeInteger(seasonNumber) || seasonNumber < 1)
    throw new SeasonStartRefused('The season number must be a positive whole number.')
  if (seasonNumber < nextNumber)
    throw new SeasonStartRefused(
      `${formatSeasonName(seasonNumber)} cannot be started because ${formatSeasonName(nextNumber - 1)} already exists. Use ${formatSeasonName(nextNumber)} or higher.`,
    )
  if (previous?.ratingSystem === 'rp') {
    const deadline = previous.reportingDeadline
    if (deadline == null)
      throw new SeasonStartRefused(`${previous.name} has no end date. Ask a server admin to check it.`)
    if (startsAt < deadline)
      throw new SeasonStartRefused(
        `${previous.name} is still accepting results until ${discordTime(deadline)}. Start the next season after that.`,
      )
    if (previous.finalizedAt == null) {
      if (request.scheduling) {
        // Finalization runs within an hour of the deadline, well before any start time this far out.
        if (startsAt <= deadline) throw new SeasonStartRefused(`Choose a start time after ${discordTime(deadline)}.`)
      } else
        throw new SeasonStartRefused(
          `${previous.name} is still being wrapped up. Try starting the next season again in a few minutes.`,
        )
    }
  }
  const [maintenance] = await db.select().from(ratingMaintenance).limit(1)
  if (maintenance && maintenance.state !== 'open' && !request.scheduling && !request.ignoreMaintenance)
    throw new SeasonStartRefused('Season changes are already in progress. Try again in a few minutes.')
  return { seasonNumber, startsAt, resetFactor, previous: previous ?? null }
}

interface SourceRow {
  engineState?: unknown
  playerId: string
  mode: string
  mu: number
  sigma: number
  publicRating: number | null
  evidence: Record<string, number>
  lastPlayedAt: number | null
  seasonGames: number
  seasonWins: number
}

const normalizeEvidence = (raw: Record<string, number> | null | undefined) =>
  Object.fromEntries(Object.keys(CUTOVER_EVIDENCE).map(key => [key, Number(raw?.[key] ?? 0)])) as Record<string, number>

/**
 * Everything the new season starts from: the final ratings of the previous ranked season (late results included),
 * plus any live rating without a saved season state. With no previous ranked season, the live ratings are used.
 */
async function loadOpeningSource(db: Database, previous: SeasonRow | null): Promise<SourceRow[]> {
  const live = await db.select().from(playerRatings)
  const rows = new Map<string, SourceRow>()
  const fromLive = (row: (typeof live)[number]): SourceRow => ({
    playerId: row.playerId,
    mode: row.mode,
    mu: row.mu,
    sigma: row.sigma,
    publicRating: row.publicRating ?? null,
    evidence: normalizeEvidence(row as unknown as Record<string, number>),
    lastPlayedAt: row.lastPlayedAt ?? null,
    seasonGames: 0,
    seasonWins: 0,
  })
  if (previous?.ratingSystem === 'rp') {
    const states = await db.select().from(seasonRatingStates).where(eq(seasonRatingStates.seasonId, previous.id))
    for (const state of states)
      rows.set(`${state.playerId}:${state.mode}`, {
        playerId: state.playerId,
        mode: state.mode,
        engineState: state.engineState,
        mu: state.mu,
        sigma: state.sigma,
        publicRating: state.publicRating ?? null,
        evidence: normalizeEvidence(state.evidence),
        lastPlayedAt: state.lastPlayedAt ?? null,
        seasonGames: state.seasonGames,
        seasonWins: state.seasonWins,
      })
  }
  for (const row of live)
    if (!rows.has(`${row.playerId}:${row.mode}`)) rows.set(`${row.playerId}:${row.mode}`, fromLive(row))
  return [...rows.values()].sort((a, b) => a.playerId.localeCompare(b.playerId) || a.mode.localeCompare(b.mode))
}

function toOpeningPlayers(rows: SourceRow[]): SeasonOpeningPlayer[] {
  return rows.map(row => {
    if (!CUTOVER_SCOPES.includes(row.mode as (typeof CUTOVER_SCOPES)[number]))
      throw new Error(`Unknown rating scope ${row.mode}.`)
    const qualified =
      row.mode === 'global'
        ? row.evidence.effectiveGames! >= PUBLIC_RANK_REQUIREMENTS.qualification
        : row.evidence.gamesPlayed! >= getLeaderboardMinGames(row.mode as Exclude<typeof row.mode, 'global'> as never)
    const closingTier =
      row.mode === 'global' &&
      qualified &&
      row.publicRating != null &&
      row.evidence.effectiveGames! >= RANKED_ROLE_MIN_EFFECTIVE_GAMES
        ? (publicRatingRank(row.publicRating).tier as PublicTier)
        : null
    return {
      playerId: row.playerId,
      mode: row.mode,
      mu: row.mu,
      sigma: row.sigma,
      hiddenScore: row.mu - 0.75 * row.sigma,
      qualified,
      closingTier,
      evidence: row.evidence,
      seasonGames: row.seasonGames,
      seasonWins: Math.min(row.seasonWins, row.seasonGames),
      lastPlayedAt: row.lastPlayedAt,
    }
  })
}

async function digestOf(rows: SourceRow[]): Promise<string> {
  const text = JSON.stringify(rows.map(row => [row.playerId, row.mode, row.mu, row.sigma, row.publicRating]))
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

/** New calibrations from the final ratings. A scope too sparse to calibrate reuses the last season's anchors. */
async function buildCalibrations(
  db: Database,
  previous: SeasonRow | null,
  seasonNumber: number,
  players: SeasonOpeningPlayer[],
  sourceDigest: string,
): Promise<PublicRatingCalibration[]> {
  const inherited = previous
    ? await db
        .select({ scope: seasonRatingConfigurations.mode, calibration: publicRatingCalibrations.calibration })
        .from(seasonRatingConfigurations)
        .innerJoin(
          publicRatingCalibrations,
          eq(publicRatingCalibrations.version, seasonRatingConfigurations.calibrationVersion),
        )
        .where(eq(seasonRatingConfigurations.seasonId, previous.id))
    : []
  return CUTOVER_SCOPES.map(scope => {
    const version = `s${seasonNumber}-${scope}-v1`
    try {
      return calibratePublicRatings({
        version,
        scope,
        sourceDigest,
        qualifiedHiddenScores: players
          .filter(player => player.mode === scope && player.qualified)
          .map(player => player.hiddenScore),
      })
    } catch {
      const earlier = inherited.find(row => row.scope === scope)?.calibration
      if (!earlier)
        throw new SeasonStartRefused(
          'There are not enough ranked players to set up the ranks for the new season. Play more ranked games first.',
        )
      return { ...earlier, version, scope, sourceDigest }
    }
  })
}

const EVIDENCE_COLUMNS = Object.entries(CUTOVER_EVIDENCE)

/** Use each established player's closing mean once, irrespective of how many games they played. */
function placementCarry(rows: SourceRow[], reset: number, previous: SeasonRow) {
  const pools = new Map<string, { sum: number; count: number }>()
  const states = new Map<string, PlacementState>()
  const prior = placementPrior()
  for (const row of rows) {
    if (row.mode === 'red-death') continue
    if (!('engineState' in row)) {
      console.warn('Missing Placement season state; starting from the prior.', {
        seasonId: previous.id,
        playerId: row.playerId,
        mode: row.mode,
      })
      row.mu = prior.m
      row.sigma = Math.sqrt(prior.v)
      row.publicRating = placementRP(prior)
      row.evidence = normalizeEvidence(null)
      row.lastPlayedAt = null
      continue
    }
    const state = readPlacementState(row.engineState)
    states.set(`${row.playerId}:${row.mode}`, state)
    if (state.e < PUBLIC_RANK_REQUIREMENTS.qualification) continue
    const pool = pools.get(row.mode) ?? { sum: 0, count: 0 }
    pool.sum += state.m
    pool.count++
    pools.set(row.mode, pool)
  }
  return (playerId: string, mode: string) => {
    const state = states.get(`${playerId}:${mode}`)
    const pool = pools.get(mode)
    const engineState = state
      ? {
          ...state,
          m: pool ? state.m - reset * Math.max(0, state.m - pool.sum / pool.count) : state.m,
          v: state.v + reset * (prior.v - state.v),
          last: 0,
        }
      : prior
    return {
      engineState,
      rating: placementRP(engineState),
      hiddenMu: engineState.m,
      hiddenSigma: Math.sqrt(engineState.v),
      seedVersion: `${PLACEMENT_POLICY}-${previous.id}`,
      guardReason: null,
    }
  }
}
/** Builds the single atomic batch that creates the season and carries every rating into it. */
export async function prepareRpSeasonOpening(
  db: Database,
  input: {
    seasonNumber: number
    startsAt: number
    resetFactor: number
    generation: number
    previous: SeasonRow | null
  },
) {
  const { seasonNumber, startsAt, resetFactor, previous } = input
  const seasonId = seasonIdForNumber(seasonNumber)
  const source = await loadOpeningSource(db, previous)
  const policies = previous
    ? await db.select().from(seasonRatingConfigurations).where(eq(seasonRatingConfigurations.seasonId, previous.id))
    : []
  const global = policies.find(row => row.mode === 'global')?.ratingPolicy
  const carry = previous && global === PLACEMENT_POLICY ? placementCarry(source, resetFactor, previous) : null
  const sourceDigest = await digestOf(source)
  const players = toOpeningPlayers(source)
  const calibrations = await buildCalibrations(db, previous, seasonNumber, players, sourceDigest)
  const opening = prepareSeasonOpening({
    sourceSeasonId: previous?.id ?? 'initial',
    seasonId,
    cutoff: startsAt,
    resetFactor,
    sourceDigest,
    calibrations,
    players,
  })
  const shared =
    previous && global === COMBINED_RATING_POLICY
      ? replayOpeningRounds(await loadOpeningRounds(db, previous.id, startsAt), startsAt)
      : null
  const seeds = opening.seeds.map(seed => {
    if (carry && seed.mode !== 'red-death') {
      const fields = carry(seed.playerId, seed.mode)
      return { ...seed, ...fields, evidence: { ...seed.evidence, effectiveGames: fields.engineState.e } }
    }
    if (!shared || seed.mode === 'red-death') return { ...seed, engineState: null }
    const fields = sharedOpeningFields(shared, seed.playerId, seed.mode, `${COMBINED_RATING_POLICY}-${previous!.id}`)
    return { ...seed, ...fields, evidence: { ...seed.evidence, effectiveGames: fields.engineState.e } }
  })
  const qNew = maintenanceQuote(seasonId)
  const qPrev = previous ? maintenanceQuote(previous.id) : null
  const evidenceOf = (column: string) => `json_extract(s.evidence, '$.${column}')`
  const evidenceSelect = EVIDENCE_COLUMNS.map(([key]) => evidenceOf(key)).join(', ')
  const evidenceColumns = EVIDENCE_COLUMNS.map(([, column]) => column).join(', ')
  const [liveDigest] = await db.all<{ count: number; games: number; latest: number }>(
    sql`SELECT count(*) AS count, coalesce(sum(games_played), 0) AS games, coalesce(max(updated_at), 0) AS latest FROM player_ratings`,
  )
  const [stateDigest] = previous
    ? await db.all<{ count: number; revisions: number }>(
        sql`SELECT count(*) AS count, coalesce(sum(revision), 0) AS revisions FROM season_rating_states WHERE season_id = ${previous.id}`,
      )
    : [{ count: 0, revisions: 0 }]
  const statements = [
    pausedMaintenanceGuard(input.generation),
    maintenanceGuard(
      `NOT EXISTS(SELECT 1 FROM seasons WHERE active = 1 OR id = ${qNew} OR season_number >= ${seasonNumber})`,
    ),
    ...(previous
      ? [
          maintenanceGuard(
            `EXISTS(SELECT 1 FROM seasons WHERE id = ${qPrev} AND active = 0 AND reporting_deadline <= ${startsAt}
              AND (rating_system != 'rp' OR finalized_at IS NOT NULL))`,
          ),
        ]
      : []),
    maintenanceGuard(
      `(SELECT count(*) FROM player_ratings) = ${liveDigest!.count} AND (SELECT coalesce(sum(games_played), 0) FROM player_ratings) = ${liveDigest!.games}
        AND (SELECT coalesce(max(updated_at), 0) FROM player_ratings) = ${liveDigest!.latest}
        AND (SELECT count(*) FROM season_rating_states WHERE season_id = ${qPrev ?? "''"}) = ${stateDigest!.count}
        AND (SELECT coalesce(sum(revision), 0) FROM season_rating_states WHERE season_id = ${qPrev ?? "''"}) = ${stateDigest!.revisions}`,
    ),
    ...maintenanceInsert('seasons', [
      {
        id: seasonId,
        season_number: seasonNumber,
        name: formatSeasonName(seasonNumber),
        starts_at: startsAt,
        ends_at: null,
        soft_reset: 1,
        active: 1,
        reporting_deadline: null,
        finalized_at: null,
        rating_system: 'rp',
        reset_factor: resetFactor,
        preserve_evidence: 1,
        public_reads_enabled: 0,
        isolated_ratings_enabled: 1,
      },
    ]),
    ...maintenanceInsert(
      'public_rating_calibrations',
      calibrations.map(row => ({
        version: row.version,
        scope: row.scope,
        source_digest: row.sourceDigest,
        calibration: JSON.stringify(row),
        created_at: startsAt,
      })),
    ),
    ...maintenanceInsert(
      'season_rating_configurations',
      calibrations.map(row => ({
        season_id: seasonId,
        mode: row.scope,
        formula_version: PUBLIC_RATING_FORMULA_VERSION,
        calibration_version: row.version,
        rating_policy: carry
          ? placementRankScopePolicy(row.scope)
          : shared
            ? combinedRankScopePolicy(row.scope)
            : 'rp-v3',
        public_rating_offset: 0,
      })),
    ),
    ...maintenanceInsert(
      'season_rating_states',
      seeds.map(row => ({
        season_id: row.seasonId,
        player_id: row.playerId,
        mode: row.mode,
        mu: row.hiddenMu,
        sigma: row.hiddenSigma,
        public_rating: row.rating,
        engine_state: row.engineState ? JSON.stringify(row.engineState) : null,
        managed_tier: null,
        season_games: 0,
        season_wins: 0,
        evidence: JSON.stringify(row.evidence),
        last_played_at: row.lastPlayedAt,
        revision: 0,
        updated_at: startsAt,
      })),
    ),
    ...maintenanceInsert(
      'public_rating_seeds',
      seeds.map(row => ({
        season_id: row.seasonId,
        player_id: row.playerId,
        mode: row.mode,
        rating: row.rating,
        hidden_mu: row.hiddenMu,
        hidden_sigma: row.hiddenSigma,
        source_mu: row.sourceMu,
        source_sigma: row.sourceSigma,
        source_hidden_score: row.sourceHiddenScore,
        effective_at: row.effectiveAt,
        last_played_at: row.lastPlayedAt,
        source_season_id: previous?.id ?? null,
        formula_version: row.formulaVersion,
        calibration_version: row.calibrationVersion,
        seed_version: row.seedVersion,
        engine_state: row.engineState ? JSON.stringify(row.engineState) : null,
        closing_tier: row.closingTier,
        guard_reason: row.guardReason,
        evidence: JSON.stringify(row.evidence),
      })),
    ),
    // Players whose only results were reported late have no live rating yet.
    `INSERT INTO player_ratings(player_id, mode, mu, sigma, ${evidenceColumns}, last_played_at, updated_at, public_rating, public_badge, public_decay)
      SELECT s.player_id, s.mode, s.hidden_mu, s.hidden_sigma, ${evidenceSelect}, s.last_played_at, ${startsAt}, s.rating, NULL, NULL
      FROM public_rating_seeds s WHERE s.season_id = ${qNew}
        AND NOT EXISTS(SELECT 1 FROM player_ratings p WHERE p.player_id = s.player_id AND p.mode = s.mode)`,
    `UPDATE player_ratings SET
      mu = (SELECT s.hidden_mu FROM public_rating_seeds s WHERE s.season_id = ${qNew} AND s.player_id = player_ratings.player_id AND s.mode = player_ratings.mode),
      sigma = (SELECT s.hidden_sigma FROM public_rating_seeds s WHERE s.season_id = ${qNew} AND s.player_id = player_ratings.player_id AND s.mode = player_ratings.mode),
      public_rating = (SELECT s.rating FROM public_rating_seeds s WHERE s.season_id = ${qNew} AND s.player_id = player_ratings.player_id AND s.mode = player_ratings.mode),
      public_badge = NULL, public_decay = NULL,
      ${EVIDENCE_COLUMNS.map(([key, column]) => `${column} = (SELECT json_extract(s.evidence, '$.${key}') FROM public_rating_seeds s WHERE s.season_id = ${qNew} AND s.player_id = player_ratings.player_id AND s.mode = player_ratings.mode)`).join(',\n      ')},
      last_played_at = (SELECT s.last_played_at FROM public_rating_seeds s WHERE s.season_id = ${qNew} AND s.player_id = player_ratings.player_id AND s.mode = player_ratings.mode),
      updated_at = ${startsAt}
      WHERE EXISTS(SELECT 1 FROM public_rating_seeds s WHERE s.season_id = ${qNew} AND s.player_id = player_ratings.player_id AND s.mode = player_ratings.mode)`,
    ...(carry
      ? [
          `INSERT INTO season_opening_divisions(season_id,guild_id,player_id,result_json,desired_role_id)
      SELECT ${qNew},d.guild_id,d.player_id,d.result_json,d.desired_role_id
      FROM division_rank_states d JOIN division_rank_policies p ON p.guild_id=d.guild_id
      WHERE p.season_id=${qPrev} AND p.phase='active' AND d.result_json IS NOT NULL AND d.desired_role_id IS NOT NULL`,
        ]
      : []),
    ...(previous ? divisionRebindStatements(previous.id, seasonId, startsAt, !!shared || !!carry) : []),
  ]
  return { seasonId, statements, seeds: opening.seeds.length, players: new Set(source.map(row => row.playerId)).size }
}

/** Points each active division policy at the new season so every player is measured again from their new rating. */
export function divisionRebindStatements(
  previousSeasonId: string,
  seasonId: string,
  at: number,
  keepResults = false,
): string[] {
  const prev = maintenanceQuote(previousSeasonId)
  const next = maintenanceQuote(seasonId)
  return [
    `INSERT OR IGNORE INTO division_rank_states(guild_id, player_id, source_revision, result_json, next_check_at, desired_role_id, applied_role_id, pending, pending_since, projection_pending, retry_at, last_error)
      SELECT pol.guild_id, s.player_id, -1, NULL, 0, NULL, NULL, 0, NULL, 1, 0, NULL
      FROM division_rank_policies pol JOIN public_rating_seeds s ON s.season_id = ${next} AND s.mode = 'global'
      WHERE pol.season_id = ${prev} AND pol.phase = 'active'`,
    `UPDATE division_rank_states SET source_revision = -1, ${keepResults ? '' : 'result_json = NULL, desired_role_id = NULL,'} next_check_at = 0,
        retry_at = 0, last_error = NULL, projection_pending = 1
      WHERE guild_id IN (SELECT guild_id FROM division_rank_policies WHERE season_id = ${prev} AND phase = 'active')`,
    `UPDATE division_rank_policies SET season_id = ${next}, projection_revision = projection_revision + 1, updated_at = ${at}
      WHERE season_id = ${prev} AND phase = 'active'`,
  ]
}

export interface StartedSeason {
  season: SeasonRow
  /** Notes for the admin, such as servers whose rank roles were not updated. */
  notes: string[]
}

async function maintenanceRow(db: Database) {
  const [row] = await db.select().from(ratingMaintenance).limit(1)
  if (!row) throw new Error('Season setup is not available yet.')
  return row
}

async function leaseCount(db: Database): Promise<number> {
  const [row] = await db.all<{ count: number }>(sql`SELECT count(*) AS count FROM rating_mutation_leases`)
  return row?.count ?? 0
}

/**
 * Starts a ranked season. Ratings are paused while the new season is created, then reopened. If the process dies
 * partway, the saved record lets the next call (or the hourly check) pick up where it stopped.
 */
export async function startRankedSeason(
  db: Database,
  kv: KVNamespace,
  request: StartSeasonRequest = {},
): Promise<StartedSeason> {
  const saved = await kv.get<OpeningRecord>(OPENING_RECORD_KEY, 'json')
  if (saved) return continueSeasonOpening(db, kv, saved)
  const checked = await checkSeasonStart(db, request)
  const maintenance = await maintenanceRow(db)
  if (maintenance.state !== 'open')
    throw new SeasonStartRefused('Season changes are already in progress. Try again in a few minutes.')
  const record: OpeningRecord = {
    seasonId: seasonIdForNumber(checked.seasonNumber),
    seasonNumber: checked.seasonNumber,
    startsAt: checked.startsAt,
    resetFactor: checked.resetFactor,
    pausedGeneration: maintenance.generation + 1,
  }
  await kv.put(OPENING_RECORD_KEY, JSON.stringify(record))
  try {
    await changeRatingMaintenanceState(db, maintenance.generation, 'paused')
  } catch (error) {
    await kv.delete(OPENING_RECORD_KEY)
    throw error
  }
  return continueSeasonOpening(db, kv, record)
}

async function continueSeasonOpening(db: Database, kv: KVNamespace, record: OpeningRecord): Promise<StartedSeason> {
  const notes: string[] = []
  let maintenance = await maintenanceRow(db)
  if (maintenance.state === 'open' && maintenance.generation === record.pausedGeneration - 1) {
    await changeRatingMaintenanceState(db, maintenance.generation, 'paused')
    maintenance = await maintenanceRow(db)
  }
  const finished = maintenance.generation > record.pausedGeneration && maintenance.state === 'open'
  const [existing] = await db.select().from(seasons).where(eq(seasons.id, record.seasonId)).limit(1)
  if (finished && existing?.publicReadsEnabled) {
    await kv.delete(OPENING_RECORD_KEY)
    return { season: existing, notes }
  }
  if (maintenance.state !== 'paused' || maintenance.generation !== record.pausedGeneration) {
    await kv.delete(OPENING_RECORD_KEY)
    throw new SeasonStartRefused('Season changes are already in progress. Try again in a few minutes.')
  }
  const reopen = async () => changeRatingMaintenanceState(db, record.pausedGeneration, 'open')
  try {
    if (!existing) {
      if ((await leaseCount(db)) > 0)
        throw new SeasonStartRefused('Results are still being saved. Try starting the season again in a moment.')
      // Maintenance is paused by this very opening, so it is not part of the check.
      const { previous } = await checkSeasonStart(db, {
        seasonNumber: record.seasonNumber,
        startsAt: record.startsAt,
        resetFactor: record.resetFactor,
        ignoreMaintenance: true,
      })
      const prepared = await prepareRpSeasonOpening(db, {
        seasonNumber: record.seasonNumber,
        startsAt: record.startsAt,
        resetFactor: record.resetFactor,
        generation: record.pausedGeneration,
        previous,
      })
      await runRawSeasonBatch(db, prepared.statements)
    }
    await db.update(seasons).set({ publicReadsEnabled: true }).where(eq(seasons.id, record.seasonId))
    await reopen()
  } catch (error) {
    // Nothing partial remains: the batch is atomic. Let ratings continue if nothing was created.
    const [created] = await db.select({ id: seasons.id }).from(seasons).where(eq(seasons.id, record.seasonId)).limit(1)
    if (!created) {
      await reopen().catch(() => undefined)
      await kv.delete(OPENING_RECORD_KEY)
    }
    throw error
  }
  await kv.delete(OPENING_RECORD_KEY)
  try {
    await resetLeaderboards(db, kv, `season-started:${record.seasonId}`)
  } catch (error) {
    console.error('[season-start] Could not refresh leaderboards after the season started:', error)
  }
  const [season] = await db.select().from(seasons).where(eq(seasons.id, record.seasonId)).limit(1)
  const [policy] = await db.select({ id: divisionRankPolicies.guildId }).from(divisionRankPolicies).limit(1)
  if (!policy) notes.push('Rank roles are not set up on this server, so no player roles were changed.')
  return { season: season!, notes }
}

/** Saves a future start. The caller arms the exact-time alarm; the hourly check is the backup. */
export async function scheduleRankedSeasonStart(
  db: Database,
  kv: KVNamespace,
  request: StartSeasonRequest & { createdBy?: string | null },
): Promise<ScheduledSeasonStart> {
  const checked = await checkSeasonStart(db, { ...request, scheduling: true })
  const scheduled: ScheduledSeasonStart = {
    seasonNumber: checked.seasonNumber,
    startsAt: checked.startsAt,
    resetFactor: checked.resetFactor,
    createdBy: request.createdBy ?? null,
  }
  await kv.put(SCHEDULED_START_KEY, JSON.stringify(scheduled))
  return scheduled
}

export const getScheduledSeasonStart = (kv: KVNamespace) => kv.get<ScheduledSeasonStart>(SCHEDULED_START_KEY, 'json')
export const cancelScheduledSeasonStart = (kv: KVNamespace) => kv.delete(SCHEDULED_START_KEY)

/**
 * Starts the saved season when its time has come, or finishes an opening that was interrupted.
 * Returns the next time this should run again, or null when there is nothing left to do.
 */
export async function runScheduledSeasonStart(
  db: Database,
  kv: KVNamespace,
  now = Date.now(),
): Promise<{ started: StartedSeason | null; retryAt: number | null }> {
  if (await kv.get(OPENING_RECORD_KEY)) {
    const started = await startRankedSeason(db, kv)
    await cancelScheduledSeasonStart(kv)
    return { started, retryAt: null }
  }
  const scheduled = await getScheduledSeasonStart(kv)
  if (!scheduled) return { started: null, retryAt: null }
  if (scheduled.startsAt > now) return { started: null, retryAt: scheduled.startsAt }
  try {
    const started = await startRankedSeason(db, kv, {
      seasonNumber: scheduled.seasonNumber,
      startsAt: scheduled.startsAt,
      resetFactor: scheduled.resetFactor,
      now,
    })
    await cancelScheduledSeasonStart(kv)
    return { started, retryAt: null }
  } catch (error) {
    if (!(error instanceof SeasonStartRefused)) throw error
    if (/still (accepting|being wrapped)|in progress|still being saved/.test(error.message)) {
      // The previous season is not final yet or ratings are busy. The hourly check tries again.
      return { started: null, retryAt: now + 10 * 60 * 1000 }
    }
    console.warn(`[season-start] The scheduled start was dropped: ${error.message}`)
    await cancelScheduledSeasonStart(kv)
    return { started: null, retryAt: null }
  }
}
