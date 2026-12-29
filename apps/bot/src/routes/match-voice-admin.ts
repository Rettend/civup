import type { Env } from '../env.ts'
import type { Hono } from 'hono'
import { getKvStore } from '../services/kv/batch.ts'
import { sendMatchVoiceEvent } from '../services/match-voice/client.ts'
import { getMatchVoiceSetting } from '../services/match-voice/index.ts'
import { hasAuthenticatedActivityAdminPermission, requireAuthenticatedActivity } from './auth.ts'

const ACTIONS = ['drain', 'resume', 'status'] as const
type Action = (typeof ACTIONS)[number]

/** Operator actions for match voice. `drain` prepares a rollback to a build without War channel borrowing. */
export function registerMatchVoiceAdminRoutes(app: Hono<Env>) {
  app.post('/api/activity/admin/match-voice', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response
    if (!hasAuthenticatedActivityAdminPermission(c.env, auth.identity)) return c.json({ error: 'Forbidden' }, 403)
    const body = await c.req.json<{ action?: string }>().catch(() => null)
    if (!body?.action || !ACTIONS.includes(body.action as Action))
      return c.json({ error: 'Choose drain, resume or status.' }, 400)
    const namespace = c.env.MatchVoiceCoordinator
    if (!namespace) return c.json({ error: 'Match voice is not available on this deployment.' }, 503)
    const setting = await getMatchVoiceSetting(getKvStore(c.env))
    const rows = (
      await c.env.DB.prepare('SELECT DISTINCT guild_id FROM match_voice_sessions').all<{ guild_id: string }>()
    ).results
    const guildIds = [...new Set([...(setting ? [setting.guildId] : []), ...rows.map(row => row.guild_id)])]
    const guilds = []
    for (const guildId of guildIds)
      guilds.push({
        guildId,
        ...(await sendMatchVoiceEvent(
          namespace,
          guildId,
          { type: body.action as Action },
          c.env.MATCH_VOICE_LOCATION_HINT,
        )),
      })
    return c.json({ action: body.action, guilds })
  })
}
