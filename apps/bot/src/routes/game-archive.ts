import type { Env } from '../env.ts'
import type { Hono } from 'hono'
import { readCiv6SaveTurn } from '@civup/civ6-save-metadata'
import { createDb } from '@civup/db'
import { CIVUP_INTERNAL_SECRET_HEADER, isAuthorizedInternalRequest } from '@civup/utils'
import { getCurrentAppModerator } from '../services/account/moderators.ts'
import {
  ArchiveError,
  archiveHash,
  archiveText,
  boundedPostgameReport,
  currentAttempt,
  claimArchiveJob,
  completeArchiveJob,
  enqueueArchiveJob,
  failArchiveJob,
  leasedArchiveJob,
  MAX_ARCHIVE_REPORT_BYTES,
  publicArchiveAttempt,
  publicArchiveReport,
} from '../services/game-archive.ts'
import { boundedBytes, receiveAnalysis } from '../services/local-analysis.ts'
import { MAX_AUTOSAVE_UPLOAD_BYTES } from '../services/uploads/policy.ts'
import { requireAuthenticatedActivity } from './auth.ts'

export async function readArchiveJson(request: Request, limit = 16_384): Promise<Record<string, unknown>> {
  if (!request.body) throw new ArchiveError('Could not read this game information.')
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > limit) {
        await reader.cancel()
        throw new ArchiveError('This analysis report is too large.', 413)
      }
      chunks.push(part.value)
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.length
    }
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('object expected')
    return value as Record<string, unknown>
  } catch (error) {
    if (error instanceof ArchiveError) throw error
    throw new ArchiveError('Could not read this game information.')
  } finally {
    reader.releaseLock()
  }
}

/** Register before account middleware so anonymous reads stay anonymous on its return path too. */
export function registerGameArchivePublicCors(app: Hono<Env>) {
  for (const path of ['/api/public/games/*', '/api/public/external-games/*']) {
    app.use(path, async (c, next) => {
      await next()
      c.header('Access-Control-Allow-Origin', '*')
      c.header('Access-Control-Allow-Credentials', undefined)
      c.header('Access-Control-Expose-Headers', 'Content-Disposition, Content-Length, ETag')
      c.header('Cache-Control', 'no-store')
    })
  }
}

export function registerGameArchiveRoutes(app: Hono<Env>) {
  // No new authentication stack: Gau and Activity both resolve the same player ID.
  app.post('/api/games/:sessionId/attempts/:attemptId/analysis', async c =>
    archiveResponse(async () => {
      const auth = requireAuthenticatedActivity(c)
      if (!auth.ok) return auth.response
      const attempt = await currentAttempt(c.env.DB, c.req.param('sessionId'))
      if (!attempt || attempt.id !== c.req.param('attemptId'))
        throw new ArchiveError('This match recording is no longer current.', 409)
      const player = auth.identity.userId
      const allowed = await c.env.DB.prepare(`SELECT 1 FROM matches m JOIN match_participants p ON p.match_id=m.id
      WHERE m.id=? AND p.player_id=? AND m.status IN ('active','completed')`)
        .bind(attempt.match_id, player)
        .first()
      if (!allowed) throw new ArchiveError('Only players in this match can send a recording.', 403)
      if (!c.env.AUTOSAVE_UPLOADS) throw new ArchiveError('Game details are unavailable right now.', 503)
      return receiveAnalysis(c.env.DB, c.env.AUTOSAVE_UPLOADS, attempt, player, c.req.raw)
    }),
  )
  app.get('/api/games/save-requests', async c =>
    archiveResponse(async () => {
      const auth = requireAuthenticatedActivity(c)
      if (!auth.ok) return auth.response
      const requests =
        await c.env.DB.prepare(`SELECT r.id,t.match_id AS matchId,t.id AS attemptId,r.turn FROM game_save_requests r
      JOIN game_attempts t ON t.id=r.attempt_id AND t.current=1 JOIN match_participants p ON p.match_id=t.match_id
      JOIN matches m ON m.id=t.match_id AND m.status='completed'
      WHERE p.player_id=? AND r.created_at>? AND NOT EXISTS(SELECT 1 FROM game_save_responses s WHERE s.request_id=r.id AND s.player_id=p.player_id)
      ORDER BY r.created_at DESC LIMIT 50`)
          .bind(auth.identity.userId, Date.now() - 30 * 86400000)
          .all()
      return Response.json({ requests: requests.results }, { headers: { 'Cache-Control': 'no-store' } })
    }),
  )
  app.post('/api/games/:matchId/save-requests/:turn', async c =>
    archiveResponse(async () => {
      const auth = requireAuthenticatedActivity(c)
      if (!auth.ok) return auth.response
      if (!(await getCurrentAppModerator(createDb(c.env.DB), auth.identity.userId)))
        throw new ArchiveError('Only moderators can request a save.', 403)
      const attempt = await publicArchiveAttempt(c.env.DB, c.req.param('matchId'))
      const turn = Number(c.req.param('turn'))
      if (!Number.isSafeInteger(turn) || turn < 1 || turn > 10000) throw new ArchiveError('Choose a valid turn.')
      const row = await c.env.DB.prepare(`INSERT INTO game_save_requests VALUES(?,?,?,?,?)
      ON CONFLICT(attempt_id,turn) DO UPDATE SET created_at=excluded.created_at,moderator_id=excluded.moderator_id RETURNING id`)
        .bind(crypto.randomUUID(), attempt.id, turn, auth.identity.userId, Date.now())
        .first()
      return Response.json(row)
    }),
  )
  app.get('/api/games/:matchId/analysis-review', async c =>
    archiveResponse(async () => {
      const auth = requireAuthenticatedActivity(c)
      if (!auth.ok) return auth.response
      if (!(await getCurrentAppModerator(createDb(c.env.DB), auth.identity.userId)))
        throw new ArchiveError('Only moderators can review recordings.', 403)
      const attempt = await publicArchiveAttempt(c.env.DB, c.req.param('matchId'))
      const rows = await c.env.DB.prepare(`SELECT a.player_id AS contributor,a.settings_mismatch,c.player_id,c.mismatch
      FROM local_game_analysis a LEFT JOIN analysis_confirmations c ON a.attempt_id=c.attempt_id WHERE a.attempt_id=?`)
        .bind(attempt.id)
        .all()
      const requests = await c.env.DB.prepare(
        `SELECT r.id,r.turn,s.player_id FROM game_save_requests r LEFT JOIN game_save_responses s ON r.id=s.request_id WHERE r.attempt_id=?`,
      )
        .bind(attempt.id)
        .all()
      return Response.json(
        { reviews: rows.results, requests: requests.results },
        { headers: { 'Cache-Control': 'no-store' } },
      )
    }),
  )
  app.post('/api/games/save-requests/:id', async c =>
    archiveResponse(async () => {
      const auth = requireAuthenticatedActivity(c)
      if (!auth.ok) return auth.response
      const player = auth.identity.userId
      const id = c.req.param('id')
      const row =
        await c.env.DB.prepare(`SELECT r.turn FROM game_save_requests r JOIN game_attempts t ON t.id=r.attempt_id AND t.current=1
      JOIN matches m ON m.id=t.match_id AND m.status='completed' JOIN match_participants p ON p.match_id=t.match_id WHERE r.id=? AND p.player_id=? AND r.created_at>?`)
          .bind(id, player, Date.now() - 30 * 86400000)
          .first<{ turn: number }>()
      if (!row) throw new ArchiveError('This save request is unavailable.', 404)
      const bytes = await boundedBytes(c.req.raw.body, 6 * 1024 * 1024)
      if (readCiv6SaveTurn(bytes) !== row.turn) throw new ArchiveError('This save is from a different turn.')
      const key = `analysis/disputes/${id}/${await archiveHash(player)}`
      if (!c.env.AUTOSAVE_UPLOADS) throw new ArchiveError('Could not send this save.', 503)
      await c.env.AUTOSAVE_UPLOADS.put(key, bytes, { onlyIf: { etagDoesNotMatch: '*' } })
      await c.env.DB.prepare('INSERT OR IGNORE INTO game_save_responses VALUES(?,?,?,?)')
        .bind(id, player, key, Date.now())
        .run()
      return Response.json({ ok: true })
    }),
  )
  app.get('/api/games/save-requests/:id/:player', async c =>
    archiveResponse(async () => {
      const auth = requireAuthenticatedActivity(c)
      if (!auth.ok) return auth.response
      if (!(await getCurrentAppModerator(createDb(c.env.DB), auth.identity.userId)))
        throw new ArchiveError('Only moderators can review saves.', 403)
      const row = await c.env.DB.prepare(
        'SELECT object_key FROM game_save_responses WHERE request_id=? AND player_id=?',
      )
        .bind(c.req.param('id'), c.req.param('player'))
        .first<{ object_key: string }>()
      const object = row && (await c.env.AUTOSAVE_UPLOADS?.get(row.object_key))
      if (!object) throw new ArchiveError('This save is unavailable.', 404)
      return new Response(object.body, {
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': 'attachment; filename="turn.Civ6Save"',
        },
      })
    }),
  )
  app.get('/api/games/current-capture-context', async c =>
    archiveResponse(async () => {
      const auth = requireAuthenticatedActivity(c)
      if (!auth.ok) return auth.response
      const match = await c.env.DB.prepare(
        `SELECT d.session_id FROM match_participants p
          JOIN matches m ON m.id=p.match_id JOIN session_directory d ON d.match_id=m.id
          WHERE p.player_id=? AND ((d.phase='active' AND m.status='active')
            OR (d.phase='reported' AND m.status='completed' AND m.completed_at>=?))
          ORDER BY (m.status='active') DESC, m.created_at DESC, m.id DESC LIMIT 1`,
      )
        .bind(auth.identity.userId, Date.now() - 24 * 60 * 60_000)
        .first<{ session_id: string }>()
      const response = match
        ? await archiveCommand(c.env, match.session_id, auth.identity.userId, {
            type: 'capture-context',
            accountId: c.get('accountIdentity')?.accountId ?? null,
            automatic: true,
          })
        : Response.json(null)
      const headers = new Headers(response.headers)
      headers.set('Cache-Control', 'private, no-store')
      return new Response(response.body, { status: response.status, headers })
    }),
  )

  app.post('/api/games/:sessionId/automatic-attempt', async c =>
    archiveResponse(async () => {
      const auth = requireAuthenticatedActivity(c)
      if (!auth.ok) return auth.response
      const body = await readArchiveJson(c.req.raw)
      return archiveCommand(c.env, c.req.param('sessionId'), auth.identity.userId, {
        type: 'automatic-attempt',
        accountId: c.get('accountIdentity')?.accountId ?? null,
        expectedVersion: body.expectedVersion,
        savedAt: body.savedAt,
        slots: body.slots,
      })
    }),
  )

  app.get('/api/games/:sessionId/lobby-context', async c =>
    archiveResponse(async () => {
      const auth = requireAuthenticatedActivity(c)
      if (!auth.ok) return auth.response
      const response = await archiveCommand(c.env, c.req.param('sessionId'), auth.identity.userId, {
        type: 'lobby-context',
        accountId: c.get('accountIdentity')?.accountId ?? null,
      })
      const headers = new Headers(response.headers)
      headers.set('Cache-Control', 'private, no-store')
      return new Response(response.body, { status: response.status, headers })
    }),
  )
  app.post('/api/games/:sessionId/civ-lobby', async c =>
    archiveResponse(async () => {
      const auth = requireAuthenticatedActivity(c)
      if (!auth.ok) return auth.response
      const body = await readArchiveJson(c.req.raw)
      const response = await archiveCommand(c.env, c.req.param('sessionId'), auth.identity.userId, {
        type: 'lobby-change',
        accountId: c.get('accountIdentity')?.accountId ?? null,
        change: body.change,
        a: body.a,
        b: body.b,
        version: body.version,
        playerId: body.playerId,
        hash: body.hash,
        app: body.app,
        lobby: body.lobby,
      })
      const headers = new Headers(response.headers)
      headers.set('Cache-Control', 'private, no-store')
      return new Response(response.body, { status: response.status, headers })
    }),
  )
  app.get('/api/games/:sessionId/capture-context', async c =>
    archiveResponse(async () => {
      const auth = requireAuthenticatedActivity(c)
      if (!auth.ok) return auth.response
      const response = await archiveCommand(c.env, c.req.param('sessionId'), auth.identity.userId, {
        type: 'capture-context',
        accountId: c.get('accountIdentity')?.accountId ?? null,
      })
      const headers = new Headers(response.headers)
      headers.set('Cache-Control', 'private, no-store')
      return new Response(response.body, { status: response.status, headers })
    }),
  )
  app.post('/api/games/:sessionId/attempts', async c =>
    archiveResponse(async () => {
      const auth = requireAuthenticatedActivity(c)
      if (!auth.ok) return auth.response
      const body = await readArchiveJson(c.req.raw)
      return archiveCommand(c.env, c.req.param('sessionId'), auth.identity.userId, {
        type: 'approve-attempt',
        commandKey: body.commandKey,
        expectedVersion: body.expectedVersion,
        previousAttemptId: body.previousAttemptId,
        slots: body.slots,
      })
    }),
  )
  app.post('/api/games/:sessionId/attempts/:attemptId/uploads', async c =>
    archiveResponse(async () => {
      const auth = requireAuthenticatedActivity(c)
      if (!auth.ok) return auth.response
      const body = await readArchiveJson(c.req.raw)
      return archiveCommand(c.env, c.req.param('sessionId'), auth.identity.userId, {
        type: 'register-upload',
        attemptId: c.req.param('attemptId'),
        expectedVersion: body.expectedVersion,
        uploadId: body.uploadId,
        sha256: body.sha256,
        captureVersion: body.captureVersion,
      })
    }),
  )
  app.post('/api/game-artifacts/:artifactId/analyze', async c =>
    archiveResponse(async () => {
      const auth = requireAuthenticatedActivity(c)
      if (!auth.ok) return auth.response
      const body = await readArchiveJson(c.req.raw)
      return Response.json({
        job: await enqueueArchiveJob(c.env.DB, c.req.param('artifactId'), auth.identity.userId, body.reparse === true),
      })
    }),
  )
  app.get('/api/game-artifacts/:artifactId', async c =>
    archiveResponse(async () => {
      const auth = requireAuthenticatedActivity(c)
      if (!auth.ok) return auth.response
      const row = await c.env.DB.prepare(
        `SELECT a.id,a.state,j.state AS analysisState,j.generation,j.attempts FROM game_artifacts a LEFT JOIN game_analysis_jobs j ON j.artifact_id=a.id WHERE a.id=? AND a.contributed_by=? ORDER BY j.created_at DESC LIMIT 1`,
      )
        .bind(c.req.param('artifactId'), auth.identity.userId)
        .first()
      if (!row) throw new ArchiveError('Recording not found.', 404)
      return Response.json({ recording: row }, { headers: { 'Cache-Control': 'no-store' } })
    }),
  )

  app.get('/api/public/games/:matchId/analysis', async c =>
    archiveResponse(async () => {
      const { attempt, body } = await publicArchiveReport(c.env.DB, c.env.AUTOSAVE_UPLOADS, c.req.param('matchId'))
      if (!body) {
        const states = (
          await c.env.DB.prepare(
            `SELECT j.state FROM game_analysis_jobs j JOIN game_artifacts a ON a.id=j.artifact_id WHERE a.attempt_id=?`,
          )
            .bind(attempt.id)
            .all<{ state: string }>()
        ).results
        return Response.json(
          {
            matchId: attempt.match_id,
            attemptId: attempt.id,
            status: states.some(row => ['pending', 'running'].includes(row.state))
              ? 'pending'
              : states.length
                ? 'failed'
                : 'unavailable',
          },
          { headers: { 'Cache-Control': 'no-store' } },
        )
      }
      return new Response(body, {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }),
  )
  app.get('/api/public/games/:matchId/files', async c =>
    archiveResponse(async () => {
      const attempt = await publicArchiveAttempt(c.env.DB, c.req.param('matchId'))
      const cursor = c.req.query('after') ?? ''
      if (cursor && !archiveText(cursor)) throw new ArchiveError('Choose a valid file page.')
      const artifacts = (
        await c.env.DB.prepare(
          `SELECT a.id,a.byte_length,u.r2_key FROM game_artifacts a LEFT JOIN autosave_uploads u ON u.id=a.upload_id WHERE a.attempt_id=? AND a.state='verified' AND a.id>? ORDER BY a.id LIMIT 21`,
        )
          .bind(attempt.id, cursor)
          .all<{ id: string; byte_length: number; r2_key: string | null }>()
      ).results
      const files = await Promise.all(
        artifacts.slice(0, 20).map(async row => {
          return {
            id: row.id,
            fileName: `recording-${row.id}.zip`,
            byteLength: row.byte_length,
            available: Boolean(row.r2_key && (await c.env.AUTOSAVE_UPLOADS?.head(row.r2_key))),
          }
        }),
      )
      return Response.json(
        {
          matchId: attempt.match_id,
          attemptId: attempt.id,
          files,
          nextCursor: artifacts.length > 20 ? files.at(-1)!.id : null,
        },
        { headers: { 'Cache-Control': 'no-store' } },
      )
    }),
  )
  app.get('/api/public/games/:matchId/files/:artifactId', async c =>
    archiveResponse(async () => {
      const attempt = await publicArchiveAttempt(c.env.DB, c.req.param('matchId'))
      const row = await c.env.DB.prepare(
        `SELECT a.id,u.r2_key FROM game_artifacts a JOIN autosave_uploads u ON u.id=a.upload_id WHERE a.id=? AND a.attempt_id=? AND a.state='verified' AND u.status='uploaded'`,
      )
        .bind(c.req.param('artifactId'), attempt.id)
        .first<{ id: string; r2_key: string }>()
      const object = row ? await c.env.AUTOSAVE_UPLOADS?.get(row.r2_key) : null
      if (!object || !row) throw new ArchiveError('Saved game file not found.', 404)
      return new Response(object.body, {
        headers: {
          'Content-Type': 'application/zip',
          'Content-Length': String(object.size),
          'Content-Disposition': `attachment; filename="recording-${row.id}.zip"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }),
  )

  // Deliberately service-only. A user report is evidence, never a result/RP command.
  app.post('/api/internal/game-analysis/claim', async c =>
    archiveResponse(async () => {
      if (!authorizedProcessor(c.req.raw.headers, c.env)) throw new ArchiveError('This request is not allowed.', 403)
      if (!c.env.AUTOSAVE_UPLOADS) throw new ArchiveError('Saved game uploads are not available.', 503)
      return Response.json({ job: await claimArchiveJob(c.env.DB) }, { headers: { 'Cache-Control': 'no-store' } })
    }),
  )
  app.post('/api/internal/game-analysis/:jobId/:action', async c =>
    archiveResponse(async () => {
      if (!authorizedProcessor(c.req.raw.headers, c.env)) throw new ArchiveError('This request is not allowed.', 403)
      const bucket = c.env.AUTOSAVE_UPLOADS
      if (!bucket) throw new ArchiveError('Saved game uploads are not available.', 503)
      const action = c.req.param('action')
      if (!['source', 'complete', 'fail'].includes(action)) throw new ArchiveError('Analysis task not found.', 404)
      const body = await readArchiveJson(c.req.raw, action === 'complete' ? MAX_ARCHIVE_REPORT_BYTES : 16_384)
      // Completion retries are idempotent only for the exact committed lease/version.
      if (action === 'complete') {
        const done = await c.env.DB.prepare(
          `SELECT id FROM game_analysis_jobs WHERE id=? AND state='completed' AND lease_token=? AND generation=?`,
        )
          .bind(c.req.param('jobId'), body.leaseToken ?? '', body.generation ?? -1)
          .first()
        if (done) return Response.json({ ok: true })
      }
      const job = await leasedArchiveJob(c.env.DB, c.req.param('jobId'), body.leaseToken, body.generation)
      if (action === 'source') {
        if (
          !Number.isSafeInteger(job.byte_length) ||
          job.byte_length <= 0 ||
          job.byte_length > MAX_AUTOSAVE_UPLOAD_BYTES
        )
          throw new ArchiveError('The recording does not match the uploaded file.', 409)
        const object = await bucket.get(job.r2_key)
        if (!object) throw new ArchiveError('Saved game file not found.', 404)
        if (object.size !== job.byte_length) {
          void object.body.cancel().catch(() => undefined)
          throw new ArchiveError('The recording does not match the uploaded file.', 409)
        }
        return new Response(object.body, {
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(object.size),
            'Cache-Control': 'no-store',
          },
        })
      }
      if (action === 'fail') {
        await failArchiveJob(c.env.DB, job, body.retry === true, body.verifiedSha256)
        return Response.json({ ok: true })
      }
      const report = boundedPostgameReport(body.report)
      return Response.json(
        await completeArchiveJob(
          c.env.DB,
          bucket,
          job,
          report,
          body.verifiedSha256,
          Array.isArray(body.pace) ? body.pace : [],
        ),
      )
    }),
  )
}

async function archiveCommand(
  env: Env['Bindings'],
  sessionId: string,
  actor: string,
  command: Record<string, unknown>,
) {
  if (!archiveText(sessionId)) throw new ArchiveError('Match not found.', 404)
  if (!env.SessionDO || !env.CIVUP_SECRET) throw new ArchiveError('Game recording is not available right now.', 503)
  return env.SessionDO.get(env.SessionDO.idFromName(sessionId)).fetch(
    new Request('https://session/commands/game-archive', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [CIVUP_INTERNAL_SECRET_HEADER]: env.CIVUP_SECRET },
      body: JSON.stringify({ actor, command }),
    }),
  )
}

export async function archiveResponse(operation: () => Promise<Response>): Promise<Response> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof ArchiveError)
      return Response.json({ error: error.message }, { status: error.status, headers: { 'Cache-Control': 'no-store' } })
    console.error('[game-archive]', error)
    return Response.json(
      { error: 'Could not load or save this game recording.' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    )
  }
}

function authorizedProcessor(headers: Headers, env: Env['Bindings']) {
  const secret = env.GAME_ANALYSIS_SECRET?.trim()
  // The browser/Activity proxy knows CIVUP_SECRET. It must not grant arbitrary
  // authenticated users access to private processing sources or completion.
  return Boolean(secret && secret !== env.CIVUP_SECRET?.trim() && isAuthorizedInternalRequest(headers, secret))
}
