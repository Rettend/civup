import { expect, test, vi } from 'vitest'
import worker from '../src/server'
import { isClientApiRequest } from '../src/server/account-proxy'

const origin = 'https://app.example'
test('provider credentials have a dedicated native bearer pass-through, never a cookie or generic client route', async () => {
  const requests: Request[] = []
  const env = {
    ACTIVITY_PUBLIC_ORIGIN: origin,
    BOT: {
      async fetch(request: Request) {
        requests.push(request)
        return Response.json(
          { accessToken: 'native-only-sdk-token' },
          { headers: { 'Set-Cookie': 'must-not-forward=1', 'X-CivUp-Internal-Secret': 'must-not-forward' } },
        )
      },
    } as unknown as Fetcher,
  }
  for (const path of [
    '/api/discord-sdk/config',
    '/api/discord-sdk/token',
    '/api/discord-sdk/token/refresh',
    '/api/sessions/match/voice/descriptor',
    '/api/sessions/match/voice/admission',
  ]) {
    expect(isClientApiRequest('POST', path)).toBe(false)
    expect(isClientApiRequest('GET', path)).toBe(false)
    const method = path.endsWith('config') || path.endsWith('descriptor') ? 'GET' : 'POST'
    for (const headers of [
      new Headers({ Cookie: '__gau-session-token=browser' }),
      new Headers({ Authorization: 'Bearer native', Origin: origin }),
    ]) {
      const response = await worker.fetch(
        new Request(`${origin}${path}`, { method, headers, ...(method === 'POST' ? { body: '{}' } : {}) }),
        env as never,
      )
      expect(response.status).toBe(403)
      expect(await response.text()).not.toContain('native-only-sdk-token')
    }
  }
  expect(requests).toHaveLength(0)
  const response = await worker.fetch(
    new Request(`${origin}/api/discord-sdk/token`, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer native',
        'Cookie': 'private-cookie=drop',
        'X-CivUp-Activity-User-Id': 'spoof',
        'X-CivUp-Internal-Secret': 'spoof',
      },
      body: JSON.stringify({
        code: 'native-code',
        codeVerifier: 'native-proof',
        redirectUri: 'http://127.0.0.1/callback',
      }),
    }),
    env as never,
  )
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ accessToken: 'native-only-sdk-token' })
  expect(requests[0]!.headers.get('Cookie')).toBeNull()
  expect(requests[0]!.redirect).toBe('manual')
  expect([...requests[0]!.headers.keys()].some(name => name.startsWith('x-civup-'))).toBe(false)
  expect(response.headers.get('Set-Cookie')).toBeNull()
  expect(response.headers.get('X-CivUp-Internal-Secret')).toBeNull()
  expect(response.headers.get('Cache-Control')).toBe('no-store')
  const cancel = { attemptId: 'native-attempt-a', expectedGeneration: 'opaque-generation' }
  const removed = await worker.fetch(
    new Request(`${origin}/api/sessions/match/voice/admission`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer native' },
      body: JSON.stringify(cancel),
    }),
    env as never,
  )
  expect(removed.status).toBe(200)
  expect(requests[1]!.method).toBe('DELETE')
  expect(await requests[1]!.json()).toEqual(cancel)
})

test.each([300, 301, 302, 303, 307, 308])(
  'native voice refuses upstream redirect %s without exposing its body or destination',
  async status => {
    const fetch = vi.fn(async (request: Request) => {
      expect(request.redirect).toBe('manual')
      return new Response('private-provider-body', {
        status,
        headers: { 'Location': 'https://provider.example/private', 'Set-Cookie': 'provider=private' },
      })
    })
    const response = await worker.fetch(
      new Request(`${origin}/api/discord-sdk/config`, { headers: { Authorization: 'Bearer native' } }),
      { BOT: { fetch } } as never,
    )
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: 'Could not reach match voice right now.',
      code: 'voice_unavailable',
    })
    expect(response.headers.has('Location')).toBe(false)
    expect(response.headers.has('Set-Cookie')).toBe(false)
  },
)

test('native voice logs only fixed failure context, never exception contents or credentials', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const response = await worker.fetch(
    new Request(`${origin}/api/discord-sdk/token`, {
      method: 'POST',
      headers: { Authorization: 'Bearer private-account-token' },
      body: '{"code":"private-code"}',
    }),
    {
      BOT: {
        fetch: async () => {
          throw new Error('private-account-token private-code private-provider-body')
        },
      },
    } as never,
  )
  expect(response.status).toBe(503)
  expect(await response.json()).toEqual({ error: 'Could not reach match voice right now.', code: 'voice_unavailable' })
  expect(log.mock.calls).toEqual([['[account:voice-proxy]', { method: 'POST', stage: 'fetch' }]])
})

test('native voice rejects oversized upstream responses and records a safe response-stage diagnostic', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const response = await worker.fetch(
    new Request(`${origin}/api/discord-sdk/config`, { headers: { Authorization: 'Bearer native' } }),
    { BOT: { fetch: async () => new Response('x'.repeat(128 * 1024 + 1)) } } as never,
  )
  expect(response.status).toBe(503)
  expect(await response.json()).toEqual({ error: 'Could not reach match voice right now.', code: 'voice_unavailable' })
  expect(log.mock.calls).toEqual([['[account:voice-proxy]', { method: 'GET', stage: 'response' }]])
})

test('native pass-through rejects oversized bodies and unknown/query routes; safe venue controls remain shared', async () => {
  let forwarded = 0
  const env = {
    BOT: {
      async fetch() {
        forwarded++
        return Response.json({})
      },
    } as unknown as Fetcher,
  }
  expect(isClientApiRequest('GET', '/api/sessions/match/voice')).toBe(true)
  expect(isClientApiRequest('POST', '/api/sessions/match/voice/venue')).toBe(true)
  expect(isClientApiRequest('POST', '/api/sessions/match/voice/moderation')).toBe(true)
  for (const path of ['/api/discord-sdk/token?token=not-allowed', '/api/discord-sdk/revoke']) {
    expect(
      (
        await worker.fetch(
          new Request(`${origin}${path}`, { method: 'POST', headers: { Authorization: 'Bearer native' }, body: '{}' }),
          env as never,
        )
      ).status,
    ).toBeGreaterThanOrEqual(400)
  }
  expect(
    (
      await worker.fetch(
        new Request(`${origin}/api/discord-sdk/token`, {
          method: 'POST',
          headers: { Authorization: 'Bearer native' },
          body: 'x'.repeat(17_000),
        }),
        env as never,
      )
    ).status,
  ).toBe(400)
  expect(forwarded).toBe(0)
})

test('native voice errors retain Retry-After without forwarding provider cookies or arbitrary headers', async () => {
  const env = {
    BOT: {
      fetch: async () =>
        Response.json(
          { error: 'Wait before joining voice.', code: 'voice_rate_limited' },
          { status: 429, headers: { 'Retry-After': '120', 'Set-Cookie': 'private=drop' } },
        ),
    } as unknown as Fetcher,
  }
  const response = await worker.fetch(
    new Request(`${origin}/api/sessions/match/voice/admission`, {
      method: 'POST',
      headers: { Authorization: 'Bearer native' },
      body: '{}',
    }),
    env as never,
  )
  expect(response.status).toBe(429)
  expect(response.headers.get('Retry-After')).toBe('120')
  expect(response.headers.get('Set-Cookie')).toBeNull()
})
