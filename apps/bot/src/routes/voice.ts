import type { Env } from '../env.ts'
import type { AccountIdentity } from '../services/account/auth.ts'
import type { Context, Hono } from 'hono'
import { CIVUP_INTERNAL_SECRET_HEADER } from '@civup/utils'
import { exchangeSdkToken, sdkConfiguration } from '../services/discord/sdk-auth.ts'
import { VoiceError, voiceRequestBody, voiceResponse } from '../services/discord/voice-http.ts'
import { requireAuthenticatedActivity } from './auth.ts'

function nativeIdentity(c: Context<Env>): AccountIdentity {
  const identity = c.get('accountIdentity')
  // Gau prefers cookies over Authorization; native routes must never accept that fallback.
  if (c.req.raw.headers.has('Cookie') || c.req.raw.headers.has('Origin') || new URL(c.req.url).search)
    throw new VoiceError('Open Discord voice and friends from the desktop app.', 403, 'voice_forbidden')
  if (!identity || !/^Bearer [^\s]+$/.test(c.req.header('Authorization') ?? ''))
    throw new VoiceError('Sign in with Discord from the desktop app to continue.', 401, 'sign_in_required')
  return identity
}
function route(action: (c: Context<Env>) => Promise<Response>) {
  return async (c: Context<Env>) => {
    try {
      const response = await action(c)
      const headers = new Headers(response.headers)
      headers.set('Cache-Control', 'no-store')
      headers.set('Referrer-Policy', 'no-referrer')
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
    } catch (error) {
      return voiceResponse(error)
    }
  }
}

export function registerVoiceRoutes(app: Hono<Env>) {
  app.get(
    '/api/discord-sdk/config',
    route(async c => Response.json(sdkConfiguration(c.env, nativeIdentity(c)))),
  )
  for (const refresh of [false, true])
    app.post(
      `/api/discord-sdk/token${refresh ? '/refresh' : ''}`,
      route(async c => {
        const identity = nativeIdentity(c)
        return Response.json(await exchangeSdkToken(c.env, identity, await voiceRequestBody(c.req.raw), refresh))
      }),
    )
  const send = (action: 'view' | 'descriptor' | 'admit' | 'leave' | 'venue' | 'moderate', native = false) =>
    route(async c => {
      const account = native ? nativeIdentity(c) : null
      const auth = requireAuthenticatedActivity(c)
      if (!auth.ok) return auth.response
      const sessionId = c.req.param('sessionId')
      if (!sessionId || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId))
        throw new VoiceError('Match not found.', 404, 'voice_closed')
      if (!c.env.SessionDO || !c.env.CIVUP_SECRET?.trim())
        throw new VoiceError('Match voice is not available right now.', 503, 'voice_unavailable')
      if (action === 'admit' && account && !sdkConfiguration(c.env, account).enabled)
        throw new VoiceError('Discord voice is not available right now.', 503, 'voice_unavailable')
      const body = c.req.method === 'POST' || c.req.method === 'DELETE' ? await voiceRequestBody(c.req.raw) : {}
      const actor = {
        playerId: auth.identity.userId,
        ...(account ? { accountId: account.accountId, discordId: account.discordId } : {}),
        displayName: auth.identity.displayName,
        avatarUrl: auth.identity.avatarUrl,
      }
      return c.env.SessionDO.get(c.env.SessionDO.idFromName(sessionId)).fetch(
        new Request('https://session.internal/voice', {
          method: 'POST',
          headers: { [CIVUP_INTERNAL_SECRET_HEADER]: c.env.CIVUP_SECRET.trim(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, actor, body }),
        }),
      )
    })
  app.get('/api/sessions/:sessionId/voice', send('view'))
  app.get('/api/sessions/:sessionId/voice/descriptor', send('descriptor', true))
  app.post('/api/sessions/:sessionId/voice/admission', send('admit', true))
  app.delete('/api/sessions/:sessionId/voice/admission', send('leave', true))
  app.post('/api/sessions/:sessionId/voice/venue', send('venue'))
  app.post('/api/sessions/:sessionId/voice/moderation', send('moderate'))
}
