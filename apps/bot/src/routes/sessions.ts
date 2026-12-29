import type { Env } from '../env.ts'
import type { SessionRecord } from '../session-runtime/session-record.ts'
import type { SessionSummary } from '@civup/session'
import type { Hono } from 'hono'
import { and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm'
import { createDb, players, sessionDirectory } from '@civup/db'
import { createDefaultGameSettingsAgreement, parseGameMode, parseGameSettingsAgreement } from '@civup/game'
import {
  attachTournamentLobbySnapshot,
  buildLobbySnapshotFromSessionRecord,
} from '../services/activity/session-state.ts'
import { getKvStore } from '../services/kv/batch.ts'
import { getRankedSeason, RANKED_OFF_SEASON_MESSAGE } from '../services/season/index.ts'
import { SESSION_DIRECTORY_OPEN_STALE_MS } from '../services/session/directory.ts'
import { consumeSocialLimit, SocialError } from '../services/social/common.ts'
import { getSessionRecord } from '../session-runtime/session-do-client.ts'
import { buildSessionSummary as summarize } from '../session-runtime/session-summary.ts'
import { buildPublicPlayers, buildSessionStateSnapshot } from '../session-runtime/session-view.ts'
import {
  hashStandaloneIntent,
  isStandaloneSessionId,
  requestStandaloneAdmission,
} from '../session-runtime/standalone-admission.ts'
import { rejectMismatchedActivityUser, requireAuthenticatedActivity } from './auth.ts'

export function registerSessionRoutes(app: Hono<Env>) {
  // Discovery reads only the indexed projection. A selected session always reads its owner.
  app.get('/api/sessions', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response
    const modeRaw = c.req.query('mode')
    const modes = [...new Set(modeRaw ? modeRaw.split(',').map(parseGameMode) : [])]
    if (!modes.every(mode => mode !== null)) return c.json({ error: 'Choose a supported match mode.' }, 400)
    const limit = Number(c.req.query('limit') ?? 25)
    if (!Number.isInteger(limit) || limit < 1 || limit > 50)
      return c.json({ error: 'Choose between 1 and 50 lobbies.' }, 400)
    const cursorRaw = c.req.query('cursor')
    const cursor = cursorRaw ? parseCursor(cursorRaw) : null
    if (cursorRaw && !cursor) return c.json({ error: 'The lobby page is invalid. Start from the first page.' }, 400)
    const db = createDb(c.env.DB)
    const conditions = [
      eq(sessionDirectory.phase, 'open'),
      sql`max(${sessionDirectory.updatedAt}, ${sessionDirectory.lastActivityAt}) > ${Date.now() - SESSION_DIRECTORY_OPEN_STALE_MS}`,
    ]
    if (modes.length) conditions.push(inArray(sessionDirectory.mode, modes))
    if (cursor) {
      conditions.push(
        or(
          lt(sessionDirectory.createdAt, cursor.createdAt),
          and(eq(sessionDirectory.createdAt, cursor.createdAt), lt(sessionDirectory.sessionId, cursor.sessionId)),
        )!,
      )
    }
    const rows = await db
      .select()
      .from(sessionDirectory)
      .where(and(...conditions))
      .orderBy(desc(sessionDirectory.createdAt), desc(sessionDirectory.sessionId))
      .limit(limit + 1)
    const page = rows.slice(0, limit)
    const last = page.at(-1)
    let running
    if (c.req.query('running') === '1' && !cursor) {
      try {
        running = await db
          .select()
          .from(sessionDirectory)
          .where(
            and(
              inArray(sessionDirectory.phase, ['draft', 'swap', 'active']),
              sql`json_valid(${sessionDirectory.configJson})`,
              // Keep SQLite on the phase index, even for modes with years of reported matches.
              modes.length ? inArray(sql`+${sessionDirectory.mode}`, modes) : undefined,
            ),
          )
          .orderBy(
            desc(eq(sessionDirectory.phase, 'draft')),
            desc(sessionDirectory.updatedAt),
            desc(sessionDirectory.sessionId),
          )
          .limit(50)
      } catch (error) {
        console.error('[sessions] running matches unavailable', error)
      }
    }
    return c.json({
      running: running?.flatMap(runningEntry),
      sessions: page.flatMap(row => {
        const entryMode = parseGameMode(row.mode)
        if (!entryMode) return []
        const roster = JSON.parse(row.rosterJson) as SessionRecord['roster']
        const config = JSON.parse(row.configJson) as SessionRecord['config']
        const summary = summarize({ ...row, id: row.sessionId, mode: entryMode, phase: 'open', roster, config })
        return [{ ...summary, players: buildPublicPlayers(roster.participants) }]
      }),
      nextCursor: rows.length > limit && last ? `${last.createdAt}:${last.sessionId}` : null,
      rankedAvailable: (await getRankedSeason(createDb(c.env.DB))) != null,
    })
  })

  app.post('/api/sessions', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response
    const body = await c.req.json<unknown>().catch(() => null)
    if (!isObject(body)) return c.json({ error: 'Send a valid lobby request.' }, 400)
    const mismatch = rejectMismatchedActivityUser(c, body.userId, auth.identity.userId)
    if (mismatch) return mismatch
    if (Object.keys(body).some(key => !['userId', 'requestId', 'mode', 'gameSettings', 'closed'].includes(key)))
      return c.json({ error: 'Send only the match mode, game settings, lobby access, and request ID.' }, 400)
    if (body.closed !== undefined && typeof body.closed !== 'boolean')
      return c.json({ error: 'Choose whether the lobby is public or private.' }, 400)
    const mode = typeof body.mode === 'string' ? parseGameMode(body.mode) : null
    if (!mode) return c.json({ error: 'Choose a supported match mode.' }, 400)
    if (typeof body.requestId !== 'string' || !/^[\w-]{8,80}$/.test(body.requestId))
      return c.json({ error: 'Include a new request ID when creating a lobby.' }, 400)
    const settings = parseGameSettingsAgreement(
      body.gameSettings === undefined ? createDefaultGameSettingsAgreement() : body.gameSettings,
    )
    if (!settings.ok) return c.json({ error: settings.error }, 400)
    if (settings.value.playType === 'ranked' && !(await getRankedSeason(createDb(c.env.DB))))
      return c.json({ error: RANKED_OFF_SEASON_MESSAGE }, 409)
    if (!c.env.SessionDO) return c.json({ error: 'Lobbies are unavailable right now.' }, 503)
    // Actor-scoped retry key: callers cannot choose another player's canonical session ID.
    const sessionId = await hashStandaloneIntent(['standalone-session', auth.identity.userId, body.requestId])
    try {
      const { userId, displayName, avatarUrl } = auth.identity
      await createDb(c.env.DB)
        .insert(players)
        .values({ id: userId, displayName: displayName ?? userId, avatarUrl, createdAt: Date.now() })
        .onConflictDoNothing()
      await consumeSocialLimit(c.env.DB, userId, 'lobby-create', 20)
      const response = await requestStandaloneAdmission(c.env.SessionDO, {
        actor: auth.identity,
        sessionId,
        create: {
          mode,
          gameSettings: settings.value,
          closed: body.closed === true,
          fingerprint: await hashStandaloneIntent(body),
        },
      })
      if (!response.ok) return response
      const result = await response.json<{ creationResult?: SessionSummary; idempotent: boolean }>()
      if (!result.creationResult)
        return c.json({ error: 'This lobby request was already used. Include a new request ID.' }, 409)
      return c.json({ session: result.creationResult, idempotent: result.idempotent }, result.idempotent ? 200 : 201)
    } catch (error) {
      if (error instanceof SocialError) return c.json({ error: error.message }, error.status)
      console.error('[sessions] lobby creation unavailable', error)
      return c.json({ error: 'Could not create the lobby. Try again shortly.' }, 503)
    }
  })

  app.get('/api/sessions/:sessionId', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response
    if (!isStandaloneSessionId(c.req.param('sessionId'))) return c.json({ error: 'Lobby not found.' }, 404)
    if (!c.env.SessionDO) return c.json({ error: 'Lobbies are unavailable right now.' }, 503)
    let record: SessionRecord | null
    try {
      record = await getSessionRecord(c.env.SessionDO, c.req.param('sessionId'))
    } catch (error) {
      console.error('[sessions] lobby read unavailable', error)
      return c.json({ error: 'Could not load the lobby. Try again shortly.' }, 503)
    }
    if (!record) return c.json({ error: 'Lobby not found.' }, 404)
    return c.json(await selectedMatch(record, c.env))
  })

  app.post('/api/sessions/:sessionId/join', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response
    if (!isStandaloneSessionId(c.req.param('sessionId'))) return c.json({ error: 'Lobby not found.' }, 404)
    if (!c.env.SessionDO) return c.json({ error: 'Lobbies are unavailable right now.' }, 503)
    const body = await c.req.json<unknown>().catch(() => null)
    if (!isObject(body)) return c.json({ error: 'Send a valid join request.' }, 400)
    const mismatch = rejectMismatchedActivityUser(c, body.userId, auth.identity.userId)
    if (mismatch) return mismatch
    if (Object.keys(body).some(key => !['userId', 'targetSlot'].includes(key)))
      return c.json({ error: 'Choose a seat for yourself.' }, 400)
    if (body.targetSlot !== undefined && (!Number.isInteger(body.targetSlot) || (body.targetSlot as number) < 0))
      return c.json({ error: 'Choose a valid seat.' }, 400)
    try {
      const response = await requestStandaloneAdmission(c.env.SessionDO, {
        actor: auth.identity,
        sessionId: c.req.param('sessionId'),
        ...(body.targetSlot === undefined ? {} : { targetSlot: body.targetSlot as number }),
      })
      if (!response.ok) return response
      const { record } = await response.json<{ record: SessionRecord }>()
      return c.json({
        ...(await selectedMatch(record, c.env)),
        transferNotice: null,
      })
    } catch (error) {
      console.error('[sessions] lobby join unavailable', error)
      return c.json({ error: 'Could not join the lobby. Try again shortly.' }, 503)
    }
  })
}

function runningEntry(row: typeof sessionDirectory.$inferSelect) {
  try {
    const mode = parseGameMode(row.mode)
    if (!mode) return []
    const roster = JSON.parse(row.rosterJson) as SessionRecord['roster']
    const config = JSON.parse(row.configJson) as SessionRecord['config']
    return [
      {
        sessionId: row.sessionId,
        mode,
        phase: row.phase,
        hostId: row.hostId,
        participantCount: roster.slots.filter(Boolean).length,
        targetSize: roster.slots.length,
        players: buildPublicPlayers(roster.participants),
        gameSettings: {
          playType: config.gameSettings?.playType,
          ruleset: config.gameSettings?.ruleset ?? (config.redDeath ? 'red-death' : 'standard'),
        },
      },
    ]
  } catch (error) {
    console.error('[sessions] invalid running match', row.sessionId, error)
    return []
  }
}

async function selectedMatch(record: SessionRecord, env: Env['Bindings']) {
  return {
    ...buildSessionStateSnapshot(record),
    lobby:
      record.phase === 'open'
        ? await attachTournamentLobbySnapshot(
            createDb(env.DB),
            record.id,
            record.roster,
            buildLobbySnapshotFromSessionRecord(createDb(env.DB), getKvStore(env), record),
          )
        : null,
    socketPath: `/parties/session/${encodeURIComponent(record.id)}`,
    sessionAccessToken: null,
  }
}

function parseCursor(value: string): { createdAt: number; sessionId: string } | null {
  const match = /^(\d{1,16}):([\w-]{1,128})$/.exec(value)
  if (!match) return null
  const createdAt = Number(match[1])
  return Number.isSafeInteger(createdAt) ? { createdAt, sessionId: match[2]! } : null
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}
