import type { Env } from '../env.ts'
import type { Hono } from 'hono'
import { and, desc, eq, lt, ne, sql } from 'drizzle-orm'
import {
  accountPlayers,
  appModeratorAudit,
  authUsers,
  createDb,
  matchChangeAudit,
  matchChangeNotifications,
  matches,
  matchParticipants,
} from '@civup/db'
import { getCurrentAppModerator, setAppModerator } from '../services/account/moderators.ts'
import { getActivityFeatures, setActivityFeatures } from '../services/activity/features.ts'
import { matchResultToken } from '../session-runtime/match-changes.ts'
import { getSessionRecord } from '../session-runtime/session-do-client.ts'
import { requireAuthenticatedActivity } from './auth.ts'

export function registerMatchChangeRoutes(app: Hono<Env>) {
  app.get('/api/match/:matchId/changes', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response
    if (!c.env.SessionDO) return c.json({ error: 'Match changes are unavailable right now.' }, 503)
    const db = createDb(c.env.DB)
    const matchId = c.req.param('matchId')
    const record = await getSessionRecord(c.env.SessionDO, matchId)
    if (!record) return c.json({ error: 'Match not found.' }, 404)
    const moderator = !!(await getCurrentAppModerator(db, auth.identity.userId))
    if (!moderator && !record.roster.participants.some(p => p.playerId === auth.identity.userId))
      return c.json({ error: 'Only match players or CivUp moderators can view these controls.' }, 403)
    const response = await c.env.SessionDO.get(c.env.SessionDO.idFromName(matchId)).fetch(
      'https://session.local/match-changes',
    )
    if (!response.ok) return response
    const [match] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1)
    if (!match) return c.json({ error: 'Match not found.' }, 404)
    const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, matchId))
    return c.json({
      ...(await response.json<Record<string, unknown>>()),
      appModerator: moderator,
      resultToken: await matchResultToken(match, participants),
      canCorrect: record.phase === 'reported' && (moderator || record.hostId === auth.identity.userId),
      canScrap: ['active', 'reported'].includes(record.phase) && (moderator || record.hostId === auth.identity.userId),
      canSubstitute:
        record.phase === 'active'
          ? moderator || record.hostId === auth.identity.userId
          : record.phase === 'reported' && moderator,
    })
  })

  app.post('/api/match/:matchId/changes', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response
    if (!c.env.SessionDO) return c.json({ error: 'Match changes are unavailable right now.' }, 503)
    if (Number(c.req.header('Content-Length') ?? 0) > 16_384)
      return c.json({ error: 'This match change is too large.' }, 413)
    const text = await c.req.text()
    if (text.length > 16_384) return c.json({ error: 'This match change is too large.' }, 413)
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      return c.json({ error: 'Could not read this match change.' }, 400)
    }
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Choose a match change.' }, 400)
    const request = new Request('https://session.local/commands/match-change', {
      method: 'POST',
      body: JSON.stringify({ ...body, actorId: auth.identity.userId }),
    })
    const matchId = c.req.param('matchId')
    const task = c.env.SessionDO.get(c.env.SessionDO.idFromName(matchId)).fetch(request)
    c.executionCtx.waitUntil(task.then(() => {}))
    return task
  })

  app.get('/api/match/:matchId/changes/history', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response
    const db = createDb(c.env.DB)
    const matchId = c.req.param('matchId')
    const record = await getSessionRecord(c.env.SessionDO, matchId)
    const moderator = !!(await getCurrentAppModerator(db, auth.identity.userId))
    const currentParticipant = record?.roster.participants.some(p => p.playerId === auth.identity.userId)
    const [notification] =
      !moderator && !currentParticipant
        ? await db
            .select()
            .from(matchChangeNotifications)
            .where(
              and(
                eq(matchChangeNotifications.playerId, auth.identity.userId),
                eq(matchChangeNotifications.matchId, matchId),
              ),
            )
            .limit(1)
        : []
    if (!moderator && !currentParticipant && !notification)
      return c.json({ error: 'Only match players or CivUp moderators can view result changes.' }, 403)
    const rows = await db
      .select()
      .from(matchChangeAudit)
      .where(
        and(
          eq(matchChangeAudit.matchId, matchId),
          ne(matchChangeAudit.action, 'scrap'),
          moderator || currentParticipant
            ? undefined
            : sql`EXISTS(SELECT 1 FROM ${matchChangeNotifications} n WHERE n.match_id = ${matchChangeAudit.matchId} AND n.revision = ${matchChangeAudit.revision} AND n.player_id = ${auth.identity.userId})`,
        ),
      )
      .orderBy(desc(matchChangeAudit.revision))
      .limit(50)
    return c.json({
      changes: rows.map(row => ({ ...row, before: JSON.parse(row.before), after: JSON.parse(row.after) })),
    })
  })

  app.get('/api/match-notifications', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response
    const notifications = await createDb(c.env.DB)
      .select()
      .from(matchChangeNotifications)
      .where(eq(matchChangeNotifications.playerId, auth.identity.userId))
      .orderBy(desc(matchChangeNotifications.createdAt))
      .limit(50)
    return c.json({ notifications })
  })
  app.post('/api/match-notifications/:matchId/:revision/read', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response
    const revision = Number(c.req.param('revision'))
    if (!Number.isSafeInteger(revision) || revision < 0) return c.json({ error: 'Choose a match notification.' }, 400)
    await createDb(c.env.DB)
      .update(matchChangeNotifications)
      .set({ readAt: Date.now() })
      .where(
        and(
          eq(matchChangeNotifications.playerId, auth.identity.userId),
          eq(matchChangeNotifications.matchId, c.req.param('matchId')),
          eq(matchChangeNotifications.revision, revision),
        ),
      )
    return c.json({ ok: true })
  })

  app.get('/api/public/activity-features', async c => {
    c.header('Cache-Control', 'no-store')
    return c.json({ enabled: await getActivityFeatures(c.env.KV) })
  })

  app.use('/api/moderation/*', async (c, next) => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response
    if (!(await getCurrentAppModerator(createDb(c.env.DB), auth.identity.userId)))
      return c.json({ error: 'Only CivUp moderators can use these tools.' }, 403)
    await next()
  })
  app.get('/api/moderation/activity-features', async c => {
    c.header('Cache-Control', 'no-store')
    return c.json({ enabled: await getActivityFeatures(c.env.KV) })
  })
  app.post('/api/moderation/activity-features', async c => {
    const body = await c.req.json().catch(() => null)
    if (typeof body?.enabled !== 'boolean') return c.json({}, 400)
    await setActivityFeatures(c.env.KV, body.enabled)
    return c.json({ enabled: body.enabled })
  })
  app.get('/api/moderation/matches/:matchId/audit', async c => {
    const changes = await createDb(c.env.DB)
      .select()
      .from(matchChangeAudit)
      .where(eq(matchChangeAudit.matchId, c.req.param('matchId')))
      .orderBy(desc(matchChangeAudit.revision))
      .limit(50)
    return c.json({
      changes: changes.map(row => ({ ...row, before: JSON.parse(row.before), after: JSON.parse(row.after) })),
    })
  })
  app.get('/api/moderation/matches/audit', async c => {
    const before = Number(c.req.query('before') ?? Number.MAX_SAFE_INTEGER)
    if (!Number.isSafeInteger(before) || before < 0) return c.json({ error: 'Choose a valid history page.' }, 400)
    const changes = await createDb(c.env.DB)
      .select()
      .from(matchChangeAudit)
      .where(lt(matchChangeAudit.acceptedAt, before))
      .orderBy(desc(matchChangeAudit.acceptedAt))
      .limit(50)
    return c.json({
      changes: changes.map(row => ({ ...row, before: JSON.parse(row.before), after: JSON.parse(row.after) })),
    })
  })
  app.get('/api/moderation/accounts', async c => {
    const moderators = await createDb(c.env.DB)
      .select({ accountId: authUsers.id, name: authUsers.name, playerId: accountPlayers.playerId })
      .from(authUsers)
      .leftJoin(accountPlayers, eq(accountPlayers.accountId, authUsers.id))
      .where(eq(authUsers.role, 'moderator'))
      .limit(100)
    return c.json({ moderators })
  })
  app.post('/api/moderation/accounts/:accountId/role', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response
    const body = await c.req.json<{ role?: unknown; reason?: unknown }>().catch(() => null)
    if (!body || (body.role !== 'user' && body.role !== 'moderator') || typeof body.reason !== 'string')
      return c.json({ error: 'Choose a role and give a reason.' }, 400)
    const result = await setAppModerator(
      createDb(c.env.DB),
      auth.identity.userId,
      c.req.param('accountId'),
      body.role,
      body.reason,
    )
    return 'error' in result ? c.json({ error: result.error }, result.status) : c.json(result)
  })
  app.get('/api/moderation/accounts/audit', async c => {
    const changes = await createDb(c.env.DB)
      .select()
      .from(appModeratorAudit)
      .orderBy(desc(appModeratorAudit.createdAt))
      .limit(100)
    return c.json({ changes })
  })
}
