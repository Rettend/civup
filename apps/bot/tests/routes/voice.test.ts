import type { Env } from '../../src/env.ts'
import { afterEach, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { registerAccountRoutes } from '../../src/routes/account.ts'
import { registerVoiceRoutes } from '../../src/routes/voice.ts'
import { createAccountAdapter } from '../../src/services/account/adapter.ts'
import { createAccountAuth, resolveAccountIdentity } from '../../src/services/account/auth.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const originalFetch = globalThis.fetch
const disposers: (() => void)[] = []
afterEach(() => {
  globalThis.fetch = originalFetch
  for (const dispose of disposers.splice(0)) dispose()
})
const origin = 'https://app.example',
  discordId = '100000000000000001',
  appId = '300000000000000001'
const body = {
  code: 'synthetic-authorization-code',
  codeVerifier: 'a'.repeat(43),
  redirectUri: 'http://127.0.0.1:51234/callback',
}

async function setup() {
  const { sqlite } = await createTestDatabase()
  disposers.push(() => sqlite.close())
  const env: Env['Bindings'] = {
    DB: createSqliteD1Database(sqlite),
    KV: createTestKv(),
    DISCORD_APPLICATION_ID: appId,
    DISCORD_PUBLIC_KEY: 'unused',
    DISCORD_TOKEN: 'synthetic-bot',
    DISCORD_CLIENT_SECRET: 'synthetic-client-secret',
    ACCOUNT_AUTH_SECRET: 'synthetic-account-secret',
    ACCOUNT_APP_ONLY: 'false',
    ACCOUNT_PUBLIC_ORIGIN: origin,
    CIVUP_SECRET: 'synthetic-internal-secret',
  }
  const adapter = createAccountAdapter(env.DB),
    user = await adapter.createUser({ name: 'Player' })
  await adapter.linkAccount({ userId: user.id, provider: 'discord', providerAccountId: discordId })
  const token = await createAccountAuth(env)!.auth.createSession(user.id)
  const app = new Hono<Env>()
  registerAccountRoutes(app)
  registerVoiceRoutes(app)
  const request = (path: string, value: unknown = body, headers: HeadersInit = { Authorization: `Bearer ${token}` }) =>
    app.fetch(
      new Request(`${origin}/api/discord-sdk${path}`, {
        method: path === '/config' ? 'GET' : 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        ...(path === '/config' ? {} : { body: JSON.stringify(value) }),
      }),
      env,
    )
  return { env, sqlite, request, token, user }
}
function provider(
  options: { id?: string; application?: string; scopes?: string[]; tokenStatus?: number; large?: boolean } = {},
) {
  const requests: { url: string; body?: string }[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    requests.push({ url, body: init?.body?.toString() })
    expect(init?.redirect).toBe('manual')
    if (url === 'https://discord.com/api/v10/oauth2/token') {
      if (options.tokenStatus)
        return Response.json(
          { error: 'invalid_grant', error_description: 'Never send this provider detail to players' },
          { status: options.tokenStatus },
        )
      if (options.large) return new Response('x'.repeat(70_000))
      return Response.json({
        access_token: 'sdk-only-access-secret',
        refresh_token: 'sdk-only-refresh-secret',
        token_type: 'Bearer',
        expires_in: 604800,
        scope: 'sdk.social_layer',
      })
    }
    if (url === 'https://discord.com/api/v10/oauth2/@me')
      return Response.json({
        application: { id: options.application ?? appId },
        user: { id: options.id ?? discordId },
        scopes: options.scopes ?? ['sdk.social_layer', 'identify'],
      })
    throw new Error('Unexpected synthetic provider request')
  }) as typeof fetch
  return requests
}

test('confidential native exchange proves linked identity and app using actual grants, with no OIDC echo assumption or Gau changes', async () => {
  const { env, sqlite, request, token, user } = await setup()
  const requests = provider()
  const response = await request('/token')
  expect(response.status).toBe(200)
  expect(response.headers.get('Cache-Control')).toBe('no-store')
  expect(await response.json()).toEqual({
    accountId: user.id,
    playerId: discordId,
    discordId,
    applicationId: appId,
    accessToken: 'sdk-only-access-secret',
    refreshToken: 'sdk-only-refresh-secret',
    tokenType: 'Bearer',
    expiresIn: 604800,
    scopes: ['sdk.social_layer', 'identify'],
  })
  const form = new URLSearchParams(requests[0]!.body)
  expect(form.get('client_secret')).toBe('synthetic-client-secret')
  expect(form.get('code_verifier')).toBe(body.codeVerifier)
  expect(form.get('redirect_uri')).toBe(body.redirectUri)
  expect(JSON.stringify(sqlite.prepare('SELECT * FROM auth_accounts').all())).not.toContain('sdk-only-')
  expect(
    await resolveAccountIdentity(new Request(origin, { headers: { Authorization: `Bearer ${token}` } }), env),
  ).toMatchObject({ accountId: user.id, discordId })
  const refreshed = await request('/token/refresh', { refreshToken: 'native-refresh-proof' })
  expect(refreshed.status).toBe(200)
  expect(new URLSearchParams(requests[2]!.body).get('grant_type')).toBe('refresh_token')
  expect(requests.every(request => !request.url.includes('revoke'))).toBe(true)
})

test('cookie/Activity/browser-origin callers cannot obtain SDK credentials, and malformed PKCE/redirects never contact provider', async () => {
  const { request, token } = await setup(),
    requests = provider()
  expect((await request('/token', body, { Cookie: `__gau-session-token=${token}`, Origin: origin })).status).toBe(403)
  for (const path of ['/config', '/token']) {
    expect((await request(path, body, { Cookie: `__gau-session-token=${token}` })).status).toBe(403)
    expect(
      (
        await request(path, body, {
          Cookie: `__gau-session-token=${token}`,
          Authorization: 'Bearer synthetic-invalid-bearer',
        })
      ).status,
    ).toBe(403)
  }
  expect(
    (
      await request('/token', body, {
        'X-CivUp-Internal-Secret': 'synthetic-internal-secret',
        'X-CivUp-Activity-User-Id': discordId,
      })
    ).status,
  ).toBe(401)
  expect((await request('/token', body, { Authorization: `Bearer ${token}`, Origin: origin })).status).toBe(403)
  for (const value of [
    { ...body, codeVerifier: 'short' },
    { ...body, redirectUri: 'https://evil.example/callback' },
    { ...body, redirectUri: 'http://127.0.0.1.evil.example/callback' },
    { ...body, redirectUri: 'http://127.0.0.1/callback?token=private' },
    { ...body, discordId: '100000000000000002' },
  ])
    expect((await request('/token', value)).status).toBe(400)
  expect(requests).toHaveLength(0)
})

test('wrong account/application or insufficient actual scopes fail without revoking shared login or returning arbitrary provider errors', async () => {
  const { request } = await setup()
  let requests = provider({ id: '100000000000000002' })
  const mismatch = await request('/token')
  expect(mismatch.status).toBe(403)
  expect(await mismatch.json()).toMatchObject({ code: 'sdk_account_mismatch' })
  expect((await request('/config')).status).toBe(200)
  expect(requests).toHaveLength(2)
  for (const options of [
    { application: '300000000000000002' },
    { scopes: ['identify'] },
    { scopes: ['sdk.social_layer'] },
  ]) {
    requests = provider(options)
    const response = await request('/token')
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'sdk_authorization_required' })
    expect(requests).toHaveLength(2)
  }
  provider({ tokenStatus: 400 })
  const denied = await request('/token/refresh', { refreshToken: 'synthetic-invalid-refresh' })
  expect(denied.status).toBe(400)
  expect(await denied.text()).not.toContain('provider detail')
})

test('only a refused grant or a 401 asks the player to connect again', async () => {
  const { sqlite, request } = await setup()
  const answer = async (path: string, stage: string, ...replies: (Response | null)[]) => {
    // More calls than the connection rate limit allows a player.
    sqlite.exec('DELETE FROM social_limits')
    provider()
    const syntheticFetch = globalThis.fetch
    let asked = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith(stage)) return syntheticFetch(input, init)
      const reply = replies[Math.min(asked++, replies.length - 1)]
      if (reply === undefined) return syntheticFetch(input, init)
      if (reply === null) throw new TypeError('synthetic network failure')
      return reply.clone()
    }) as typeof fetch
    const response = await request(path, path === '/token' ? body : { refreshToken: 'synthetic-refresh' })
    return { asked, ...((await response.json()) as { code?: string; refreshToken?: string; scopes?: string[] }) }
  }
  const status = (code: number, error = 'server_error') => Response.json({ error }, { status: code })
  for (const reply of [status(400, 'invalid_client'), status(401, 'invalid_client'), status(503), status(500)])
    expect(await answer('/token/refresh', '/oauth2/token', reply)).toMatchObject({ code: 'voice_unavailable' })
  expect(await answer('/token/refresh', '/oauth2/token', status(400, 'invalid_grant'))).toMatchObject({
    code: 'sdk_authorization_required',
  })

  expect(await answer('/token/refresh', '/oauth2/@me', status(401))).toMatchObject({
    asked: 1,
    code: 'sdk_authorization_required',
  })
  // One retry is enough to check after a passing fault.
  for (const fault of [status(502), null]) {
    const provided = Response.json({
      application: { id: appId },
      user: { id: discordId },
      scopes: ['sdk.social_layer', 'identify'],
    })
    expect(await answer('/token', '/oauth2/@me', fault, provided)).toMatchObject({
      asked: 2,
      refreshToken: 'sdk-only-refresh-secret',
    })
  }
  // A refresh keeps the new token, but a first login is never accepted unchecked.
  for (const [fault, code] of [
    [status(503), 'voice_unavailable'],
    [null, 'voice_unavailable'],
    [status(429), 'voice_rate_limited'],
  ] as const) {
    expect(await answer('/token/refresh', '/oauth2/@me', fault)).toMatchObject({
      refreshToken: 'sdk-only-refresh-secret',
      scopes: ['sdk.social_layer', 'identify'],
    })
    const login = await answer('/token', '/oauth2/@me', fault)
    expect(login).toMatchObject({ code })
    expect(login.refreshToken).toBeUndefined()
  }
})

test('missing application setup is unavailable without provider traffic and token bodies/responses are bounded', async () => {
  const { env, request } = await setup(),
    requests = provider({ large: true })
  env.DISCORD_CLIENT_ID = '300000000000000002'
  expect(await (await request('/config')).json()).toMatchObject({ enabled: false, applicationId: null })
  expect((await request('/token')).status).toBe(503)
  expect(requests).toHaveLength(0)
  delete env.DISCORD_CLIENT_ID
  expect((await request('/token', { ...body, code: 'x'.repeat(20_000) })).status).toBe(400)
  expect(requests).toHaveLength(0)
  expect((await request('/token')).status).toBe(503)
  expect(requests).toHaveLength(1)
})

test('token and refresh routes cancel redirect bodies before reading credentials or grants', async () => {
  const { request } = await setup()
  for (const path of ['/token', '/token/refresh']) {
    for (const stage of ['/oauth2/token', '/oauth2/@me']) {
      const requests = provider()
      const syntheticFetch = globalThis.fetch
      let cancelled = false
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!String(input).endsWith(stage)) return syntheticFetch(input, init)
        expect(init?.redirect).toBe('manual')
        expect(init?.signal).toBeInstanceOf(AbortSignal)
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('private-provider-body'))
            },
            cancel() {
              cancelled = true
            },
          }),
          { status: 302, headers: { Location: 'https://redirect.invalid/private' } },
        )
      }) as typeof fetch
      const response = await request(path, path.endsWith('/refresh') ? { refreshToken: 'synthetic-refresh' } : body)
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ error: 'Could not update voice right now.', code: 'voice_unavailable' })
      expect(response.headers.has('Location')).toBe(false)
      expect(cancelled).toBe(true)
      expect(requests).toHaveLength(stage.endsWith('/token') ? 0 : 1)
    }
  }
})
