import type { LeaderboardModeSnapshot } from '../leaderboard/snapshot.ts'
import type { StatisticsFilter } from './query.ts'
import type { Database } from '@civup/db'
import type { CompetitiveTier, LeaderboardMode } from '@civup/game'
import type {
  PublicLeaderboardPage,
  PublicLeaderboardRow,
  PublicPlayerIdentity,
} from '@civup/session/public-statistics'
import { inArray, sql } from 'drizzle-orm'
import { players, seasonStandingSnapshots } from '@civup/db'
import { competitiveTierNumber } from '@civup/game'
import { COMBINED_RATING_MODES, getLeaderboardMinGames, visiblePublicRating } from '@civup/rating'
import { OVERALL_LADDER_GAMES, readOverallLeaderboard } from '../leaderboard/overall.ts'
import { boardSeasonGames, buildLeaderboardRankByPlayer, MODE_LADDER_GAMES } from '../leaderboard/rank.ts'
import { getStoredLeaderboardModeSnapshots } from '../leaderboard/snapshot.ts'
import { idList, loadPlayerSummaryRows, summaryLadder, topLeaders } from '../player-summary/read.ts'
import { ALL_SEASONS, mergeSummaries } from '../player-summary/summaries.ts'
import {
  createRankedRoleTierId,
  getChampionCount,
  getConfiguredDivisionLabel,
  getConfiguredRankedRoleLabel,
  getRankedRoleConfig,
} from '../ranked/roles.ts'
import { seasonModeKeepsOwnRating, seasonUsesCombinedRating } from '../season/combined.ts'
import { resolveSeasonSelection } from '../season/selection.ts'
import { getSeasonSnapshotRoleMappings } from '../season/snapshot-roles.ts'
import { ladderSnapshotReady, loadPublicModeRanksWithLabels, ratingScope } from './players.ts'
import { PublicStatisticsError, publicSeason } from './query.ts'

export const LEADERBOARD_PAGE_DEFAULT_LIMIT = 50
export const LEADERBOARD_PAGE_MAX_LIMIT = 100

interface LadderOrder {
  ready: boolean
  /** Players with a position. */
  total: number
  offset: number
  focus: { playerId: string; position: number } | null
  /** The requested page, in position order. */
  page: Array<{ playerId: string; position: number }>
  distribution: PublicLeaderboardPage['distribution']
  /** The tier of each of the current ladder's first positions, from its last rebuild. */
  leadingTiers?: ReadonlyArray<string | null>
  updatedAt: number | null
  snapshots?: ReadonlyMap<LeaderboardMode, LeaderboardModeSnapshot>
}

/** One page of a ladder, with every row built from the same data as the player's profile. */
export async function getPublicLeaderboard(
  db: Database,
  kv: KVNamespace,
  guildId: string | undefined,
  mode: LeaderboardMode,
  query: { season: StatisticsFilter['season']; offset: number; limit: number; playerId?: string },
): Promise<PublicLeaderboardPage> {
  const selected = await resolveSeasonSelection(db, query.season)
  const scope = ratingScope(selected)
  const { season, historical, publicEra, ratingSeasonId } = scope
  const summarySeasonId = selected.season?.id ?? ALL_SEASONS
  // Duel, Duo and Squad ladders need the games of the top rank now, and in past seasons where each mode had its own RP
  // under the combined rank. These count effective games, which include earlier seasons. Other past seasons keep their
  // own minimum of rated games.
  const effectiveMinimum =
    publicEra &&
    (mode === 'duel' || mode === 'duo' || mode === 'squad') &&
    (!historical || (!!season && (await seasonModeKeepsOwnRating(db, season.id, mode))))
  const base = {
    mode,
    season: publicSeason(selected, query.season),
    system: publicEra ? ('rp' as const) : ('legacy' as const),
    minimumGames: effectiveMinimum ? MODE_LADDER_GAMES : getLeaderboardMinGames(mode),
    minimumIncludesEarlierSeasons: effectiveMinimum,
    ...(publicEra && mode !== 'red-death' && boardSeasonGames(season)
      ? { minimumSeasonGames: boardSeasonGames(season) }
      : {}),
    overallLeaderboard: publicEra && !!season && (await seasonUsesCombinedRating(db, season.id)),
  }
  const unavailable = {
    ...base,
    ready: false,
    total: 0,
    distribution: null,
    updatedAt: null,
    offset: query.offset,
    items: [],
    nextOffset: null,
    focus: null,
  }
  if (!scope.ready) return unavailable
  const order = historical
    ? await readHistoricalLadder(db, season!, mode, query)
    : await readCurrentLadder(kv, scope, mode, query)
  if (!order.ready) return unavailable

  const ids = order.page.map(row => row.playerId)
  const [identities, summaries] = await Promise.all([
    ids.length
      ? db
          .select({ playerId: players.id, displayName: players.displayName, avatarUrl: players.avatarUrl })
          .from(players)
          .where(inArray(players.id, idList(ids)))
          .limit(ids.length)
      : [],
    ids.length ? loadPlayerSummaryRows(db, ids, [summarySeasonId, ratingSeasonId]) : [],
  ])
  const { ranks, label, divisions, championCount } = await loadPublicModeRanksWithLabels(
    db,
    kv,
    guildId,
    selected,
    ids,
    [mode],
    summaries,
    order.snapshots,
  )
  const identityOf = new Map<string, PublicPlayerIdentity>(
    identities.map(player => [player.playerId, { ...player, displayName: player.displayName ?? player.playerId }]),
  )
  const items = order.page.flatMap(({ playerId, position }): PublicLeaderboardRow[] => {
    const rank = ranks.get(playerId)?.ratings[0]
    if (!rank || (!historical && (rank.needsModeRank || rank.unplayed))) return []
    const own = summaries.filter(
      row => row.playerId === playerId && row.seasonId === summarySeasonId && summaryLadder(row) === mode,
    )
    return [
      {
        position,
        player: identityOf.get(playerId) ?? { playerId, displayName: playerId, avatarUrl: null },
        rank,
        leaders: topLeaders(mergeSummaries(own).leadersJson, 3),
      },
    ]
  })
  const end = order.offset + query.limit
  return {
    ...base,
    ready: true,
    total: order.total,
    distribution:
      !historical && !divisions && !order.snapshots?.get(mode)?.placement
        ? null
        : (splitChampions(order.distribution, order.leadingTiers, championCount)?.map(tier => ({
            ...tier,
            label: tier.tier === CHAMPION ? null : label(tier.tier, tier.divisionMinimum),
          })) ?? null),
    updatedAt: order.updatedAt,
    offset: order.offset,
    items,
    nextOffset: end < order.total ? end : null,
    focus: order.focus,
  }
}

/**
 * One page of the overall leaderboard of a season with a combined rank: players by combined RP, with the role it
 * gives and their games across all modes.
 */
export async function getPublicOverallLeaderboard(
  db: Database,
  kv: KVNamespace,
  guildId: string | undefined,
  query: { season: StatisticsFilter['season']; offset: number; limit: number; playerId?: string },
): Promise<PublicLeaderboardPage> {
  const selected = await resolveSeasonSelection(db, query.season)
  const { season, historical, ready, publicEra } = ratingScope(selected)
  const base = {
    mode: 'overall' as const,
    season: publicSeason(selected, query.season),
    system: 'rp' as const,
    minimumGames: OVERALL_LADDER_GAMES,
    minimumIncludesEarlierSeasons: true,
    ...(publicEra && boardSeasonGames(season) ? { minimumSeasonGames: boardSeasonGames(season) } : {}),
    overallLeaderboard: true,
  }
  const unavailable: PublicLeaderboardPage = {
    ...base,
    ready: false,
    total: 0,
    distribution: null,
    updatedAt: null,
    offset: query.offset,
    items: [],
    nextOffset: null,
    focus: null,
  }
  if (!ready) return unavailable
  const ladder = publicEra && season ? await readOverallLeaderboard(db, kv, season) : null
  // Only seasons that give the rank from all modes combined have an overall leaderboard.
  if (!ladder) throw new PublicStatisticsError('This season has no overall leaderboard.', 404)

  const index = query.playerId ? ladder.rows.findIndex(row => row.playerId === query.playerId) : -1
  const offset = index >= 0 ? pageStart(index + 1, query.limit) : query.offset
  const page = ladder.rows.slice(offset, offset + query.limit)
  const ids = page.map(row => row.playerId)
  const summarySeasonId = selected.season?.id ?? ALL_SEASONS
  const [identities, summaries, config, historicalLabels] = await Promise.all([
    ids.length
      ? db
          .select({ playerId: players.id, displayName: players.displayName, avatarUrl: players.avatarUrl })
          .from(players)
          .where(inArray(players.id, idList(ids)))
          .limit(ids.length)
      : [],
    ids.length ? loadPlayerSummaryRows(db, ids, [summarySeasonId]) : [],
    guildId ? getRankedRoleConfig(kv, guildId) : null,
    historical && guildId
      ? getSeasonSnapshotRoleMappings(kv, guildId).then(
          mappings => mappings.bySeasonId[ladder.seasonId]?.labels ?? null,
        )
      : null,
  ])
  const label = (tier: string | null, minimum: number | null) =>
    !tier
      ? null
      : historical
        ? (historicalLabels?.[tier] ?? null)
        : !config
          ? null
          : minimum != null
            ? getConfiguredDivisionLabel(config, minimum)
            : getConfiguredRankedRoleLabel(config, tier as CompetitiveTier)
  const championCount = historical ? 0 : getChampionCount(config)
  const identityOf = new Map<string, PublicPlayerIdentity>(
    identities.map(player => [player.playerId, { ...player, displayName: player.displayName ?? player.playerId }]),
  )
  const combined = new Set<string>(COMBINED_RATING_MODES)
  const items = page.map((row, at): PublicLeaderboardRow => {
    const position = offset + at + 1
    const own = summaries.filter(
      summary =>
        summary.playerId === row.playerId &&
        summary.seasonId === summarySeasonId &&
        combined.has(summaryLadder(summary) ?? ''),
    )
    return {
      position,
      player: identityOf.get(row.playerId) ?? { playerId: row.playerId, displayName: row.playerId, avatarUrl: null },
      rank: {
        mode: 'overall',
        system: 'rp',
        rating: visiblePublicRating(row.publicRating),
        rank: position,
        champion: row.tier === createRankedRoleTierId(1) && position <= championCount,
        games: row.seasonGames,
        wins: row.seasonWins,
        tier: row.tier,
        divisionMinimum: row.rankMinimum,
        label: label(row.tier, row.rankMinimum),
        peak: null,
        averageEnemy: null,
      },
      leaders: topLeaders(mergeSummaries(own).leadersJson, 3),
    }
  })
  const end = offset + query.limit
  return {
    ...base,
    ready: true,
    total: ladder.rows.length,
    distribution:
      splitChampions(
        ladder.tierCounts.map(({ tier, players }) => ({ tier, divisionMinimum: null, label: null, players })),
        historical ? undefined : ladder.leadingTiers,
        championCount,
      )?.map(tier => ({ ...tier, label: tier.tier === CHAMPION ? null : label(tier.tier, tier.divisionMinimum) })) ??
      null,
    updatedAt: historical ? null : ladder.updatedAt,
    offset,
    items,
    nextOffset: end < ladder.rows.length ? end : null,
    focus: query.playerId && index >= 0 ? { playerId: query.playerId, position: index + 1 } : null,
  }
}

const CHAMPION = 'champion'

/**
 * Champions are the Elite players among the first `count` positions, the same rule as on the rows,
 * shown as their own tier ahead of Elite. Past seasons have no leading tiers, so no Champions.
 */
function splitChampions(
  distribution: LadderOrder['distribution'],
  leadingTiers: LadderOrder['leadingTiers'],
  count: number,
): LadderOrder['distribution'] {
  if (!distribution || !leadingTiers) return distribution
  const elite = createRankedRoleTierId(1)
  const champions = leadingTiers.slice(0, count).filter(tier => tier === elite).length
  if (!champions) return distribution
  return [
    { tier: CHAMPION, divisionMinimum: null, label: null, players: champions },
    ...distribution.flatMap(tier =>
      tier.tier !== elite ? [tier] : tier.players > champions ? [{ ...tier, players: tier.players - champions }] : [],
    ),
  ]
}

const pageStart = (position: number, limit: number) => Math.floor((position - 1) / limit) * limit

/**
 * The stored current ladder, with the players per tier that its rebuild counted. A ladder stored
 * before the counts existed has none until its next rebuild.
 */
async function readCurrentLadder(
  kv: KVNamespace,
  scope: ReturnType<typeof ratingScope>,
  mode: LeaderboardMode,
  query: { offset: number; limit: number; playerId?: string },
): Promise<LadderOrder> {
  const snapshots = await getStoredLeaderboardModeSnapshots(kv, [mode])
  const snapshot = snapshots.get(mode)
  if (!scope.ready || !ladderSnapshotReady(snapshot, scope))
    return { ready: false, total: 0, offset: query.offset, focus: null, page: [], distribution: null, updatedAt: null }
  // Positions are assigned in order, so the map lists the ladder from first place.
  const positions = buildLeaderboardRankByPlayer(snapshot)
  const position = query.playerId ? positions.get(query.playerId) : undefined
  const offset = position ? pageStart(position, query.limit) : query.offset
  return {
    ready: true,
    total: positions.size,
    offset,
    focus: query.playerId && position ? { playerId: query.playerId, position } : null,
    page: [...positions].slice(offset, offset + query.limit).map(([playerId, rank]) => ({ playerId, position: rank })),
    distribution:
      snapshot.tierCounts?.map(({ tier, players }) => ({ tier, divisionMinimum: null, label: null, players })) ?? null,
    leadingTiers: snapshot.leadingTiers,
    updatedAt: snapshot.updatedAt,
    snapshots,
  }
}

/**
 * A closed season's frozen ladder from its saved standings, in one statement: the position order,
 * the requested page, the focused player and the players per peak tier. Only the page's rows leave
 * the database.
 */
async function readHistoricalLadder(
  db: Database,
  season: { id: string; standingsRevision: number },
  mode: LeaderboardMode,
  query: { offset: number; limit: number; playerId?: string },
): Promise<LadderOrder> {
  // D1 allows five terms in a compound SELECT, so the single values share one row.
  const rows = await db.all<{
    kind: string
    value: string | null
    n: number | null
    ready: number | null
    first: number | null
    total: number | null
    focus: number | null
  }>(sql`
    with snapshot as materialized (
      select payload from ${seasonStandingSnapshots}
      where ${seasonStandingSnapshots.seasonId} = ${season.id} and ${seasonStandingSnapshots.version} = 2
        and ${seasonStandingSnapshots.revision} >= ${season.standingsRevision}
    ), ladder as materialized (
      select json_extract(entry.value, '$.playerId') as player_id, json_extract(entry.value, '$.position') as position,
        json_extract(entry.value, '$.peakTier') as tier
      from snapshot, json_each(snapshot.payload, '$.modes') entry
      where json_extract(entry.value, '$.mode') = ${mode} and json_extract(entry.value, '$.position') is not null
    ), start as (
      select coalesce(
        (select cast((position - 1) / ${query.limit} as integer) * ${query.limit} from ladder where player_id = ${query.playerId ?? null}),
        ${query.offset}
      ) as value
    )
    select 'meta' as kind, null as value, null as n, exists(select 1 from snapshot) as ready,
      (select value from start) as first, (select count(*) from ladder) as total,
      (select position from ladder where player_id = ${query.playerId ?? null}) as focus
    union all select 'tier', tier, count(*), null, null, null, null from ladder where tier is not null group by tier
    union all select 'row', player_id, position, null, null, null, null from ladder, start
      where position > start.value and position <= start.value + ${query.limit}`)
  const pick = (kind: string) => rows.filter(row => row.kind === kind)
  const meta = pick('meta')[0]
  const focus = meta?.focus
  return {
    ready: !!meta?.ready,
    total: Number(meta?.total ?? 0),
    offset: Number(meta?.first ?? query.offset),
    focus: query.playerId && focus != null ? { playerId: query.playerId, position: Number(focus) } : null,
    page: pick('row')
      .map(row => ({ playerId: row.value!, position: Number(row.n) }))
      .sort((left, right) => left.position - right.position),
    // The labels come from the guild's saved names for the season; the caller adds them.
    distribution: pick('tier')
      .map(row => ({ tier: row.value!, divisionMinimum: null, label: null, players: Number(row.n) }))
      // Highest tier (tier1) first, like the current ladder's counts and the bar that shows them.
      .sort((left, right) => (competitiveTierNumber(left.tier) ?? 0) - (competitiveTierNumber(right.tier) ?? 0)),
    updatedAt: null,
  }
}
