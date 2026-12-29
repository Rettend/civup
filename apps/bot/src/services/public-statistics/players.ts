import type { LeaderboardModeSnapshot } from '../leaderboard/snapshot.ts'
import type { PlayerSummaryRow } from '../player-summary/summaries.ts'
import type { SelectedSeason } from '../season/ratings.ts'
import type { SeasonStandings } from '../season/standings.ts'
import type { StatisticsFilter } from './query.ts'
import type { Database } from '@civup/db'
import type { CompetitiveTier, LeaderboardMode } from '@civup/game'
import type { resolveOverallRank } from '@civup/rating'
import type {
  PublicLeaderRecord,
  PublicModeRank,
  PublicPlayerIdentity,
  PublicPlayerProfile,
  PublicPlayerSummaryPage,
} from '@civup/session/public-statistics'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import {
  divisionRankStates,
  playerCivStats,
  playerRatings,
  players,
  seasonRatingStates,
  seasonStandingSnapshots,
} from '@civup/db'
import { LEADERBOARD_MODES, toLeaderboardMode } from '@civup/game'
import { displayRating, PUBLIC_RANK_REQUIREMENTS, visiblePublicRating } from '@civup/rating'
import { buildLeaderboardRankByPlayer, ladderBand } from '../leaderboard/rank.ts'
import { getStoredLeaderboardModeSnapshots } from '../leaderboard/snapshot.ts'
import {
  idList,
  loadPlayerSummaryRows,
  publicRatingSeasons,
  ratedCounts,
  ratingBand,
  ratingExtras,
  recentForm,
  summaryLadder,
  topLeaders,
} from '../player-summary/read.ts'
import { ALL_SEASONS, mergeSummaries } from '../player-summary/summaries.ts'
import { playerTags } from '../player-summary/tags.ts'
import { isProvisional, loadPlacementRatings } from '../player/provisional.ts'
import { listPlayerTrophies } from '../player/trophies.ts'
import { previewCombinedDivisionRanks, resolveHeldOverallRank } from '../ranked/overall-preview.ts'
import { loadRankProofs } from '../ranked/rank-proof.ts'
import {
  createRankedRoleTierId,
  getChampionCount,
  getConfiguredDivisionLabel,
  getConfiguredRankedRoleLabel,
  getRankedRoleConfig,
} from '../ranked/roles.ts'
import { seasonUsesCombinedRating } from '../season/combined.ts'
import { projectPublicRatingDecay } from '../season/decay.ts'
import { resolveSeasonSelection } from '../season/selection.ts'
import { getSeasonSnapshotRoleMappings } from '../season/snapshot-roles.ts'
import { PublicStatisticsError, publicSeason } from './query.ts'

export async function publicPlayerIdentity(db: Database, playerId: string): Promise<PublicPlayerIdentity> {
  const [player] = await db
    .select({ playerId: players.id, displayName: players.displayName, avatarUrl: players.avatarUrl })
    .from(players)
    .where(eq(players.id, playerId))
    .limit(1)
  if (!player) throw new PublicStatisticsError('Player not found.', 404)
  return { ...player, displayName: player.displayName ?? playerId }
}

export async function getPublicPlayerProfile(
  db: Database,
  kv: KVNamespace,
  guildId: string | undefined,
  playerId: string,
  filter: StatisticsFilter,
): Promise<PublicPlayerProfile> {
  const selected = await resolveSeasonSelection(db, filter.season)
  const { season, ratingSeasonId } = ratingScope(selected)
  const summarySeasonId = selected.season?.id ?? ALL_SEASONS
  const filtered = !!filter.playType && filter.playType !== 'all'
  const [player, summaries, cachedLeaders, trophies] = await Promise.all([
    publicPlayerIdentity(db, playerId),
    loadPlayerSummaryRows(db, [playerId], [summarySeasonId, ratingSeasonId]),
    // Unfiltered leaders share the leader pages' table, so both pages show the same numbers.
    filtered ? null : listPublicPlayerLeaders(db, playerId, selected.season?.id ?? null, filter.mode),
    listPlayerTrophies(db, playerId),
  ])
  const selectedRows = summaries.filter(
    row =>
      row.seasonId === summarySeasonId &&
      (filter.mode === 'all' || row.gameMode === filter.mode) &&
      (!filtered || row.playType === filter.playType),
  )
  const summary = mergeSummaries(selectedRows)
  const leaders = cachedLeaders ?? topLeaders(summary.leadersJson, 10)
  const modes =
    filter.mode === 'all'
      ? LEADERBOARD_MODES
      : [toLeaderboardMode(filter.mode)].filter((mode): mode is LeaderboardMode => mode != null)
  const [publicSeasons, ranks] = await Promise.all([
    publicRatingSeasons(
      db,
      summary.recentJson.map(row => row.seasonId),
      [ratingSeasonId],
    ),
    loadPublicModeRanks(db, kv, guildId, selected, [playerId], modes, summaries),
  ])
  const rank = ranks.get(playerId)!
  const tagLadder = filter.mode === 'all' ? mostPlayedLadder(selectedRows) : (modes[0] ?? null)
  const tagSummary = mergeSummaries(selectedRows.filter(row => tagLadder && summaryLadder(row) === tagLadder))
  return {
    playType: filter.playType ?? 'all',
    player,
    season: publicSeason(selected, filter.season),
    ratingSeason: season ? { id: season.id, number: season.seasonNumber, label: season.name } : null,
    record: {
      games: summary.games,
      wins: summary.wins,
      firstPlaceRate: summary.games ? (summary.wins / summary.games) * 100 : null,
    },
    ratings: rank.ratings,
    overall: rank.overall,
    ratingsReady: rank.ratingsReady,
    rankingsReady: rank.rankingsReady,
    leaders,
    recent: recentForm(summary.recentJson, publicSeasons),
    lastPlayedAt: summary.lastPlayedAt,
    summaryUpdatedAt: selectedRows.length ? Math.max(...selectedRows.map(row => row.updatedAt)) : null,
    tags: tagLadder
      ? playerTags({
          recent: tagSummary.recentJson,
          leaders: tagSummary.leadersJson,
          lastPlayedAt: tagSummary.lastPlayedAt,
          rankedGames: tagSummary.ratedGames,
          rank: rank.ratings.find(rating => rating.mode === tagLadder) ?? null,
          context: 'profile',
          now: Date.now(),
        })
      : [],
    trophies,
    analysis: { status: 'unavailable' },
  }
}

export const PLAYER_SUMMARY_PAGE_MAX_PLAYERS = 10

/** Scouting cards for the players in a lobby or draft, for one ladder. Unknown players are left out. */
export async function getPublicPlayerSummaries(
  db: Database,
  kv: KVNamespace,
  guildId: string | undefined,
  playerIds: readonly string[],
  filter: { season: StatisticsFilter['season']; mode: LeaderboardMode },
): Promise<PublicPlayerSummaryPage> {
  const ids = [...new Set(playerIds)].slice(0, PLAYER_SUMMARY_PAGE_MAX_PLAYERS)
  const selected = await resolveSeasonSelection(db, filter.season)
  const { ratingSeasonId } = ratingScope(selected)
  const summarySeasonId = selected.season?.id ?? ALL_SEASONS
  const [found, summaries] = await Promise.all([
    db
      .select({ playerId: players.id, displayName: players.displayName, avatarUrl: players.avatarUrl })
      .from(players)
      .where(inArray(players.id, ids))
      .limit(ids.length),
    loadPlayerSummaryRows(db, ids, [summarySeasonId, ratingSeasonId]),
  ])
  const identities = new Map(found.map(player => [player.playerId, player]))
  const known = ids.filter(id => identities.has(id))
  const merged = new Map(
    known.map(id => [
      id,
      mergeSummaries(
        summaries.filter(
          row => row.playerId === id && row.seasonId === summarySeasonId && summaryLadder(row) === filter.mode,
        ),
      ),
    ]),
  )
  const [publicSeasons, ranks] = await Promise.all([
    publicRatingSeasons(
      db,
      [...merged.values()].flatMap(summary => summary.recentJson.slice(0, 10).map(row => row.seasonId)),
      [ratingSeasonId],
    ),
    known.length ? loadPublicModeRanks(db, kv, guildId, selected, known, [filter.mode], summaries) : new Map(),
  ])
  const now = Date.now()
  return {
    season: publicSeason(selected, filter.season),
    items: known.map(id => {
      const player = identities.get(id)!
      const summary = merged.get(id)!
      const rank = ranks.get(id)?.ratings[0] ?? null
      return {
        player: { ...player, displayName: player.displayName ?? id },
        rank,
        record: { games: summary.games, wins: summary.wins },
        recent: recentForm(summary.recentJson, publicSeasons, 10).results,
        leaders: topLeaders(summary.leadersJson, 3),
        tags: playerTags({
          recent: summary.recentJson,
          leaders: summary.leadersJson,
          lastPlayedAt: summary.lastPlayedAt,
          rankedGames: summary.ratedGames,
          rank,
          context: 'lobby',
          now,
        }),
      }
    }),
  }
}

/** The ladder with the most games among rows; ties go to the first in ladder order. */
function mostPlayedLadder(rows: readonly PlayerSummaryRow[]): LeaderboardMode | null {
  const games = new Map<LeaderboardMode, number>()
  for (const row of rows) {
    const ladder = summaryLadder(row)
    if (ladder) games.set(ladder, (games.get(ladder) ?? 0) + row.games)
  }
  let best: LeaderboardMode | null = null
  for (const mode of LEADERBOARD_MODES) if ((games.get(mode) ?? 0) > (best ? games.get(best)! : 0)) best = mode
  return best
}

export function ratingScope(selected: SelectedSeason) {
  const season = selected.ratingSeason
  const publicEra = season?.ratingSystem !== 'legacy'
  const ready = !publicEra || season?.publicReadsEnabled !== false
  return {
    season,
    historical: !!season && !season.active,
    ready,
    publicEra,
    // Peak, average enemy and RP changes are shown only while the rating season's RP is public.
    ratingSeasonId: publicEra && ready ? (season?.id ?? null) : null,
  }
}

export interface PlayerRanks {
  ratings: PublicModeRank[]
  overall: PublicPlayerProfile['overall']
  ratingsReady: boolean
  rankingsReady: boolean
}

/** The stored snapshot can place players on the ladder only for the rating season it was built for. */
export function ladderSnapshotReady(
  snapshot: LeaderboardModeSnapshot | null | undefined,
  scope: Pick<ReturnType<typeof ratingScope>, 'season' | 'publicEra'>,
): snapshot is LeaderboardModeSnapshot {
  return (
    !!snapshot &&
    (!scope.publicEra ||
      (snapshot.seasonNumber === scope.season?.seasonNumber &&
        snapshot.publicReadsEnabled &&
        snapshot.rows.every(row => row.publicRating != null)))
  )
}

export interface PublicModeRanks {
  ranks: Map<string, PlayerRanks>
  /** The guild's label for a tier and division, as shown on the ranks. */
  label: (tier: string | null, divisionMinimum: number | null) => string | null
  /** Whether the guild's ranks have divisions, so that each ladder row has a tier of its own. */
  divisions: boolean
  /** How many of a current ladder's top positions show as Champion when they are Elite. */
  championCount: number
}

/**
 * Rating, ladder position, rated games and the guild's rank labels for each player and mode, with
 * the same queries however many players are asked for. `summaries` must hold the players' rows for
 * the selected season and the rating season.
 */
async function loadPublicModeRanks(
  db: Database,
  kv: KVNamespace,
  guildId: string | undefined,
  selected: SelectedSeason,
  playerIds: readonly string[],
  modes: readonly LeaderboardMode[],
  summaries: readonly PlayerSummaryRow[],
): Promise<Map<string, PlayerRanks>> {
  return (await loadPublicModeRanksWithLabels(db, kv, guildId, selected, playerIds, modes, summaries)).ranks
}

/** `snapshots` are the stored current ladders when the caller has already read them. */
export async function loadPublicModeRanksWithLabels(
  db: Database,
  kv: KVNamespace,
  guildId: string | undefined,
  selected: SelectedSeason,
  playerIds: readonly string[],
  modes: readonly LeaderboardMode[],
  summaries: readonly PlayerSummaryRow[],
  snapshots?: ReadonlyMap<LeaderboardMode, LeaderboardModeSnapshot>,
): Promise<PublicModeRanks> {
  const scope = ratingScope(selected)
  const { season, historical, ready, publicEra, ratingSeasonId } = scope
  const ids = [...playerIds]
  const [config, stored, placement] = await Promise.all([
    guildId ? getRankedRoleConfig(kv, guildId) : null,
    !ready
      ? []
      : historical
        ? db
            .select()
            .from(seasonRatingStates)
            .where(and(eq(seasonRatingStates.seasonId, season!.id), inArray(seasonRatingStates.playerId, idList(ids))))
            .limit(8 * ids.length)
            .then(rows =>
              rows.map(row => ({
                playerId: row.playerId,
                mode: row.mode,
                mu: row.mu,
                sigma: row.sigma,
                publicRating: row.publicRating,
                publicDecay: row.publicDecay,
                lastPlayedAt: row.lastPlayedAt,
                updatedAt: row.updatedAt,
                gamesPlayed: row.seasonGames,
                wins: row.seasonWins,
                importedGames: row.evidence.importedGames ?? 0,
                effectiveGames: row.evidence.effectiveGames ?? 0,
                winsVsTier1: row.evidence.winsVsTier1 ?? 0,
                winsVsTier2Plus: row.evidence.winsVsTier2Plus ?? 0,
                effectiveWinsVsTier1: row.evidence.effectiveWinsVsTier1 ?? 0,
                effectiveWinsVsTier2Plus: row.evidence.effectiveWinsVsTier2Plus ?? 0,
              })),
            )
        : db
            .select()
            .from(playerRatings)
            .where(inArray(playerRatings.playerId, idList(ids)))
            .limit(8 * ids.length),
    ratingSeasonId ? loadPlacementRatings(db, ratingSeasonId, ids) : null,
  ])
  const ratings = await projectPublicRatingDecay(db, stored, Date.now(), season)
  const ratingsOf = (playerId: string) => ratings.filter(row => row.playerId === playerId)
  const complete = new Set(
    ids.filter(id => ready && (!publicEra || ratingsOf(id).every(row => row.publicRating != null))),
  )
  // Rated counts come from the season's own rating rows when it keeps them; otherwise from the
  // summaries, across every play type and game mode of the shared ladder.
  const isolatedCounts =
    selected.season?.isolatedRatingsEnabled && !historical
      ? await db
          .select({
            playerId: seasonRatingStates.playerId,
            mode: seasonRatingStates.mode,
            games: seasonRatingStates.seasonGames,
            wins: seasonRatingStates.seasonWins,
          })
          .from(seasonRatingStates)
          .where(
            and(eq(seasonRatingStates.seasonId, selected.season.id), inArray(seasonRatingStates.playerId, idList(ids))),
          )
          .limit(8 * ids.length)
      : null
  const countsOf = (playerId: string): Map<string, { games: number; wins: number }> | null =>
    isolatedCounts
      ? new Map(isolatedCounts.filter(row => row.playerId === playerId).map(row => [row.mode, row]))
      : selected.season && !historical
        ? ratedCounts(summaries.filter(row => row.playerId === playerId && row.seasonId === selected.season!.id))
        : null
  const anyComplete = complete.size > 0
  const storedSnapshots: ReadonlyMap<LeaderboardMode, LeaderboardModeSnapshot> =
    anyComplete && !historical ? (snapshots ?? (await getStoredLeaderboardModeSnapshots(kv, modes))) : new Map()
  const snapshotReady = (mode: LeaderboardMode) => ladderSnapshotReady(storedSnapshots.get(mode), scope)
  const positions = new Map(
    modes.flatMap(mode => {
      const snapshot = storedSnapshots.get(mode)
      return snapshot && snapshotReady(mode) ? [[mode, buildLeaderboardRankByPlayer(snapshot)] as const] : []
    }),
  )
  const historicalRanks = historical && anyComplete ? await readHistoricalRanks(db, season!, [...complete]) : null
  const historicalLabels =
    historical && guildId ? (await getSeasonSnapshotRoleMappings(kv, guildId)).bySeasonId[season!.id]?.labels : null
  // The overall rank on servers without a division policy, as in /stats.
  const ownOverall = !historical && publicEra && season && guildId && anyComplete && !config?.divisionPolicy
  const combinedRanks =
    ownOverall && (await seasonUsesCombinedRating(db, season.id))
      ? new Map((await previewCombinedDivisionRanks(db, season.id, [...complete])).map(rank => [rank.playerId, rank]))
      : null
  const proofs = ownOverall && !combinedRanks ? await loadRankProofs(db, season.id, [...complete]) : null
  const divisions =
    !historical && guildId && config?.divisionPolicy && anyComplete
      ? await db
          .select({ playerId: divisionRankStates.playerId, result: divisionRankStates.resultJson })
          .from(divisionRankStates)
          .where(and(eq(divisionRankStates.guildId, guildId), inArray(divisionRankStates.playerId, idList(complete))))
          .limit(complete.size)
      : []
  const label = (rankTier: string | null, rankMinimum: number | null) =>
    !rankTier
      ? null
      : historical
        ? (historicalLabels?.[rankTier] ?? null)
        : !config
          ? null
          : rankMinimum != null
            ? getConfiguredDivisionLabel(config, rankMinimum)
            : getConfiguredRankedRoleLabel(config, rankTier as CompetitiveTier)

  const ranks = new Map(
    ids.map(playerId => {
      const playerReady = complete.has(playerId)
      const own = ratingsOf(playerId)
      const overall = placement?.(playerId, 'global')
      const counts = countsOf(playerId)
      const frozenModes = historicalRanks?.modes.filter(standing => standing.playerId === playerId) ?? []
      const frozenPeak = historicalRanks?.peaks.find(standing => standing.playerId === playerId) ?? null
      const division = playerReady ? divisions.find(row => row.playerId === playerId) : null
      // Without a division policy the overall rank is the one RP holds now.
      const overallRank = division?.result
        ? (JSON.parse(division.result) as ReturnType<typeof resolveOverallRank>)
        : playerReady && combinedRanks
          ? (combinedRanks.get(playerId) ?? null)
          : playerReady && proofs
            ? resolveHeldOverallRank(playerId, own, proofs)
            : null
      const tier = historical ? (frozenPeak?.tier ?? null) : (overallRank?.band?.tier ?? null)
      const minimum = historical ? (frozenPeak?.divisionMinimum ?? null) : (overallRank?.band?.minimum ?? null)
      const ratingRows = ratingSeasonId
        ? summaries.filter(row => row.playerId === playerId && row.seasonId === ratingSeasonId)
        : []
      return [
        playerId,
        {
          ratings: modes.flatMap(mode => {
            const row = own.find(candidate => candidate.mode === mode)
            if (!row) return []
            const placed = placement?.(playerId, mode)
            const inactive = placed?.seasonGames === 0
            const effectiveGames = placed?.effectiveGames ?? row.effectiveGames
            const frozen = frozenModes.find(standing => standing.mode === mode)
            const band =
              (placed || config?.divisionPolicy) && publicEra && !inactive
                ? ladderBand({
                    ...row,
                    mode,
                    effectiveGames,
                    placement: !!placed,
                    seasonGames: placed?.seasonGames,
                    seasonEffectiveGames: placed?.seasonEffectiveGames,
                  })
                : null

            const modeTier = inactive ? null : historical ? (frozen?.peakTier ?? null) : (band?.tier ?? null)
            const divisionMinimum = historical ? null : (band?.minimum ?? null)
            const unqualified =
              !historical &&
              publicEra &&
              mode !== 'red-death' &&
              (placed ? !band : effectiveGames < PUBLIC_RANK_REQUIREMENTS.qualification)
            const position =
              !playerReady || unqualified || inactive
                ? null
                : historical
                  ? (frozen?.position ?? null)
                  : (positions.get(mode)?.get(playerId) ?? null)
            return [
              {
                mode,
                system: publicEra ? ('rp' as const) : ('legacy' as const),
                ...(playerReady && placed
                  ? inactive
                    ? { unplayed: effectiveGames > 0 }
                    : { provisional: isProvisional(effectiveGames), ...(unqualified ? { needsModeRank: true } : {}) }
                  : {}),
                rating:
                  !playerReady || inactive
                    ? null
                    : publicEra
                      ? visiblePublicRating(row.publicRating!)
                      : Math.round(displayRating(row.mu, row.sigma)),
                games:
                  placed && !selected.allTime
                    ? placed.seasonGames
                    : counts
                      ? (counts.get(mode)?.games ?? 0)
                      : row.gamesPlayed,
                wins:
                  placed && !selected.allTime ? placed.seasonWins : counts ? (counts.get(mode)?.wins ?? 0) : row.wins,
                rank: position,
                champion:
                  !historical &&
                  modeTier === createRankedRoleTierId(1) &&
                  position != null &&
                  position <= getChampionCount(config),
                tier: modeTier,
                divisionMinimum,
                label: label(modeTier, divisionMinimum) ?? (placed && !historical ? (band?.label ?? null) : null),
                ...(ratingSeasonId
                  ? ratingExtras(ratingRows, mode, rating => ratingBand(rating, label))
                  : { peak: null, averageEnemy: null }),
              },
            ]
          }),
          overall: {
            tier,
            divisionMinimum: minimum,
            label: label(tier, minimum),
            ...(playerReady && overall && overall.seasonGames > 0 && overall.publicRating != null
              ? {
                  rating: visiblePublicRating(overall.publicRating),
                  provisional: isProvisional(overall.effectiveGames),
                }
              : {}),
          },
          ratingsReady: playerReady,
          rankingsReady:
            playerReady &&
            (historical
              ? historicalRanks?.ready === true
              : modes.filter(mode => mode !== 'red-death').every(snapshotReady)),
        },
      ]
    }),
  )
  return { ranks, label, divisions: !!config?.divisionPolicy, championCount: getChampionCount(config) }
}

export async function listPublicPlayerLeaders(
  db: Database,
  playerId: string,
  seasonId: string | null,
  mode: string,
): Promise<PublicLeaderRecord[]> {
  const games = sql<number>`sum(${playerCivStats.picks})`
  const wins = sql<number>`sum(${playerCivStats.wins})`
  const rows = await db
    .select({ leaderId: playerCivStats.civId, games, wins })
    .from(playerCivStats)
    .where(
      and(
        eq(playerCivStats.playerId, playerId),
        seasonId ? eq(playerCivStats.seasonId, seasonId) : undefined,
        mode === 'all' ? undefined : eq(playerCivStats.gameMode, mode),
      ),
    )
    .groupBy(playerCivStats.civId)
    .orderBy(desc(games), playerCivStats.civId)
    .limit(10)
  return rows.map(row => ({
    leaderId: row.leaderId,
    games: row.games,
    wins: row.wins,
    firstPlaceRate: row.games > 0 ? (row.wins / row.games) * 100 : null,
  }))
}

async function readHistoricalRanks(
  db: Database,
  season: { id: string; standingsRevision: number },
  playerIds: readonly string[],
) {
  // Filter the frozen snapshot inside SQLite instead of transferring the population.
  const ids = idList(playerIds)
  const rows = await db.all<{ kind: string; value: string }>(sql`
    select 'ready' as kind, '{}' as value from ${seasonStandingSnapshots}
    where ${seasonStandingSnapshots.seasonId} = ${season.id} and ${seasonStandingSnapshots.version} = 2
      and ${seasonStandingSnapshots.revision} >= ${season.standingsRevision}
    union all
    select 'mode' as kind, entry.value as value from ${seasonStandingSnapshots}, json_each(${seasonStandingSnapshots.payload}, '$.modes') entry
    where ${seasonStandingSnapshots.seasonId} = ${season.id} and ${seasonStandingSnapshots.version} = 2
      and ${seasonStandingSnapshots.revision} >= ${season.standingsRevision} and json_extract(entry.value, '$.playerId') in ${ids}
    union all
    select 'peak', entry.value from ${seasonStandingSnapshots}, json_each(${seasonStandingSnapshots.payload}, '$.peaks') entry
    where ${seasonStandingSnapshots.seasonId} = ${season.id} and ${seasonStandingSnapshots.version} = 2
      and ${seasonStandingSnapshots.revision} >= ${season.standingsRevision} and json_extract(entry.value, '$.playerId') in ${ids}
    limit ${1 + 8 * playerIds.length}`)
  return {
    ready: rows.some(row => row.kind === 'ready'),
    modes: rows
      .filter(row => row.kind === 'mode')
      .map(row => JSON.parse(row.value) as SeasonStandings['modes'][number]),
    peaks: rows
      .filter(row => row.kind === 'peak')
      .map(row => JSON.parse(row.value) as SeasonStandings['peaks'][number]),
  }
}
