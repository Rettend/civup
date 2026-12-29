import type { Env } from '../env.ts'
import type { CivBlitzModInput } from '@civup/civ6-mod'
import type { CivBlitzKit, CivBlitzPartialKit } from '@civup/game'
import type { Hono, MiddlewareHandler } from 'hono'
import { and, eq, sql } from 'drizzle-orm'
import { createDb, heldMatchReports, matches, matchParticipants } from '@civup/db'
import { CIV_BLITZ_CATEGORIES } from '@civup/game'
import { lobbyCancelledEmbed } from '../embeds/match.ts'
import { requestCivBlitzModArchive, requestPendingRankDelivery } from '../maintenance/maintenance-client.ts'
import { getCurrentAppModerator } from '../services/account/moderators.ts'
import { getKvStore } from '../services/kv/batch.ts'
import { markResultLeaderboardsChanged } from '../services/leaderboard/message.ts'
import { upsertLobbyMessage } from '../services/lobby/index.ts'
import { getPendingResultError } from '../services/match/held-guard.ts'
import {
  cancelMatchByModerator,
  getCivBlitzFromDraftData,
  getDraftStateFromDraftData,
  getLeaderDataVersionFromDraftData,
  getStoredGameModeContext,
  reportMatch,
} from '../services/match/index.ts'
import { storeMatchMessageMapping } from '../services/match/message.ts'
import { publishReportedMatch } from '../services/match/report-projection.ts'
import { getHeldReport, heldParticipants } from '../services/match/report.ts'
import { getSessionLobbyProjectionByMatch } from '../services/session/index.ts'
import { isMatchTournamentLinked, refreshTournamentLeaderboard } from '../services/tournament/index.ts'
import { getSessionRecord } from '../session-runtime/session-do-client.ts'
import { rejectMismatchedActivityUser, requireAuthenticatedActivity } from './auth.ts'
import { queueBackgroundTask } from './background.ts'

export function registerMatchRoutes(app: Hono<Env>) {
  app.use('/api/match/:matchId/report', keepMatchMutationAlive)
  app.use('/api/match/:matchId/scrub', keepMatchMutationAlive)
  app.get('/api/match/state/:matchId', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response

    const matchId = c.req.param('matchId')
    const db = createDb(c.env.DB)

    if (c.req.query('reportOnly') === '1') {
      const [row] = await db
        .select({
          reported: sql<boolean>`(${matches.status} = 'completed' OR ${heldMatchReports.id} IS NOT NULL)`.mapWith(
            Boolean,
          ),
        })
        .from(matches)
        .innerJoin(matchParticipants, eq(matchParticipants.matchId, matches.id))
        .leftJoin(heldMatchReports, eq(heldMatchReports.matchId, matches.id))
        .where(and(eq(matches.id, matchId), eq(matchParticipants.playerId, auth.identity.userId)))
      if (!row) return c.json({ error: 'Only match participants can view this match.' }, 403)
      c.header('Cache-Control', 'no-store')
      return c.json(row)
    }

    const [match] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1)

    if (!match) {
      return c.json({ error: 'Match not found' }, 404)
    }

    const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, matchId))

    if (
      !participants.some(participant => participant.playerId === auth.identity.userId) &&
      !(await getCurrentAppModerator(db, auth.identity.userId))
    ) {
      return c.json({ error: 'Only match participants can view this match.' }, 403)
    }

    if (match.status === 'active') {
      const held = await getHeldReport(db, match.id)
      if (held) {
        const saved = heldParticipants(match, participants, held)
        if (!('error' in saved)) return c.json({ match, participants: saved.participants, held: true })
      }
    }
    return c.json({ match, participants })
  })

  app.get('/api/match/:matchId/civblitz/download', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response

    const matchId = c.req.param('matchId')
    const db = createDb(c.env.DB)
    const [match] = await db
      .select({
        id: matches.id,
        status: matches.status,
        draftData: matches.draftData,
      })
      .from(matches)
      .where(eq(matches.id, matchId))
      .limit(1)

    if (!match) return c.json({ error: 'Match not found' }, 404)

    const participants = await db
      .select({ playerId: matchParticipants.playerId })
      .from(matchParticipants)
      .where(eq(matchParticipants.matchId, matchId))
    if (!participants.some(participant => participant.playerId === auth.identity.userId)) {
      return c.json({ error: 'Only match participants can download this mod.' }, 403)
    }

    if (match.status === 'cancelled') return c.json({ error: 'Cancelled matches do not have a mod.' }, 409)

    if (!getCivBlitzFromDraftData(match.draftData)) {
      return c.json({ error: 'This match is not a CivBlitz draft.' }, 422)
    }

    const state = getDraftStateFromDraftData(match.draftData)
    if (
      !state ||
      state.status !== 'complete' ||
      !state.civBlitz ||
      !Array.isArray(state.seats) ||
      !isRecord(state.civBlitz.lockedKits)
    ) {
      return c.json({ error: 'The CivBlitz draft is not complete.' }, 409)
    }

    const seats: CivBlitzModInput['seats'][number][] = []
    for (let seatIndex = 0; seatIndex < state.seats.length; seatIndex += 1) {
      const seat = state.seats[seatIndex]
      const kit = state.civBlitz.lockedKits[seatIndex]
      if (!seat || !isCompleteCivBlitzKit(kit)) {
        return c.json({ error: 'The finalized CivBlitz draft is missing a complete player kit.' }, 422)
      }
      seats.push({ seatIndex, displayName: seat.displayName, kit })
    }

    const input: CivBlitzModInput = {
      matchId,
      leaderDataVersion: getLeaderDataVersionFromDraftData(match.draftData),
      excludeBbgExpanded: state.civBlitz.excludeBbgExpanded,
      seats,
    }

    try {
      return await requestCivBlitzModArchive(c.env.MaintenanceDO, input)
    } catch (error) {
      console.error(`Failed to request CivBlitz mod for match ${matchId}:`, error)
      return c.json({ error: 'Failed to generate the match mod.' }, 500)
    }
  })

  app.post('/api/match/:matchId/report', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response

    const kv = getKvStore(c.env)
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: 'Invalid JSON payload' }, 400)
    }

    if (!body || typeof body !== 'object') {
      return c.json({ error: 'Invalid request body' }, 400)
    }

    const { reporterId, placements, leaderAssignments } = body as {
      reporterId?: string
      placements?: string
      leaderAssignments?: unknown
    }
    if (typeof reporterId !== 'string' || typeof placements !== 'string') {
      return c.json({ error: 'reporterId and placements are required strings' }, 400)
    }
    if (leaderAssignments !== undefined && !isStringRecord(leaderAssignments)) {
      return c.json({ error: 'leaderAssignments must be an object of player IDs to leader IDs' }, 400)
    }

    const mismatch = rejectMismatchedActivityUser(c, reporterId, auth.identity.userId)
    if (mismatch) return mismatch

    const db = createDb(c.env.DB)
    const liveLobbyBeforeReport = await getSessionLobbyProjectionByMatch(db, c.req.param('matchId'))
    const result = await reportMatch(
      db,
      kv,
      {
        matchId: c.req.param('matchId'),
        reporterId: auth.identity.userId,
        placements,
        leaderAssignments,
      },
      {
        sessionNamespace: c.env.SessionDO,
        rankedRoleGuildId: liveLobbyBeforeReport?.guildId ?? null,
        minimalResult: true,
      },
    )

    if ('error' in result) {
      return c.json({ error: result.error }, 400)
    }

    if (result.reportProcessing) {
      return c.json({
        ok: true,
        reportProcessing: true,
        reportFinalizing: result.reportFinalizing === true,
        match: result.match,
        participants: result.participants,
      })
    }

    queueBackgroundTask(
      c,
      () => publishReportedMatch(c.env, db, kv, result, liveLobbyBeforeReport, auth.identity),
      `[match-report] failed to publish match ${result.match.id}:`,
    )

    return c.json({
      ok: true,
      held: result.held,
      alreadyReported: result.idempotent === true || undefined,
      match: result.match,
      participants: result.participants,
    })
  })

  app.post('/api/match/:matchId/scrub', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response

    const kv = getKvStore(c.env)
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: 'Invalid JSON payload' }, 400)
    }

    if (!body || typeof body !== 'object') {
      return c.json({ error: 'Invalid request body' }, 400)
    }

    const { reporterId } = body as { reporterId?: string }
    if (typeof reporterId !== 'string' || reporterId.length === 0) {
      return c.json({ error: 'reporterId is required' }, 400)
    }

    const mismatch = rejectMismatchedActivityUser(c, reporterId, auth.identity.userId)
    if (mismatch) return mismatch

    const matchId = c.req.param('matchId')
    const db = createDb(c.env.DB)
    const pending = await getPendingResultError(db, matchId)
    if (pending) return c.json(pending, 409)

    const [match] = await db
      .select({
        id: matches.id,
        status: matches.status,
        draftData: matches.draftData,
      })
      .from(matches)
      .where(eq(matches.id, matchId))
      .limit(1)

    if (!match) {
      return c.json({ error: `Match **${matchId}** not found.` }, 404)
    }

    const participants = await db
      .select({ playerId: matchParticipants.playerId })
      .from(matchParticipants)
      .where(eq(matchParticipants.matchId, matchId))

    if (!participants.some(participant => participant.playerId === auth.identity.userId)) {
      return c.json({ error: 'Only match participants can scrub this match.' }, 403)
    }

    const lobby = await getSessionLobbyProjectionByMatch(db, matchId)
    const record = await getSessionRecord(c.env.SessionDO, matchId)
    if (!record || record.hostId !== auth.identity.userId) {
      return c.json({ error: 'Only the match host can scrub this match.' }, 403)
    }

    if (match.status === 'completed' || typeof (body as Record<string, unknown>).requestId === 'string') {
      if (!c.env.SessionDO) return c.json({ error: 'Match changes are unavailable right now.' }, 503)
      const response = await c.env.SessionDO.get(c.env.SessionDO.idFromName(matchId)).fetch(
        new Request('https://session.local/commands/match-change', {
          method: 'POST',
          body: JSON.stringify({ ...body, actorId: auth.identity.userId, action: 'scrap' }),
        }),
      )
      if (!response.ok) return response
      const [updated] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1)
      const rows = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, matchId))
      return c.json({ ...(await response.json<Record<string, unknown>>()), match: updated, participants: rows })
    }
    if (record.phase === 'cancelled') return c.json({ error: 'This match was already scrapped.' }, 409)

    const result = await cancelMatchByModerator(
      db,
      kv,
      {
        matchId,
        cancelledAt: Date.now(),
        actorId: auth.identity.userId,
        reason: 'Match scrapped by the host.',
      },
      {
        sessionNamespace: c.env.SessionDO,
        rankedRoleGuildId: lobby?.guildId ?? null,
      },
    )

    if ('error' in result) {
      return c.json({ error: result.error }, 400)
    }

    if (lobby) {
      try {
        const scrubber = {
          userId: auth.identity.userId,
          displayName: auth.identity.displayName,
          avatarUrl: auth.identity.avatarUrl,
        }
        const updatedLobby = await upsertLobbyMessage(
          kv,
          c.env.DISCORD_TOKEN,
          lobby,
          {
            embeds: [
              lobbyCancelledEmbed(
                lobby.mode,
                result.participants,
                'scrub',
                undefined,
                lobby.draftConfig.leaderDataVersion,
                lobby.draftConfig.redDeath,
                scrubber,
                lobby.draftConfig.civBlitz,
              ),
            ],
            components: [],
          },
          { db, sessionNamespace: c.env.SessionDO },
        )
        await storeMatchMessageMapping(db, updatedLobby.messageId, result.match.id)
      } catch (error) {
        console.error(`Failed to update scrubbed lobby embed for match ${result.match.id}:`, error)
      }
    }

    if (result.previousStatus === 'completed') {
      const scrubContext = getStoredGameModeContext(result.match.gameMode, result.match.draftData)
      const isTournamentMatch = await isMatchTournamentLinked(db, result.match.id)
      if (isTournamentMatch) {
        await refreshTournamentLeaderboard(db, kv, c.env.DISCORD_TOKEN).catch(error => {
          console.error(`Failed to refresh tournament leaderboard after activity scrub ${result.match.id}:`, error)
        })
      }
      if (!isTournamentMatch && scrubContext) {
        try {
          await markResultLeaderboardsChanged(db, kv, `activity-scrub:${result.match.id}`, scrubContext)
        } catch (error) {
          console.error(`Failed to mark leaderboards dirty after scrub ${result.match.id}:`, error)
        }
      }
      c.executionCtx.waitUntil(requestPendingRankDelivery(c.env.MaintenanceDO))
    }

    return c.json({ ok: true, match: result.match, participants: result.participants })
  })
}

/** Keep accepted work alive for the Worker's waitUntil window if the Activity disconnects. */
export const keepMatchMutationAlive: MiddlewareHandler<Env> = async (c, next) => {
  const context = c.executionCtx
  const task = next()
  context.waitUntil(task)
  await task
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  return Object.values(value).every(entry => typeof entry === 'string')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

function isCompleteCivBlitzKit(value: CivBlitzPartialKit | undefined): value is CivBlitzKit {
  return (
    value != null &&
    CIV_BLITZ_CATEGORIES.every(category => typeof value[category] === 'string' && value[category]!.length > 0)
  )
}
