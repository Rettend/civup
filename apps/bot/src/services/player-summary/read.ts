import type { PlayerSummaryRow, StoredLeaderRecord, StoredRecentResult } from './summaries.ts'
import type { Database } from '@civup/db'
import type { LeaderboardMode } from '@civup/game'
import type {
  PublicLeaderboardMode,
  PublicLeaderRecord,
  PublicModeRank,
  PublicRank,
  PublicRecentForm,
} from '@civup/session/public-statistics'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { playerSummaries, seasons } from '@civup/db'
import { parseGameMode, toLeaderboardMode } from '@civup/game'
import { publicRatingRank, visiblePublicRating } from '@civup/rating'
import { mergeSummaries } from './summaries.ts'

/**
 * The ladder a bucket's rated matches count toward. Matches in the bucket either count toward this
 * ladder or are unrated, matching `storedLeaderboardMode`.
 */
export function summaryLadder(row: Pick<PlayerSummaryRow, 'gameMode' | 'variant'>): LeaderboardMode | null {
  const gameMode = parseGameMode(row.gameMode)
  if (!gameMode || row.variant === 'civblitz') return null
  return row.variant === 'red-death' ? 'red-death' : toLeaderboardMode(gameMode)
}

/** D1 binds at most 100 values per query, so a long list of IDs travels as one JSON array. */
export function idList(ids: Iterable<string>) {
  return sql`(select value from json_each(${JSON.stringify([...ids])}))`
}

export function loadPlayerSummaryRows(
  db: Database,
  playerIds: readonly string[],
  seasonIds: ReadonlyArray<string | null>,
) {
  const ids = [...new Set(seasonIds.filter((id): id is string => id != null))]
  return db
    .select()
    .from(playerSummaries)
    .where(and(inArray(playerSummaries.playerId, idList(playerIds)), inArray(playerSummaries.seasonId, ids)))
}

/** Rated games and wins per ladder. */
export function ratedCounts(rows: readonly PlayerSummaryRow[]) {
  const counts = new Map<LeaderboardMode, { games: number; wins: number }>()
  for (const row of rows) {
    const mode = summaryLadder(row)
    if (!mode || !row.ratedGames) continue
    const count = counts.get(mode) ?? { games: 0, wins: 0 }
    count.games += row.ratedGames
    count.wins += row.ratedWins
    counts.set(mode, count)
  }
  return counts
}

/** Peak and average enemy for one ladder, from the rating season's rows. RP seasons only. */
export function ratingExtras(
  rows: readonly PlayerSummaryRow[],
  mode: LeaderboardMode,
  rank: (rating: number) => PublicRank,
): Pick<PublicModeRank, 'peak' | 'averageEnemy'> {
  const merged = mergeSummaries(rows.filter(row => summaryLadder(row) === mode))
  const enemy = merged.enemyRatingGames ? visiblePublicRating(merged.enemyRatingSum / merged.enemyRatingGames) : null
  return {
    peak:
      merged.peakRating != null
        ? { rating: visiblePublicRating(merged.peakRating), matchId: merged.peakMatchId!, at: merged.peakAt! }
        : null,
    averageEnemy: enemy == null ? null : { ...rank(enemy), rating: enemy, games: merged.enemyRatingGames },
  }
}

/** The plain RP band a rating falls in, with the guild's label for it. */
export function ratingBand(rating: number, label: (tier: string, minimum: number) => string | null): PublicRank {
  const band = publicRatingRank(rating)
  return { tier: band.tier, divisionMinimum: band.minimum, label: label(band.tier, band.minimum) }
}

export function topLeaders(records: readonly StoredLeaderRecord[], limit: number): PublicLeaderRecord[] {
  return [...records]
    .sort((left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
    .slice(0, limit)
    .map(([leaderId, games, wins]) => ({
      leaderId,
      games,
      wins,
      firstPlaceRate: games > 0 ? (wins / games) * 100 : null,
    }))
}

/** Seasons among `seasonIds` whose RP is public. `known` are already confirmed public. */
export async function publicRatingSeasons(
  db: Database,
  seasonIds: Iterable<string>,
  known: ReadonlyArray<string | null> = [],
): Promise<Set<string>> {
  const result = new Set(known.filter((id): id is string => id != null))
  const unknown = [...new Set(seasonIds)].filter(id => id && !result.has(id))
  if (!unknown.length) return result
  const rows = await db
    .select({ id: seasons.id })
    .from(seasons)
    .where(and(inArray(seasons.id, unknown), eq(seasons.ratingSystem, 'rp'), eq(seasons.publicReadsEnabled, true)))
  for (const row of rows) result.add(row.id)
  return result
}

/** RP changes outside `publicSeasons` are hidden. */
export function recentForm(
  stored: readonly StoredRecentResult[],
  publicSeasons: ReadonlySet<string>,
  limit = 20,
): PublicRecentForm {
  const results = stored.slice(0, limit).map(row => ({
    matchId: row.matchId,
    at: row.at,
    mode: row.mode as PublicLeaderboardMode | null,
    leaderId: row.leaderId,
    result: row.won ? ('win' as const) : ('loss' as const),
    placement: row.placement,
    ratingChange: publicSeasons.has(row.seasonId) ? row.ratingChange : null,
  }))
  const changes = results.flatMap(row => (row.ratingChange == null ? [] : [row.ratingChange]))
  const first = results[0]
  const streakEnd = results.findIndex(row => row.result !== first?.result)
  const streak = streakEnd === -1 ? results.length : streakEnd
  const leaders = new Map<string, StoredLeaderRecord>()
  for (const row of results) {
    if (!row.leaderId) continue
    const record = leaders.get(row.leaderId) ?? [row.leaderId, 0, 0]
    record[1]++
    if (row.result === 'win') record[2]++
    leaders.set(row.leaderId, record)
  }
  return {
    games: results.length,
    wins: results.filter(row => row.result === 'win').length,
    ratingChange: changes.length ? changes.reduce((sum, change) => sum + change, 0) : null,
    streak: first ? { result: first.result, count: streak } : null,
    results,
    leaders: topLeaders([...leaders.values()], 3),
  }
}
