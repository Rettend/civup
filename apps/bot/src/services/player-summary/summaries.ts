import type { PlayerMatchResultRow, PlayerSummaryBucket } from './projection.ts'
import type { Database } from '@civup/db'
import { and, eq, ne, or } from 'drizzle-orm'
import { playerMatchResults, playerSummaries } from '@civup/db'
import { visiblePublicRating } from '@civup/rating'

/** `season_id` of the rows that merge every season. */
export const ALL_SEASONS = '*'
export const RECENT_RESULTS = 20

export interface StoredRecentResult {
  matchId: string
  at: number
  /** '' when the match has no season. */
  seasonId: string
  mode: string | null
  leaderId: string | null
  won: boolean
  placement: number | null
  /** Visible RP change, before any public-read check. */
  ratingChange: number | null
}

/** [leaderId, games, wins] */
export type StoredLeaderRecord = [string, number, number]

export type PlayerSummaryRow = typeof playerSummaries.$inferSelect

type SummaryValues = Omit<PlayerSummaryRow, 'playerId' | 'seasonId' | 'gameMode' | 'variant' | 'playType' | 'updatedAt'>

const newestFirst = (left: StoredRecentResult, right: StoredRecentResult) =>
  right.at - left.at || (right.matchId < left.matchId ? -1 : right.matchId > left.matchId ? 1 : 0)

function summarizeResults(rows: readonly PlayerMatchResultRow[]): SummaryValues {
  const values: SummaryValues = {
    games: rows.length,
    wins: 0,
    ratedGames: 0,
    ratedWins: 0,
    enemyRatingSum: 0,
    enemyRatingGames: 0,
    peakRating: null,
    peakMatchId: null,
    peakAt: null,
    lastPlayedAt: null,
    recentJson: [],
    leadersJson: [],
  }
  const leaders = new Map<string, StoredLeaderRecord>()
  const recent: StoredRecentResult[] = []
  for (const row of rows) {
    if (row.won) values.wins++
    if (row.rated) {
      values.ratedGames++
      if (row.won) values.ratedWins++
    }
    if (row.enemyRating != null) {
      values.enemyRatingSum += row.enemyRating
      values.enemyRatingGames++
    }
    if (
      row.ratingAfter != null &&
      (values.peakRating == null ||
        row.ratingAfter > values.peakRating ||
        (row.ratingAfter === values.peakRating && row.finishedAt < values.peakAt!))
    ) {
      values.peakRating = row.ratingAfter
      values.peakMatchId = row.matchId
      values.peakAt = row.finishedAt
    }
    values.lastPlayedAt = Math.max(values.lastPlayedAt ?? 0, row.finishedAt)
    if (row.ordinaryLeader && row.leaderId) {
      const record = leaders.get(row.leaderId) ?? [row.leaderId, 0, 0]
      record[1]++
      if (row.won) record[2]++
      leaders.set(row.leaderId, record)
    }
    recent.push({
      matchId: row.matchId,
      at: row.finishedAt,
      seasonId: row.seasonId,
      mode: row.mode,
      leaderId: row.leaderId,
      won: row.won,
      placement: row.placement,
      ratingChange:
        row.ratingBefore != null && row.ratingAfter != null
          ? visiblePublicRating(row.ratingAfter) - visiblePublicRating(row.ratingBefore)
          : null,
    })
  }
  values.recentJson = recent.sort(newestFirst).slice(0, RECENT_RESULTS)
  values.leadersJson = [...leaders.values()]
  return values
}

/**
 * Combines summary rows into one. Exact for counts, sums, peak and leaders; the newest 20 of the
 * combined rows are among the newest 20 of each part, so the recent list is exact too.
 */
export function mergeSummaries(rows: readonly SummaryValues[]): SummaryValues {
  const merged: SummaryValues = {
    games: 0,
    wins: 0,
    ratedGames: 0,
    ratedWins: 0,
    enemyRatingSum: 0,
    enemyRatingGames: 0,
    peakRating: null,
    peakMatchId: null,
    peakAt: null,
    lastPlayedAt: null,
    recentJson: [],
    leadersJson: [],
  }
  const leaders = new Map<string, StoredLeaderRecord>()
  for (const row of rows) {
    merged.games += row.games
    merged.wins += row.wins
    merged.ratedGames += row.ratedGames
    merged.ratedWins += row.ratedWins
    merged.enemyRatingSum += row.enemyRatingSum
    merged.enemyRatingGames += row.enemyRatingGames
    if (
      row.peakRating != null &&
      (merged.peakRating == null ||
        row.peakRating > merged.peakRating ||
        (row.peakRating === merged.peakRating && row.peakAt! < merged.peakAt!))
    ) {
      merged.peakRating = row.peakRating
      merged.peakMatchId = row.peakMatchId
      merged.peakAt = row.peakAt
    }
    if (row.lastPlayedAt != null) merged.lastPlayedAt = Math.max(merged.lastPlayedAt ?? 0, row.lastPlayedAt)
    merged.recentJson.push(...row.recentJson)
    for (const [leaderId, games, wins] of row.leadersJson) {
      const record = leaders.get(leaderId) ?? [leaderId, 0, 0]
      record[1] += games
      record[2] += wins
      leaders.set(leaderId, record)
    }
  }
  merged.recentJson = merged.recentJson.sort(newestFirst).slice(0, RECENT_RESULTS)
  merged.leadersJson = [...leaders.values()]
  return merged
}

export type SummaryBatchItem = Parameters<Database['batch']>[0][number]

/** Results and summary rows read per player; D1 allows 100 bound parameters per statement. */
const BUCKETS_PER_READ = 20

const bucketKey = (bucket: PlayerSummaryBucket) =>
  JSON.stringify([bucket.playerId, bucket.seasonId, bucket.gameMode, bucket.variant, bucket.playType])

/**
 * Rebuilds each bucket's season row from its match rows, then each all-seasons row by merging the
 * player's season rows. The all-seasons step reads one row per season, never the whole history.
 * Reads take two queries per player (more only past 20 buckets); the writes are returned so the
 * caller can send them in one batch.
 */
export async function buildPlayerSummaryWrites(
  db: Database,
  buckets: Iterable<PlayerSummaryBucket>,
  now = Date.now(),
): Promise<{ writes: SummaryBatchItem[]; queries: number }> {
  const byPlayer = new Map<string, Map<string, PlayerSummaryBucket>>()
  for (const bucket of buckets) {
    const player = byPlayer.get(bucket.playerId) ?? new Map<string, PlayerSummaryBucket>()
    player.set(bucketKey(bucket), bucket)
    byPlayer.set(bucket.playerId, player)
  }
  const writes: SummaryBatchItem[] = []
  let queries = 0
  for (const [playerId, playerBuckets] of byPlayer) {
    const touched = [...playerBuckets.values()]
    const reads: Promise<PlayerMatchResultRow[]>[] = []
    for (let index = 0; index < touched.length; index += BUCKETS_PER_READ) {
      const chunk = touched.slice(index, index + BUCKETS_PER_READ)
      reads.push(
        db
          .select()
          .from(playerMatchResults)
          .where(
            and(
              eq(playerMatchResults.playerId, playerId),
              or(
                ...chunk.map(bucket =>
                  and(
                    eq(playerMatchResults.seasonId, bucket.seasonId),
                    eq(playerMatchResults.gameMode, bucket.gameMode),
                    eq(playerMatchResults.variant, bucket.variant),
                    eq(playerMatchResults.playType, bucket.playType),
                  ),
                ),
              ),
            ),
          ),
      )
    }
    const [stored, ...chunks] = await Promise.all([
      // One row per season and bucket the player has ever played; bounded by seasons, not games.
      db
        .select()
        .from(playerSummaries)
        .where(and(eq(playerSummaries.playerId, playerId), ne(playerSummaries.seasonId, ALL_SEASONS))),
      ...reads,
    ])
    queries += 1 + reads.length

    const results = new Map<string, PlayerMatchResultRow[]>()
    for (const row of chunks.flat()) {
      const key = bucketKey(row)
      results.set(key, [...(results.get(key) ?? []), row])
    }
    const seasonRows = new Map<string, { bucket: PlayerSummaryBucket; values: SummaryValues }>(
      stored.map(row => [bucketKey(row), { bucket: row, values: row }]),
    )
    const combined = new Map<string, PlayerSummaryBucket>()
    for (const bucket of touched) {
      const rows = results.get(bucketKey(bucket))
      const values = rows?.length ? summarizeResults(rows) : null
      writes.push(writeSummary(db, bucket, values, now))
      if (values) seasonRows.set(bucketKey(bucket), { bucket, values })
      else seasonRows.delete(bucketKey(bucket))
      const all = { ...bucket, seasonId: ALL_SEASONS }
      combined.set(bucketKey(all), all)
    }
    for (const all of combined.values()) {
      const parts = [...seasonRows.values()]
        .filter(
          ({ bucket }) =>
            bucket.gameMode === all.gameMode && bucket.variant === all.variant && bucket.playType === all.playType,
        )
        .map(part => part.values)
      writes.push(writeSummary(db, all, parts.length ? mergeSummaries(parts) : null, now))
    }
  }
  return { writes, queries }
}

function writeSummary(
  db: Database,
  bucket: PlayerSummaryBucket,
  values: SummaryValues | null,
  now: number,
): SummaryBatchItem {
  if (!values) {
    return db
      .delete(playerSummaries)
      .where(
        and(
          eq(playerSummaries.playerId, bucket.playerId),
          eq(playerSummaries.seasonId, bucket.seasonId),
          eq(playerSummaries.gameMode, bucket.gameMode),
          eq(playerSummaries.variant, bucket.variant),
          eq(playerSummaries.playType, bucket.playType),
        ),
      )
  }
  const row = {
    playerId: bucket.playerId,
    seasonId: bucket.seasonId,
    gameMode: bucket.gameMode,
    variant: bucket.variant,
    playType: bucket.playType,
    ...pickSummaryValues(values),
    updatedAt: now,
  }
  return db
    .insert(playerSummaries)
    .values(row)
    .onConflictDoUpdate({
      target: [
        playerSummaries.playerId,
        playerSummaries.seasonId,
        playerSummaries.gameMode,
        playerSummaries.variant,
        playerSummaries.playType,
      ],
      set: { ...pickSummaryValues(values), updatedAt: now },
    })
}

/** Stored rows carry their key columns too; only the summary values are written. */
function pickSummaryValues(values: SummaryValues): SummaryValues {
  return {
    games: values.games,
    wins: values.wins,
    ratedGames: values.ratedGames,
    ratedWins: values.ratedWins,
    enemyRatingSum: values.enemyRatingSum,
    enemyRatingGames: values.enemyRatingGames,
    peakRating: values.peakRating,
    peakMatchId: values.peakMatchId,
    peakAt: values.peakAt,
    lastPlayedAt: values.lastPlayedAt,
    recentJson: values.recentJson,
    leadersJson: values.leadersJson,
  }
}
