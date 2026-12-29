import type { DbBatchItem } from '../db/batch.ts'
import type { StoredRatingSummaryRow } from '../match/report.ts'
import type { ParticipantRow } from '../match/types.ts'
import type { RatingCheckpoint } from './checkpoints.ts'
import type { OpeningRound, OpeningState } from './combined-opening.ts'
import type { CombinedChain } from './combined-report.ts'
import type { SeasonGlobalState, SeasonModeState } from './combined-state.ts'
import type { SeasonRatingPolicy } from './rating-rules.ts'
import type { Database } from '@civup/db'
import type {
  CombinedGlobalState,
  CombinedModeState,
  PublicRatingCalibration,
  RankProof,
  RankProofGame,
  RatingPolicy,
} from '@civup/rating'
import type { SQL } from 'drizzle-orm'
import { and, eq, getTableColumns, gte, sql } from 'drizzle-orm'
import {
  matches,
  matchParticipants,
  playerRatingEvents,
  playerRatings,
  publicRatingCalibrations,
  publicRatingSeeds,
  seasonMatchReports,
  seasonPeakDivisionRanks,
  seasonRankProofs,
  seasonRatingConfigurations,
  seasonRatingStates,
  seasonRatingCheckpoints,
  seasons,
} from '@civup/db'
import { parseLeaderboardMode } from '@civup/game'
import {
  calculatePublicRatingTransition,
  combinedGlobalPrior,
  combinedModePrior,
  combinedRankIndex,
  PUBLIC_RATING_BANDS,
  publicOpeningSeed,
  publicRatingRank,
  RANK_PROOF_RULES,
  recordPublicRatingDecayGame,
  seasonReset,
  summarizeRankProof,
} from '@civup/rating'
import { inJson as inArray } from '../db/in-json.ts'
import { getStoredGameModeContext } from '../match/draft-data.ts'
import { buildMatchEvidence, collectRatingScopeUpdates } from '../match/report.ts'
import { prepareAtomicDivisionUpdates } from '../ranked/atomic-divisions.ts'
import { loadRecentRankGames, rankGameFacts, rankProofColumns, rankProofKey } from '../ranked/rank-proof.ts'
import { parseRatingCheckpoint, writeRatingCheckpoints } from './checkpoints.ts'
import { prepareCombinedDivisionUpdates } from './combined-divisions.ts'
import {
  placementHistory,
  placementOpeningFields,
  loadOpeningRounds,
  replayOpeningRounds,
  sharedOpeningFields,
} from './combined-opening.ts'
import { applyCombinedSeasonReport } from './combined-report.ts'
import {
  combinedNewPlayerSeedFields,
  isCombinedRatingMode,
  reportRatingScopes,
  modeStateColumns,
  readGlobalEngineState,
  readPlacementState,
  readModeEngineState,
} from './combined-state.ts'
import { loadPublicRatingDecayPolicy, samePublicRatingDecay, settlePublicRatingBeforeGame } from './decay.ts'
import { matchCorrectionAgeError } from './policy.ts'
import {
  COMBINED_OPENING_SEED_VERSION,
  COMBINED_RATING_POLICY,
  COMBINED_RANK_SCOPES,
  placementRankScopePolicy,
  PLACEMENT_POLICY,
  PLACEMENT_OPENING_SEED_VERSION,
  combinedRankScopePolicy,
  independentRankScopePolicy,
  hybridRankScopePolicy,
  MODE_OPENING_SEED_VERSION,
  MODE_RATING_POLICY,
  newPlayerSeedFields,
  newPlayerSeedVersion,
  offsetPublicRatingTarget,
  parseSeasonRatingPolicy,
} from './rating-rules.ts'
import { sameReplayNumber } from './replay-number.ts'
import { seasonSourceGuard } from './report.ts'

const evidenceKeys = [
  'gamesPlayed',
  'wins',
  'importedGames',
  'effectiveGames',
  'winsVsTier1',
  'winsVsTier2Plus',
  'effectiveWinsVsTier1',
  'effectiveWinsVsTier2Plus',
] as const
const eventFields = [
  'ratingBeforeMu',
  'ratingBeforeSigma',
  'ratingAfterMu',
  'ratingAfterSigma',
  'gamesDelta',
  'winsDelta',
  'importedGamesDelta',
  'effectiveGamesDelta',
  'winsVsTier1Delta',
  'winsVsTier2PlusDelta',
  'effectiveWinsVsTier1Delta',
  'effectiveWinsVsTier2PlusDelta',
  'publicRatingBefore',
  'publicRatingAfter',
  'publicSequence',
  'publicFormulaVersion',
  'publicCalibrationVersion',
  'publicDecayBefore',
  'publicDecayAfter',
  'publicDecayDelta',
] as const
const storedEventValue = (value: unknown) =>
  value != null && typeof value === 'object' ? JSON.stringify(value) : (value ?? null)
const floatingReplayFields = new Set<string>([
  'ratingBeforeMu',
  'ratingBeforeSigma',
  'ratingAfterMu',
  'ratingAfterSigma',
  'publicRatingBefore',
  'publicRatingAfter',
  'publicDecayDelta',
])

export interface SeasonReplayChange {
  matchId: string
  cancel?: boolean
  restore?: boolean
  participants?: ParticipantRow[]
}

export async function prepareSeasonReplay(
  db: Database,
  seasonId: string,
  change?: SeasonReplayChange,
  now = Date.now(),
): Promise<{ queries: DbBatchItem[]; matchIds: string[] }> {
  const { queries, matchIds } = await prepareSeasonReplayChanges(db, seasonId, change, now)
  return { queries, matchIds }
}

/**
 * Replays the whole season and throws unless it reproduces the saved events. For operator checks: the writes are kept
 * only as SQL text while the replay runs, so a large season fits in memory. Returns how many writes the replay made.
 */
export async function checkSeasonReplay(db: Database, seasonId: string, now = Date.now()): Promise<number> {
  const { queries } = await prepareSeasonReplayChanges(db, seasonId, undefined, now, undefined, undefined, true)
  return queries.length
}

export interface SeasonPolicyChange {
  /** A combined switch changes the overall rating too. Both mode-only switches preserve it. */
  ratingPolicy: 'placement' | 'combined' | 'independent-modes' | 'shared-modes'
  /** The earlier combined switch, which also moved every mode to hybrid-v1. Tests use it to build such seasons. */
  hybridModes?: boolean
}

export interface SeasonPolicyScopeSummary {
  /** Seeded rating chains replayed in this scope, including players with no games this season. */
  chains: number
  /** Chains with at least `POLICY_COMPARISON_MIN_GAMES` season games; the averages use only these. */
  comparedChains: number
  meanBefore: number | null
  meanAfter: number | null
  /** Chains whose RP rank band is higher / lower after the change. */
  rankUp: number
  rankDown: number
}

/** Overall season peaks after the change, compared with the saved ones. Saved peaks are never lowered. */
export interface SeasonPolicyPeakSummary {
  /** Players whose rebuilt peak is below their saved peak, which they keep. */
  dropped: number
  /** Players whose rebuilt peak is above their saved peak, or who had none. */
  raised: number
  unchanged: number
}

export interface SeasonPolicyChangePreparation {
  queries: DbBatchItem[]
  matchIds: string[]
  summary: Record<string, SeasonPolicyScopeSummary>
  peaks: SeasonPolicyPeakSummary
  /** Each replayed player's combined RP, engine games and S9 games after the change, for comparison files. */
  players: Array<{ playerId: string; rating: number; effectiveGames: number; seasonGames: number }>
  /** Each mode chain's hybrid RP after the change. */
  modeRatings: Array<{ playerId: string; mode: string; rating: number; effectiveGames: number }>
  /** The previous season's games that set the opening ratings, in the order they were replayed. Combined rank only. */
  opening?: { sourceSeasonId: string; seasonStartsAt: number; rounds: OpeningRound[] }
}

/** Chains need this many season games to count towards a scope's average RP. */
export const POLICY_COMPARISON_MIN_GAMES = 10

/**
 * Recalculates a whole season under the combined rank, as one atomic replay. The previous season's games are
 * replayed from the priors into every opening seed, then this season's reports run in order. Each scope's
 * configuration switches first, as opening seeds can only change in a scope on the new rules. Players with no
 * games this season keep their saved overall division until their first game.
 */
export async function prepareSeasonPolicyChange(
  db: Database,
  seasonId: string,
  change: SeasonPolicyChange,
  now = Date.now(),
): Promise<SeasonPolicyChangePreparation> {
  return preparePolicyChange(db, seasonId, change, now, false)
}

/** A write as SQL text and values. */
export interface CompiledSeasonQuery {
  sql: string
  params: unknown[]
}

/**
 * Same as `prepareSeasonPolicyChange`, but each write becomes SQL text and values as soon as it is made.
 * For the operator tool: a whole season's query builders take several GB, their text a small part of that.
 */
export async function prepareSeasonPolicyChangeStatements(
  db: Database,
  seasonId: string,
  change: SeasonPolicyChange,
  now = Date.now(),
): Promise<Omit<SeasonPolicyChangePreparation, 'queries'> & { queries: CompiledSeasonQuery[] }> {
  const prepared = await preparePolicyChange(db, seasonId, change, now, true)
  return { ...prepared, queries: prepared.queries as unknown as CompiledSeasonQuery[] }
}

async function preparePolicyChange(
  db: Database,
  seasonId: string,
  change: SeasonPolicyChange,
  now: number,
  compile: boolean,
): Promise<SeasonPolicyChangePreparation> {
  if (
    !['placement', 'combined', 'independent-modes', 'shared-modes'].includes(change.ratingPolicy) ||
    (change.hybridModes && change.ratingPolicy !== 'combined')
  )
    throw new Error('Unknown season rating change.')
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('The recalculation time is invalid.')
  const prepared = await prepareSeasonReplayChanges(db, seasonId, undefined, now, undefined, change, compile)
  return { ...prepared.policy!, queries: prepared.queries, matchIds: prepared.matchIds }
}

/**
 * An array that keeps each added write as SQL text and values instead of its query builder.
 * A season has tens of thousands of writes but only a few dozen distinct SQL texts, so each text is kept once.
 */
class CompiledQueryList extends Array<DbBatchItem> {
  static override get [Symbol.species]() {
    return Array
  }

  private readonly texts = new Map<string, string>()

  private compiled(item: DbBatchItem): DbBatchItem {
    const builder = item as unknown as {
      toSQL?: () => { sql: string; params: unknown[] }
      sql?: unknown
      params?: unknown[]
    }
    const query =
      typeof builder.toSQL === 'function' ? builder.toSQL() : (builder as { sql: string; params: unknown[] })
    let text = this.texts.get(query.sql)
    if (text === undefined) this.texts.set(query.sql, (text = query.sql))
    return { sql: text, params: query.params } as unknown as DbBatchItem
  }

  override push(...items: DbBatchItem[]) {
    for (const item of items) super.push(this.compiled(item))
    return this.length
  }

  override unshift(...items: DbBatchItem[]) {
    return super.unshift(...items.map(item => this.compiled(item)))
  }
}

function queryList(compile: boolean, initial: DbBatchItem[]): DbBatchItem[] {
  if (!compile) return initial
  const list = new CompiledQueryList()
  for (const item of initial) list.push(item)
  return list
}

/** Like single-match replay, this prepares ratings and reports, not terminal match-state writes. */
export async function prepareSeasonBulkCancellation(
  db: Database,
  seasonId: string,
  matchIds: readonly string[],
  now = Date.now(),
): Promise<{ queries: DbBatchItem[]; matchIds: string[] }> {
  if (!matchIds.length || matchIds.some(id => typeof id !== 'string' || !id.trim()))
    throw new Error('Choose at least one match to cancel.')
  if (new Set(matchIds).size !== matchIds.length) throw new Error('Choose each match only once.')
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('The cancellation time is invalid.')
  return prepareSeasonReplayChanges(db, seasonId, undefined, now, [...matchIds])
}

/** Matches per read of a replay. A whole season in one read is tens of megabytes. */
export const REPLAY_MATCH_PAGE = { size: 500 }

async function readByMatchPages<T>(ids: readonly string[], read: (page: string[]) => Promise<T[]>): Promise<T[]> {
  const rows: T[] = []
  for (let offset = 0; offset < ids.length; offset += REPLAY_MATCH_PAGE.size)
    rows.push(...(await read(ids.slice(offset, offset + REPLAY_MATCH_PAGE.size))))
  return rows
}

async function prepareSeasonReplayChanges(
  db: Database,
  seasonId: string,
  change: SeasonReplayChange | undefined,
  now: number,
  cancellationIds?: readonly string[],
  policyChange?: SeasonPolicyChange,
  compile = false,
): Promise<{
  queries: DbBatchItem[]
  matchIds: string[]
  policy?: Omit<SeasonPolicyChangePreparation, 'queries' | 'matchIds'>
}> {
  const [cancellationMatches, cancellationReports] = cancellationIds
    ? await Promise.all([
        db.select().from(matches).where(inArray(matches.id, cancellationIds)),
        db.select().from(seasonMatchReports).where(inArray(seasonMatchReports.matchId, cancellationIds)),
      ])
    : [[], []]
  if (cancellationIds) {
    if (cancellationMatches.length !== cancellationIds.length)
      throw new Error('One or more matches could not be found.')
    if (
      cancellationMatches.some(match => match.status === 'cancelled') ||
      cancellationReports.some(report => report.cancelledAt != null)
    )
      throw new Error('One or more matches were already cancelled.')
    if (cancellationMatches.some(match => match.seasonId !== seasonId))
      throw new Error('Choose matches from this season.')
    if (
      cancellationMatches.some(
        match =>
          match.status !== 'completed' || !getStoredGameModeContext(match.gameMode, match.draftData)?.leaderboardMode,
      )
    )
      throw new Error('Only completed rated matches can be cancelled together.')
    if (
      cancellationReports.length !== cancellationIds.length ||
      cancellationReports.some(
        report => report.seasonId !== seasonId || !Number.isSafeInteger(report.sequence) || report.sequence < 1,
      )
    )
      throw new Error('One or more matches have no recorded result in this season.')
  }
  // The Placement conversion also reads the number of the season its seeds open from, in the same request.
  const [season] =
    policyChange?.ratingPolicy === 'placement'
      ? await db
          .select({
            ...getTableColumns(seasons),
            sourceSeasonNumber: sql<number | null>`(select min(source.season_number) from public_rating_seeds seed
              join seasons source on source.id = seed.source_season_id where seed.season_id = seasons.id)`,
          })
          .from(seasons)
          .where(eq(seasons.id, seasonId))
          .limit(1)
      : await db.select().from(seasons).where(eq(seasons.id, seasonId)).limit(1)
  if (
    !season?.active ||
    season.endsAt != null ||
    season.finalizedAt != null ||
    season.ratingSystem !== 'rp' ||
    !season.isolatedRatingsEnabled
  )
    throw new Error('Only an active public season can be corrected online.')
  const configurations = await db
    .select()
    .from(seasonRatingConfigurations)
    .where(eq(seasonRatingConfigurations.seasonId, seasonId))
  if (policyChange) {
    if (!configurations.length) throw new Error('This season has no rating settings to change.')
    const scopes = configurations.map(row => row.mode).sort()
    if (JSON.stringify(scopes) !== JSON.stringify([...COMBINED_RANK_SCOPES].sort()))
      throw new Error('This season needs rating settings for overall, every mode and Red Death before it can change.')
    if (policyChange.ratingPolicy === 'combined' && configurations.some(row => row.ratingPolicy !== 'rp-v3'))
      throw new Error('This season already uses the new rating rules.')
    if (
      policyChange.ratingPolicy === 'independent-modes' &&
      configurations.some(row => row.ratingPolicy !== hybridRankScopePolicy(row.mode))
    )
      throw new Error('This season is not on the combined rank with hybrid mode ratings.')
    if (
      (policyChange.ratingPolicy === 'shared-modes' || policyChange.ratingPolicy === 'placement') &&
      configurations.some(row => row.ratingPolicy !== independentRankScopePolicy(row.mode))
    )
      throw new Error('This season is not on the combined rank with rp-v3 mode ratings.')
  }
  // A season scope without saved settings keeps the rules it was reported under.
  const scopeRules = (scope: string): { ratingPolicy: SeasonRatingPolicy; publicRatingOffset: number } => {
    const row = configurations.find(configuration => configuration.mode === scope)
    return row
      ? { ratingPolicy: parseSeasonRatingPolicy(row.ratingPolicy), publicRatingOffset: row.publicRatingOffset }
      : { ratingPolicy: 'rp-v3', publicRatingOffset: 0 }
  }
  const storedPlacement = scopeRules('global').ratingPolicy === PLACEMENT_POLICY
  const toPlacement = policyChange?.ratingPolicy === 'placement'
  if (
    toPlacement &&
    (season.seasonNumber !== 9 || !('sourceSeasonNumber' in season) || season.sourceSeasonNumber !== 8)
  )
    throw new Error('Placement can only open Season 9 from Season 8.')
  const storedCombined = storedPlacement || scopeRules('global').ratingPolicy === COMBINED_RATING_POLICY
  if (
    storedCombined &&
    configurations.some(
      row =>
        isCombinedRatingMode(row.mode) &&
        (storedPlacement
          ? row.ratingPolicy !== PLACEMENT_POLICY
          : ![MODE_RATING_POLICY, COMBINED_RATING_POLICY, 'rp-v3'].includes(row.ratingPolicy)),
    )
  )
    throw new Error('The season mode rating policy does not match its global policy.')
  const outputCombined = storedCombined || !!policyChange
  // Under the combined rank, a mode on rp-v3 keeps its own RP and carries the hybrid state only for the overall rating.
  const storedIndependentMode = (mode: string) =>
    storedCombined && isCombinedRatingMode(mode) && scopeRules(mode).ratingPolicy === 'rp-v3'
  if (change) {
    const [match] = await db.select().from(matches).where(eq(matches.id, change.matchId)).limit(1)
    if (!match || match.seasonId !== seasonId) throw new Error('The correction does not belong to this season.')
    const ageError = matchCorrectionAgeError(match, now)
    if (ageError) throw new Error(ageError)
  }
  for (const match of cancellationMatches) {
    const ageError = matchCorrectionAgeError(match, now)
    if (ageError) throw new Error(ageError)
  }
  // The combined rank has no RP decay.
  const decayPolicy = storedCombined ? null : await loadPublicRatingDecayPolicy(db)
  const [boundary] = change
    ? await db.select().from(seasonMatchReports).where(eq(seasonMatchReports.matchId, change.matchId)).limit(1)
    : []
  if (change && boundary?.seasonId !== seasonId)
    throw new Error('The correction has no recorded report order in this season.')
  if (change?.restore && (change.cancel || !change.participants || boundary?.cancelledAt == null))
    throw new Error('Restoring a result requires a cancelled report and complete placements.')
  const firstSequence = cancellationIds
    ? Math.min(...cancellationReports.map(report => report.sequence))
    : (boundary?.sequence ?? 0)
  const reportScope = and(
    eq(seasonMatchReports.seasonId, seasonId),
    cancellationIds
      ? sql`${seasonMatchReports.matchId} in (
    with recursive affected(match_id, sequence) as (
      select json_extract(value, '$[0]'), json_extract(value, '$[1]')
        from json_each(${JSON.stringify(cancellationReports.map(report => [report.matchId, report.sequence]))})
      union
      select r.match_id, r.sequence from affected a
        join match_participants p on p.match_id=a.match_id
        join match_participants q on q.player_id=p.player_id
        join season_match_reports r on r.match_id=q.match_id
        where r.season_id=${seasonId} and r.sequence>a.sequence and r.cancelled_at is null
    ) select match_id from affected
  )`
      : change
        ? sql`${seasonMatchReports.matchId} in (
    with recursive affected(match_id, sequence) as (
      select ${change.matchId}, ${firstSequence}
      union
      select r.match_id, r.sequence from season_match_reports r join match_participants p on p.match_id=r.match_id
        where r.season_id=${seasonId} and r.sequence>${firstSequence} and r.cancelled_at is null
          and p.player_id in (select value from json_each(${JSON.stringify(change.participants?.map(row => row.playerId) ?? [])}))
      union
      select r.match_id, r.sequence from affected a
        join match_participants p on p.match_id=a.match_id
        join match_participants q on q.player_id=p.player_id
        join season_match_reports r on r.match_id=q.match_id
        where r.season_id=${seasonId} and r.sequence>a.sequence and r.cancelled_at is null
    ) select match_id from affected
  )`
        : gte(seasonMatchReports.sequence, firstSequence),
  )!
  const reports = await db.select().from(seasonMatchReports).where(reportScope).orderBy(seasonMatchReports.sequence)
  if (change && !reports.some(row => row.matchId === change.matchId))
    throw new Error('The correction has no recorded report order.')
  if (cancellationIds?.some(id => !reports.some(report => report.matchId === id)))
    throw new Error('One or more matches have no recorded result in this season.')
  if (reports.length === 0 && !policyChange) return { queries: [], matchIds: [] }
  const ids = reports.map(row => row.matchId)
  const [storedMatches, participants, events] = await Promise.all([
    readByMatchPages(ids, page => db.select().from(matches).where(inArray(matches.id, page))),
    readByMatchPages(ids, page => db.select().from(matchParticipants).where(inArray(matchParticipants.matchId, page))),
    readByMatchPages(ids, page =>
      db.select().from(playerRatingEvents).where(inArray(playerRatingEvents.matchId, page)),
    ),
  ])
  if (events.some(event => event.seasonId !== seasonId))
    throw new Error('A report contains an event assigned to another season.')
  const key = (row: { playerId: string; mode: string }) => `${row.playerId}:${row.mode}`
  const requiredChains = new Set<string>()
  const chainStarts = new Map<string, number>()
  for (const match of storedMatches) {
    const mode = getStoredGameModeContext(match.gameMode, match.draftData)?.leaderboardMode
    if (!mode) throw new Error('The report has no ranked rating scope.')
    const rows = [
      ...participants.filter(row => row.matchId === match.id),
      ...(change?.matchId === match.id ? (change.participants ?? []) : []),
    ]
    for (const row of rows)
      for (const scope of reportRatingScopes(mode, storedCombined)) {
        const chain = key({ playerId: row.playerId, mode: scope })
        requiredChains.add(chain)
        chainStarts.set(
          chain,
          Math.min(chainStarts.get(chain) ?? Infinity, reports.find(report => report.matchId === match.id)!.sequence),
        )
      }
  }
  // A policy change replays every seeded chain of the season, including players with no games yet.
  const allSeedRows = policyChange
    ? await db.select().from(publicRatingSeeds).where(eq(publicRatingSeeds.seasonId, seasonId))
    : []
  const playerIds = [
    ...new Set([
      ...participants.map(row => row.playerId),
      ...(change?.participants?.map(row => row.playerId) ?? []),
      ...allSeedRows.map(row => row.playerId),
    ]),
  ]
  const [seedRows, stateRows, liveRows] = playerIds.length
    ? await Promise.all([
        policyChange
          ? Promise.resolve(allSeedRows)
          : db
              .select()
              .from(publicRatingSeeds)
              .where(and(eq(publicRatingSeeds.seasonId, seasonId), inArray(publicRatingSeeds.playerId, playerIds))),
        db
          .select()
          .from(seasonRatingStates)
          .where(and(eq(seasonRatingStates.seasonId, seasonId), inArray(seasonRatingStates.playerId, playerIds))),
        db.select().from(playerRatings).where(inArray(playerRatings.playerId, playerIds)),
      ])
    : [[], [], []]
  if (policyChange) for (const seed of seedRows) requiredChains.add(key(seed))
  // A replayed player's other mode rows keep their state, but their RP moves with the new global row.
  const refreshChains = new Set(
    storedCombined
      ? seedRows
          .filter(
            seed =>
              isCombinedRatingMode(seed.mode) &&
              scopeRules(seed.mode).ratingPolicy === MODE_RATING_POLICY &&
              !requiredChains.has(key(seed)) &&
              requiredChains.has(key({ playerId: seed.playerId, mode: 'global' })),
          )
          .map(key)
      : [],
  )
  const seeds = seedRows.filter(row => requiredChains.has(key(row)))
  const states = stateRows.filter(row => requiredChains.has(key(row)) || refreshChains.has(key(row)))
  if (states.filter(row => refreshChains.has(key(row))).length !== refreshChains.size)
    throw new Error('Season state is missing for an existing rating chain.')
  const seedByKey = new Map(seeds.map(seed => [key(seed), seed]))
  const versions = [
    ...new Set([
      ...seeds.map(seed => seed.calibrationVersion),
      ...events.flatMap(event => (event.publicCalibrationVersion ? [event.publicCalibrationVersion] : [])),
    ]),
  ]
  const calibrations = versions.length
    ? await db.select().from(publicRatingCalibrations).where(inArray(publicRatingCalibrations.version, versions))
    : []
  if (
    storedMatches.length !== reports.length ||
    storedMatches.some(match => match.seasonId !== seasonId || !['completed', 'cancelled'].includes(match.status))
  )
    throw new Error('Finish pending report projections before correcting this season.')
  if (
    change?.participants &&
    (new Set(change.participants.map(row => row.playerId)).size !== change.participants.length ||
      change.participants.length < 2 ||
      change.participants.some(row => row.matchId !== change.matchId || row.placement == null))
  )
    throw new Error('Invalid corrected participants.')
  const eventKey = (row: { matchId: string; playerId: string; mode: string }) => `${row.matchId}:${key(row)}`
  const originalEvents = new Map(events.map(event => [eventKey(event), event]))
  const calibrationByVersion = new Map(calibrations.map(row => [row.version, row.calibration]))
  const chainKeys = JSON.stringify(seeds.map(seed => [seed.playerId, seed.mode, chainStarts.get(key(seed))]))
  const prefixColumns = Object.fromEntries(
    Object.entries(getTableColumns(playerRatingEvents)).map(([field, column]) => [
      field,
      sql`${column}`.mapWith(column),
    ]),
  ) as {
    [K in keyof typeof playerRatingEvents.$inferSelect]: SQL<(typeof playerRatingEvents.$inferSelect)[K]>
  }
  const checkpointReady = sql<number>`(${seasonRatingCheckpoints.version}=1 and ${seasonRatingCheckpoints.matchId}=${playerRatingEvents.matchId} and (${seasonRatingCheckpoints.fromHistory}=0 or exists(select 1 from season_checkpoint_initializations i
    where i.season_id=${seasonRatingCheckpoints.seasonId} and i.player_id=${seasonRatingCheckpoints.playerId} and i.mode=${seasonRatingCheckpoints.mode}
      and i.complete=1 and i.sequence>=${seasonRatingCheckpoints.sequence})))`
  const prefix =
    firstSequence > 0 && seeds.length
      ? await db
          .select({
            ...prefixColumns,
            acceptedAt: seasonMatchReports.acceptedAt,
            checkpoint: seasonRatingCheckpoints.summary,
            checkpointReady,
            reportSequence: seasonMatchReports.sequence,
            reportSeasonId: seasonMatchReports.seasonId,
            cancelledAt: seasonMatchReports.cancelledAt,
          })
          .from(sql`json_each(${chainKeys}) AS expected CROSS JOIN ${playerRatingEvents}`)
          .innerJoin(seasonMatchReports, eq(seasonMatchReports.matchId, playerRatingEvents.matchId))
          .leftJoin(
            seasonRatingCheckpoints,
            and(
              eq(seasonRatingCheckpoints.seasonId, playerRatingEvents.seasonId),
              eq(seasonRatingCheckpoints.playerId, playerRatingEvents.playerId),
              eq(seasonRatingCheckpoints.mode, playerRatingEvents.mode),
              eq(seasonRatingCheckpoints.sequence, playerRatingEvents.publicSequence),
            ),
          )
          .where(sql`${playerRatingEvents.seasonId} = ${seasonId} AND ${playerRatingEvents.playerId} = json_extract(expected.value, '$[0]')
      AND ${playerRatingEvents.mode} = json_extract(expected.value, '$[1]') AND ${playerRatingEvents.publicSequence} = (
        SELECT max(e.public_sequence) FROM player_rating_events e WHERE e.season_id=${seasonId}
          AND e.player_id=json_extract(expected.value, '$[0]') AND e.mode=json_extract(expected.value, '$[1]')
          AND e.public_sequence < json_extract(expected.value, '$[2]'))`)
          .orderBy(playerRatingEvents.publicSequence)
      : []

  /** Replays the reports, by default from the stored seeds under each scope's stored rules. */
  /**
   * Replays the reports, by default from the stored seeds under each scope's stored rules. `rules` replays
   * them under the combined rank from the given seeds instead.
   */
  function calculate(
    edit?: SeasonReplayChange,
    cancelledIds?: ReadonlySet<string>,
    rules?: { seeds: SeedRow[]; modePolicy: SeasonRatingPolicy },
  ) {
    const placement = rules ? rules.modePolicy === PLACEMENT_POLICY : storedPlacement
    const combined = !!rules || storedCombined
    // The replay under the new rules decays nothing, Red Death included, as live reports under the combined rank do not.
    const gameDecayPolicy = rules ? null : decayPolicy
    const independentMode = (mode: string) =>
      rules ? rules.modePolicy === 'rp-v3' && isCombinedRatingMode(mode) : storedIndependentMode(mode)
    const sharedMode = (mode: string) =>
      isCombinedRatingMode(mode) && (rules?.modePolicy ?? scopeRules(mode).ratingPolicy) === COMBINED_RATING_POLICY
    const ratings = new Map<string, RatingCheckpoint>()
    /** Best overall division index each player reached after a report, and when. */
    const peaks = new Map<string, { index: number; achievedAt: number }>()
    for (const seed of rules?.seeds ?? seeds) {
      const scope = seed.mode === 'global' ? 'global' : parseLeaderboardMode(seed.mode)
      if (!scope) throw new Error('Unrecognized seeded rating scope.')
      const engineState = combined ? chainEngineState(scope, seed.engineState, sharedMode(scope), placement) : null
      ratings.set(key(seed), {
        playerId: seed.playerId,
        mode: scope,
        mu: seed.hiddenMu,
        sigma: seed.hiddenSigma,
        ...(Object.fromEntries(evidenceKeys.map(field => [field, seed.evidence[field] ?? 0])) as Pick<
          StoredRatingSummaryRow,
          (typeof evidenceKeys)[number]
        >),
        publicRating: seed.rating,
        publicDecay: null,
        lastPlayedAt: seed.lastPlayedAt,
        updatedAt: seed.effectiveAt,
        seasonGames: 0,
        seasonWins: 0,
        ...(engineState
          ? independentMode(scope)
            ? { engineState }
            : { effectiveGames: engineState.e, engineState }
          : {}),
      })
    }
    for (const state of states) {
      if (!refreshChains.has(key(state))) continue
      const engineState = chainEngineState(state.mode, state.engineState)
      if (!engineState) throw new Error('A mode rating has no valid engine state.')
      ratings.set(key(state), {
        playerId: state.playerId,
        mode: state.mode as StoredRatingSummaryRow['mode'],
        mu: state.mu,
        sigma: state.sigma,
        ...(Object.fromEntries(evidenceKeys.map(field => [field, state.evidence[field] ?? 0])) as Pick<
          StoredRatingSummaryRow,
          (typeof evidenceKeys)[number]
        >),
        publicRating: state.publicRating ?? 0,
        publicDecay: null,
        lastPlayedAt: state.lastPlayedAt,
        updatedAt: liveRows.find(row => key(row) === key(state))?.updatedAt ?? state.updatedAt,
        seasonGames: state.seasonGames,
        seasonWins: state.seasonWins,
        engineState,
      })
    }
    for (const event of prefix) {
      if (
        event.cancelledAt != null ||
        event.reportSeasonId !== seasonId ||
        event.reportSequence !== event.publicSequence
      )
        throw new Error('The saved prefix has an invalid report identity or cancellation state.')
      if (!event.checkpoint || !event.checkpointReady)
        throw new Error('Rating history checkpoints are not ready for this correction.')
      const saved = parseRatingCheckpoint(event.checkpoint)
      if (
        saved.playerId !== event.playerId ||
        saved.mode !== event.mode ||
        saved.mu !== event.ratingAfterMu ||
        saved.sigma !== event.ratingAfterSigma ||
        saved.publicRating !== event.publicRatingAfter ||
        !samePublicRatingDecay(saved.publicDecay, event.publicDecayAfter) ||
        evidenceKeys.some(field => !Number.isFinite(saved[field]) || saved[field] < 0)
      )
        throw new Error('The saved rating checkpoint does not match its event.')
      if (combined) {
        const engineState = chainEngineState(saved.mode, saved.engineState, sharedMode(saved.mode), placement)
        if (engineState) saved.engineState = engineState
      }
      ratings.set(key(event), saved)
    }
    const rebuilt: Array<typeof playerRatingEvents.$inferInsert> = []
    const checkpoints: Array<{ matchId: string; summary: RatingCheckpoint }> = []
    for (const report of reports) {
      const match = storedMatches.find(row => row.id === report.matchId)!
      const restoring = edit?.matchId === match.id && edit.restore
      if (
        (!restoring && (report.cancelledAt != null || match.status === 'cancelled')) ||
        (edit?.matchId === match.id && edit.cancel) ||
        cancelledIds?.has(match.id)
      )
        continue
      const context = getStoredGameModeContext(match.gameMode, match.draftData)
      if (!context?.leaderboardMode) throw new Error('Recorded season report is not a ranked match.')
      const rows =
        edit?.matchId === match.id && edit.participants
          ? edit.participants
          : participants.filter(row => row.matchId === match.id)
      if (rows.length < 2 || rows.some(row => row.placement == null))
        throw new Error('Reported season match has incomplete placements.')
      const { evidenceByPlayerId, evidenceRows } = buildMatchEvidence(
        rows,
        match.isOld,
        new Map(Object.entries(report.opponentTiers)),
        context.permanentAlly,
      )
      const mode = context.leaderboardMode
      if (combined && isCombinedRatingMode(mode)) {
        const chains = <E extends SeasonGlobalState | SeasonModeState>(scope: string) =>
          new Map(
            rows.map(row => {
              const rating = ratings.get(key({ playerId: row.playerId, mode: scope }))
              if (!rating?.engineState)
                throw new Error('A corrected participant needs an audited opening seed before replay.')
              return [row.playerId, rating as CombinedChain<E>] as const
            }),
          )
        const updates = applyCombinedSeasonReport({
          placement,
          sharedMode: sharedMode(mode),
          match: { id: match.id, gameMode: match.gameMode, isOld: match.isOld, createdAt: match.createdAt },
          mode,
          seasonStartsAt: season!.startsAt,
          acceptedAt: report.acceptedAt,
          context: { mode: context.mode, permanentAlly: context.permanentAlly },
          participants: rows,
          evidenceByPlayerId,
          evidenceRows,
          global: chains<SeasonGlobalState>('global'),
          modes: chains<SeasonModeState>(mode),
          versions: (playerId, scope) => {
            const original = originalEvents.get(eventKey({ matchId: match.id, playerId, mode: scope }))
            const seed = seedByKey.get(key({ playerId, mode: scope }))
            const formulaVersion = original?.publicFormulaVersion ?? seed?.formulaVersion
            const calibrationVersion = original?.publicCalibrationVersion ?? seed?.calibrationVersion
            if (!formulaVersion || !calibrationVersion) throw new Error('The original report version is missing.')
            return { formulaVersion, calibrationVersion }
          },
        })
        const independent = independentMode(mode)
        for (const update of updates) {
          for (const part of independent ? [update.global] : [update.global, update.mode]) {
            ratings.set(key(part.chain), part.chain)
            checkpoints.push({ matchId: match.id, summary: part.chain })
            rebuilt.push({ ...part.event, seasonId, publicSequence: report.sequence })
          }
          const state = update.global.chain.engineState
          const index = combinedRankIndex(update.global.chain.publicRating, state.e)
          if (index >= 0 && index > (peaks.get(update.playerId)?.index ?? -1))
            peaks.set(update.playerId, { index, achievedAt: report.acceptedAt })
        }
        if (independent)
          replayScope(
            mode,
            { match, report, context, rows, evidenceByPlayerId, evidenceRows },
            new Map(updates.map(update => [update.playerId, update.mode.chain.engineState])),
          )
        continue
      }
      for (const scope of reportRatingScopes(mode, combined))
        replayScope(scope, { match, report, context, rows, evidenceByPlayerId, evidenceRows })
    }
    if (combined)
      for (const [chain, rating] of ratings) {
        if (placement || !isCombinedRatingMode(rating.mode) || independentMode(rating.mode) || sharedMode(rating.mode))
          continue
        const global = ratings.get(key({ playerId: rating.playerId, mode: 'global' }))?.engineState
        if (!global || !rating.engineState) throw new Error('A mode rating has no overall rating to follow.')
        ratings.set(chain, {
          ...rating,
          ...modeStateColumns(global as CombinedGlobalState, rating.engineState as CombinedModeState),
        })
      }
    return { ratings, rebuilt, checkpoints, peaks }

    /** One scope of one report under rp-v3. A mode under the combined rank also keeps its new hybrid state. */
    function replayScope(
      scope: StoredRatingSummaryRow['mode'],
      game: {
        match: (typeof storedMatches)[number]
        report: (typeof reports)[number]
        context: NonNullable<ReturnType<typeof getStoredGameModeContext>>
        rows: ParticipantRow[]
        evidenceByPlayerId: ReturnType<typeof buildMatchEvidence>['evidenceByPlayerId']
        evidenceRows: ReturnType<typeof buildMatchEvidence>['evidenceRows']
      },
      engineStates?: ReadonlyMap<string, SeasonModeState>,
    ) {
      const { match, report, context, rows, evidenceByPlayerId, evidenceRows } = game
      {
        const scopeRule = scopeRules(scope)
        const existing = new Map(
          rows.map(row => {
            const rating = ratings.get(key({ ...row, mode: scope }))
            if (!rating) throw new Error('A corrected participant needs an audited opening seed before replay.')
            return [row.playerId, rating]
          }),
        )
        const settleBefore = (playerId: string) => {
          const previous = ratings.get(key({ playerId, mode: scope }))!
          return settlePublicRatingBeforeGame({
            storedRating: previous.publicRating,
            decay: previous.publicDecay,
            at: report.acceptedAt,
            policy: gameDecayPolicy,
            seasonStartsAt: season!.startsAt,
          })
        }
        const gameFacts =
          scope === 'global'
            ? null
            : rankGameFacts(evidenceRows, new Map(rows.map(row => [row.playerId, settleBefore(row.playerId).rating])))
        const result = collectRatingScopeUpdates({
          scope,
          match,
          gameMode: context.mode,
          permanentAlly: context.permanentAlly,
          ratingPolicy: independentMode(scope) ? 'rp-v3' : legacyRatingPolicy(scopeRule.ratingPolicy),
          participantRows: rows,
          existingRatingsByPlayerId: existing,
          evidenceByPlayerId,
          now: report.acceptedAt,
          collect({ summary, event, rawAfterMu }) {
            const original = originalEvents.get(eventKey(event))
            const seed = seedByKey.get(key(summary))!
            const version = original?.publicCalibrationVersion ?? seed.calibrationVersion
            const formula = original?.publicFormulaVersion ?? seed.formulaVersion
            const calibration = calibrationByVersion.get(version)
            if (!calibration || calibration.scope !== scope)
              throw new Error('A recorded calibration is missing or belongs to another scope.')
            const previous = ratings.get(key(summary))!
            const decay = settleBefore(summary.playerId)
            const transition = calculatePublicRatingTransition({
              formulaVersion: formula,
              priorRating: decay.rating,
              hiddenMuBefore: event.ratingBeforeMu,
              hiddenMuAfterRaw: rawAfterMu,
              hiddenSigmaBefore: event.ratingBeforeSigma,
              targetRating: offsetPublicRatingTarget(
                summary.mu - 0.75 * summary.sigma,
                calibration,
                scopeRule.publicRatingOffset,
              ),
              sourceWeight: match.isOld ? 0.5 : 1,
            })
            const publicDecay = gameDecayPolicy
              ? recordPublicRatingDecayGame(
                  transition.after,
                  decay.state,
                  report.acceptedAt,
                  gameDecayPolicy,
                  !match.isOld,
                )
              : null
            const engineState = engineStates?.get(summary.playerId)
            if (engineStates && !engineState) throw new Error('A mode rating has no hybrid state to carry.')
            ratings.set(key(summary), {
              ...summary,
              publicRating: transition.after,
              publicDecay,
              seasonGames: previous.seasonGames + 1,
              seasonWins: previous.seasonWins + (event.winsDelta ?? 0),
              ...(engineState ? { engineState } : {}),
            })
            checkpoints.push({ matchId: match.id, summary: ratings.get(key(summary))! })
            const facts = gameFacts?.get(summary.playerId)
            rebuilt.push({
              ...event,
              ...(facts ? { teamSize: facts.teamSize, opponentRating: facts.opponentRating } : {}),
              seasonId,
              publicSequence: report.sequence,
              publicRatingBefore: transition.before,
              publicRatingAfter: transition.after,
              publicFormulaVersion: formula,
              publicCalibrationVersion: version,
              publicDecayBefore: decay.state,
              publicDecayAfter: publicDecay,
              publicDecayDelta: decay.delta,
            })
          },
        })
        if (typeof result === 'string') throw new Error(result)
      }
    }
  }

  const control = calculate()

  if (
    control.rebuilt.length !== events.length ||
    control.rebuilt.some(event => {
      const old = originalEvents.get(eventKey(event))
      const changed = old
        ? eventFields.filter(field =>
            floatingReplayFields.has(field)
              ? !sameReplayNumber(event[field] as number | null, old[field] as number | null)
              : storedEventValue(event[field]) !== storedEventValue(old[field]),
          )
        : []
      if (changed.length)
        console.error('[season-replay] recorded event mismatch', {
          matchId: event.matchId,
          playerId: event.playerId,
          mode: event.mode,
          fields: changed.map(field => ({
            field,
            saved: storedEventValue(old![field]),
            replayed: storedEventValue(event[field]),
          })),
        })
      return !old || changed.length > 0
    })
  )
    throw new Error('No-op season replay did not reproduce the recorded events. No writes were prepared.')
  if (
    states.length !== control.ratings.size ||
    states.some(state => {
      const rating = control.ratings.get(key(state))
      return (
        !rating ||
        !sameReplayNumber(state.mu, rating.mu) ||
        !sameReplayNumber(state.sigma, rating.sigma) ||
        !sameReplayNumber(state.publicRating, rating.publicRating) ||
        !samePublicRatingDecay(state.publicDecay, rating.publicDecay) ||
        state.seasonGames !== rating.seasonGames ||
        state.seasonWins !== rating.seasonWins ||
        state.lastPlayedAt !== rating.lastPlayedAt ||
        evidenceKeys.some(field => (state.evidence[field] ?? 0) !== rating[field]) ||
        !sameEngineState(state.engineState, rating.engineState)
      )
    })
  )
    throw new Error('No-op season replay did not reproduce current summaries. No writes were prepared.')
  if (
    states.some(state => {
      const live = liveRows.find(row => key(row) === key(state))
      return (
        !live ||
        live.mu !== state.mu ||
        live.sigma !== state.sigma ||
        live.publicRating !== state.publicRating ||
        !samePublicRatingDecay(live.publicDecay, state.publicDecay) ||
        live.lastPlayedAt !== state.lastPlayedAt ||
        evidenceKeys.some(field => live[field] !== (state.evidence[field] ?? 0))
      )
    })
  )
    throw new Error('Live and season summaries disagree. No writes were prepared.')
  const addedSeeds: Array<typeof publicRatingSeeds.$inferSelect> = []
  if (change?.participants) {
    const match = storedMatches.find(row => row.id === change.matchId)!
    const context = getStoredGameModeContext(match.gameMode, match.draftData)
    if (!context?.leaderboardMode) throw new Error('The corrected match has no ranked scope.')
    const report = reports.find(row => row.matchId === change.matchId)!
    for (const participant of change.participants) {
      for (const scope of reportRatingScopes(context.leaderboardMode, storedCombined)) {
        if (seeds.some(seed => seed.playerId === participant.playerId && seed.mode === scope)) continue
        if (liveRows.some(row => row.playerId === participant.playerId && row.mode === scope))
          throw new Error('An existing substitute rating has no opening seed; owner review is required.')
        const original = events.find(event => event.matchId === match.id && event.mode === scope)
        if (!original?.publicCalibrationVersion || !original.publicFormulaVersion)
          throw new Error('The original report version is missing.')
        const rules = scopeRules(scope)
        const seed = {
          seasonId,
          playerId: participant.playerId,
          mode: scope,
          ...(isCombinedRatingPolicy(rules.ratingPolicy)
            ? combinedNewPlayerSeedFields(
                scope,
                (seedByKey.get(key({ playerId: participant.playerId, mode: 'global' }))?.engineState as
                  | CombinedGlobalState
                  | undefined) ?? combinedGlobalPrior(),
                rules.ratingPolicy === COMBINED_RATING_POLICY,
                rules.ratingPolicy === PLACEMENT_POLICY,
              )
            : {
                ...newPlayerSeedFields(participant.playerId, scope, legacyRatingPolicy(rules.ratingPolicy)),
                engineState: storedIndependentMode(scope) ? combinedModePrior() : null,
              }),
          effectiveAt: report.acceptedAt,
          lastPlayedAt: null,
          sourceSeasonId: null,
          formulaVersion: original.publicFormulaVersion,
          calibrationVersion: original.publicCalibrationVersion,
          closingTier: null,
          guardReason: null,
          evidence: {},
        }
        addedSeeds.push(seed)
        seeds.push(seed)
        seedByKey.set(key(seed), seed)
      }
    }
  }
  let newSeeds = seeds
  const insertedSeeds: SeedRow[] = []
  let openingInputs: SeasonPolicyChangePreparation['opening'] | undefined
  if (policyChange?.ratingPolicy === 'independent-modes') {
    newSeeds = seeds.map(seed => independentModeSeed(seed, calibrationByVersion, season.resetFactor))
  } else if (policyChange) {
    const sources = [...new Set(seeds.flatMap(seed => (seed.sourceSeasonId ? [seed.sourceSeasonId] : [])))]
    if (sources.length !== 1) throw new Error('The season has no single previous season to open from.')
    const rounds = await loadOpeningRounds(db, sources[0]!, season.startsAt)
    openingInputs = { sourceSeasonId: sources[0]!, seasonStartsAt: season.startsAt, rounds }
    const hybridModes = !!policyChange.hybridModes
    const placement = toPlacement ? placementHistory(rounds, season.startsAt) : null
    const opening = placement ?? replayOpeningRounds(rounds, season.startsAt, !hybridModes)
    newSeeds = seeds.map(seed => {
      if (policyChange.ratingPolicy === 'shared-modes' && !isCombinedRatingMode(seed.mode)) return seed
      if (placement) {
        return seed.mode === 'red-death'
          ? seed
          : { ...seed, ...placementOpeningFields(placement, seed.playerId, seed.mode) }
      }
      return combinedOpeningSeed(seed, opening as OpeningState, hybridModes)
    })
    if (placement) {
      for (const seed of seeds) {
        if (isCombinedRatingMode(seed.mode)) {
          const previous = placement.modes.get(key(seed))
          if ((previous?.e ?? 0) !== readModeEngineState(seed.engineState).e)
            throw new Error('The previous season’s games do not match a saved mode opening.')
          continue
        }
        if (seed.mode !== 'global') continue
        const previous = placement.global.get(seed.playerId)
        const original = readGlobalEngineState(seed.engineState)
        if ((previous?.k ?? 0) !== original.k || (previous?.e ?? 0) !== original.e)
          throw new Error('The previous season’s games do not match the saved overall opening.')
      }
    }
    const globalSeeds = new Map(seeds.filter(seed => seed.mode === 'global').map(seed => [seed.playerId, seed]))
    for (const [chain, state] of opening.modes) {
      if (seedByKey.has(chain)) continue
      const split = chain.lastIndexOf(':')
      const playerId = chain.slice(0, split)
      const mode = chain.slice(split + 1)
      const globalSeed = globalSeeds.get(playerId)
      const configuration = configurations.find(row => row.mode === mode)
      if (!globalSeed || !configuration)
        throw new Error('A previous-season player has no overall seed or the mode has no rating settings.')
      const fields = modeStateColumns(opening.global.get(playerId)!, state)
      insertedSeeds.push({
        seasonId,
        playerId,
        mode,
        rating: fields.publicRating,
        hiddenMu: fields.mu,
        hiddenSigma: fields.sigma,
        sourceMu: fields.mu,
        sourceSigma: fields.sigma,
        sourceHiddenScore: fields.mu,
        seedVersion: placement
          ? PLACEMENT_OPENING_SEED_VERSION
          : hybridModes
            ? MODE_OPENING_SEED_VERSION
            : COMBINED_OPENING_SEED_VERSION,
        effectiveAt: globalSeed.effectiveAt,
        lastPlayedAt: opening.lastPlayedAt.get(chain) ?? null,
        sourceSeasonId: sources[0]!,
        formulaVersion: configuration.formulaVersion,
        calibrationVersion: configuration.calibrationVersion,
        closingTier: null,
        guardReason: null,
        evidence: {},
        engineState: state,
      })
    }
    newSeeds = [...newSeeds, ...insertedSeeds]
  }
  const output = policyChange
    ? calculate(undefined, undefined, {
        seeds: newSeeds,
        modePolicy: toPlacement
          ? PLACEMENT_POLICY
          : policyChange.ratingPolicy === 'independent-modes'
            ? 'rp-v3'
            : policyChange.hybridModes
              ? MODE_RATING_POLICY
              : COMBINED_RATING_POLICY,
      })
    : cancellationIds
      ? calculate(undefined, new Set(cancellationIds))
      : change
        ? calculate(change)
        : control
  // Each mode's recent-wins proof: recorded games from before the replay, then the rebuilt games.
  // The replay set holds every later report of a replayed player, so a player's games from their first
  // replayed report onward are all rebuilt and only earlier recorded games are read.
  // The combined rank keeps no recent-wins proofs.
  const proofs = new Map<string, RankProof>()
  const modeRatings = outputCombined ? [] : [...output.ratings.values()].filter(rating => rating.mode !== 'global')
  for (const mode of new Set(modeRatings.map(rating => rating.mode))) {
    // A seeded chain with no games this season has no recorded games and keeps an empty proof.
    const rows = modeRatings.filter(rating => rating.mode === mode && (!policyChange || chainStarts.has(key(rating))))
    if (!rows.length) continue
    const earlier = await loadRecentRankGames(db, {
      seasonId,
      mode,
      playerIds: rows.map(rating => rating.playerId),
      limit: RANK_PROOF_RULES.window,
      beforeSequence: new Map(
        rows.map(rating => {
          const start = chainStarts.get(key(rating))
          if (start == null) throw new Error('A replayed rating has no first replayed report.')
          return [rating.playerId, start] as const
        }),
      ),
    })
    for (const rating of rows) {
      const games: Array<RankProofGame & { sequence: number }> = [
        ...(earlier.get(rankProofKey(rating.playerId, mode)) ?? []),
        ...output.rebuilt
          .filter(event => event.mode === mode && event.playerId === rating.playerId)
          .map(event => ({
            sequence: event.publicSequence!,
            won: (event.winsDelta ?? 0) > 0,
            teamSize: event.teamSize ?? 1,
            opponentRating: event.opponentRating ?? null,
          })),
      ].sort((a, b) => a.sequence - b.sequence)
      proofs.set(key(rating), summarizeRankProof(games, rating.seasonGames))
    }
  }
  const queries: DbBatchItem[] = queryList(compile, [
    seasonSourceGuard(
      db,
      sql`exists(select 1 from ${seasons} where ${seasons.id} = ${seasonId} and ${seasons.active} = 1 and ${seasons.endsAt} is null and ${seasons.finalizedAt} is null and ${seasons.isolatedRatingsEnabled} = 1)`,
    ),
    seasonSourceGuard(
      db,
      sql`(select count(*) from ${seasonMatchReports} where ${reportScope}) = ${reports.length}
      and (select max(${seasonMatchReports.sequence}) from ${seasonMatchReports} where ${reportScope}) is ${reports.at(-1)?.sequence ?? null}`,
    ),
  ])
  if (decayPolicy)
    queries.push(
      seasonSourceGuard(
        db,
        sql`exists(select 1 from public_rating_decay_policies where version=${decayPolicy.version} and enabled_at=${decayPolicy.enabledAt})`,
      ),
    )
  for (const match of storedMatches)
    queries.push(
      seasonSourceGuard(
        db,
        sql`exists(select 1 from ${matches} where ${matches.id} = ${match.id}
    and ${matches.status} = ${match.status} and ${matches.seasonId} = ${seasonId} and ${matches.draftData} is ${match.draftData}
    and ${matches.createdAt} = ${match.createdAt} and ${matches.gameMode} = ${match.gameMode} and ${matches.isOld} = ${match.isOld})
    and (select count(*) from ${matchParticipants} where ${matchParticipants.matchId} = ${match.id}) = ${participants.filter(row => row.matchId === match.id).length}`,
      ),
    )
  for (const row of participants)
    queries.push(
      seasonSourceGuard(
        db,
        sql`exists(select 1 from ${matchParticipants} where ${matchParticipants.matchId} = ${row.matchId}
    and ${matchParticipants.playerId} = ${row.playerId} and ${matchParticipants.team} is ${row.team}
    and ${matchParticipants.placement} is ${row.placement} and ${matchParticipants.civId} is ${row.civId})`,
      ),
    )
  for (const report of reports)
    queries.push(
      seasonSourceGuard(
        db,
        sql`exists(select 1 from ${seasonMatchReports} where ${seasonMatchReports.matchId} = ${report.matchId}
    and ${seasonMatchReports.sequence} = ${report.sequence} and ${seasonMatchReports.acceptedAt} = ${report.acceptedAt}
    and ${seasonMatchReports.cancelledAt} is ${report.cancelledAt} and ${seasonMatchReports.opponentTiers} = ${JSON.stringify(report.opponentTiers)})`,
      ),
    )
  for (const state of states)
    queries.push(
      seasonSourceGuard(
        db,
        sql`exists(select 1 from ${seasonRatingStates} where ${seasonRatingStates.seasonId} = ${seasonId}
    and ${seasonRatingStates.playerId} = ${state.playerId} and ${seasonRatingStates.mode} = ${state.mode}
    and ${seasonRatingStates.revision} = ${state.revision} and ${seasonRatingStates.mu} = ${state.mu} and ${seasonRatingStates.sigma} = ${state.sigma}
    and ${seasonRatingStates.publicRating} is ${state.publicRating} and ${seasonRatingStates.publicDecay} is ${storedEventValue(state.publicDecay)} and ${seasonRatingStates.evidence} = ${JSON.stringify(state.evidence)}
    and ${seasonRatingStates.seasonGames} = ${state.seasonGames} and ${seasonRatingStates.seasonWins} = ${state.seasonWins}
    and ${seasonRatingStates.lastPlayedAt} is ${state.lastPlayedAt} and ${seasonRatingStates.engineState} is ${storedEventValue(state.engineState)})`,
      ),
    )
  for (const live of liveRows.filter(row => states.some(state => key(state) === key(row))))
    queries.push(
      seasonSourceGuard(
        db,
        sql`exists(select 1 from ${playerRatings}
    where ${playerRatings.playerId} = ${live.playerId} and ${playerRatings.mode} = ${live.mode}
    and ${playerRatings.mu} = ${live.mu} and ${playerRatings.sigma} = ${live.sigma} and ${playerRatings.publicRating} is ${live.publicRating}
    and ${playerRatings.publicDecay} is ${storedEventValue(live.publicDecay)}
    and ${playerRatings.updatedAt} is ${live.updatedAt} and ${playerRatings.lastPlayedAt} is ${live.lastPlayedAt}
    and ${and(...evidenceKeys.map(field => sql`${playerRatings[field]} = ${live[field]}`))})`,
      ),
    )
  for (let offset = 0; offset < prefix.length; offset += 50) {
    const expected = JSON.stringify(
      prefix.slice(offset, offset + 50).map(event => ({
        matchId: event.matchId,
        playerId: event.playerId,
        mode: event.mode,
        acceptedAt: event.acceptedAt,
        checkpoint: event.checkpoint,
        ...Object.fromEntries(eventFields.map(field => [field, storedEventValue(event[field])])),
      })),
    )
    const changed = eventFields.map(
      field => sql`${playerRatingEvents[field]} IS NOT json_extract(expected.value, ${`$.${field}`})`,
    )
    queries.push(
      seasonSourceGuard(
        db,
        sql`NOT EXISTS(SELECT 1 FROM json_each(${expected}) expected
      LEFT JOIN ${playerRatingEvents} ON ${playerRatingEvents.matchId} = json_extract(expected.value, '$.matchId')
        AND ${playerRatingEvents.playerId} = json_extract(expected.value, '$.playerId') AND ${playerRatingEvents.mode} = json_extract(expected.value, '$.mode')
      LEFT JOIN ${seasonMatchReports} ON ${seasonMatchReports.matchId} = ${playerRatingEvents.matchId}
      LEFT JOIN ${seasonRatingCheckpoints} ON ${seasonRatingCheckpoints.seasonId} = ${playerRatingEvents.seasonId}
        AND ${seasonRatingCheckpoints.playerId} = ${playerRatingEvents.playerId} AND ${seasonRatingCheckpoints.mode} = ${playerRatingEvents.mode}
        AND ${seasonRatingCheckpoints.sequence} = ${playerRatingEvents.publicSequence}
      WHERE ${playerRatingEvents.matchId} IS NULL OR ${playerRatingEvents.seasonId} IS NOT ${seasonId}
        OR ${seasonMatchReports.seasonId} IS NOT ${seasonId} OR ${seasonMatchReports.cancelledAt} IS NOT NULL
        OR ${seasonMatchReports.sequence} IS NOT ${playerRatingEvents.publicSequence}
         OR ${seasonMatchReports.acceptedAt} IS NOT json_extract(expected.value, '$.acceptedAt')
          OR NOT ${checkpointReady} OR ${seasonRatingCheckpoints.summary} IS NOT json_extract(expected.value, '$.checkpoint') OR ${sql.join(changed, sql` OR `)})`,
      ),
    )
  }
  queries.push(
    seasonSourceGuard(
      db,
      sql`(select count(*) from ${playerRatingEvents} where ${inArray(playerRatingEvents.matchId, ids)}) = ${events.length}`,
    ),
  )
  for (const event of events)
    queries.push(
      seasonSourceGuard(
        db,
        sql`exists(select 1 from ${playerRatingEvents} where ${playerRatingEvents.matchId} = ${event.matchId}
    and ${playerRatingEvents.playerId} = ${event.playerId} and ${playerRatingEvents.mode} = ${event.mode}
    and ${and(...eventFields.map(field => sql`${playerRatingEvents[field]} is ${storedEventValue(event[field])}`))})`,
      ),
    )
  for (const seed of addedSeeds) {
    queries.push(
      seasonSourceGuard(
        db,
        sql`not exists(select 1 from ${playerRatings} where ${playerRatings.playerId} = ${seed.playerId} and ${playerRatings.mode} = ${seed.mode})`,
      ),
    )
    queries.push(db.insert(publicRatingSeeds).values(seed))
  }
  if (change?.participants) {
    queries.push(db.delete(matchParticipants).where(eq(matchParticipants.matchId, change.matchId)))
    for (const participant of change.participants) queries.push(db.insert(matchParticipants).values(participant))
  }
  let changedChains: ReadonlySet<string> | null = null
  if (policyChange) {
    const writes = preparePolicyChangeWrites({
      db,
      change: policyChange,
      seasonId,
      now,
      configurations,
      seeds,
      newSeeds: newSeeds.slice(0, seeds.length),
      insertedSeeds,
      seedCount: allSeedRows.length,
      states,
      liveRows,
      output,
      originalEvents,
      eventKey,
      compile,
    })
    for (const query of writes.queries) queries.push(query)
    changedChains = writes.changedChains
  } else {
    queries.push(db.delete(playerRatingEvents).where(inArray(playerRatingEvents.matchId, ids)))
    queries.push(
      db.delete(seasonRatingCheckpoints).where(
        and(
          eq(seasonRatingCheckpoints.seasonId, seasonId),
          inArray(
            seasonRatingCheckpoints.sequence,
            reports.map(report => report.sequence),
          ),
        ),
      ),
    )
    for (let offset = 0; offset < output.checkpoints.length; offset += 50) {
      queries.push(writeRatingCheckpoints(db, seasonId, output.checkpoints.slice(offset, offset + 50)))
    }
    for (const event of output.rebuilt) {
      queries.push(db.insert(playerRatingEvents).values({ ...event, updatedAt: now }))
      if (event.mode !== 'global')
        queries.push(
          db
            .update(matchParticipants)
            .set({
              ratingBeforeMu: event.ratingBeforeMu,
              ratingBeforeSigma: event.ratingBeforeSigma,
              ratingAfterMu: event.ratingAfterMu,
              ratingAfterSigma: event.ratingAfterSigma,
            })
            .where(and(eq(matchParticipants.matchId, event.matchId), eq(matchParticipants.playerId, event.playerId))),
        )
    }
    for (const rating of output.ratings.values()) {
      const previous = states.find(state => key(state) === key(rating))
      const { seasonGames, seasonWins, engineState, ...summary } = rating
      const proof = proofs.get(key(rating))
      const state = {
        seasonId,
        playerId: rating.playerId,
        mode: rating.mode,
        mu: rating.mu,
        sigma: rating.sigma,
        publicRating: rating.publicRating,
        publicDecay: rating.publicDecay,
        seasonGames,
        seasonWins,
        evidence: Object.fromEntries(evidenceKeys.map(field => [field, rating[field]])),
        lastPlayedAt: rating.lastPlayedAt,
        revision: (previous?.revision ?? 0) + 1,
        updatedAt: now,
        ...(outputCombined ? { engineState: engineState ?? null } : {}),
      }
      queries.push(
        db
          .insert(seasonRatingStates)
          .values(state)
          .onConflictDoUpdate({
            target: [seasonRatingStates.seasonId, seasonRatingStates.playerId, seasonRatingStates.mode],
            set: state,
          }),
      )
      // A mode whose games were all cancelled gets a proof of zeros.
      if (proof)
        queries.push(
          db
            .insert(seasonRankProofs)
            .values({ seasonId, playerId: rating.playerId, mode: rating.mode, ...rankProofColumns(proof) })
            .onConflictDoUpdate({
              target: [seasonRankProofs.seasonId, seasonRankProofs.playerId, seasonRankProofs.mode],
              set: rankProofColumns(proof),
            }),
        )
      queries.push(
        db
          .insert(playerRatings)
          .values(summary)
          .onConflictDoUpdate({ target: [playerRatings.playerId, playerRatings.mode], set: summary }),
      )
    }
  }
  if (change?.cancel || cancellationIds) {
    const cancelledScope = cancellationIds
      ? inArray(seasonMatchReports.matchId, cancellationIds)
      : eq(seasonMatchReports.matchId, change!.matchId)
    queries.push(db.update(seasonMatchReports).set({ cancelledAt: now }).where(cancelledScope))
    queries.push(
      db
        .update(matchParticipants)
        .set({
          placement: null,
          ratingBeforeMu: null,
          ratingBeforeSigma: null,
          ratingAfterMu: null,
          ratingAfterSigma: null,
        })
        .where(
          cancellationIds
            ? inArray(matchParticipants.matchId, cancellationIds)
            : eq(matchParticipants.matchId, change!.matchId),
        ),
    )
  }
  if (change?.restore)
    queries.push(
      db.update(seasonMatchReports).set({ cancelledAt: null }).where(eq(seasonMatchReports.matchId, change.matchId)),
    )
  const division = outputCombined
    ? await prepareCombinedDivisionUpdates(db, {
        seasonId,
        now,
        // Players with no games this season keep their saved division.
        players: [...output.ratings.values()]
          .filter(
            rating =>
              rating.mode === 'global' &&
              (!changedChains || changedChains.has(key(rating))) &&
              (rating.seasonGames > 0 || (storedPlacement && (control.ratings.get(key(rating))?.seasonGames ?? 0) > 0)),
          )
          .map(rating => ({
            playerId: rating.playerId,
            restoreOpening: rating.seasonGames === 0,
            global:
              storedPlacement || toPlacement
                ? readPlacementState(rating.engineState)
                : readGlobalEngineState(rating.engineState),
            ...(policyChange ? { peak: output.peaks.get(rating.playerId) ?? null } : {}),
          })),
      })
    : await prepareAtomicDivisionUpdates(db, {
        seasonId,
        now,
        ratings: [...output.ratings.values()]
          .filter(rating => !changedChains || changedChains.has(key(rating)))
          .map(rating => ({
            ...rating,
            ...(rating.mode === 'global' ? {} : { proof: proofs.get(key(rating)) ?? null }),
          })),
      })
  queries.unshift(...division.guards)
  queries.push(...division.updates)
  if (!policyChange) return { queries, matchIds: ids }
  const summary: Record<string, SeasonPolicyScopeSummary> = {}
  for (const scope of [...new Set([...output.ratings.values()].map(rating => rating.mode))].sort()) {
    const after = [...output.ratings.values()].filter(rating => rating.mode === scope)
    const bands = after.map(rating => {
      const before = control.ratings.get(key(rating))
      return before ? publicRatingRank(rating.publicRating).minimum - publicRatingRank(before.publicRating).minimum : 0
    })
    const compared = {
      before: scopeAverage(control.ratings.values(), scope),
      after: scopeAverage(output.ratings.values(), scope),
    }
    summary[scope] = {
      chains: after.length,
      comparedChains: compared.after.count,
      meanBefore: compared.before.mean,
      meanAfter: compared.after.mean,
      rankUp: bands.filter(change => change > 0).length,
      rankDown: bands.filter(change => change < 0).length,
    }
  }
  const savedPeaks = new Map(
    (await db.select().from(seasonPeakDivisionRanks).where(eq(seasonPeakDivisionRanks.seasonId, seasonId))).map(row => [
      row.playerId,
      row.minimum,
    ]),
  )
  const peaks = { dropped: 0, raised: 0, unchanged: 0 }
  const globals = [...output.ratings.values()].filter(rating => rating.mode === 'global')
  for (const rating of globals) {
    if (rating.seasonGames === 0) continue
    const rebuilt = output.peaks.get(rating.playerId)
    const minimum = rebuilt ? PUBLIC_RATING_BANDS[rebuilt.index]!.minimum : null
    const saved = savedPeaks.get(rating.playerId) ?? null
    if (minimum === saved) peaks.unchanged++
    else if (saved != null && (minimum == null || minimum < saved)) peaks.dropped++
    else peaks.raised++
  }
  return {
    queries,
    matchIds: ids,
    policy: {
      summary,
      peaks,
      players: globals.map(rating => ({
        playerId: rating.playerId,
        rating: rating.publicRating,
        effectiveGames: rating.effectiveGames,
        seasonGames: rating.seasonGames,
      })),
      modeRatings: [...output.ratings.values()]
        .filter(rating => isCombinedRatingMode(rating.mode))
        .map(rating => ({
          playerId: rating.playerId,
          mode: rating.mode,
          rating: rating.publicRating,
          effectiveGames: rating.effectiveGames,
        })),
      ...(openingInputs ? { opening: openingInputs } : {}),
    },
  }
}

type SeedRow = typeof publicRatingSeeds.$inferSelect
type EventRow = typeof playerRatingEvents.$inferSelect
type ReplayedRating = RatingCheckpoint

const chainKey = (row: { playerId: string; mode: string }) => `${row.playerId}:${row.mode}`

/** Average RP and chain count over a scope's chains with enough season games to compare. */
function scopeAverage(
  ratings: Iterable<{ mode: string; seasonGames: number; publicRating: number }>,
  scope: string,
): { count: number; mean: number | null } {
  let count = 0
  let total = 0
  for (const rating of ratings) {
    if (rating.mode !== scope || rating.seasonGames < POLICY_COMPARISON_MIN_GAMES) continue
    count++
    total += rating.publicRating
  }
  return { count, mean: count ? total / count : null }
}

/** The stored engine state of a combined chain, checked. Red Death has none. */
function chainEngineState(
  scope: string,
  value: unknown,
  sharedMode = false,
  placement = false,
): SeasonGlobalState | SeasonModeState | null {
  if (placement && (scope === 'global' || isCombinedRatingMode(scope))) return readPlacementState(value)
  if (scope === 'global') return readGlobalEngineState(value)
  return isCombinedRatingMode(scope) ? readModeEngineState(value, sharedMode) : null
}

function isCombinedRatingPolicy(policy: SeasonRatingPolicy): boolean {
  return policy === PLACEMENT_POLICY || policy === COMBINED_RATING_POLICY || policy === MODE_RATING_POLICY
}

/** The rules of a scope that is still on the older hidden rating. */
function legacyRatingPolicy(policy: SeasonRatingPolicy): RatingPolicy {
  if (policy === 'rp-v3' || policy === 'rp-v4') return policy
  throw new Error('This season scope uses the combined rank.')
}

function sameEngineState(a: unknown, b: unknown): boolean {
  if (a == null || b == null) return a == null && b == null
  const left = a as Record<string, number>
  const right = b as Record<string, number>
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every(field => sameReplayNumber(left[field]!, right[field]!))
}

function combinedOpeningSeed(seed: SeedRow, opening: OpeningState, hybridModes: boolean): SeedRow {
  if (seed.mode !== 'global' && !isCombinedRatingMode(seed.mode)) return seed
  if (seed.mode === 'global' || !hybridModes)
    return { ...seed, ...sharedOpeningFields(opening, seed.playerId, seed.mode) }
  const own = opening.modes.get(chainKey(seed))
  const state = own ?? combinedModePrior()
  const fields = modeStateColumns(opening.global.get(seed.playerId) ?? combinedGlobalPrior(), state)
  return {
    ...seed,
    rating: fields.publicRating,
    hiddenMu: fields.mu,
    hiddenSigma: fields.sigma,
    seedVersion: own ? MODE_OPENING_SEED_VERSION : newPlayerSeedVersion(hybridRankScopePolicy(seed.mode)),
    engineState: state,
  }
}

/**
 * A mode seed of a combined season back on rp-v3: the opening seed the season opened with, or the newcomer seed.
 * The rp-v3 opening is rebuilt from the previous-season rating the seed kept. The hybrid state stays for the
 * overall rating. Seeds added only for the hybrid opening start as newcomers. Other scopes are unchanged.
 */
export function independentModeSeed(
  seed: SeedRow,
  calibrations: ReadonlyMap<string, PublicRatingCalibration>,
  resetFactor: number,
): SeedRow {
  if (!isCombinedRatingMode(seed.mode)) return seed
  if (
    !seed.engineState ||
    ![MODE_OPENING_SEED_VERSION, newPlayerSeedVersion(MODE_RATING_POLICY)].includes(seed.seedVersion)
  )
    throw new Error('A mode seed is not on the hybrid rating.')
  const addedForHybrid =
    seed.seedVersion === MODE_OPENING_SEED_VERSION &&
    seed.sourceMu === seed.hiddenMu &&
    seed.sourceSigma === seed.hiddenSigma &&
    seed.sourceHiddenScore === seed.hiddenMu &&
    seed.closingTier == null &&
    seed.guardReason == null &&
    Object.keys(seed.evidence).length === 0
  if (seed.sourceSeasonId == null || addedForHybrid) {
    const fresh = newPlayerSeedFields(seed.playerId, seed.mode, 'rp-v3')
    return { ...seed, ...fresh }
  }
  if (seed.closingTier != null || (seed.guardReason != null && seed.guardReason !== 'unqualified'))
    throw new Error('A mode seed has an overall opening rule.')
  const calibration = calibrations.get(seed.calibrationVersion)
  if (!calibration || calibration.scope !== seed.mode) throw new Error('A mode seed has no calibration of its own.')
  const opening = publicOpeningSeed({
    qualified: seed.guardReason !== 'unqualified',
    hiddenScore: seed.sourceHiddenScore,
    calibration,
    closingTier: null,
  })
  const hidden = seasonReset(seed.sourceMu, seed.sourceSigma, resetFactor)
  return {
    ...seed,
    rating: opening.rating,
    hiddenMu: hidden.mu,
    hiddenSigma: hidden.sigma,
    seedVersion: opening.seedVersion,
  }
}

const policyEventFields = [...eventFields, 'teamSize', 'opponentRating'] as const
const policyFloatingFields = new Set<string>([...floatingReplayFields, 'opponentRating'])

function eventChanged(event: typeof playerRatingEvents.$inferInsert, old: EventRow): boolean {
  return policyEventFields.some(field =>
    policyFloatingFields.has(field)
      ? // Overall events have no opponent fields, which the database stores as null.
        !sameReplayNumber((event[field] ?? null) as number | null, old[field] as number | null)
      : storedEventValue(event[field]) !== storedEventValue(old[field]),
  )
}

/** Writes for a season's policy change: the new settings and seeds, then only the rows whose values changed. */
function preparePolicyChangeWrites(input: {
  db: Database
  change: SeasonPolicyChange
  seasonId: string
  now: number
  configurations: Array<typeof seasonRatingConfigurations.$inferSelect>
  seeds: SeedRow[]
  /** The stored seeds after the change, in the same order. */
  newSeeds: SeedRow[]
  /** Mode seeds for previous-season games that had none. */
  insertedSeeds: SeedRow[]
  seedCount: number
  states: Array<typeof seasonRatingStates.$inferSelect>
  liveRows: Array<typeof playerRatings.$inferSelect>
  output: {
    ratings: Map<string, ReplayedRating>
    rebuilt: Array<typeof playerRatingEvents.$inferInsert>
    checkpoints: Array<{ matchId: string; summary: RatingCheckpoint }>
  }
  originalEvents: ReadonlyMap<string, EventRow>
  eventKey: (row: { matchId: string; playerId: string; mode: string }) => string
  compile: boolean
}): { queries: DbBatchItem[]; changedChains: Set<string> } {
  const { db, seasonId, now, output } = input
  const independent = input.change.ratingPolicy === 'independent-modes'
  const placement = input.change.ratingPolicy === 'placement'
  const modesOnly = !placement && input.change.ratingPolicy !== 'combined'
  const hybridModes = !!input.change.hybridModes
  const targetPolicy = placement
    ? placementRankScopePolicy
    : independent
      ? independentRankScopePolicy
      : hybridModes
        ? hybridRankScopePolicy
        : combinedRankScopePolicy
  const sourcePolicy = independent
    ? hybridRankScopePolicy
    : modesOnly || placement
      ? independentRankScopePolicy
      : () => 'rp-v3'
  const queries: DbBatchItem[] = queryList(input.compile, [
    seasonSourceGuard(
      db,
      sql`(select count(*) from ${publicRatingSeeds} where ${publicRatingSeeds.seasonId} = ${seasonId}) = ${input.seedCount}
      and (select count(*) from ${seasonRatingConfigurations} where ${seasonRatingConfigurations.seasonId} = ${seasonId}) = ${input.configurations.length}
      and (select count(*) from ${seasonRatingConfigurations} where ${seasonRatingConfigurations.seasonId} = ${seasonId}
        and ${seasonRatingConfigurations.ratingPolicy} = (select json_extract(value, '$.policy') from json_each(${JSON.stringify(
          input.configurations.map(row => ({ mode: row.mode, policy: sourcePolicy(row.mode) })),
        )}) where json_extract(value, '$.mode') = ${seasonRatingConfigurations.mode})) = ${input.configurations.length}`,
    ),
  ])
  // The scope settings switch first: opening seeds can only change in a scope that already uses the new rules.
  // Shared modes require the overall switch first. The historical hybrid switch required the reverse order.
  for (const row of [...input.configurations].sort(
    (a, b) => (hybridModes ? 1 : -1) * (Number(a.mode === 'global') - Number(b.mode === 'global')),
  )) {
    const ratingPolicy = targetPolicy(row.mode)
    if (ratingPolicy === row.ratingPolicy) continue
    queries.push(
      seasonSourceGuard(
        db,
        sql`exists(select 1 from ${seasonRatingConfigurations} where ${seasonRatingConfigurations.seasonId} = ${seasonId}
      and ${seasonRatingConfigurations.mode} = ${row.mode} and ${seasonRatingConfigurations.ratingPolicy} = ${row.ratingPolicy}
      and ${seasonRatingConfigurations.publicRatingOffset} = ${row.publicRatingOffset})`,
      ),
      db
        .update(seasonRatingConfigurations)
        .set({ ratingPolicy, publicRatingOffset: 0 })
        .where(and(eq(seasonRatingConfigurations.seasonId, seasonId), eq(seasonRatingConfigurations.mode, row.mode))),
    )
  }
  input.seeds.forEach((old, index) => {
    const next = input.newSeeds[index]!
    if (chainKey(next) !== chainKey(old)) throw new Error('Recalculated seeds are out of order.')
    if (next === old) return
    queries.push(
      seasonSourceGuard(
        db,
        modesOnly || placement
          ? sql`exists(select 1 from ${publicRatingSeeds} where ${publicRatingSeeds.seasonId} = ${seasonId}
      and ${publicRatingSeeds.playerId} = ${old.playerId} and ${publicRatingSeeds.mode} = ${old.mode}
      and ${publicRatingSeeds.rating} = ${old.rating} and ${publicRatingSeeds.hiddenMu} = ${old.hiddenMu}
      and ${publicRatingSeeds.hiddenSigma} = ${old.hiddenSigma} and ${publicRatingSeeds.seedVersion} = ${old.seedVersion}
      and ${publicRatingSeeds.sourceMu} = ${old.sourceMu} and ${publicRatingSeeds.sourceSigma} = ${old.sourceSigma}
      and ${publicRatingSeeds.sourceHiddenScore} = ${old.sourceHiddenScore}
      and ${publicRatingSeeds.engineState} is not null)`
          : sql`exists(select 1 from ${publicRatingSeeds} where ${publicRatingSeeds.seasonId} = ${seasonId}
      and ${publicRatingSeeds.playerId} = ${old.playerId} and ${publicRatingSeeds.mode} = ${old.mode}
      and ${publicRatingSeeds.rating} = ${old.rating} and ${publicRatingSeeds.hiddenMu} = ${old.hiddenMu}
      and ${publicRatingSeeds.hiddenSigma} = ${old.hiddenSigma} and ${publicRatingSeeds.seedVersion} = ${old.seedVersion}
      and ${publicRatingSeeds.engineState} is null)`,
      ),
      db
        .update(publicRatingSeeds)
        .set(
          independent
            ? {
                rating: next.rating,
                hiddenMu: next.hiddenMu,
                hiddenSigma: next.hiddenSigma,
                sourceMu: next.sourceMu,
                sourceSigma: next.sourceSigma,
                sourceHiddenScore: next.sourceHiddenScore,
                seedVersion: next.seedVersion,
              }
            : {
                rating: next.rating,
                hiddenMu: next.hiddenMu,
                hiddenSigma: next.hiddenSigma,
                seedVersion: next.seedVersion,
                engineState: next.engineState,
              },
        )
        .where(
          and(
            eq(publicRatingSeeds.seasonId, seasonId),
            eq(publicRatingSeeds.playerId, old.playerId),
            eq(publicRatingSeeds.mode, old.mode),
          ),
        ),
    )
  })
  for (const seed of input.insertedSeeds)
    queries.push(
      seasonSourceGuard(
        db,
        sql`not exists(select 1 from ${publicRatingSeeds} where ${publicRatingSeeds.seasonId} = ${seasonId}
      and ${publicRatingSeeds.playerId} = ${seed.playerId} and ${publicRatingSeeds.mode} = ${seed.mode})`,
      ),
      db.insert(publicRatingSeeds).values(seed),
    )

  const changedEvents = output.rebuilt.filter(event => {
    const old = input.originalEvents.get(input.eventKey(event))
    return !old || eventChanged(event, old)
  })
  // Red Death games no longer move the overall rating, so their old overall events are removed.
  const rebuiltKeys = new Set(output.rebuilt.map(event => input.eventKey(event)))
  const droppedEvents = [...input.originalEvents.values()].filter(old => !rebuiltKeys.has(input.eventKey(old)))
  if (droppedEvents.some(old => old.mode !== 'global'))
    throw new Error('The recalculation would remove mode rating history.')
  if (placement && (droppedEvents.length || changedEvents.some(event => event.mode === 'red-death')))
    throw new Error('Placement cannot drop events or change Red Death history.')
  if (modesOnly && (droppedEvents.length || changedEvents.some(event => !isCombinedRatingMode(event.mode))))
    throw new Error('Changing mode ratings would change the overall or Red Death rating history.')
  const deletedEvents = [...changedEvents, ...droppedEvents]
  for (let offset = 0; offset < deletedEvents.length; offset += 100) {
    const pairs = JSON.stringify(
      deletedEvents.slice(offset, offset + 100).map(event => [event.matchId, event.playerId, event.mode]),
    )
    queries.push(
      db
        .delete(playerRatingEvents)
        .where(
          sql`(${playerRatingEvents.matchId}, ${playerRatingEvents.playerId}, ${playerRatingEvents.mode}) in (select json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]') from json_each(${pairs}))`,
        ),
    )
  }
  for (let offset = 0; offset < droppedEvents.length; offset += 100) {
    const keys = JSON.stringify(
      droppedEvents.slice(offset, offset + 100).map(event => [event.matchId, event.playerId, event.mode]),
    )
    queries.push(
      db
        .delete(seasonRatingCheckpoints)
        .where(
          and(
            eq(seasonRatingCheckpoints.seasonId, seasonId),
            sql`(${seasonRatingCheckpoints.matchId}, ${seasonRatingCheckpoints.playerId}, ${seasonRatingCheckpoints.mode}) in (select json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]') from json_each(${keys}))`,
          ),
        ),
    )
  }
  // Every checkpoint is rewritten: a correction later restores the engine state from them.
  // Mode-only changes leave the overall and Red Death checkpoints as they are.
  const checkpoints = modesOnly
    ? output.checkpoints.filter(checkpoint => isCombinedRatingMode(checkpoint.summary.mode))
    : placement
      ? output.checkpoints.filter(checkpoint => checkpoint.summary.mode !== 'red-death')
      : output.checkpoints
  for (let offset = 0; offset < checkpoints.length; offset += 50)
    queries.push(writeRatingCheckpoints(db, seasonId, checkpoints.slice(offset, offset + 50)))
  for (const event of changedEvents) {
    queries.push(db.insert(playerRatingEvents).values({ ...event, updatedAt: now }))
    if (event.mode !== 'global')
      queries.push(
        db
          .update(matchParticipants)
          .set({
            ratingBeforeMu: event.ratingBeforeMu,
            ratingBeforeSigma: event.ratingBeforeSigma,
            ratingAfterMu: event.ratingAfterMu,
            ratingAfterSigma: event.ratingAfterSigma,
          })
          .where(and(eq(matchParticipants.matchId, event.matchId), eq(matchParticipants.playerId, event.playerId))),
      )
  }

  const changedChains = new Set<string>()
  const statesByKey = new Map(input.states.map(state => [chainKey(state), state]))
  for (const rating of output.ratings.values()) {
    const previous = statesByKey.get(chainKey(rating))
    const stateChanged =
      !previous ||
      !sameReplayNumber(previous.mu, rating.mu) ||
      !sameReplayNumber(previous.sigma, rating.sigma) ||
      !sameReplayNumber(previous.publicRating, rating.publicRating) ||
      !samePublicRatingDecay(previous.publicDecay, rating.publicDecay) ||
      previous.seasonGames !== rating.seasonGames ||
      previous.seasonWins !== rating.seasonWins ||
      previous.lastPlayedAt !== rating.lastPlayedAt ||
      evidenceKeys.some(field => (previous.evidence[field] ?? 0) !== rating[field]) ||
      !sameEngineState(previous.engineState, rating.engineState)
    if (!stateChanged) continue
    if (placement && rating.mode === 'red-death') throw new Error('Placement cannot change a Red Death rating.')
    if (modesOnly && !isCombinedRatingMode(rating.mode))
      throw new Error('Changing mode ratings would change the overall or Red Death rating.')
    changedChains.add(chainKey(rating))
    if (!previous) {
      // A mode seed added from previous-season games starts its season state and live row here.
      if (input.liveRows.some(row => chainKey(row) === chainKey(rating)))
        throw new Error('A new mode rating already has a live rating row.')
      queries.push(
        seasonSourceGuard(
          db,
          sql`not exists(select 1 from ${seasonRatingStates} where ${seasonRatingStates.seasonId} = ${seasonId}
      and ${seasonRatingStates.playerId} = ${rating.playerId} and ${seasonRatingStates.mode} = ${rating.mode})`,
        ),
        seasonSourceGuard(
          db,
          sql`not exists(select 1 from ${playerRatings} where ${playerRatings.playerId} = ${rating.playerId} and ${playerRatings.mode} = ${rating.mode})`,
        ),
      )
    }
    const { seasonGames, seasonWins, engineState, ...summary } = rating
    const state = {
      seasonId,
      playerId: rating.playerId,
      mode: rating.mode,
      mu: rating.mu,
      sigma: rating.sigma,
      publicRating: rating.publicRating,
      publicDecay: rating.publicDecay,
      seasonGames,
      seasonWins,
      evidence: Object.fromEntries(evidenceKeys.map(field => [field, rating[field]])),
      lastPlayedAt: rating.lastPlayedAt,
      revision: (previous?.revision ?? 0) + 1,
      updatedAt: now,
      engineState: engineState ?? null,
    }
    queries.push(
      db
        .insert(seasonRatingStates)
        .values(state)
        .onConflictDoUpdate({
          target: [seasonRatingStates.seasonId, seasonRatingStates.playerId, seasonRatingStates.mode],
          set: state,
        }),
      db
        .insert(playerRatings)
        .values(summary)
        .onConflictDoUpdate({ target: [playerRatings.playerId, playerRatings.mode], set: summary }),
    )
  }
  return { queries, changedChains }
}
