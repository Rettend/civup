import type { LadderTierSummary } from './rank.ts'
import type { Database } from '@civup/db'
import type { CompetitiveTier, LeaderboardMode } from '@civup/game'
import type {
  PlacementForecast,
  PublicRatingCalibration,
  PublicRatingDecayState,
  RatingPolicy,
  RatingSkill,
} from '@civup/rating'
import { and, desc, eq, getTableColumns, inArray, sql } from 'drizzle-orm'
import {
  leaderboardDecaySchedules,
  playerRatings,
  publicRatingCalibrations,
  seasonPeakDivisionRanks,
  seasonPeakRanks,
  seasonRatingConfigurations,
  seasonRatingStates,
  seasons,
} from '@civup/db'
import { LEADERBOARD_MODES } from '@civup/game'
import { COMBINED_RATING_MODES, PUBLIC_RATING_BANDS } from '@civup/rating'
import { kvMdelete, kvMget, kvMput } from '../kv/batch.ts'
import { seasonEffectiveGames } from '../player/provisional.ts'
import { isCombinedRatingMode } from '../season/combined-state.ts'
import { projectPublicRatingDecay } from '../season/decay.ts'
import { isForecastState, loadSharedSkills } from '../season/rating-skill.ts'
import { OVERALL_LEADERBOARD_SNAPSHOT_KEY, rebuildOverallLeaderboardSnapshot } from './overall.ts'
import {
  BOARD_SEASON_GAMES,
  boardSeasonGames,
  ladderBand,
  LEADING_TIER_COUNT,
  orderLadderRows,
  summarizeLadderTiers,
} from './rank.ts'

export interface LeaderboardSnapshotRow {
  playerId: string
  mode: LeaderboardMode
  mu: number
  sigma: number
  gamesPlayed: number
  wins: number
  lastPlayedAt: number | null
  publicRating?: number
  placement?: boolean
  seasonGames?: number
  seasonEffectiveGames?: number
  seasonWins?: number
  /** Rated games this season a position needs, from the snapshot. */
  seasonGamesMinimum?: number
  /** Lifetime effective games. Missing in older snapshots. */
  effectiveGames?: number
  pastRanks?: Array<{ seasonNumber: number; tier: CompetitiveTier; label?: string; division?: number }>
  /** Current RP ladders only: the division minimum this ladder alone gives, or null when it gives none yet. */
  rankMinimum?: number | null
  publicDecay?: PublicRatingDecayState | null
}

/** How this ladder's season scope turns a game into rating and RP changes. */
export interface LeaderboardRatingRules {
  ratingPolicy: RatingPolicy
  publicRatingOffset: number
  formulaVersion: string
  calibration: PublicRatingCalibration
}

export interface LeaderboardModeSnapshot {
  mode: LeaderboardMode
  updatedAt: number
  rows: LeaderboardSnapshotRow[]
  ratingSystem: 'rp'
  publicReadsEnabled: boolean
  seasonNumber?: number
  /** Absent when the season has no configuration for this ladder, or there is no season. */
  ratingRules?: LeaderboardRatingRules
  nextDecayAt?: number
  pastRanksByPlayerId?: Record<string, NonNullable<LeaderboardSnapshotRow['pastRanks']>>
  /** Players per tier on this ladder, from the top tier down. Only on current RP ladders, once rebuilt. */
  tierCounts?: LadderTierSummary['tierCounts']
  /** The tier of positions 1 to 50, in position order. */
  leadingTiers?: LadderTierSummary['leadingTiers']
  /** Rated games this season a position needs; 0 when the board has no such minimum. */
  seasonGamesMinimum?: number
  /** Overall skills for lobby win chance, including players with no games in this mode. */
  placement?: PlacementForecast
  skillsByPlayerId?: Record<string, RatingSkill>
}

/** A row as read from D1: the snapshot row and the inputs of its ladder tier. Only the snapshot row is stored. */
interface LeaderboardSourceRow extends LeaderboardSnapshotRow {
  engineState: unknown
  effectiveGames: number
}

interface StoredLeaderboardModeSnapshot {
  version?: unknown
  updatedAt?: unknown
  rows?: unknown
  ratingSystem?: unknown
  publicReadsEnabled?: unknown
  seasonNumber?: unknown
  ratingRules?: unknown
  nextDecayAt?: unknown
  pastRanksByPlayerId?: unknown
  tierCounts?: unknown
  leadingTiers?: unknown
  seasonGamesMinimum?: unknown
  placement?: unknown
  skillsByPlayerId?: unknown
}

const LEADERBOARD_MODE_SNAPSHOT_KEY_PREFIX = 'leaderboard:snapshot:'
const LEADERBOARD_MODE_SNAPSHOT_VERSION = 8
/** Saved while modes shared the combined rating. They load until the next rebuild replaces them. */
const PREVIOUS_LEADERBOARD_MODE_SNAPSHOT_VERSION = 6
const SHARED_LEADERBOARD_MODE_SNAPSHOT_MS = 10_000

interface SharedLeaderboardModeSnapshot {
  snapshot: LeaderboardModeSnapshot | null
  expiresAt: number
}

/** Parsed boards only, never pending loads: a Worker request cannot safely wait on another request's read. */
const sharedSnapshots = new WeakMap<KVNamespace, Map<LeaderboardMode, SharedLeaderboardModeSnapshot>>()

export function leaderboardModeSnapshotKey(mode: LeaderboardMode): string {
  return `${LEADERBOARD_MODE_SNAPSHOT_KEY_PREFIX}${mode}`
}

export async function ensureLeaderboardModeSnapshot(
  db: Database,
  kv: KVNamespace,
  mode: LeaderboardMode,
): Promise<LeaderboardModeSnapshot> {
  const snapshots = await ensureLeaderboardModeSnapshots(db, kv, [mode])
  return snapshots.get(mode) ?? buildLeaderboardModeSnapshot(mode, [], Date.now(), await loadSnapshotEra(db, null))
}

export async function ensureLeaderboardModeSnapshots(
  db: Database,
  kv: KVNamespace,
  modes: readonly LeaderboardMode[] = LEADERBOARD_MODES,
): Promise<Map<LeaderboardMode, LeaderboardModeSnapshot>> {
  const requestedModes = [...new Set(modes.filter(isLeaderboardMode))]
  if (requestedModes.length === 0) return new Map()

  const snapshots = await getStoredLeaderboardModeSnapshots(kv, requestedModes)
  const missingModes = requestedModes.filter(mode => !snapshots.has(mode))

  if (missingModes.length === 0) return snapshots

  const latest = await loadLatestSeason(db)
  const rowsByMode = await listLeaderboardModeRowsFromD1ByModes(db, missingModes, Date.now(), latest)

  const era = await loadSnapshotEra(db, latest)
  const skillsFor = await loadSnapshotSkills(db, missingModes)
  const rebuilt = missingModes.map(mode =>
    buildLeaderboardModeSnapshot(mode, rowsByMode.get(mode) ?? [], Date.now(), era, skillsFor(mode)),
  )

  await saveDecaySchedules(db, rebuilt)
  await setLeaderboardModeSnapshots(kv, rebuilt)
  for (const snapshot of rebuilt) {
    snapshots.set(snapshot.mode, snapshot)
  }

  return snapshots
}

export async function getStoredLeaderboardModeSnapshot(
  kv: KVNamespace,
  mode: LeaderboardMode,
): Promise<LeaderboardModeSnapshot | null> {
  const snapshots = await getStoredLeaderboardModeSnapshots(kv, [mode])
  return snapshots.get(mode) ?? null
}

export async function getStoredLeaderboardModeSnapshots(
  kv: KVNamespace,
  modes: readonly LeaderboardMode[] = LEADERBOARD_MODES,
): Promise<Map<LeaderboardMode, LeaderboardModeSnapshot>> {
  const requestedModes = [...new Set(modes.filter(isLeaderboardMode))]
  if (requestedModes.length === 0) return new Map()

  const rawSnapshots = await kvMget(
    kv,
    requestedModes.map(mode => ({
      key: leaderboardModeSnapshotKey(mode),
      type: 'json',
    })),
  )

  const snapshots = new Map<LeaderboardMode, LeaderboardModeSnapshot>()
  for (let index = 0; index < requestedModes.length; index++) {
    const mode = requestedModes[index]
    if (!mode) continue

    const snapshot = normalizeLeaderboardModeSnapshot(mode, rawSnapshots[index])
    if (!snapshot) continue
    snapshots.set(mode, snapshot)
  }

  return snapshots
}

/** For lobby views: the board may be a few seconds old and must not be changed. */
export async function getSharedLeaderboardModeSnapshot(
  kv: KVNamespace,
  mode: LeaderboardMode,
): Promise<LeaderboardModeSnapshot | null> {
  const shared = sharedSnapshotsFor(kv)
  const before = shared.get(mode)
  if (before && before.expiresAt > Date.now()) return before.snapshot

  const snapshot = await getStoredLeaderboardModeSnapshot(kv, mode)
  // A write or another load finished first, so its entry stays.
  const current = shared.get(mode)
  if (current !== before) return current?.snapshot ?? snapshot
  if (snapshot) shared.set(mode, { snapshot, expiresAt: Date.now() + SHARED_LEADERBOARD_MODE_SNAPSHOT_MS })
  else shared.delete(mode)
  return snapshot
}

function sharedSnapshotsFor(kv: KVNamespace): Map<LeaderboardMode, SharedLeaderboardModeSnapshot> {
  let shared = sharedSnapshots.get(kv)
  if (!shared) sharedSnapshots.set(kv, (shared = new Map()))
  return shared
}

export async function rebuildLeaderboardModeSnapshot(
  db: Database,
  kv: KVNamespace,
  mode: LeaderboardMode,
  updatedAt = Date.now(),
): Promise<LeaderboardModeSnapshot> {
  const snapshot = await buildLeaderboardModeSnapshotFromD1(db, mode, updatedAt)
  await setLeaderboardModeSnapshots(kv, [snapshot])
  await rebuildOverallWith(db, kv, [mode], updatedAt)
  return snapshot
}

/** Rebuilds the stored standings of several modes from D1 in one pass. */
export async function rebuildLeaderboardModeSnapshots(
  db: Database,
  kv: KVNamespace,
  modes: readonly LeaderboardMode[] = LEADERBOARD_MODES,
  updatedAt = Date.now(),
): Promise<Map<LeaderboardMode, LeaderboardModeSnapshot>> {
  const snapshots = await buildLeaderboardModeSnapshotsFromD1(db, modes, updatedAt)
  await setLeaderboardModeSnapshots(kv, [...snapshots.values()])
  await rebuildOverallWith(db, kv, modes, updatedAt)
  return snapshots
}

/** Results in Duel, Duo, Squad and FFA also move the combined leaderboard. */
async function rebuildOverallWith(
  db: Database,
  kv: KVNamespace,
  modes: readonly LeaderboardMode[],
  updatedAt: number,
): Promise<void> {
  if (!modes.some(mode => COMBINED_RATING_MODES.includes(mode as (typeof COMBINED_RATING_MODES)[number]))) return
  await rebuildOverallLeaderboardSnapshot(db, kv, updatedAt)
}

export async function buildLeaderboardModeSnapshotFromD1(
  db: Database,
  mode: LeaderboardMode,
  updatedAt = Date.now(),
): Promise<LeaderboardModeSnapshot> {
  const latest = await loadLatestSeason(db)
  const rows = await listLeaderboardModeRowsFromD1(db, mode, updatedAt, latest)
  const snapshot = buildLeaderboardModeSnapshot(
    mode,
    rows,
    updatedAt,
    await loadSnapshotEra(db, latest),
    (await loadSnapshotSkills(db, [mode]))(mode),
  )
  await saveDecaySchedules(db, [snapshot])
  return snapshot
}

export async function buildLeaderboardModeSnapshotsFromD1(
  db: Database,
  modes: readonly LeaderboardMode[] = LEADERBOARD_MODES,
  updatedAt = Date.now(),
): Promise<Map<LeaderboardMode, LeaderboardModeSnapshot>> {
  const requestedModes = [...new Set(modes.filter(isLeaderboardMode))]
  const latest = await loadLatestSeason(db)
  const rowsByMode = await listLeaderboardModeRowsFromD1ByModes(db, requestedModes, updatedAt, latest)
  const era = await loadSnapshotEra(db, latest)
  const skillsFor = await loadSnapshotSkills(db, requestedModes)
  const snapshots = requestedModes.map(mode =>
    buildLeaderboardModeSnapshot(mode, rowsByMode.get(mode) ?? [], updatedAt, era, skillsFor(mode)),
  )
  await saveDecaySchedules(db, snapshots)
  return new Map(snapshots.map(snapshot => [snapshot.mode, snapshot]))
}

type SnapshotSkills = Pick<LeaderboardModeSnapshot, 'skillsByPlayerId' | 'placement'>

/** The combined rating states are the same for every mode that uses them, so they are read once. */
async function loadSnapshotSkills(
  db: Database,
  modes: readonly LeaderboardMode[],
): Promise<(mode: LeaderboardMode) => SnapshotSkills> {
  const combinedMode = modes.find(isCombinedRatingMode)
  const shared = combinedMode ? await loadSharedSkills(db, combinedMode) : null
  return mode => {
    if (!shared || !isCombinedRatingMode(mode)) return {}
    const { placement, skillsByPlayerId } = shared
    if (placement) return { placement: { ...placement, statesByPlayerId: { ...placement.statesByPlayerId } } }
    return skillsByPlayerId.size ? { skillsByPlayerId: Object.fromEntries(skillsByPlayerId) } : {}
  }
}

async function saveDecaySchedules(db: Database, snapshots: readonly LeaderboardModeSnapshot[]) {
  if (!snapshots.length) return
  await db
    .insert(leaderboardDecaySchedules)
    .values(
      snapshots.map(snapshot => ({
        mode: snapshot.mode,
        nextDecayAt: sql<
          number | null
        >`case when exists(select 1 from seasons where active = 1 and rating_system = 'rp') then ${snapshot.nextDecayAt ?? null} else null end`,
        updatedAt: snapshot.updatedAt,
      })),
    )
    .onConflictDoUpdate({
      target: leaderboardDecaySchedules.mode,
      set: { nextDecayAt: sql`excluded.next_decay_at`, updatedAt: sql`excluded.updated_at` },
      setWhere: sql`excluded.updated_at >= ${leaderboardDecaySchedules.updatedAt}`,
    })
}

type SnapshotSeason = typeof seasons.$inferSelect | null

/** The running season, or else the most recent one. */
async function loadLatestSeason(db: Database): Promise<SnapshotSeason> {
  const [season] = await db.select().from(seasons).orderBy(desc(seasons.active), desc(seasons.startsAt)).limit(1)
  return season ?? null
}

async function loadSnapshotEra(
  db: Database,
  latest: SnapshotSeason,
): Promise<
  Pick<LeaderboardModeSnapshot, 'ratingSystem' | 'publicReadsEnabled' | 'seasonNumber' | 'pastRanksByPlayerId'> & {
    ratingRulesByMode: Map<string, LeaderboardRatingRules>
    seasonGamesMinimum: number
  }
> {
  // Without any season there is nothing hidden to protect, so the (empty) ladders are public.
  if (!latest) {
    return {
      ratingSystem: 'rp',
      publicReadsEnabled: true,
      pastRanksByPlayerId: {},
      ratingRulesByMode: new Map(),
      seasonGamesMinimum: 0,
    }
  }
  const configurations = await db
    .select({
      mode: seasonRatingConfigurations.mode,
      ratingPolicy: seasonRatingConfigurations.ratingPolicy,
      publicRatingOffset: seasonRatingConfigurations.publicRatingOffset,
      formulaVersion: seasonRatingConfigurations.formulaVersion,
      calibration: publicRatingCalibrations.calibration,
    })
    .from(seasonRatingConfigurations)
    .innerJoin(
      publicRatingCalibrations,
      eq(publicRatingCalibrations.version, seasonRatingConfigurations.calibrationVersion),
    )
    .where(eq(seasonRatingConfigurations.seasonId, latest.id))
  const ratingRulesByMode = new Map<string, LeaderboardRatingRules>()
  for (const row of configurations) {
    const rules = normalizeRatingRules(row)
    if (rules) ratingRulesByMode.set(row.mode, rules)
  }
  const closed = await db
    .select({ id: seasons.id, seasonNumber: seasons.seasonNumber })
    .from(seasons)
    .where(eq(seasons.active, false))
    .orderBy(desc(seasons.seasonNumber))
    .limit(8)
  const historical = closed.length
    ? await db
        .select({
          playerId: seasonPeakRanks.playerId,
          seasonId: seasonPeakRanks.seasonId,
          tier: seasonPeakRanks.tier,
          minimum: seasonPeakDivisionRanks.minimum,
        })
        .from(seasonPeakRanks)
        .leftJoin(
          seasonPeakDivisionRanks,
          and(
            eq(seasonPeakDivisionRanks.seasonId, seasonPeakRanks.seasonId),
            eq(seasonPeakDivisionRanks.playerId, seasonPeakRanks.playerId),
          ),
        )
        .where(
          inArray(
            seasonPeakRanks.seasonId,
            closed.map(season => season.id),
          ),
        )
    : []
  const pastRanksByPlayerId: NonNullable<LeaderboardModeSnapshot['pastRanksByPlayerId']> = {}
  for (const row of historical) {
    const ranks = pastRanksByPlayerId[row.playerId] ?? []
    ranks.push({
      seasonNumber: closed.find(season => season.id === row.seasonId)!.seasonNumber,
      tier: row.tier as CompetitiveTier,
      ...(row.minimum != null
        ? { division: PUBLIC_RATING_BANDS.find(band => band.minimum === row.minimum)?.division }
        : {}),
    })
    pastRanksByPlayerId[row.playerId] = ranks
  }
  for (const ranks of Object.values(pastRanksByPlayerId)) ranks.sort((a, b) => b.seasonNumber - a.seasonNumber)
  return {
    seasonNumber: latest.seasonNumber,
    pastRanksByPlayerId,
    ratingSystem: 'rp',
    publicReadsEnabled: latest.publicReadsEnabled,
    ratingRulesByMode,
    seasonGamesMinimum: boardSeasonGames(latest),
  }
}

export async function clearLeaderboardModeSnapshot(kv: KVNamespace, mode: LeaderboardMode): Promise<void> {
  await kvMdelete(kv, [leaderboardModeSnapshotKey(mode)])
  sharedSnapshotsFor(kv).set(mode, { snapshot: null, expiresAt: 0 })
}

export async function clearAllLeaderboardModeSnapshots(kv: KVNamespace): Promise<void> {
  await kvMdelete(kv, [
    ...LEADERBOARD_MODES.map(mode => leaderboardModeSnapshotKey(mode)),
    OVERALL_LEADERBOARD_SNAPSHOT_KEY,
  ])
  for (const mode of LEADERBOARD_MODES) sharedSnapshotsFor(kv).set(mode, { snapshot: null, expiresAt: 0 })
}

function buildLeaderboardModeSnapshot(
  mode: LeaderboardMode,
  rows: LeaderboardSourceRow[],
  updatedAt: number,
  { ratingRulesByMode, seasonGamesMinimum: seasonMinimum, ...era }: Awaited<ReturnType<typeof loadSnapshotEra>>,
  skills: SnapshotSkills = {},
): LeaderboardModeSnapshot {
  const ratingRules = skills.placement ? undefined : ratingRulesByMode.get(mode)
  if (skills.placement && mode !== 'ffa') {
    skills.placement.modeStatesByPlayerId = Object.fromEntries(
      rows.flatMap(row => (isForecastState(row.engineState) ? [[row.playerId, row.engineState]] : [])),
    )
  }
  const seasonGamesMinimum = mode === 'red-death' ? 0 : seasonMinimum
  const ladderRows = rows.map(row => ({
    ...row,
    ...(skills.placement ? { placement: true } : {}),
    ...(seasonGamesMinimum ? { seasonGamesMinimum } : {}),
  }))
  return {
    mode,
    updatedAt,
    ...era,
    seasonGamesMinimum,
    ...skills,
    ...(ratingRules ? { ratingRules } : {}),
    ...summarizeLadderTiers({ mode, ...era }, ladderRows),
    nextDecayAt: rows.some(row => row.publicDecay?.active)
      ? Math.min(
          ...rows.flatMap(row =>
            row.publicDecay?.active
              ? [row.publicDecay.bankUntil > updatedAt ? row.publicDecay.bankUntil : updatedAt + 86_400_000]
              : [],
          ),
        )
      : undefined,
    rows: ladderRows.map(row => ({
      placement: row.placement,
      ...(row.placement ? { seasonEffectiveGames: row.seasonEffectiveGames } : {}),
      ...(seasonGamesMinimum ? { seasonGamesMinimum } : {}),
      playerId: row.playerId,
      mode,
      mu: row.mu,
      sigma: row.sigma,
      gamesPlayed: row.gamesPlayed,
      wins: row.wins,
      lastPlayedAt: row.lastPlayedAt,
      ...(row.publicRating != null ? { publicRating: row.publicRating } : {}),
      seasonGames: row.seasonGames,
      seasonWins: row.seasonWins,
      effectiveGames: row.effectiveGames,
      pastRanks: row.pastRanks,
      ...(mode !== 'red-death' ? { rankMinimum: ladderBand(row)?.minimum ?? null } : {}),
    })),
  }
}

async function setLeaderboardModeSnapshots(
  kv: KVNamespace,
  snapshots: readonly LeaderboardModeSnapshot[],
): Promise<void> {
  if (snapshots.length === 0) return

  const entries = snapshots.map(snapshot => ({
    mode: snapshot.mode,
    key: leaderboardModeSnapshotKey(snapshot.mode),
    value: JSON.stringify({
      version: LEADERBOARD_MODE_SNAPSHOT_VERSION,
      updatedAt: snapshot.updatedAt,
      seasonNumber: snapshot.seasonNumber,
      ...(snapshot.ratingRules ? { ratingRules: snapshot.ratingRules } : {}),
      nextDecayAt: snapshot.nextDecayAt,
      pastRanksByPlayerId: snapshot.pastRanksByPlayerId,
      ...(snapshot.tierCounts ? { tierCounts: snapshot.tierCounts } : {}),
      ...(snapshot.leadingTiers ? { leadingTiers: snapshot.leadingTiers } : {}),
      seasonGamesMinimum: snapshot.seasonGamesMinimum ?? 0,
      placement: snapshot.placement,
      skillsByPlayerId: snapshot.skillsByPlayerId,
      ratingSystem: 'rp',
      publicReadsEnabled: snapshot.publicReadsEnabled,
      rows: snapshot.rows.map(row => ({
        playerId: row.playerId,
        mu: row.mu,
        sigma: row.sigma,
        gamesPlayed: row.gamesPlayed,
        wins: row.wins,
        lastPlayedAt: row.lastPlayedAt,
        ...(row.publicRating != null ? { publicRating: row.publicRating } : {}),
        seasonGames: row.seasonGames,
        seasonEffectiveGames: row.seasonEffectiveGames,
        seasonWins: row.seasonWins,
        ...(row.effectiveGames !== undefined ? { effectiveGames: row.effectiveGames } : {}),
        pastRanks: row.pastRanks,
        ...(row.rankMinimum !== undefined ? { rankMinimum: row.rankMinimum } : {}),
      })),
    } satisfies StoredLeaderboardModeSnapshot),
  }))
  await kvMput(kv, entries)
  for (const { mode, value } of entries) {
    const snapshot = normalizeLeaderboardModeSnapshot(mode, JSON.parse(value))
    sharedSnapshotsFor(kv).set(mode, {
      snapshot,
      expiresAt: snapshot ? Date.now() + SHARED_LEADERBOARD_MODE_SNAPSHOT_MS : 0,
    })
  }
}

async function listLeaderboardModeRowsFromD1(
  db: Database,
  mode: LeaderboardMode,
  now: number,
  latest: SnapshotSeason,
): Promise<LeaderboardSourceRow[]> {
  return (await listLeaderboardModeRowsFromD1ByModes(db, [mode], now, latest)).get(mode) ?? []
}

async function listLeaderboardModeRowsFromD1ByModes(
  db: Database,
  modes: readonly LeaderboardMode[],
  now: number,
  latest: SnapshotSeason,
): Promise<Map<LeaderboardMode, LeaderboardSourceRow[]>> {
  const requestedModes = [...new Set(modes.filter(isLeaderboardMode))]
  if (requestedModes.length === 0) return new Map()

  // Between seasons the standings come from the finished season, which also holds results reported late.
  if (latest && !latest.active && latest.publicReadsEnabled) return listEndedSeasonRows(db, latest, requestedModes, now)

  const rows = await db
    .select({
      mode: playerRatings.mode,
      playerId: playerRatings.playerId,
      mu: playerRatings.mu,
      sigma: playerRatings.sigma,
      gamesPlayed: playerRatings.gamesPlayed,
      wins: playerRatings.wins,
      lastPlayedAt: playerRatings.lastPlayedAt,
      publicRating: playerRatings.publicRating,
      publicDecay: playerRatings.publicDecay,
      effectiveGames: playerRatings.effectiveGames,
      engineState: seasonRatingStates.engineState,
      seasonGames: seasonRatingStates.seasonGames,
      seasonEffectiveGames,
      seasonWins: seasonRatingStates.seasonWins,
    })
    .from(playerRatings)
    .leftJoin(
      seasonRatingStates,
      and(
        eq(seasonRatingStates.playerId, playerRatings.playerId),
        eq(seasonRatingStates.mode, playerRatings.mode),
        sql`${seasonRatingStates.seasonId} = (select id from seasons order by active desc, starts_at desc limit 1)`,
      ),
    )
    .where(inArray(playerRatings.mode, requestedModes))

  const rowsByMode = new Map<LeaderboardMode, LeaderboardSourceRow[]>(requestedModes.map(mode => [mode, []]))
  for (const row of await projectPublicRatingDecay(db, rows, now)) {
    if (!isLeaderboardMode(row.mode)) continue
    const modeRows = rowsByMode.get(row.mode) ?? []
    modeRows.push({
      playerId: row.playerId,
      mode: row.mode,
      mu: row.mu,
      sigma: row.sigma,
      gamesPlayed: row.gamesPlayed,
      wins: row.wins,
      lastPlayedAt: row.lastPlayedAt ?? null,
      ...(row.publicRating != null ? { publicRating: row.publicRating } : {}),
      engineState: row.engineState,
      seasonGames: row.seasonGames ?? 0,
      seasonEffectiveGames: row.seasonEffectiveGames,
      seasonWins: row.seasonWins ?? 0,
      publicDecay: row.publicDecay,
      effectiveGames: row.effectiveGames,
    })
    rowsByMode.set(row.mode, modeRows)
  }

  return rowsByMode
}

async function listEndedSeasonRows(
  db: Database,
  season: typeof seasons.$inferSelect,
  modes: readonly LeaderboardMode[],
  now: number,
): Promise<Map<LeaderboardMode, LeaderboardSourceRow[]>> {
  const states = await db
    .select({ ...getTableColumns(seasonRatingStates), seasonEffectiveGames })
    .from(seasonRatingStates)
    .where(eq(seasonRatingStates.seasonId, season.id))
  const rows = states
    .filter(row => (modes as readonly string[]).includes(row.mode))
    .map(row => ({
      ...row,
      gamesPlayed: row.evidence.gamesPlayed ?? 0,
      wins: row.evidence.wins ?? 0,
      effectiveGames: row.evidence.effectiveGames ?? 0,
    }))
  const rowsByMode = new Map<LeaderboardMode, LeaderboardSourceRow[]>(modes.map(mode => [mode, []]))
  for (const row of await projectPublicRatingDecay(db, rows, now, season)) {
    if (!isLeaderboardMode(row.mode)) continue
    const modeRows = rowsByMode.get(row.mode) ?? []
    modeRows.push({
      playerId: row.playerId,
      mode: row.mode,
      mu: row.mu,
      sigma: row.sigma,
      gamesPlayed: row.gamesPlayed,
      wins: row.wins,
      lastPlayedAt: row.lastPlayedAt ?? null,
      ...(row.publicRating != null ? { publicRating: row.publicRating } : {}),
      engineState: row.engineState,
      seasonGames: row.seasonGames,
      seasonEffectiveGames: row.seasonEffectiveGames,
      seasonWins: row.seasonWins,
      publicDecay: row.publicDecay,
      effectiveGames: row.effectiveGames,
    })
    rowsByMode.set(row.mode, modeRows)
  }
  return rowsByMode
}

export function normalizeLeaderboardModeSnapshot(
  mode: LeaderboardMode,
  value: unknown,
): LeaderboardModeSnapshot | null {
  if (!value || typeof value !== 'object') return null

  const raw = value as StoredLeaderboardModeSnapshot
  const previous = raw.version === PREVIOUS_LEADERBOARD_MODE_SNAPSHOT_VERSION
  if (raw.version !== LEADERBOARD_MODE_SNAPSHOT_VERSION && raw.version !== 7 && !previous) return null
  if (raw.ratingSystem !== 'rp' || !Array.isArray(raw.rows)) return null

  let rows = raw.rows
    .map(row => normalizeLeaderboardSnapshotRow(mode, row))
    .filter((row): row is LeaderboardSnapshotRow => row !== null)
  const placement =
    raw.version === LEADERBOARD_MODE_SNAPSHOT_VERSION && mode !== 'red-death' ? normalizePlacement(raw.placement) : null
  if (raw.placement != null && !placement) return null
  // Older Placement rows cannot distinguish imports this season from carried games.
  if (placement && rows.some(row => row.seasonEffectiveGames == null)) return null
  if (placement) rows = rows.map(row => ({ ...row, placement: true }))
  // Snapshots saved before the minimum existed get it whenever they belong to a season.
  const seasonGamesMinimum =
    mode === 'red-death'
      ? 0
      : (normalizeNonNegativeInteger(raw.seasonGamesMinimum) ??
        (typeof raw.seasonNumber === 'number' ? BOARD_SEASON_GAMES : 0))
  if (seasonGamesMinimum) rows = rows.map(row => ({ ...row, seasonGamesMinimum }))
  const ratingRules = placement ? null : normalizeRatingRules(raw.ratingRules)
  const ladder = { mode, publicReadsEnabled: raw.publicReadsEnabled === true }
  let summary = normalizeTierSummary(raw)
  if (previous && mode !== 'red-death' && rows.every(row => row.effectiveGames != null)) {
    rows = rows.map(row => ({
      ...row,
      rankMinimum:
        ladderBand({ mode, publicRating: row.publicRating, effectiveGames: row.effectiveGames! })?.minimum ?? null,
    }))
    summary = summarizeLadderTiers(ladder, rows as Array<LeaderboardSnapshotRow & { effectiveGames: number }>) ?? {}
  } else if (seasonGamesMinimum && (summary.tierCounts || summary.leadingTiers)) {
    // Counted again so a snapshot saved under an earlier position rule cannot show positions it no longer has.
    const counted = rows.every(row => row.effectiveGames != null)
      ? summarizeLadderTiers(ladder, rows as Array<LeaderboardSnapshotRow & { effectiveGames: number }>)
      : null
    summary = {
      ...(summary.tierCounts && counted ? { tierCounts: counted.tierCounts } : {}),
      ...(summary.leadingTiers && counted ? { leadingTiers: counted.leadingTiers } : {}),
    }
  }
  // Earlier v6 snapshots counted unqualified rows as positions, with null tiers.
  if (mode !== 'red-death' && summary.leadingTiers?.includes(null) && rows.some(row => row.rankMinimum === null)) {
    summary.leadingTiers = orderLadderRows(ladder, rows)
      .slice(0, LEADING_TIER_COUNT)
      .map(row => PUBLIC_RATING_BANDS.find(band => band.minimum === row.rankMinimum)?.tier ?? null)
  }

  return {
    ...ladder,
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? Math.round(raw.updatedAt) : 0,
    ratingSystem: 'rp',
    ...(typeof raw.seasonNumber === 'number' ? { seasonNumber: raw.seasonNumber } : {}),
    seasonGamesMinimum,
    ...(ratingRules ? { ratingRules } : {}),
    ...(typeof raw.nextDecayAt === 'number' && Number.isFinite(raw.nextDecayAt)
      ? { nextDecayAt: raw.nextDecayAt }
      : {}),
    pastRanksByPlayerId:
      raw.pastRanksByPlayerId != null && typeof raw.pastRanksByPlayerId === 'object'
        ? Object.fromEntries(
            Object.entries(raw.pastRanksByPlayerId).map(([id, ranks]) => [id, normalizePastRanks(ranks)]),
          )
        : {},
    ...summary,
    // Version 6 saved hybrid skills, which win chance no longer uses.
    ...(placement ? { placement } : {}),
    ...(!placement && !previous && raw.skillsByPlayerId != null && typeof raw.skillsByPlayerId === 'object'
      ? { skillsByPlayerId: normalizeSkills(raw.skillsByPlayerId) }
      : {}),
    rows,
  }
}

function normalizePlacement(value: unknown): PlacementForecast | null {
  if (!value || typeof value !== 'object') return null
  const { policy, startsAt, statesByPlayerId, modeStatesByPlayerId } = value as PlacementForecast
  if (
    policy !== 'placement-v1' ||
    !Number.isFinite(startsAt) ||
    !statesByPlayerId ||
    typeof statesByPlayerId !== 'object'
  )
    return null
  return {
    policy,
    startsAt,
    statesByPlayerId: Object.fromEntries(
      Object.entries(statesByPlayerId).filter(([, state]) => isForecastState(state)),
    ),
    ...(modeStatesByPlayerId && typeof modeStatesByPlayerId === 'object'
      ? {
          modeStatesByPlayerId: Object.fromEntries(
            Object.entries(modeStatesByPlayerId).filter(([, state]) => isForecastState(state)),
          ),
        }
      : {}),
  }
}

function normalizeSkills(value: object): Record<string, RatingSkill> {
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, RatingSkill] => Number.isFinite(entry[1]?.mean) && entry[1].variance >= 0,
    ),
  )
}

function normalizeRatingRules(value: unknown): LeaderboardRatingRules | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const calibration = raw.calibration as Record<string, unknown> | null | undefined
  if (
    (raw.ratingPolicy !== 'rp-v3' && raw.ratingPolicy !== 'rp-v4') ||
    normalizeFiniteNumber(raw.publicRatingOffset) == null ||
    typeof raw.formulaVersion !== 'string' ||
    !calibration ||
    typeof calibration !== 'object' ||
    typeof calibration.version !== 'string' ||
    typeof calibration.scope !== 'string' ||
    !Array.isArray(calibration.anchors) ||
    !calibration.anchors.every(
      anchor =>
        anchor != null &&
        typeof anchor === 'object' &&
        normalizeFiniteNumber(anchor.hiddenScore) != null &&
        normalizeFiniteNumber(anchor.target) != null,
    )
  )
    return null
  return {
    ratingPolicy: raw.ratingPolicy,
    publicRatingOffset: raw.publicRatingOffset as number,
    formulaVersion: raw.formulaVersion,
    calibration: {
      version: calibration.version,
      scope: calibration.scope,
      sourceDigest: typeof calibration.sourceDigest === 'string' ? calibration.sourceDigest : '',
      population: normalizeFiniteNumber(calibration.population) ?? 0,
      anchors: (calibration.anchors as Array<{ hiddenScore: number; target: number }>).map(anchor => ({
        hiddenScore: anchor.hiddenScore,
        target: anchor.target,
      })),
    },
  }
}

/** Snapshots stored before the tier counts existed have none; they get them at the next rebuild. */
function normalizeTierSummary(raw: StoredLeaderboardModeSnapshot): Partial<LadderTierSummary> {
  const isTier = (value: unknown): value is string => typeof value === 'string' && /^tier[1-9]\d*$/.test(value)
  const counts = raw.tierCounts
  const leading = raw.leadingTiers
  return {
    ...(Array.isArray(counts) &&
    counts.every(
      count =>
        count != null &&
        typeof count === 'object' &&
        isTier(count.tier) &&
        Number.isSafeInteger(count.players) &&
        count.players >= 0,
    )
      ? { tierCounts: counts.map(count => ({ tier: count.tier, players: count.players })) }
      : {}),
    ...(Array.isArray(leading) && leading.every(tier => tier === null || isTier(tier))
      ? { leadingTiers: leading as Array<string | null> }
      : {}),
  }
}

function normalizeLeaderboardSnapshotRow(mode: LeaderboardMode, value: unknown): LeaderboardSnapshotRow | null {
  if (!value || typeof value !== 'object') return null

  const raw = value as Record<string, unknown>
  const playerId = typeof raw.playerId === 'string' && raw.playerId.length > 0 ? raw.playerId : null
  const mu = normalizeFiniteNumber(raw.mu)
  const sigma = normalizeFiniteNumber(raw.sigma)
  const gamesPlayed = normalizeNonNegativeInteger(raw.gamesPlayed)
  const wins = normalizeNonNegativeInteger(raw.wins)
  if (!playerId || mu == null || sigma == null || gamesPlayed == null || wins == null) return null

  return {
    playerId,
    mode,
    mu,
    sigma,
    gamesPlayed,
    wins,
    lastPlayedAt: normalizeNullableTimestamp(raw.lastPlayedAt),
    ...(typeof raw.publicRating === 'number' && Number.isFinite(raw.publicRating) && raw.publicRating >= 0
      ? { publicRating: raw.publicRating }
      : {}),
    seasonGames: normalizeNonNegativeInteger(raw.seasonGames) ?? undefined,
    ...(typeof raw.seasonEffectiveGames === 'number' && Number.isFinite(raw.seasonEffectiveGames)
      ? { seasonEffectiveGames: raw.seasonEffectiveGames }
      : {}),
    seasonWins: normalizeNonNegativeInteger(raw.seasonWins) ?? undefined,
    ...(typeof raw.effectiveGames === 'number' && Number.isFinite(raw.effectiveGames) && raw.effectiveGames >= 0
      ? { effectiveGames: raw.effectiveGames }
      : {}),
    pastRanks: normalizePastRanks(raw.pastRanks),
    ...(raw.rankMinimum === null ||
    (typeof raw.rankMinimum === 'number' && PUBLIC_RATING_BANDS.some(band => band.minimum === raw.rankMinimum))
      ? { rankMinimum: raw.rankMinimum }
      : {}),
  }
}

function normalizePastRanks(value: unknown): NonNullable<LeaderboardSnapshotRow['pastRanks']> {
  return Array.isArray(value)
    ? value.filter(
        (rank): rank is { seasonNumber: number; tier: CompetitiveTier } =>
          rank != null &&
          typeof rank === 'object' &&
          Number.isSafeInteger(rank.seasonNumber) &&
          rank.seasonNumber > 0 &&
          /^tier[1-9]\d*$/.test(rank.tier),
      )
    : []
}

function normalizeFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function normalizeNonNegativeInteger(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.max(0, Math.round(value))
}

function normalizeNullableTimestamp(value: unknown): number | null {
  if (value == null) return null
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null
}

function isLeaderboardMode(value: unknown): value is LeaderboardMode {
  return typeof value === 'string' && LEADERBOARD_MODES.includes(value as LeaderboardMode)
}
