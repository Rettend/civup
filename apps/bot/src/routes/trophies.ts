import type { Env } from '../env.ts'
import type { Hono } from 'hono'
import { createDb } from '@civup/db'
import { addPlayerTrophy, removePlayerTrophy } from '../services/player/trophies.ts'
import { requireAuthenticatedActivity } from './auth.ts'

export function registerTrophyRoutes(app: Hono<Env>) {
  app.post('/api/moderation/players/:playerId/trophies', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response
    const body = await c.req.json<Record<string, unknown>>().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Give the event, placement and date.' }, 400)
    const result = await addPlayerTrophy(createDb(c.env.DB), auth.identity.userId, c.req.param('playerId'), body)
    return 'error' in result ? c.json({ error: result.error }, result.status) : c.json({ trophy: result.trophy }, 201)
  })

  app.delete('/api/moderation/players/:playerId/trophies/:trophyId', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response
    const body = await c.req.json<{ reason?: unknown }>().catch(() => null)
    const result = await removePlayerTrophy(
      createDb(c.env.DB),
      auth.identity.userId,
      c.req.param('playerId'),
      c.req.param('trophyId'),
      body?.reason,
    )
    return 'error' in result ? c.json({ error: result.error }, result.status) : c.json({ ok: true })
  })
}
