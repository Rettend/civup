import type { Env } from '../../env.ts'
import type { Database } from '@civup/db'
import { and, asc, count, eq, sql } from 'drizzle-orm'
import { createDb, heldMatchReports, matches, matchParticipants, ratingMaintenance } from '@civup/db'
import { lobbyCancelledEmbed, lobbyComponents, lobbyDraftCompleteEmbed } from '../../embeds/match.ts'
import { queueSessionReportedDiscordSync } from '../../session-runtime/session-do-client.ts'
import { deleteChannelMessage, editChannelMessage, isDiscordApiError } from '../discord/index.ts'
import { getKvStore } from '../kv/batch.ts'
import { getSessionLobbyProjectionByMatch } from '../session/index.ts'
import { getSystemChannel } from '../system/channels.ts'
import { getStoredGameModeContext, getMapVoteResultFromDraftData } from './draft-data.ts'
import { clearMatchMessageMapping, listMatchMessageIds } from './message.ts'
import { publishReportedMatch } from './report-projection.ts'
import { recoverCompletedHeldReport, reportMatch } from './report.ts'

async function removePendingMessages(env: Env['Bindings'], db: Database, row: typeof heldMatchReports.$inferSelect) {
  const { matchId, archiveId, archiveChannelId } = row
  if (archiveId && archiveChannelId) {
    await deleteChannelMessage(env.DISCORD_TOKEN, archiveChannelId, archiveId).catch(error => {
      if (!isDiscordApiError(error, 404))
        console.error('[held-report] could not remove pending archive', { matchId }, error)
    })
    await clearMatchMessageMapping(db, archiveId)
  }
  const [match] = await db.select().from(matches).where(eq(matches.id, matchId))
  if (!match || match.status === 'completed') return
  const context = getStoredGameModeContext(match.gameMode, match.draftData)
  if (!context) return
  const lobby = await getSessionLobbyProjectionByMatch(db, matchId)
  const messageId = lobby?.messageId ?? (await listMatchMessageIds(db, matchId))[0]
  if (!messageId) return
  const channelId = lobby?.channelId ?? (await getSystemChannel(env.KV, 'draft'))
  if (!channelId) return
  const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, matchId))
  const { mode, leaderDataVersion, redDeath, civBlitz } = context
  const cancelled = match.status === 'cancelled'
  const embed = cancelled
    ? lobbyCancelledEmbed(
        mode,
        participants,
        'scrub',
        undefined,
        leaderDataVersion,
        redDeath,
        undefined,
        civBlitz,
        context.bbgBetaVersion,
      )
    : lobbyDraftCompleteEmbed(
        mode,
        participants,
        getMapVoteResultFromDraftData(match.draftData),
        leaderDataVersion,
        redDeath,
        civBlitz,
        !context.ranked,
        context.bbgBetaVersion,
      )
  await editChannelMessage(env.DISCORD_TOKEN, channelId, messageId, {
    embeds: [embed],
    components: cancelled ? [] : lobbyComponents(mode, matchId),
    allowed_mentions: { parse: [] },
  })
}

/** Ratings for the match are saved even if finishing the match failed afterwards. */
function ratingsCommitted(matchId: string) {
  return sql`(EXISTS (SELECT 1 FROM season_match_reports WHERE match_id = ${matchId} AND cancelled_at IS NULL)
    OR EXISTS (SELECT 1 FROM player_rating_events WHERE match_id = ${matchId}))`
}

async function hasCommittedRatings(db: Database, matchId: string) {
  const [row] = await db
    .select({ committed: sql<number>`${ratingsCommitted(matchId)}` })
    .from(sql`(select 1) as held_ratings`)
  return !!row?.committed
}

async function discardUnreported(env: Env['Bindings'], db: Database, row: typeof heldMatchReports.$inferSelect) {
  const [removed] = await db
    .delete(heldMatchReports)
    .where(
      and(
        currentAttempt(row),
        sql`NOT EXISTS (SELECT 1 FROM ${matches} WHERE id = ${row.matchId} AND status = 'completed')`,
        sql`NOT ${ratingsCommitted(row.matchId)}`,
      ),
    )
    .returning()
  if (!removed) return false
  await removePendingMessages(env, db, removed).catch(error =>
    console.error('[held-report] could not clear pending messages', { matchId: row.matchId }, error),
  )
  return true
}

function currentAttempt(row: typeof heldMatchReports.$inferSelect) {
  return and(eq(heldMatchReports.id, row.id), eq(heldMatchReports.attempts, row.attempts))
}

const MAX_ATTEMPTS = 5

async function finishFailedReport(env: Env['Bindings'], db: Database, row: typeof heldMatchReports.$inferSelect) {
  const { matchId } = row
  console.error('[held-report] retry limit reached', { matchId, lastError: row.lastError })
  if (await discardUnreported(env, db, row)) return 'dropped'
  const [completed] = await db.select().from(heldMatchReports).where(currentAttempt(row))
  if (!completed) return
  const [match] = await db.select({ status: matches.status }).from(matches).where(eq(matches.id, matchId))
  if (match?.status !== 'completed') {
    // Ratings are saved but the match never finished. Keep the result so later drains can finish it.
    console.error('[held-report] keeping a result with saved ratings until its match is finished', { matchId })
    return
  }
  const { archiveId, archiveChannelId } = completed
  await queueSessionReportedDiscordSync(env.SessionDO, matchId, {
    matchId,
    reason: 'Held report retry limit reached',
    pendingArchive: archiveId && archiveChannelId ? { messageId: archiveId, channelId: archiveChannelId } : undefined,
  }).catch(error => console.error('[held-report] could not queue Discord repair', { matchId }, error))
  const [deleted] = await db.delete(heldMatchReports).where(currentAttempt(row)).returning({ id: heldMatchReports.id })
  if (deleted) return 'applied'
}

export async function drainHeldReports(
  env: Env['Bindings'],
  options: { allowDirectTerminalWriteForTests?: boolean } = {},
) {
  const db = createDb(env.DB)
  const kv = getKvStore(env)
  const queue = heldMatchReports
  const open = sql`EXISTS (SELECT 1 FROM ${ratingMaintenance} WHERE id = 1 AND state = 'open')`
  const ready = sql`(${queue.lastAttemptAt} IS NULL OR ${queue.lastAttemptAt} <= ${Date.now() - 120_000})`
  const rows = await db
    .select()
    .from(queue)
    .where(and(open, ready))
    .orderBy(asc(queue.attempts), asc(queue.id))
    .limit(5)
  let applied = 0
  let dropped = 0
  for (const row of rows.sort((a, b) => a.id - b.id)) {
    const { id, matchId, reporterId, guildId, placements, leaderAssignments, createdAt } = row
    let attempt: typeof queue.$inferSelect | undefined
    try {
      ;[attempt] = await db
        .update(queue)
        .set({ attempts: row.attempts + 1, lastAttemptAt: Date.now(), lastError: null })
        .where(and(currentAttempt(row), open, ready))
        .returning()
      if (!attempt) continue
      if (row.attempts >= MAX_ATTEMPTS && !(await hasCommittedRatings(db, matchId)))
        throw new Error('Interrupted final attempt')
      const [match] = await db.select().from(matches).where(eq(matches.id, matchId))
      if (!match || match.status === 'cancelled') {
        console.warn('[held-report] match is no longer open', { matchId, status: match?.status })
        if (await discardUnreported(env, db, attempt)) dropped++
        continue
      }
      const lobby = await getSessionLobbyProjectionByMatch(db, matchId)
      const result =
        match.status === 'completed'
          ? await recoverCompletedHeldReport(db, match, { ...options, sessionNamespace: env.SessionDO })
          : await reportMatch(
              db,
              kv,
              { matchId, reporterId, placements, leaderAssignments: leaderAssignments ?? undefined },
              {
                ...options,
                sessionNamespace: env.SessionDO,
                rankedRoleGuildId: guildId,
                minimalResult: true,
                heldReportId: id,
                // The season still takes a result reported before its deadline; ratings use the time it is saved.
                reportedAt: createdAt,
              },
            )
      if ('error' in result && result.invalid) {
        console.warn('[held-report] invalid result', { matchId, error: result.error })
        if (await discardUnreported(env, db, attempt)) dropped++
        continue
      }
      if ('error' in result || result.reportProcessing || result.held || result.match.status !== 'completed') {
        throw new Error('error' in result ? result.error : 'Processing')
      }
      await publishReportedMatch(env, db, kv, result, lobby, { userId: reporterId }, attempt)
      const [deleted] = await db.delete(queue).where(currentAttempt(attempt)).returning({ id: queue.id })
      if (deleted) applied++
    } catch (error) {
      console.error('[held-report] attempt failed', { matchId }, error)
      if (!attempt) continue
      try {
        const [failed] = await db
          .update(queue)
          .set({ lastError: String(error).slice(0, 500), lastAttemptAt: Date.now() })
          .where(currentAttempt(attempt))
          .returning()
        if (failed && failed.attempts >= MAX_ATTEMPTS) {
          const outcome = await finishFailedReport(env, db, failed)
          if (outcome === 'applied') applied++
          if (outcome === 'dropped') dropped++
        }
      } catch (cause) {
        console.error('[held-report] could not finish failed attempt', { matchId }, cause)
      }
    }
  }
  const [total] = await db.select({ remaining: count() }).from(queue)
  return { applied, dropped, remaining: total!.remaining }
}
