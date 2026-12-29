import type { CivupBuildSummary, CivupParticipantSummary, CivupStyleInputs } from '@civup/analyzer/postgame'
import type { Database } from '@civup/db'
import { and, eq, inArray, ne, sql } from 'drizzle-orm'
import { PARTICIPANT_SUMMARY_VERSION } from '@civup/analyzer/postgame'
import {
  matches,
  matchParticipants,
  playerMatchResults,
  playerRatingEvents,
  playerSummaryDirty,
  tournamentMatches,
} from '@civup/db'
import { parseGameMode, redDeathLeaderMap, toLeaderboardMode } from '@civup/game'
import { SELECTED_ANALYSIS_ORDER } from '../game-archive-policy.ts'
import {
  storedCivBlitz,
  storedLeaderboardMode,
  storedPlayType,
  storedRedDeath,
} from '../public-statistics/rating-mode.ts'
import { buildPlayerSummaryWrites } from './summaries.ts'

export type PlayerMatchResultRow = typeof playerMatchResults.$inferSelect

/** The rows a player summary is built from: one season, game mode, variant and play type. */
export interface PlayerSummaryBucket {
  playerId: string
  seasonId: string
  gameMode: string
  variant: PlayerMatchResultRow['variant']
  playType: PlayerMatchResultRow['playType']
}

export const PLAYER_SUMMARY_DRAIN_BATCH = 25

/**
 * Rebuilds the per-player rows of one match from its current participants, settings and rating events.
 * Returns every bucket that held the match before or holds it now, so their summaries can be rebuilt.
 */
export async function reconcilePlayerMatchResults(db: Database, matchId: string): Promise<PlayerSummaryBucket[]> {
  const [[match], participants, events, existing, [analysis]] = await Promise.all([
    db
      .select({
        status: matches.status,
        seasonId: matches.seasonId,
        gameMode: matches.gameMode,
        finishedAt: sql<number>`coalesce(${matches.completedAt}, ${matches.createdAt})`,
        playType: storedPlayType,
        civBlitz: storedCivBlitz,
        redDeath: storedRedDeath,
        ratingMode: storedLeaderboardMode,
        tournament: sql<number>`exists(select 1 from ${tournamentMatches} where ${tournamentMatches.matchId} = ${matches.id} or ${tournamentMatches.sessionId} = ${matches.id})`,
      })
      .from(matches)
      .where(eq(matches.id, matchId))
      .limit(1),
    db
      .select({
        playerId: matchParticipants.playerId,
        team: matchParticipants.team,
        leaderId: matchParticipants.civId,
        placement: matchParticipants.placement,
      })
      .from(matchParticipants)
      .where(eq(matchParticipants.matchId, matchId)),
    db
      .select({
        playerId: playerRatingEvents.playerId,
        mode: playerRatingEvents.mode,
        before: playerRatingEvents.publicRatingBefore,
        after: playerRatingEvents.publicRatingAfter,
        decay: playerRatingEvents.publicDecayDelta,
      })
      .from(playerRatingEvents)
      .where(and(eq(playerRatingEvents.matchId, matchId), ne(playerRatingEvents.mode, 'global'))),
    db
      .select({
        playerId: playerMatchResults.playerId,
        seasonId: playerMatchResults.seasonId,
        gameMode: playerMatchResults.gameMode,
        variant: playerMatchResults.variant,
        playType: playerMatchResults.playType,
      })
      .from(playerMatchResults)
      .where(eq(playerMatchResults.matchId, matchId)),
    // The same recording the match page shows.
    db.all<{ mapping: string; summary: string | null }>(sql`
      select t.mapping_json as mapping, j.summary_json as summary from game_attempts t
      join game_analysis_sources s on s.attempt_id = t.id
      join game_analysis_jobs j on j.id = s.job_id and j.state = 'completed'
      join game_artifacts a on a.id = j.artifact_id and a.attempt_id = s.attempt_id
      where t.match_id = ${matchId} and t.current = 1
      order by ${sql.raw(SELECTED_ANALYSIS_ORDER)} limit 1`),
  ])

  const rows: PlayerMatchResultRow[] = []
  if (match?.status === 'completed') {
    const analyses = participantAnalyses(analysis, participants)
    const civBlitz = !!match.civBlitz
    const redDeath = !!match.redDeath
    const tournament = !!match.tournament
    const gameMode = parseGameMode(match.gameMode)
    const mode = gameMode ? toLeaderboardMode(gameMode, { redDeath }) : null
    const ratingMode = match.ratingMode
    const eventFor = (playerId: string) =>
      ratingMode ? events.find(event => event.playerId === playerId && event.mode === ratingMode) : undefined
    for (const participant of participants) {
      const event = eventFor(participant.playerId)
      const opponents = participants.filter(
        other =>
          other.playerId !== participant.playerId &&
          (participant.team == null || other.team == null || other.team !== participant.team),
      )
      const opponentRatings = opponents.map(other => eventFor(other.playerId)?.before ?? null)
      rows.push({
        matchId,
        playerId: participant.playerId,
        seasonId: match.seasonId ?? '',
        gameMode: match.gameMode,
        variant: civBlitz ? 'civblitz' : redDeath ? 'red-death' : 'standard',
        playType: match.playType ?? '',
        mode,
        ratingMode,
        rated: !!ratingMode && !tournament,
        tournament,
        ordinaryLeader:
          !!participant.leaderId &&
          !redDeathLeaderMap.has(participant.leaderId) &&
          !civBlitz &&
          !redDeath &&
          !tournament,
        finishedAt: match.finishedAt,
        leaderId: participant.leaderId,
        team: participant.team,
        placement: participant.placement,
        won: participant.placement === 1,
        ratingBefore: event?.before ?? null,
        ratingAfter: event?.after ?? null,
        decay: event?.decay ?? 0,
        enemyRating:
          opponentRatings.length && opponentRatings.every(rating => rating != null)
            ? opponentRatings.reduce((sum, rating) => sum + rating, 0) / opponentRatings.length
            : null,
        analysisJson: analyses.get(participant.playerId) ?? null,
      })
    }
  }

  await runSummaryBatch(db, [
    db.delete(playerMatchResults).where(eq(playerMatchResults.matchId, matchId)),
    ...rows.map(row => db.insert(playerMatchResults).values(row)),
  ])

  const buckets = new Map<string, PlayerSummaryBucket>()
  for (const row of [...existing, ...rows]) {
    const bucket = {
      playerId: row.playerId,
      seasonId: row.seasonId,
      gameMode: row.gameMode,
      variant: row.variant,
      playType: row.playType,
    }
    buckets.set(JSON.stringify(bucket), bucket)
  }
  return [...buckets.values()]
}

/** What each match row keeps from the selected recording. The standing curve stays on the job. */
export interface StoredMatchAnalysis {
  v: typeof PARTICIPANT_SUMMARY_VERSION
  build: CivupBuildSummary
  style: CivupStyleInputs
}

/**
 * The selected recording's per-player summaries, as `analysis_json` values. Recordings made before
 * summaries were stored, or for an older player list, give nothing.
 */
function participantAnalyses(
  analysis: { mapping: string; summary: string | null } | undefined,
  participants: ReadonlyArray<{ playerId: string; team: number | null }>,
): Map<string, string> {
  if (!analysis?.summary) return new Map()
  try {
    const mapping = JSON.parse(analysis.mapping) as Array<{ playerId: string; team: number | null }>
    if (
      mapping.length !== participants.length ||
      !mapping.every(slot =>
        participants.some(player => player.playerId === slot.playerId && player.team === slot.team),
      )
    )
      return new Map()
    const summary = JSON.parse(analysis.summary) as {
      participantVersion?: number
      participants?: Record<string, CivupParticipantSummary>
    }
    if (summary.participantVersion !== PARTICIPANT_SUMMARY_VERSION || !summary.participants) return new Map()
    return new Map(
      Object.entries(summary.participants).map(([playerId, participant]) => [
        playerId,
        JSON.stringify({
          v: PARTICIPANT_SUMMARY_VERSION,
          build: participant.build,
          style: participant.style,
        } satisfies StoredMatchAnalysis),
      ]),
    )
  } catch (error) {
    console.error('[player-summary] Skipped an unreadable analysis summary:', error)
    return new Map()
  }
}

type BatchItem = Parameters<Database['batch']>[0][number]

/** D1 runs the statements in one transaction; the Bun SQLite test database has no batch and runs them in order. */
export async function runSummaryBatch(db: Database, queries: [BatchItem, ...BatchItem[]]): Promise<void> {
  const runner = db as { batch?: Database['batch'] }
  if (typeof runner.batch === 'function') await runner.batch(queries)
  else for (const query of queries) await query
}

/**
 * D1 queries a batch of `matchCount` matches can take at most: the queue read and the final write
 * batch, six per match to rebuild its rows, and two reads per player (12 players at most), plus
 * one extra read for each further 20 buckets of a player.
 */
export function playerSummaryDrainQueryBound(matchCount: number): number {
  return 2 + 32 * matchCount
}

/**
 * Reconciles queued matches. A match marked again while it is being processed keeps its queue row,
 * because the delete only matches the revision that was read. `keepQueued` leaves every row for a
 * later drain. `queries` counts D1 calls; a batch call counts once, as it does against D1's
 * per-invocation limit.
 */
export async function drainPlayerSummaryQueue(
  db: Database,
  options: { matchIds?: string[]; limit?: number; keepQueued?: boolean } = {},
): Promise<{ processed: number; more: boolean; queries: number }> {
  const limit = options.limit ?? PLAYER_SUMMARY_DRAIN_BATCH
  const queued = await db
    .select()
    .from(playerSummaryDirty)
    .where(options.matchIds ? inArray(playerSummaryDirty.matchId, options.matchIds) : undefined)
    .limit(limit + 1)
  let queries = 1
  const batch = queued.slice(0, limit)
  const buckets: PlayerSummaryBucket[] = []
  for (const entry of batch) {
    buckets.push(...(await reconcilePlayerMatchResults(db, entry.matchId)))
    queries += 6
  }
  const summaries = await buildPlayerSummaryWrites(db, buckets)
  queries += summaries.queries
  const writes = [
    ...summaries.writes,
    ...(options.keepQueued
      ? []
      : batch.map(entry =>
          db
            .delete(playerSummaryDirty)
            .where(and(eq(playerSummaryDirty.matchId, entry.matchId), eq(playerSummaryDirty.revision, entry.revision))),
        )),
  ]
  if (writes.length) {
    await runSummaryBatch(db, writes as [BatchItem, ...BatchItem[]])
    queries++
  }
  return { processed: batch.length, more: queued.length > limit, queries }
}

/**
 * Drains batches until the queue is empty or one of the limits is reached. Each batch is sized so
 * its worst case still fits the query budget.
 */
export async function drainPlayerSummaryQueueWithin(
  db: Database,
  limits: { queries: number; milliseconds: number; batches: number },
): Promise<{ processed: number; more: boolean; queries: number; batches: number }> {
  const until = Date.now() + limits.milliseconds
  const result = { processed: 0, more: true, queries: 0, batches: 0 }
  while (result.more && result.batches < limits.batches && Date.now() < until) {
    let size = PLAYER_SUMMARY_DRAIN_BATCH
    while (size > 0 && result.queries + playerSummaryDrainQueryBound(size) > limits.queries) size--
    if (!size) break
    const drained = await drainPlayerSummaryQueue(db, { limit: size })
    result.processed += drained.processed
    result.queries += drained.queries
    result.more = drained.more
    result.batches++
  }
  return result
}

/**
 * Brings a just-reported match into the profile right away. The match stays queued: a refresh can
 * overlap another one for the same player and write a summary from an older read, so the
 * maintenance drain, which runs one batch at a time, rebuilds it once more. It also retries failures.
 */
export async function refreshPlayerSummariesForMatch(db: Database, matchId: string): Promise<void> {
  try {
    await drainPlayerSummaryQueue(db, { matchIds: [matchId], keepQueued: true })
  } catch (error) {
    console.error(`[player-summary] Failed to refresh summaries for match ${matchId}:`, error)
  }
}
