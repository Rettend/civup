import type { Env } from '../env.ts'
import type { Hono } from 'hono'
import {
  createExternalGame,
  EXTERNAL_SOURCE_IS_SEPARATE,
  loadExternalGame,
  publicExternalGame,
  registerExternalGameUpload,
} from '../services/external-game-archive.ts'
import { ArchiveError, archiveText } from '../services/game-archive-policy.ts'
import { requireAuthenticatedActivity } from './auth.ts'
import { archiveResponse, readArchiveJson } from './game-archive.ts'

export function registerExternalGameArchiveRoutes(app: Hono<Env>) {
  app.post('/api/external-games', async c =>
    archiveResponse(async () => {
      const auth = requireAuthenticatedActivity(c)
      if (!auth.ok) return auth.response
      if (!c.env.AUTOSAVE_UPLOADS) throw new ArchiveError('Saved game uploads are not available right now.', 503)
      return Response.json(
        await createExternalGame(
          c.env.DB,
          auth.identity.userId,
          c.get('accountIdentity')?.accountId ?? null,
          await readArchiveJson(c.req.raw),
        ),
        { headers: { 'Cache-Control': 'private, no-store' } },
      )
    }),
  )
  app.post('/api/external-games/:gameId/uploads', async c =>
    archiveResponse(async () => {
      const auth = requireAuthenticatedActivity(c)
      if (!auth.ok) return auth.response
      if (!c.env.AUTOSAVE_UPLOADS) throw new ArchiveError('Saved game uploads are not available right now.', 503)
      return Response.json(
        await registerExternalGameUpload(
          c.env.DB,
          auth.identity.userId,
          c.req.param('gameId'),
          await readArchiveJson(c.req.raw),
        ),
        { headers: { 'Cache-Control': 'private, no-store' } },
      )
    }),
  )
  app.get('/api/public/external-games/:gameId/analysis', async c =>
    archiveResponse(async () => {
      const game = await loadExternalGame(c.env.DB, c.req.param('gameId'))
      const job = await c.env.DB.prepare(
        `SELECT j.public_key FROM game_analysis_sources s JOIN game_analysis_jobs j ON j.id=s.job_id JOIN game_artifacts a ON a.id=j.artifact_id AND a.external_game_id=s.external_game_id WHERE s.external_game_id=? AND j.state='completed' AND ${EXTERNAL_SOURCE_IS_SEPARATE} ORDER BY j.turn_count DESC,s.sha256,j.parser_version DESC LIMIT 1`,
      )
        .bind(game.id)
        .first<{ public_key: string }>()
      if (!job) {
        const states = (
          await c.env.DB.prepare(
            `SELECT j.state FROM game_analysis_jobs j JOIN game_artifacts a ON a.id=j.artifact_id WHERE a.external_game_id=? AND ${EXTERNAL_SOURCE_IS_SEPARATE}`,
          )
            .bind(game.id)
            .all<{ state: string }>()
        ).results
        return Response.json(
          {
            ...publicExternalGame(game),
            status: states.some(row => ['pending', 'running'].includes(row.state))
              ? 'pending'
              : states.length
                ? 'failed'
                : 'unavailable',
          },
          { headers: { 'Cache-Control': 'no-store' } },
        )
      }
      const object = await c.env.AUTOSAVE_UPLOADS?.get(job.public_key)
      if (!object) throw new ArchiveError('Game analysis is not available right now.', 503)
      return new Response(object.body, {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }),
  )
  app.get('/api/public/external-games/:gameId/files', async c =>
    archiveResponse(async () => {
      const game = await loadExternalGame(c.env.DB, c.req.param('gameId'))
      const cursor = c.req.query('after') ?? ''
      if (cursor && !archiveText(cursor)) throw new ArchiveError('Choose a valid file page.')
      const rows = (
        await c.env.DB.prepare(
          `SELECT a.id,a.byte_length,u.r2_key FROM game_artifacts a LEFT JOIN autosave_uploads u ON u.id=a.upload_id WHERE a.external_game_id=? AND a.state='verified' AND a.id>? AND ${EXTERNAL_SOURCE_IS_SEPARATE} ORDER BY a.id LIMIT 21`,
        )
          .bind(game.id, cursor)
          .all<{ id: string; byte_length: number; r2_key: string | null }>()
      ).results
      const files = await Promise.all(
        rows.slice(0, 20).map(async row => ({
          id: row.id,
          fileName: `recording-${row.id}.zip`,
          byteLength: row.byte_length,
          available: Boolean(row.r2_key && (await c.env.AUTOSAVE_UPLOADS?.head(row.r2_key))),
        })),
      )
      return Response.json(
        { ...publicExternalGame(game), files, nextCursor: rows.length > 20 ? files.at(-1)!.id : null },
        { headers: { 'Cache-Control': 'no-store' } },
      )
    }),
  )
  app.get('/api/public/external-games/:gameId/files/:artifactId', async c =>
    archiveResponse(async () => {
      const game = await loadExternalGame(c.env.DB, c.req.param('gameId'))
      const row = await c.env.DB.prepare(
        `SELECT a.id,u.r2_key FROM game_artifacts a JOIN autosave_uploads u ON u.id=a.upload_id WHERE a.id=? AND a.external_game_id=? AND a.state='verified' AND u.status='uploaded' AND ${EXTERNAL_SOURCE_IS_SEPARATE}`,
      )
        .bind(c.req.param('artifactId'), game.id)
        .first<{ id: string; r2_key: string }>()
      const object = row ? await c.env.AUTOSAVE_UPLOADS?.get(row.r2_key) : null
      if (!row || !object) throw new ArchiveError('Saved game file not found.', 404)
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
}
