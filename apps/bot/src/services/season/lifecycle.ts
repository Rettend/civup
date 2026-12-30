import type { DbBatchItem } from '../db/batch.ts'
import type { Database } from '@civup/db'
import type { LeaderboardMode } from '@civup/game'
import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm'
import { seasonPeakRanks, seasons } from '@civup/db'
import { getLeaderboardMinGames, PUBLIC_RATING_BANDS, publicRatingRank } from '@civup/rating'
import { resetLeaderboards } from '../leaderboard/message.ts'
import { ladderBand } from '../leaderboard/rank.ts'
import { convertOpenRankedLobbiesToNormal } from '../lobby/convert.ts'
import { seasonEffectiveGamesSql } from '../player/provisional.ts'
import { maintenanceGuard, maintenanceQuote, validateMaintenanceStatements } from './cutover.ts'
import { peakWriteStatements } from './finalization.ts'
import { markRatingMutationUncertain, runUnbufferedRatingMutation } from './maintenance.ts'
import { SEASON_REPORTING_WINDOW_MS } from './policy.ts'
import { finalizeSeasonSnapshotRoles } from './snapshot-roles.ts'
import { seasonStandingsWriteStatement } from './standings.ts'

export type SeasonRow = typeof seasons.$inferSelect

/** The pieces of the worker environment the season lifecycle needs. */
export interface SeasonLifecycleEnv {
  kv: KVNamespace
  token?: string
  guildId?: string
  sessionNamespace?: DurableObjectNamespace | null
}

const FINALIZE_LABEL = 'season:finalize'
const HISTORY_ROLE_PAGE_SIZE = 25
export const endFollowUpKey = (seasonId: string) => `lifecycle:end-followup:${seasonId}`
export const historyRolesKey = (seasonId: string) => `lifecycle:history-roles:${seasonId}`

/** One atomic batch of raw statements. A failed batch writes nothing, but the outcome is unknown to the caller. */
export async function runRawSeasonBatch(db: Database, statements: string[]): Promise<void> {
  validateMaintenanceStatements(statements)
  if (typeof db.batch !== 'function')
    throw new Error('Season changes require an atomic database batch; sequential writes are not supported.')
  try {
    await db.batch(
      statements.map(statement => db.run(sql.raw(statement))) as unknown as [DbBatchItem, ...DbBatchItem[]],
    )
  } catch (error) {
    markRatingMutationUncertain()
    throw error
  }
}

function unwrap<T>(result: T | { error: string }): T {
  if (result && typeof result === 'object' && 'error' in result && typeof result.error === 'string')
    throw new Error(result.error)
  return result as T
}

/**
 * The best division each player reached, taken from the saved division results, so they stay on record after
 * the season closes. Division results do not change once the season has ended.
 */
function finalDivisionPeakStatements(seasonId: string, at: number): string[] {
  const q = maintenanceQuote(seasonId)
  const source = `FROM division_rank_states st JOIN division_rank_policies pol ON pol.guild_id = st.guild_id
    WHERE pol.season_id = ${q} AND pol.phase = 'active' AND st.result_json IS NOT NULL
      AND json_extract(st.result_json, '$.band.minimum') IS NOT NULL
      AND EXISTS(SELECT 1 FROM season_rating_states r WHERE r.season_id = ${q} AND r.player_id = st.player_id AND r.mode = 'global' AND r.season_games > 0)`
  return [
    `INSERT INTO season_peak_division_ranks(season_id, player_id, minimum, achieved_at)
      SELECT ${q}, st.player_id, max(json_extract(st.result_json, '$.band.minimum')), ${at} ${source} GROUP BY st.player_id
      ON CONFLICT(season_id, player_id) DO UPDATE SET minimum = excluded.minimum, achieved_at = excluded.achieved_at
      WHERE season_peak_division_ranks.minimum < excluded.minimum`,
    `INSERT INTO season_peak_ranks(season_id, player_id, tier, source_mode, achieved_at)
      SELECT ${q}, player_id, tier, source_mode, ${at} FROM (
        SELECT st.player_id AS player_id, json_extract(st.result_json, '$.band.tier') AS tier,
          json_extract(st.result_json, '$.sourceMode') AS source_mode,
          min(CAST(substr(json_extract(st.result_json, '$.band.tier'), 5) AS INTEGER)) AS best ${source} GROUP BY st.player_id
      ) WHERE tier IS NOT NULL
      ON CONFLICT(season_id, player_id) DO UPDATE SET tier = excluded.tier, source_mode = excluded.source_mode, achieved_at = excluded.achieved_at
      WHERE CAST(substr(excluded.tier, 5) AS INTEGER) < CAST(substr(season_peak_ranks.tier, 5) AS INTEGER)`,
  ]
}

export interface EndedSeason extends SeasonRow {
  /** False when the season had already been ended by an earlier call. */
  justEnded: boolean
}

/** Ends the running ranked season. Safe to repeat: a season that is already over is returned unchanged. */
export async function endRankedSeason(db: Database, input: { now?: number } = {}): Promise<EndedSeason> {
  const pending = await db.all(sql`SELECT 1 FROM rating_mutation_leases WHERE match_id LIKE 'match-change:%' LIMIT 1`)
  if (pending.length) throw new Error('Results are still being saved. Try ending the season again in a moment.')
  const result = await runUnbufferedRatingMutation(
    db,
    'season:end',
    async (): Promise<EndedSeason | { error: string }> => {
      const [season] = await db.select().from(seasons).where(eq(seasons.active, true)).limit(1)
      if (!season) {
        const [latest] = await db
          .select()
          .from(seasons)
          .orderBy(sql`${seasons.seasonNumber} desc`)
          .limit(1)
        if (
          latest?.ratingSystem === 'rp' &&
          !latest.active &&
          latest.reportingDeadline != null &&
          latest.finalizedAt == null
        )
          return { ...latest, justEnded: false }
        return { error: 'There is no active season to end.' }
      }
      if (season.ratingSystem !== 'rp' || !season.isolatedRatingsEnabled)
        return { error: 'This season cannot be ended here.' }
      if (!season.publicReadsEnabled) return { error: 'This season is still being set up. Try again in a few minutes.' }
      const endsAt = input.now ?? Date.now()
      if (!Number.isSafeInteger(endsAt) || endsAt < season.startsAt)
        return { error: 'A season cannot end before it started.' }
      const reportingDeadline = endsAt + SEASON_REPORTING_WINDOW_MS
      const q = maintenanceQuote(season.id)
      await runRawSeasonBatch(db, [
        maintenanceGuard(`NOT EXISTS(SELECT 1 FROM rating_mutation_leases WHERE match_id LIKE 'match-change:%')`),
        maintenanceGuard(
          `EXISTS(SELECT 1 FROM seasons WHERE id = ${q} AND active = 1 AND ends_at IS NULL AND rating_system = 'rp' AND public_reads_enabled = 1)`,
        ),
        ...finalDivisionPeakStatements(season.id, endsAt),
        `UPDATE seasons SET active = 0, ends_at = ${endsAt}, reporting_deadline = ${reportingDeadline} WHERE id = ${q} AND active = 1`,
      ])
      return { ...season, active: false, endsAt, reportingDeadline, justEnded: true }
    },
  )
  return unwrap(result)
}

/**
 * Work that follows the end of a season and can be repeated safely: waiting ranked lobbies become normal
 * games and leaderboards switch to the final standings view.
 */
export async function runSeasonEndFollowUp(
  db: Database,
  env: SeasonLifecycleEnv,
  season: Pick<SeasonRow, 'id' | 'name'>,
): Promise<{ converted: number; failed: number; done: boolean }> {
  const lobbies = await convertOpenRankedLobbiesToNormal(env.kv, env.token, {
    db,
    sessionNamespace: env.sessionNamespace,
  })
  await resetLeaderboards(db, env.kv, `season-ended:${season.id}`)
  const done = lobbies.failed === 0
  if (done) await env.kv.put(endFollowUpKey(season.id), JSON.stringify({ at: Date.now() }))
  return { ...lobbies, done }
}

/** The hourly check that repeats an unfinished season-end follow-up, such as after a crash. */
export async function retryPendingSeasonEndFollowUp(db: Database, env: SeasonLifecycleEnv): Promise<boolean> {
  const [season] = await db
    .select()
    .from(seasons)
    .where(and(eq(seasons.ratingSystem, 'rp'), eq(seasons.active, false), isNull(seasons.finalizedAt)))
    .orderBy(sql`${seasons.seasonNumber} desc`)
    .limit(1)
  if (!season?.reportingDeadline) return false
  if (await env.kv.get(endFollowUpKey(season.id))) return false
  await runSeasonEndFollowUp(db, env, season)
  return true
}

export type FinalizeResult =
  | { status: 'none' }
  | { status: 'busy'; seasonId: string }
  | { status: 'finalized'; seasonId: string; modePeaks: number }

/** Saves each player's best mode ranks and the final standings once the reporting window has closed. */
export async function finalizeRankedSeason(db: Database, input: { now?: number } = {}): Promise<FinalizeResult> {
  const now = input.now ?? Date.now()
  const [candidate] = await db
    .select()
    .from(seasons)
    .where(
      and(
        eq(seasons.ratingSystem, 'rp'),
        eq(seasons.active, false),
        isNull(seasons.finalizedAt),
        sql`${seasons.reportingDeadline} is not null and ${seasons.reportingDeadline} <= ${now}`,
      ),
    )
    .orderBy(asc(seasons.seasonNumber))
    .limit(1)
  if (!candidate) return { status: 'none' }
  const result = await runUnbufferedRatingMutation(db, FINALIZE_LABEL, async (): Promise<FinalizeResult> => {
    const [otherWriters] = await db.all<{ count: number }>(
      sql`SELECT count(*) AS count FROM rating_mutation_leases WHERE match_id != ${FINALIZE_LABEL}`,
    )
    if (otherWriters && otherWriters.count > 0) return { status: 'busy', seasonId: candidate.id }
    // Results held while ratings were paused still belong to this season, so the standings wait for them.
    const [held] = await db.all<{ count: number }>(
      sql`SELECT count(*) AS count FROM held_match_reports JOIN matches ON matches.id = held_match_reports.match_id
        WHERE matches.season_id = ${candidate.id}`,
    )
    if (held && held.count > 0) return { status: 'busy', seasonId: candidate.id }
    const [season] = await db.select().from(seasons).where(eq(seasons.id, candidate.id)).limit(1)
    if (!season || season.active || season.finalizedAt != null) return { status: 'none' }
    if (!season.publicReadsEnabled) throw new Error(`Season ${season.seasonNumber} has no public ratings to finalize.`)
    const q = maintenanceQuote(season.id)
    const states = await db.all<{
      player_id: string
      mode: string
      public_rating: number | null
      games: number | null
      effective_games: number | null
      season_games: number
      season_effective_games: number
      placement: number
    }>(sql`SELECT player_id, mode, public_rating, json_extract(evidence, '$.gamesPlayed') AS games,
        json_extract(evidence, '$.effectiveGames') AS effective_games, season_games,
        ${sql.raw(seasonEffectiveGamesSql('r'))} AS season_effective_games,
        EXISTS (SELECT 1 FROM season_rating_configurations c
          WHERE c.season_id=r.season_id AND c.mode=r.mode AND c.rating_policy='placement-v1') AS placement
      FROM season_rating_states r WHERE season_id = ${season.id} AND mode != 'global'`)
    // Each result's RP with the effective games counted after it, so a high is ranked as the ladder showed it then.
    const highs = await db.all<{ player_id: string; mode: string; rating: number; later_games: number | null }>(
      sql`SELECT player_id, mode, public_rating_after AS rating,
          sum(effective_games_delta) OVER (PARTITION BY player_id, mode
            ORDER BY public_sequence, match_created_at, match_id ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING) AS later_games
        FROM player_rating_events
        WHERE season_id = ${season.id} AND mode != 'global' AND public_rating_after IS NOT NULL`,
    )
    const highsByKey = Map.groupBy(highs, row => `${row.player_id}:${row.mode}`)
    const modes = states
      .filter(row => row.public_rating != null && (!row.placement || row.season_games > 0))
      .map(row => {
        const mode = row.mode as LeaderboardMode
        const effectiveGames = row.effective_games ?? 0
        const placement = !!row.placement && mode !== 'red-death'
        const candidates = [
          { rating: row.public_rating!, effectiveGames, seasonEffectiveGames: row.season_effective_games },
          ...(highsByKey.get(`${row.player_id}:${row.mode}`) ?? []).map(high => ({
            rating: high.rating,
            seasonEffectiveGames: row.season_effective_games - (high.later_games ?? 0),
            effectiveGames: Math.max(0, effectiveGames - (high.later_games ?? 0)),
          })),
        ]
        // Mode ranks follow the ladder: the RP band, limited by the effective games played. Red Death keeps the RP band.
        const best = Math.max(
          ...candidates.map(candidate => {
            const band =
              mode === 'red-death'
                ? publicRatingRank(candidate.rating)
                : ladderBand({
                    mode,
                    publicRating: candidate.rating,
                    effectiveGames: candidate.effectiveGames,
                    placement,
                    seasonGames: row.season_games,
                    seasonEffectiveGames: candidate.seasonEffectiveGames,
                  })
            return band ? PUBLIC_RATING_BANDS.indexOf(band) : -1
          }),
        )
        const eligible = placement || (row.games ?? 0) >= getLeaderboardMinGames(mode)
        return {
          season_id: season.id,
          player_id: row.player_id,
          mode: row.mode,
          tier: eligible ? (PUBLIC_RATING_BANDS[best]?.tier ?? null) : null,
          rating: Math.round(Math.max(...candidates.map(candidate => candidate.rating))),
          achieved_at: season.endsAt ?? now,
        }
      })
    const [digest] = await db.all<{ count: number; revisions: number; latest: number }>(
      sql`SELECT count(*) AS count, coalesce(sum(revision), 0) AS revisions, coalesce(max(updated_at), 0) AS latest
        FROM season_rating_states WHERE season_id = ${season.id}`,
    )
    await runRawSeasonBatch(db, [
      maintenanceGuard(
        `NOT EXISTS(SELECT 1 FROM rating_mutation_leases WHERE match_id != ${maintenanceQuote(FINALIZE_LABEL)})`,
      ),
      maintenanceGuard(
        `EXISTS(SELECT 1 FROM seasons WHERE id = ${q} AND active = 0 AND finalized_at IS NULL AND public_reads_enabled = 1)`,
      ),
      maintenanceGuard(
        `(SELECT count(*) FROM season_rating_states WHERE season_id = ${q}) = ${digest!.count}
          AND (SELECT coalesce(sum(revision), 0) FROM season_rating_states WHERE season_id = ${q}) = ${digest!.revisions}
          AND (SELECT coalesce(max(updated_at), 0) FROM season_rating_states WHERE season_id = ${q}) = ${digest!.latest}`,
      ),
      ...peakWriteStatements([], modes),
      // The standings are saved after the season is marked final, because that bumps the standings revision.
      `UPDATE seasons SET finalized_at = ${now} WHERE id = ${q} AND finalized_at IS NULL`,
      seasonStandingsWriteStatement(season.id),
    ])
    return { status: 'finalized', seasonId: season.id, modePeaks: modes.length }
  })
  return unwrap(result)
}

/**
 * Hands out the finished season's history roles, one page of players per call. The cursor is kept in KV, so the
 * work resumes where it stopped. Returns true when every player has been handled.
 */
export async function assignSeasonHistoryRoles(
  db: Database,
  env: SeasonLifecycleEnv,
  season: SeasonRow,
  pages = 1,
): Promise<boolean> {
  if (!env.token || !env.guildId) return true
  const cursorKey = historyRolesKey(season.id)
  const saved = await env.kv.get<{ after: string | null; done: boolean }>(cursorKey, 'json')
  if (saved?.done) return true
  let after = saved?.after ?? null
  for (let page = 0; page < pages; page++) {
    const rows = await db
      .select({ playerId: seasonPeakRanks.playerId })
      .from(seasonPeakRanks)
      .where(and(eq(seasonPeakRanks.seasonId, season.id), after ? gt(seasonPeakRanks.playerId, after) : undefined))
      .orderBy(asc(seasonPeakRanks.playerId))
      .limit(HISTORY_ROLE_PAGE_SIZE)
    if (rows.length)
      await finalizeSeasonSnapshotRoles(
        db,
        env.kv,
        env.guildId,
        env.token,
        season,
        rows.map(row => row.playerId),
      )
    after = rows.at(-1)?.playerId ?? after
    const done = rows.length < HISTORY_ROLE_PAGE_SIZE
    await env.kv.put(cursorKey, JSON.stringify({ after, done }))
    if (done) return true
  }
  return false
}

/**
 * Hourly: finalize a season whose reporting window closed. Its history roles are handed out once the next season
 * has opened, so players keep their current rank roles through the off-season.
 */
export async function runSeasonFinalization(
  db: Database,
  env: SeasonLifecycleEnv,
  now = Date.now(),
): Promise<FinalizeResult | { status: 'roles'; seasonId: string; done: boolean }> {
  const result = await finalizeRankedSeason(db, { now })
  if (result.status === 'finalized') {
    await resetLeaderboards(db, env.kv, `season-finalized:${result.seasonId}`)
  }
  if (result.status !== 'none') return result
  if (!env.token || !env.guildId) return result
  // A finished season whose history roles are still being handed out.
  const [season] = await db
    .select()
    .from(seasons)
    .where(and(eq(seasons.ratingSystem, 'rp'), eq(seasons.active, false), sql`${seasons.finalizedAt} is not null`))
    .orderBy(sql`${seasons.seasonNumber} desc`)
    .limit(1)
  if (!season) return result
  const [next] = await db
    .select({ id: seasons.id })
    .from(seasons)
    .where(and(gt(seasons.seasonNumber, season.seasonNumber), eq(seasons.publicReadsEnabled, true)))
    .limit(1)
  if (!next) return result
  const saved = await env.kv.get<{ done: boolean }>(historyRolesKey(season.id), 'json')
  if (saved?.done) return result
  return { status: 'roles', seasonId: season.id, done: await assignSeasonHistoryRoles(db, env, season, 4) }
}
