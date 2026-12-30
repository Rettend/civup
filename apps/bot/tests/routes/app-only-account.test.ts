import type { Env } from '../../src/env.ts'
import { afterEach, expect, spyOn, test } from 'bun:test'
import { SESSION_COOKIE_NAME } from '@rttnd/gau/core'
import { CIVUP_ACTIVITY_USER_ID_HEADER, CIVUP_INTERNAL_SECRET_HEADER } from '@civup/utils'
import { bridgeAccountSocketRequest } from '../../src/routes/account.ts'
import { createAccountAdapter } from '../../src/services/account/adapter.ts'
import { createAccountAuth } from '../../src/services/account/auth.ts'
import { createBotTestApp, createExecutionContextHarness } from '../helpers/app-harness.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const origin = 'https://app.example'
const callback = 'civup://oauth/callback'
const servers = ['900000000000000001', '900000000000000002'] as const
const player = '100000000000000001'
const moderator = '100000000000000002'
const appPlayer = '100000000000000003'
const verifier = 'native-verifier-with-at-least-forty-three-characters'
const close: (() => void)[] = []
const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
  for (const dispose of close.splice(0)) dispose()
})

async function setup(settings: Partial<Env['Bindings']> = {}) {
  const { sqlite } = await createTestDatabase()
  close.push(() => sqlite.close())
  const env = {
    DB: createSqliteD1Database(sqlite),
    KV: createTestKv(),
    DISCORD_APPLICATION_ID: 'application',
    DISCORD_TOKEN: 'synthetic-bot-token',
    CIVUP_SECRET: 'secret',
    ALLOWED_DISCORD_GUILD_ID: servers[0],
    ALLOWED_DISCORD_GUILD_IDS: servers.join(','),
    ACCOUNT_PUBLIC_ORIGIN: origin,
    ACCOUNT_DESKTOP_CALLBACK: callback,
    ACCOUNT_TRUSTED_ORIGINS: 'http://tauri.localhost,tauri://localhost',
    ACCOUNT_AUTH_SECRET: 'synthetic-account-secret-used-only-for-tests',
    DISCORD_CLIENT_SECRET: 'synthetic-provider-secret',
    ACCOUNT_APP_ONLY: 'true',
    APP_UPLOADS_DISABLED: 'true',
    ...settings,
  } as Env['Bindings']
  const app = createBotTestApp()
  const send = (path: string, init: RequestInit = {}, bindings = env) =>
    app.request(`${origin}${path}`, init, bindings, createExecutionContextHarness().executionCtx)
  return { env, sqlite, send }
}

async function enroll(env: Env['Bindings'], id: string) {
  const adapter = createAccountAdapter(env.DB)
  const user = await adapter.createUser({ name: 'App name' })
  await adapter.linkAccount({ userId: user.id, provider: 'discord', providerAccountId: id })
  return { accountId: user.id, token: await createAccountAuth(env)!.auth.createSession(user.id) }
}

const bearer = (token: string) => ({ 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' })
const activity = (id: string) => ({
  [CIVUP_INTERNAL_SECRET_HEADER]: 'secret',
  [CIVUP_ACTIVITY_USER_ID_HEADER]: id,
  'Content-Type': 'application/json',
})
const cookies = (response: Response) =>
  response.headers
    .getSetCookie()
    .map(value => value.split(';')[0])
    .join('; ')

/** Which allowed servers the player is in, or 'down' when Discord fails. */
function discord(id: string, joined: string[] | 'down') {
  const checks: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url === 'https://discord.com/api/oauth2/token')
      return Response.json({ access_token: 'provider-token', token_type: 'Bearer', expires_in: 3600 })
    if (url === 'https://discord.com/api/users/@me')
      return Response.json({ id, username: 'app-name', global_name: 'App name', avatar: null, locale: 'en-GB' })
    const server = servers.find(value => url === `https://discord.com/api/v10/guilds/${value}/members/${id}`)
    if (!server) throw new Error(`Unexpected request: ${url}`)
    checks.push(server)
    if (joined === 'down') return new Response('unavailable', { status: 503 })
    return joined.includes(server)
      ? Response.json({ roles: [] })
      : Response.json({ message: 'Unknown Member', code: 10007 }, { status: 404 })
  }) as typeof fetch
  return checks
}

async function appSignIn(send: Awaited<ReturnType<typeof setup>>['send']) {
  const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString(
    'base64url',
  )
  const start = await send(
    `/api/account/discord?${new URLSearchParams({ redirectTo: callback, code_challenge: challenge })}`,
  )
  expect(start.status).toBe(302)
  const state = new URL(start.headers.get('Location')!).searchParams.get('state')!
  const returned = await send(
    `/api/account/callback/discord?${new URLSearchParams({ state, code: 'provider-code' })}`,
    {
      headers: { Cookie: cookies(start) },
    },
  )
  const page = await returned.clone().text()
  if (returned.status !== 200) return returned
  const code = new URL(JSON.parse(/const url = ("[^"]+");/.exec(page)![1]!)).searchParams.get('code')!
  return send('/api/account/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, codeVerifier: verifier }),
  })
}

test.each([undefined, 'true', 'yes'])('websites get the same answers as with sign-in off (%s)', async setting => {
  const { env, send } = await setup({ ACCOUNT_APP_ONLY: setting })
  const { token } = await enroll(env, player)
  const off = { ...env, ACCOUNT_AUTH_SECRET: undefined, DISCORD_CLIENT_SECRET: undefined }
  const cookie = { Cookie: `${SESSION_COOKIE_NAME}=${token}` }
  for (const [path, init] of [
    ['/api/account/session', {}],
    ['/api/account/session', { headers: cookie }],
    ['/api/account/discord', {}],
    ['/api/account/discord?redirectTo=%2Fweb%2Fhome', {}],
    ['/api/account/link/steam?redirectTo=%2F', { headers: cookie }],
    ['/api/account/token', { method: 'POST', headers: { ...cookie, Origin: origin }, body: '{}' }],
    ['/api/account/signout', { method: 'POST', headers: { ...cookie, Origin: origin } }],
    ['/api/sessions', { headers: cookie }],
    ['/api/sessions', {}],
    ['/api/public/activity-features', { headers: cookie }],
  ] as [string, RequestInit][]) {
    const [open, closed] = [await send(path, init), await send(path, init, off)]
    expect([path, open.status, await open.text()]).toEqual([path, closed.status, await closed.text()])
    expect(open.headers.getSetCookie()).toEqual([])
  }
  const socket = () =>
    new Request(`${origin}/parties/session/one`, { headers: { ...cookie, Origin: origin, Upgrade: 'websocket' } })
  const [open, closed] = [
    (await bridgeAccountSocketRequest(socket(), env)) as Response,
    (await bridgeAccountSocketRequest(socket(), off)) as Response,
  ]
  expect([open.status, await open.text()]).toEqual([closed.status, await closed.text()])
})

test('a player signs in with the app without changing the name other players see', async () => {
  const { sqlite, send } = await setup()
  sqlite.run("INSERT INTO players (id,display_name,avatar_url,created_at) VALUES (?,'Known name','known.png',1)", [
    player,
  ])
  discord(player, [servers[1]])
  for (let round = 0; round < 2; round++) {
    const response = await appSignIn(send)
    expect(response.status).toBe(200)
    const { token } = await response.json<{ token: string }>()
    const session = await send('/api/account/session', { headers: bearer(token) })
    expect(await session.json<any>()).toMatchObject({ user: { playerId: player, displayName: 'Known name' } })
  }
  expect(sqlite.query('SELECT display_name,avatar_url FROM players').all()).toEqual([
    { display_name: 'Known name', avatar_url: 'known.png' },
  ])
})

test('someone outside the Discord server cannot sign in with the app', async () => {
  const error = spyOn(console, 'error').mockImplementation(() => {})
  try {
    const { sqlite, send } = await setup()
    discord(player, [])
    const outside = await appSignIn(send)
    expect(outside.status).toBe(403)
    expect(await outside.text()).toContain('Join the Discord server first, then sign in again.')
    discord(player, 'down')
    const down = await appSignIn(send)
    expect(down.status).toBe(503)
    expect(await down.text()).toContain('Try again in a moment.')
    const unset = await setup({ ALLOWED_DISCORD_GUILD_ID: undefined, ALLOWED_DISCORD_GUILD_IDS: undefined })
    discord(player, [...servers])
    expect((await appSignIn(unset.send)).status).toBe(503)
    expect(sqlite.query('SELECT COUNT(*) AS count FROM auth_users').get()).toEqual({ count: 0 })
  } finally {
    error.mockRestore()
  }
})

test('app players who left the Discord server cannot create or join lobbies', async () => {
  const error = spyOn(console, 'error').mockImplementation(() => {})
  const start = Date.now()
  const clock = spyOn(Date, 'now').mockReturnValue(start)
  try {
    const { env, send } = await setup()
    const { token } = await enroll(env, player)
    const paths = ['/api/sessions', '/api/sessions/lobby/join', '/api/lobby/2v2/place']
    const post = (path: string, headers = bearer(token)) => send(path, { method: 'POST', headers, body: '{}' })
    const outside = { error: 'Join the Discord server first, then try again.' }
    const refused = async (path: string) => {
      const response = await post(path)
      return response.status === 403 && (await response.json<{ error: string }>()).error === outside.error
    }

    let checks = discord(player, [])
    for (const path of paths) expect([path, await refused(path)]).toEqual([path, true])
    expect(checks).toHaveLength(6)

    checks = discord(player, [servers[0]])
    for (const path of paths) expect([path, await refused(path)]).toEqual([path, false])
    expect(checks).toHaveLength(1)

    const init = { method: 'POST', headers: bearer(token), body: '{}' }
    for (const settings of [
      { ALLOWED_DISCORD_GUILD_ID: undefined, ALLOWED_DISCORD_GUILD_IDS: undefined },
      { DISCORD_TOKEN: '' },
    ]) {
      expect((await send('/api/sessions', init, { ...env, ...settings })).status).toBe(503)
    }

    clock.mockReturnValue(start + 11 * 60_000)
    checks = discord(player, 'down')
    expect((await post(paths[0]!)).status).toBe(400)
    expect(checks.length).toBeGreaterThan(0)
    checks = discord(player, [])
    expect(await refused(paths[0]!)).toBe(true)
    discord(player, 'down')
    expect((await post(paths[0]!)).status).toBe(503)

    checks = discord(player, [])
    for (const path of paths) expect((await post(path, activity(player))).status).not.toBe(403)
    expect(checks).toEqual([])
  } finally {
    clock.mockRestore()
    error.mockRestore()
  }
})

test('a voice choice in the app cannot switch off the Discord voice channels', async () => {
  const { env, send } = await setup()
  const { token } = await enroll(env, player)
  const response = await send('/api/sessions/lobby/voice/venue', {
    method: 'POST',
    headers: bearer(token),
    body: '{}',
  })
  expect(response.status).toBe(403)
})

test('another spelling of a path cannot get around the app rules', async () => {
  const { env, sqlite, send } = await setup()
  const { accountId, token } = await enroll(env, player)
  sqlite.run("UPDATE auth_users SET role='moderator' WHERE id=?", [accountId])
  discord(player, [])
  const post = async (path: string) => {
    const response = await send(path, { method: 'POST', headers: bearer(token), body: '{}' })
    return [path, response.status, await response.text()]
  }
  const outside = JSON.stringify({ error: 'Join the Discord server first, then try again.' })
  for (const path of ['/api/%73essions', '/%61pi/sessions', '/api/sessions/x/%6Aoin', '/api/%6cobby/2v2/%70lace'])
    expect(await post(path)).toEqual([path, 403, outside])
  for (const [path, status] of [
    ['/api/sessions/x/voice/%76enue', 403],
    ['/api/moderation/%61ctivity-features', 403],
    ['/api/uploads/autosaves/%69nit', 413],
  ] as const)
    expect((await post(path)).slice(0, 2)).toEqual([path, status])
  // The router knows none of these, so they reach no lobby at all.
  for (const path of [
    '/api/%2573essions',
    '/api/sessions/x/%256Aoin',
    '/api/sessions/',
    '/api/sessions/x/join/',
    '/api//sessions',
    '/api/sessions//join',
    '/api/Sessions',
    '/api/sessions/x/JOIN',
    '/api/sessions%2Fx/join',
    '/api/lobby/2v2/Place',
  ])
    expect((await post(path)).slice(0, 2)).toEqual([path, 404])
})

test('the feature switch gives everyone the same answer, and the app cannot change it', async () => {
  const { env, sqlite, send } = await setup()
  const member = await enroll(env, appPlayer)
  const staff = await enroll(env, moderator)
  sqlite.run("UPDATE auth_users SET role='moderator' WHERE id=?", [staff.accountId])
  const people: Record<string, string>[] = [
    {},
    activity(player),
    activity(moderator),
    activity(appPlayer),
    bearer(member.token),
    bearer(staff.token),
  ]
  const answers = async (bindings = env) =>
    Promise.all(
      people.map(async headers => (await send('/api/public/activity-features', { headers }, bindings)).json<any>()),
    )
  expect(await env.KV.get('system:activity-features')).toBeNull()
  expect(await answers()).toEqual(people.map(() => ({ enabled: false })))
  for (const value of ['false', '', '1', 'TRUE']) {
    await env.KV.put('system:activity-features', value)
    expect(await answers()).toEqual(people.map(() => ({ enabled: false })))
  }
  await env.KV.delete('system:activity-features')
  const refused = await send('/api/moderation/activity-features', {
    method: 'POST',
    headers: bearer(staff.token),
    body: JSON.stringify({ enabled: true }),
  })
  expect(refused.status).toBe(403)
  expect(await env.KV.get('system:activity-features')).toBeNull()

  const error = spyOn(console, 'error').mockImplementation(() => {})
  try {
    const unreadable = {
      ...env,
      KV: {
        ...env.KV,
        get: async () => {
          throw new Error('KV unavailable')
        },
      } as unknown as KVNamespace,
    }
    for (const headers of people) {
      const response = await send('/api/public/activity-features', { headers }, unreadable).catch(() => null)
      expect(response?.ok ?? false).toBe(false)
    }
  } finally {
    error.mockRestore()
  }
})

test('recordings from the app are refused, and Discord uploads are answered as before', async () => {
  const { env, send } = await setup()
  const { token } = await enroll(env, player)
  const enabled = { ...env, APP_GAME_DETAILS_ENABLED: 'true' }
  const post = { method: 'POST', headers: bearer(token), body: '{}' }
  expect((await send('/api/games/session/attempts/attempt/analysis', post, enabled)).status).toBe(409)
  expect((await send('/api/games/session/attempts/attempt/uploads', post, enabled)).status).toBe(413)
  for (const path of [
    '/api/uploads/autosaves/init',
    '/api/external-games',
    '/api/external-games/game/uploads',
    '/api/games/session/attempts/attempt/uploads',
    '/api/games/session/attempts/attempt/analysis',
  ]) {
    const response = await send(path, { method: 'POST', headers: bearer(token), body: '{}' })
    expect([path, response.status, await response.json<unknown>()]).toEqual([
      path,
      413,
      { error: "Saved games can't be uploaded here yet.", code: 'uploads_disabled' },
    ])
  }
  for (const setting of [undefined, '', 'no', 'true', 'false']) {
    for (const [method, path] of [
      ['POST', '/api/uploads/autosaves/init'],
      ['PUT', '/api/uploads/autosaves/first/parts/1'],
      ['POST', '/api/uploads/autosaves/first/complete'],
    ] as const) {
      const result = await send(
        path,
        { method, headers: bearer(token), body: '{}' },
        { ...env, APP_UPLOADS_DISABLED: setting },
      )
      expect([path, setting, result.status === 413]).toEqual([path, setting, setting !== 'false'])
    }
  }
  const init = { method: 'POST', headers: activity(player), body: '{}' }
  const present = await send('/api/uploads/autosaves/init', init)
  const before = await send('/api/uploads/autosaves/init', init, { ...env, APP_UPLOADS_DISABLED: undefined })
  expect(present.status).not.toBe(413)
  expect([present.status, await present.text()]).toEqual([before.status, await before.text()])
})
