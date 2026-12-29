import { afterEach, expect, test, vi } from 'vitest'
import { verifyActivitySession } from '@civup/utils'
import activityWorker from '../src/server'

const origin = 'https://activity.example.com'
const env = {
  CIVUP_SECRET: 'embedded-test-secret',
  DISCORD_CLIENT_ID: '222222222222222222',
  DISCORD_CLIENT_SECRET: 'client-secret',
}

afterEach(() => vi.unstubAllGlobals())

test('Embedded SDK exchanges its code with the root redirect, not an ordinary account callback', async () => {
  const requests: Request[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    requests.push(request)
    if (request.url.endsWith('/oauth2/token'))
      return Response.json({ access_token: 'embedded-provider-token', expires_in: 3600 })
    return Response.json({ id: '100000000000000001', username: 'Player', avatar: null })
  })
  const response = await activityWorker.fetch(
    new Request(`${origin}/api/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'embedded-code', redirectUri: 'ignored-client-value' }),
    }),
    env,
  )
  expect(response.status).toBe(200)
  const payload = await response.json<{ access_token: string; activity_session_token: string }>()
  expect(payload.access_token).toBe('embedded-provider-token')
  expect(await verifyActivitySession(env.CIVUP_SECRET, payload.activity_session_token)).toMatchObject({
    sub: '100000000000000001',
  })
  const form = new URLSearchParams(await requests[0]!.text())
  expect(form.get('redirect_uri')).toBe(origin)
  expect(form.has('code_verifier')).toBe(false)
})

test('the removed browser identity route is not an alias', async () => {
  const response = await activityWorker.fetch(new Request(`${origin}/api/auth/me`), env)
  expect(response.status).toBe(404)
  expect(response.headers.has('Set-Cookie')).toBe(false)
})

test.each([
  ['GET', '/api/auth/discord?returnTo=/web/session/match'],
  ['GET', '/api/auth/discord/callback?code=old-code&state=old-state'],
  ['POST', '/api/auth/logout'],
])('browser sign-in route %s %s stays closed until browser sign-in is set up', async (method, path) => {
  const response = await activityWorker.fetch(new Request(`${origin}${path}`, { method }), env)
  expect(response.status).toBe(503)
  expect(response.headers.has('Location')).toBe(false)
  expect(response.headers.has('Set-Cookie')).toBe(false)
})
