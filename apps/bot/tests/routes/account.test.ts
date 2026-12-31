import type { Env } from '../../src/env.ts'
import type { Adapter, User } from '@rttnd/gau'
import { afterEach, expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { Hono } from 'hono'
import {
  CIVUP_ACTIVITY_GUILD_ID_HEADER,
  CIVUP_ACTIVITY_GUILD_PERMISSIONS_HEADER,
  CIVUP_ACTIVITY_USER_ID_HEADER,
  CIVUP_INTERNAL_SECRET_HEADER,
  readAuthorizedActivityIdentity,
} from '@civup/utils'
import activity from '../../../activity/src/server/index.ts'
import { bridgeAccountSocketRequest, handleAccountRequest, registerAccountRoutes } from '../../src/routes/account.ts'
import { hasAuthenticatedActivityAdminPermission, requireAuthenticatedActivity } from '../../src/routes/auth.ts'
import { createAccountAdapter, createVerificationStore } from '../../src/services/account/adapter.ts'
import { createAccountAuth, resolveAccountIdentity } from '../../src/services/account/auth.ts'
import { createDiscordUser, SESSION_COOKIE_NAME } from '../helpers/account.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const origin = 'https://app.example'
const desktopCallback = 'civup://oauth/callback'
const discordId = '100000000000000001'
const otherDiscordId = '100000000000000002'
const steamId = '76561198000000001'
const replacementSteamId = '76561198000000002'
const otherSteamId = '76561198000000003'
const verifier = 'native-verifier-with-at-least-forty-three-characters'
const close: (() => void)[] = []
const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
  for (const dispose of close.splice(0)) dispose()
})

async function setup() {
  const { sqlite } = await createTestDatabase()
  close.push(() => sqlite.close())
  const env: Env['Bindings'] = {
    DB: createSqliteD1Database(sqlite),
    KV: createTestKv(),
    DISCORD_APPLICATION_ID: 'application',
    ALLOWED_DISCORD_GUILD_ID: 'test-server',
    DISCORD_PUBLIC_KEY: 'unused',
    DISCORD_TOKEN: 'unused',
    CIVUP_SECRET: 'internal-test-secret',
    ACCOUNT_AUTH_SECRET: 'synthetic-account-secret-used-only-for-tests',
    ACCOUNT_APP_ONLY: 'false',
    DISCORD_CLIENT_SECRET: 'synthetic-provider-secret',
    ACCOUNT_PUBLIC_ORIGIN: origin,
    ACCOUNT_DESKTOP_CALLBACK: desktopCallback,
    ACCOUNT_TRUSTED_ORIGINS: 'http://tauri.localhost,tauri://localhost',
  }
  return { env, sqlite, adapter: createAccountAdapter(env.DB) }
}

async function s256(value: string) {
  return Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))).toString('base64url')
}

function request(path: string, init?: RequestInit) {
  return new Request(`${origin}/api/account${path}`, init)
}
function cookies(response: Response) {
  return response.headers
    .getSetCookie()
    .map(value => value.split(';')[0])
    .join('; ')
}

function providerFetch(id = discordId, username = 'player', globalName: string | null = 'Player') {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === 'https://discord.com/api/v10/oauth2/token')
      return Response.json({ access_token: 'provider-only-access-token', token_type: 'Bearer', expires_in: 3600 })
    if (url === 'https://discord.com/api/v10/users/@me')
      return Response.json({ id, username, global_name: globalName, avatar: null, locale: 'en-GB' })
    if (url === `https://discord.com/api/v10/guilds/test-server/members/${id}`) return Response.json({ roles: [] })
    if (url === 'https://steamcommunity.com/openid/login' && init?.method === 'POST')
      return new Response('ns:http://specs.openid.net/auth/2.0\nis_valid:true\n')
    throw new Error(`Unexpected test provider request: ${url}`)
  }) as typeof fetch
}

async function discordLogin(env: Env['Bindings'], native = false) {
  const params = new URLSearchParams({ redirectTo: native ? desktopCallback : '/profile' })
  if (native) {
    params.set('code_challenge', await s256(verifier))
    params.set('prompt', 'consent')
  }
  const start = await handleAccountRequest(request(`/discord?${params}`), env)
  expect(start.status).toBe(302)
  const provider = new URL(start.headers.get('Location')!)
  expect(provider.searchParams.get('scope')).toBe('identify')
  expect(provider.searchParams.get('redirect_uri')).toBe(`${origin}/api/account/callback/discord`)
  const callback = await handleAccountRequest(
    request(
      `/callback/discord?${new URLSearchParams({ state: provider.searchParams.get('state')!, code: 'verified-provider-code' })}`,
      { headers: { Cookie: cookies(start) } },
    ),
    env,
  )
  return { callback, start, provider }
}

async function enrolled(env: Env['Bindings'], id = discordId) {
  const adapter = createAccountAdapter(env.DB)
  const user = await createDiscordUser(adapter, id, 'Player')
  const auth = createAccountAuth(env)!.auth
  const token = (await auth.issueSession(user.id)).token
  return { user, token, adapter, auth }
}

test('public statistics and recordings ignore expired credentials without loading account configuration or D1 identity', async () => {
  const { env } = await setup()
  env.ACCOUNT_PUBLIC_ORIGIN = 'invalid-auth-configuration'
  env.DB = {
    prepare() {
      throw new Error('Public auth must not query D1')
    },
  } as unknown as D1Database
  const app = new Hono<Env>()
  registerAccountRoutes(app)
  const paths = [
    '/api/public/statistics/matches',
    '/api/public/games/match/analysis',
    '/api/public/games/match/files',
    '/api/public/games/match/files/artifact',
    '/api/public/external-games/game/analysis',
    '/api/public/external-games/game/files',
    '/api/public/external-games/game/files/artifact',
  ]
  for (const path of paths) app.get(path, c => c.json({ public: true }))
  for (const path of paths) {
    const response = await app.fetch(
      new Request(`${origin}${path}`, {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=expired`, Authorization: 'Bearer expired', Origin: origin },
      }),
      env,
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ public: true })
  }
})

test('Discord login keeps historical player keys and refreshes Discord presentation without guild admission', async () => {
  const { env, sqlite } = await setup()
  sqlite.run('INSERT INTO players (id, display_name, created_at) VALUES (?, ?, ?)', [discordId, 'Old name', 123])
  sqlite.run("INSERT INTO matches (id, game_mode, status, created_at) VALUES ('historic', '1v1', 'completed', 1)")
  sqlite.run("UPDATE matches SET draft_data = ? WHERE id = 'historic'", [
    JSON.stringify({ displayName: 'Historical player name' }),
  ])
  sqlite.run("INSERT INTO match_participants (match_id, player_id, team, placement) VALUES ('historic', ?, 0, 1)", [
    discordId,
  ])
  providerFetch()
  const first = await discordLogin(env)
  expect(first.callback.status).toBe(302)
  const cookie = cookies(first.callback)
  expect(first.callback.headers.get('Set-Cookie')).toContain('HttpOnly')
  const identity = await resolveAccountIdentity(request('/session', { headers: { Cookie: cookie } }), env)
  expect(identity?.userId).toBe(discordId)
  expect(identity?.guildId).toBeNull()
  expect(identity?.appModerator).toBe(false)
  const accountId = identity!.accountId
  providerFetch(discordId, 'renamed-player', 'New display')
  expect((await discordLogin(env)).callback.status).toBe(302)
  expect(sqlite.query('SELECT account_id FROM account_players').get()).toEqual({ account_id: accountId })
  expect(sqlite.query('SELECT username, global_name, locale FROM discord_profiles').get()).toEqual({
    username: 'renamed-player',
    global_name: 'New display',
    locale: 'en-GB',
  })
  expect(sqlite.query('SELECT id, display_name, created_at FROM players').get()).toEqual({
    id: discordId,
    display_name: 'New display',
    created_at: 123,
  })
  expect(sqlite.query('SELECT player_id FROM match_participants').get()).toEqual({ player_id: discordId })
  expect(sqlite.query("SELECT draft_data FROM matches WHERE id = 'historic'").get()).toEqual({
    draft_data: JSON.stringify({ displayName: 'Historical player name' }),
  })
  expect(sqlite.query('SELECT COUNT(*) AS count FROM player_ratings').get()).toEqual({ count: 0 })
  const session = await handleAccountRequest(request('/session', { headers: { Cookie: cookie } }), env)
  const sessionData = await session.json()
  expect(sessionData).toMatchObject({
    user: { playerId: discordId, discordId, displayName: 'New display', steamId: null },
  })
  expect(JSON.stringify(sessionData)).not.toContain('provider-only-access-token')
})

function accountProxy(env: Env['Bindings']) {
  const bot = new Hono<Env>()
  registerAccountRoutes(bot)
  return (req: Request) =>
    activity.fetch(req, {
      ACTIVITY_PUBLIC_ORIGIN: origin,
      DISCORD_CLIENT_ID: env.DISCORD_APPLICATION_ID,
      DISCORD_CLIENT_SECRET: env.DISCORD_CLIENT_SECRET!,
      BOT: { fetch: (forwarded: Request) => bot.fetch(forwarded, env) } as unknown as Fetcher,
    })
}

test.each(['cancel', 'error', 'membership', 'success'])(
  'Discord sign-in through the Activity and bot: %s',
  async flow => {
    const { env } = await setup()
    providerFetch()
    const send = accountProxy(env)
    const native = flow === 'membership' || flow === 'success'
    if (flow === 'membership') env.ALLOWED_DISCORD_GUILD_ID = undefined
    const target = native ? desktopCallback : '/profile/../games?label=<team>&view=all'
    const params = new URLSearchParams({ redirectTo: target })
    if (native) {
      params.set('code_challenge', await s256(verifier))
      params.set('prompt', 'consent')
      env.ACCOUNT_APP_ONLY = 'true'
    }
    const start = await send(request(`/discord?${params}`))
    expect(start.status).toBe(302)
    const provider = new URL(start.headers.get('Location')!)
    const query = new URLSearchParams({ state: provider.searchParams.get('state')! })
    if (flow === 'cancel') query.set('error', 'access_denied')
    else query.set('code', 'verified-provider-code')
    const result = await send(
      request(`/callback/discord?${query}`, {
        headers: { Cookie: flow === 'error' ? '' : cookies(start) },
      }),
    )
    if (flow === 'error') {
      expect(result.status).toBe(403)
      expect(result.headers.get('content-type')).toContain('application/json')
      expect(await result.json()).toEqual({ error: 'Could not complete sign-in. Start again from CivUp.' })
      return
    }
    expect(result.headers.get('content-type')).toContain('text/html')
    const html = await result.text()
    if (flow === 'membership') {
      expect(result.status).toBe(503)
      expect(html).toContain('Could not check your Discord server right now.')
      expect(html).not.toContain('<script>')
      return
    }
    expect(result.status).toBe(200)
    const destination = redirectUrl(html)
    if (flow === 'cancel') expect(destination).toBe(new URL(target, origin).href)
    else {
      const code = new URL(destination).searchParams.get('code')
      const exchanged = await send(
        request('/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code, codeVerifier: verifier }),
        }),
      )
      expect(exchanged.status).toBe(200)
      const { token } = await exchanged.json<{ token: string }>()
      const session = await send(request('/session', { headers: { Authorization: `Bearer ${token}` } }))
      expect(await session.json()).toMatchObject({ user: { playerId: discordId } })
    }
  },
)

function redirectUrl(html: string) {
  return /data-redirect-url="([^"]+)"/.exec(html)![1]!.replaceAll('&amp;', '&')
}

function linkSteam(adapter: Adapter, expected: User, providerAccountId: string) {
  return adapter.commitSignIn({
    expected,
    account: { provider: 'steam', providerAccountId },
    isNewAccount: true,
    update: {},
    claimEmail: null,
  })
}

test('existing 1.x bearer and cookie sessions keep their player until revoked', async () => {
  const { env } = await setup()
  const { user, auth } = await enrolled(env)
  const iat = Math.floor(Date.now() / 1000)
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const payload = { iat, iss: origin, aud: 'civup-account', sub: user.id, exp: iat + 3600 }
  const input = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}`
  const token = `${input}.${createHmac('sha256', env.ACCOUNT_AUTH_SECRET!).update(input).digest('base64url')}`
  const session = (headers: Record<string, string>) => resolveAccountIdentity(request('/session', { headers }), env)
  const bearer = { Authorization: `Bearer ${token}` }
  expect((await session(bearer))?.userId).toBe(discordId)
  expect((await session({ Cookie: `__gau-session-token=${token}` }))?.userId).toBe(discordId)
  await auth.revokeSessions(user.id)
  expect(await session(bearer)).toBeNull()
})

test('silent Discord authorization reuses the configured app and returns without a session when interaction is needed', async () => {
  const { env, sqlite } = await setup()
  env.DISCORD_CLIENT_ID = 'existing-bot-application'
  const params = new URLSearchParams({
    prompt: 'none',
    redirectTo: desktopCallback,
    code_challenge: await s256(verifier),
  })
  const start = await handleAccountRequest(request(`/discord?${params}`), env)
  const provider = new URL(start.headers.get('Location')!)
  expect(provider.searchParams.get('client_id')).toBe(env.DISCORD_CLIENT_ID)
  expect(provider.searchParams.get('scope')).toBe('identify')
  expect(provider.searchParams.get('prompt')).toBe('none')
  const refused = await handleAccountRequest(
    request(
      `/callback/discord?${new URLSearchParams({ state: provider.searchParams.get('state')!, error: 'consent_required' })}`,
      { headers: { Cookie: cookies(start) } },
    ),
    env,
  )
  expect(refused.status).toBe(302)
  const target = new URL(refused.headers.get('Location')!)
  expect(target.searchParams.has('error')).toBe(true)
  expect(target.searchParams.has('code')).toBe(false)
  expect(sqlite.query('SELECT COUNT(*) AS count FROM auth_accounts').get()).toEqual({ count: 0 })
  expect(await (await handleAccountRequest(request('/session'), env)).json()).toEqual({ user: null })
  const interactive = await handleAccountRequest(request('/discord?prompt=consent'), env)
  expect(new URL(interactive.headers.get('Location')!).searchParams.get('prompt')).toBe('consent')
  const { token } = await enrolled(env)
  globalThis.fetch = (async () => {
    throw new Error('Session restore must not contact a provider')
  }) as typeof fetch
  expect(
    await (
      await handleAccountRequest(request('/session', { headers: { Authorization: `Bearer ${token}` } }), env)
    ).json(),
  ).toMatchObject({ user: { playerId: discordId } })
})

test('Steam replacements and concurrent proofs enforce one current verified identity without changing history', async () => {
  const { env, sqlite, adapter } = await setup()
  const first = await enrolled(env)
  const second = await enrolled(env, otherDiscordId)
  await linkSteam(adapter, first.user, steamId)
  await linkSteam(adapter, second.user, otherSteamId)
  const competing = createAccountAdapter(env.DB)
  const attempts = await Promise.all([
    linkSteam(adapter, first.user, replacementSteamId),
    linkSteam(competing, second.user, replacementSteamId),
  ])
  expect(attempts.filter(result => result === 'conflict')).toHaveLength(1)
  expect(
    sqlite
      .query("SELECT provider_account_id FROM auth_accounts WHERE user_id = ? AND provider = 'steam'")
      .get(second.user.id),
  ).toEqual({ provider_account_id: otherSteamId })
  expect(
    sqlite
      .query("SELECT COUNT(*) AS count FROM auth_accounts WHERE provider = 'steam' AND provider_account_id = ?")
      .get(replacementSteamId),
  ).toEqual({ count: 1 })
  expect(
    sqlite
      .query("SELECT user_id FROM auth_accounts WHERE provider = 'steam' GROUP BY user_id HAVING COUNT(*) > 1")
      .all(),
  ).toEqual([])
  expect(sqlite.query('SELECT player_id FROM account_players ORDER BY player_id').all()).toEqual([
    { player_id: discordId },
    { player_id: otherDiscordId },
  ])
  await expect(
    adapter.commitSignIn({
      expected: first.user,
      account: { provider: 'discord', providerAccountId: otherDiscordId },
      isNewAccount: true,
      update: {},
      claimEmail: null,
    }),
  ).rejects.toThrow()
  expect(
    (await resolveAccountIdentity(request('/session', { headers: { Authorization: `Bearer ${first.token}` } }), env))
      ?.userId,
  ).toBe(discordId)
})

test('required Discord and Steam-only enrollment are enforced at the route and database boundaries', async () => {
  const { env, sqlite, adapter } = await setup()
  const { user, token, auth } = await enrolled(env)
  await linkSteam(adapter, user, steamId)
  expect(
    (
      await handleAccountRequest(
        request('/unlink/discord', { method: 'POST', headers: { Authorization: `Bearer ${token}` } }),
        env,
      )
    ).status,
  ).toBe(400)
  await expect(auth.unlinkAccount(user.id, 'discord')).rejects.toThrow()
  expect(() => sqlite.run("DELETE FROM auth_accounts WHERE provider = 'discord'")).toThrow()
  expect(() =>
    sqlite.run("UPDATE auth_accounts SET provider_account_id = ? WHERE provider = 'discord'", [otherDiscordId]),
  ).toThrow()
  const orphan = await adapter.createUser({ name: 'Same nickname', email: 'same@example.test', role: 'moderator' })
  expect(orphan.role).toBe('user')
  await expect(linkSteam(adapter, orphan, replacementSteamId)).rejects.toThrow()
  expect((await handleAccountRequest(request('/steam'), env)).status).toBe(404)
  expect(
    (await handleAccountRequest(request('/link/discord', { headers: { Authorization: `Bearer ${token}` } }), env))
      .status,
  ).toBe(404)
  expect(await adapter.getUserByEmail('same@example.test')).toBeNull()
  expect(
    await adapter.unlinkAccount({
      userId: orphan.id,
      provider: 'discord',
      providerAccountId: discordId,
      loginProviders: ['discord'],
    }),
  ).toBe('not_found')
  const orphanToken = (await auth.issueSession(orphan.id)).token
  expect(
    await resolveAccountIdentity(request('/session', { headers: { Authorization: `Bearer ${orphanToken}` } }), env),
  ).toBeNull()
  expect(
    await adapter.unlinkAccount({
      userId: orphan.id,
      provider: 'steam',
      providerAccountId: steamId,
      loginProviders: ['discord'],
    }),
  ).toBe('not_found')
})

test('desktop callback codes require the right PKCE transaction and can be redeemed once across auth instances', async () => {
  const { env, sqlite } = await setup()
  providerFetch()
  const { callback, start, provider } = await discordLogin(env, true)
  expect(callback.status).toBe(200)
  const html = await callback.text()
  const target = new URL(redirectUrl(html))
  expect(`${target.protocol}//${target.host}${target.pathname}`).toBe(desktopCallback)
  const code = target.searchParams.get('code')!
  expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(html).not.toContain('provider-only-access-token')
  expect(
    JSON.stringify(sqlite.query('SELECT id, value FROM auth_verifications WHERE id LIKE ?').all('session-exchange:%')),
  ).not.toContain(code)
  const exchange = (value: string) =>
    handleAccountRequest(
      request('/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, codeVerifier: value }),
      }),
      env,
    )
  expect((await exchange('another-native-transaction')).status).toBe(400)
  const results = await Promise.all(Array.from({ length: 8 }, () => exchange(verifier)))
  expect(results.filter(response => response.status === 200)).toHaveLength(1)
  const token = (await results.find(response => response.status === 200)!.json()).token
  expect(
    (await resolveAccountIdentity(request('/session', { headers: { Authorization: `Bearer ${token}` } }), env))?.userId,
  ).toBe(discordId)
  const replayCallback = await handleAccountRequest(
    request(
      `/callback/discord?${new URLSearchParams({ state: provider.searchParams.get('state')!, code: 'verified-provider-code' })}`,
      { headers: { Cookie: cookies(start) } },
    ),
    env,
  )
  expect(replayCallback.status).toBe(403)
})

test('verification compare-and-set does not overwrite a consumed or expired transaction', async () => {
  const { env } = await setup()
  const first = createVerificationStore(env.DB)
  const second = createVerificationStore(env.DB)
  const record = { id: 'transaction', value: 'ready', version: 0, expiresAt: Date.now() + 60000 }
  expect(await first.set(record, null)).toBe(true)
  const attempts = await Promise.all(
    Array.from({ length: 12 }, (_, i) => (i % 2 ? first : second).set({ ...record, value: 'used', version: 1 }, 0)),
  )
  expect(attempts.filter(Boolean)).toHaveLength(1)
  expect(await first.set(record, null)).toBe(false)
  expect(await second.set(record, 0)).toBe(false)
  const expired = { ...record, id: 'expired', expiresAt: Date.now() - 1 }
  expect(await first.set(expired, null)).toBe(true)
  expect(await second.set({ ...expired, value: 'used', version: 1 }, 0)).toBe(false)
})

test('account wrappers reject token launch URLs, callback overrides, unsafe redirects and untrusted exact origins', async () => {
  const { env } = await setup()
  const { token } = await enrolled(env)
  const challenge = await s256(verifier)
  for (const path of [
    `/link/steam?token=${token}`,
    '/discord?callbackUri=https://attacker.example/callback',
    '/discord?redirectTo=evil://oauth/callback',
    '/discord?redirectTo=https://attacker.example',
    '/discord?redirectTo=//attacker.example',
    '/discord?redirectTo=civup://oauth/other',
    '/discord?redirectTo=civup://oauth/callback?token=x',
    '/discord?redirectTo=civup://oauth/callback',
    '/discord?redirectTo=/&redirectTo=https://attacker.example',
    '/callback/discord?redirect=false',
  ]) {
    expect(
      (await handleAccountRequest(request(path, { headers: { Authorization: `Bearer ${token}` } }), env)).status,
    ).toBe(400)
  }
  const untrusted = await handleAccountRequest(
    request('/token', { method: 'POST', headers: { Origin: 'https://app.example.attacker.example' }, body: '{}' }),
    env,
  )
  expect(untrusted.status).toBe(403)
  expect(
    (
      await handleAccountRequest(
        request(`/discord?redirectTo=${encodeURIComponent(desktopCallback)}&code_challenge=${challenge}`),
        env,
      )
    ).status,
  ).toBe(302)
})

test('canonical APIs use current Discord identity and manually assigned role, never supplied IDs or stale JWT roles', async () => {
  const { env, sqlite } = await setup()
  const { user, auth } = await enrolled(env)
  const { token } = await auth.issueSession(user.id, {
    data: { role: 'moderator', isAdmin: true, playerId: otherDiscordId },
  })
  const app = new Hono<Env>()
  registerAccountRoutes(app)
  app.post('/api/permission', c => {
    const result = requireAuthenticatedActivity(c)
    if (!result.ok) return result.response
    return c.json({
      playerId: result.identity.userId,
      moderator: hasAuthenticatedActivityAdminPermission(c.env, result.identity),
      guild: result.identity.guildId,
    })
  })
  const send = () =>
    app.fetch(
      new Request(`${origin}/api/permission`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          [CIVUP_ACTIVITY_USER_ID_HEADER]: otherDiscordId,
          [CIVUP_ACTIVITY_GUILD_ID_HEADER]: 'fake-guild',
          [CIVUP_ACTIVITY_GUILD_PERMISSIONS_HEADER]: '8',
        },
      }),
      env,
    )
  expect(await (await send()).json()).toEqual({ playerId: discordId, moderator: false, guild: null })
  sqlite.run("UPDATE auth_users SET role = 'moderator' WHERE id = ?", [user.id])
  expect(await (await send()).json()).toMatchObject({ moderator: true })
  sqlite.run("UPDATE auth_users SET role = 'user' WHERE id = ?", [user.id])
  expect(await (await send()).json()).toMatchObject({ moderator: false })
  await auth.adapter.updateUser({ id: user.id, role: 'moderator' })
  expect(await (await send()).json()).toMatchObject({ moderator: false })
  const invalid = await app.fetch(
    new Request(`${origin}/api/permission`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer invalid',
        [CIVUP_INTERNAL_SECRET_HEADER]: env.CIVUP_SECRET!,
        [CIVUP_ACTIVITY_USER_ID_HEADER]: otherDiscordId,
      },
    }),
    env,
  )
  expect(invalid.status).toBe(401)
  const activity = await app.fetch(
    new Request(`${origin}/api/permission`, {
      method: 'POST',
      headers: {
        Cookie: `${SESSION_COOKIE_NAME}=${token}`,
        [CIVUP_INTERNAL_SECRET_HEADER]: env.CIVUP_SECRET!,
        [CIVUP_ACTIVITY_USER_ID_HEADER]: otherDiscordId,
      },
    }),
    env,
  )
  expect(await activity.json()).toMatchObject({ playerId: otherDiscordId, moderator: false })
  sqlite.run('DELETE FROM account_players WHERE account_id = ?', [user.id])
  expect((await send()).status).toBe(401)
})

test('cookie mutations and websocket upgrades reject cross-site requests while trusted bearer requests need no guild', async () => {
  const { env } = await setup()
  const { token } = await enrolled(env)
  const app = new Hono<Env>()
  registerAccountRoutes(app)
  app.post('/api/action', c => c.json({ id: c.get('accountIdentity')?.userId }))
  for (const Origin of [undefined, 'https://attacker.example']) {
    const headers: Record<string, string> = { Cookie: `${SESSION_COOKIE_NAME}=${token}` }
    if (Origin) headers.Origin = Origin
    expect((await app.fetch(new Request(`${origin}/api/action`, { method: 'POST', headers }), env)).status).toBe(403)
  }
  const valid = await app.fetch(
    new Request(`${origin}/api/action`, {
      method: 'POST',
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${token}`, Origin: origin },
    }),
    env,
  )
  expect(await valid.json()).toEqual({ id: discordId })
  const cors = await app.fetch(
    new Request(`${origin}/api/action`, { method: 'OPTIONS', headers: { Origin: 'tauri://localhost' } }),
    env,
  )
  expect(cors.status).toBe(204)
  expect(cors.headers.get('Access-Control-Allow-Origin')).toBe('tauri://localhost')
  expect(cors.headers.get('Access-Control-Allow-Origin')).not.toBe('*')
  const badCors = await app.fetch(
    new Request(`${origin}/api/action`, { method: 'OPTIONS', headers: { Origin: 'https://attacker.example' } }),
    env,
  )
  expect(badCors.headers.get('Access-Control-Allow-Origin')).toBeNull()
  const socket = new Request(`${origin}/parties/session/match`, {
    headers: {
      Upgrade: 'websocket',
      Authorization: `Bearer ${token}`,
      [CIVUP_ACTIVITY_USER_ID_HEADER]: otherDiscordId,
      [CIVUP_ACTIVITY_GUILD_ID_HEADER]: 'fake',
      [CIVUP_ACTIVITY_GUILD_PERMISSIONS_HEADER]: '8',
    },
  })
  const bridged = await bridgeAccountSocketRequest(socket, env)
  expect(bridged).toBeInstanceOf(Request)
  const identity = readAuthorizedActivityIdentity((bridged as Request).headers, env.CIVUP_SECRET)
  expect(identity?.userId).toBe(discordId)
  expect(identity?.guildPermissions).toBeNull()
  expect((bridged as Request).headers.has('Authorization')).toBe(false)
  for (const denied of [
    new Request(socket, { method: 'POST', body: '{}' }),
    new Request(`${origin}/parties/session/match/commands/open-lobby`, { headers: socket.headers }),
    new Request(`${origin}/parties/session/match`, { headers: { Authorization: `Bearer ${token}` } }),
  ])
    expect(((await bridgeAccountSocketRequest(denied, env)) as Response).status).toBe(403)
  expect(
    (
      (await bridgeAccountSocketRequest(
        new Request(socket, {
          headers: { Cookie: `${SESSION_COOKIE_NAME}=${token}`, Origin: 'https://attacker.example' },
        }),
        env,
      )) as Response
    ).status,
  ).toBe(403)
})

test('native Steam linking opens only an opaque single-use handoff and keeps Discord presentation', async () => {
  const { env, sqlite } = await setup()
  const { user, token, adapter } = await enrolled(env)
  expect(await linkSteam(adapter, user, otherSteamId)).not.toBe('conflict')
  env.ACCOUNT_APP_ONLY = 'true'
  providerFetch()
  const send = accountProxy(env)
  const params = new URLSearchParams({
    redirect: 'false',
    redirectTo: desktopCallback,
    code_challenge: await s256(verifier),
  })
  const handoff = await send(request(`/link/steam?${params}`, { headers: { Authorization: `Bearer ${token}` } }))
  const launchUrl = (await handoff.json()).url
  expect(launchUrl).not.toContain(token)
  expect(new URL(launchUrl).searchParams.has('link_code')).toBe(true)
  const confirmation = await send(new Request(launchUrl))
  expect(confirmation.status).toBe(200)
  const body = new URLSearchParams({ link_code: new URL(launchUrl).searchParams.get('link_code')!, action: 'continue' })
  const begin = await send(request('/link/steam', { method: 'POST', headers: { Origin: origin }, body }))
  expect(begin.status).toBe(200)
  expect((await send(new Request(launchUrl))).status).toBe(401)
  const provider = new URL(redirectUrl(await begin.text()))
  const callbackUrl = new URL(provider.searchParams.get('openid.return_to')!)
  const identity = `https://steamcommunity.com/openid/id/${steamId}`
  for (const [key, value] of Object.entries({
    'openid.ns': 'http://specs.openid.net/auth/2.0',
    'openid.mode': 'id_res',
    'openid.op_endpoint': 'https://steamcommunity.com/openid/login',
    'openid.claimed_id': identity,
    'openid.identity': identity,
    'openid.return_to': callbackUrl.href,
    'openid.response_nonce': `${new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')}synthetic-nonce`,
    'openid.assoc_handle': 'handle',
    'openid.signed': 'op_endpoint,identity,claimed_id,return_to,response_nonce,assoc_handle',
    'openid.sig': 'verified-by-provider',
  }))
    callbackUrl.searchParams.set(key, value)
  const callback = await send(new Request(callbackUrl, { headers: { Cookie: cookies(begin) } }))
  expect(callback.status).toBe(200)
  expect(redirectUrl(await callback.text())).toBe(`${desktopCallback}?linked=steam`)
  expect(
    sqlite.query("SELECT provider_account_id FROM auth_accounts WHERE user_id = ? AND provider = 'steam'").get(user.id),
  ).toEqual({ provider_account_id: steamId })
  expect(sqlite.query('SELECT name FROM auth_users WHERE id = ?').get(user.id)).toEqual({ name: 'Player' })
  const unlinked = await send(
    request('/unlink/steam', { method: 'POST', headers: { Authorization: `Bearer ${token}` } }),
  )
  expect(unlinked.status).toBe(200)
  expect(
    (await resolveAccountIdentity(request('/session', { headers: { Authorization: `Bearer ${token}` } }), env))?.userId,
  ).toBe(discordId)
})
