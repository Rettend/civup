import { expect, test } from 'vitest'
import { createActivitySession } from '@civup/utils'
import worker from '../src/server'
import { isClientApiRequest } from '../src/server/account-proxy'

const origin = 'https://app.example'
const cookie = '__Host-gau-session=verified-at-bot'
function setup() {
  const requests: Request[] = []
  return {
    requests,
    env: {
      ACTIVITY_PUBLIC_ORIGIN: origin,
      DISCORD_CLIENT_ID: 'existing-app',
      DISCORD_CLIENT_SECRET: 'unused',
      CIVUP_SECRET: 'must-not-leave-worker',
      BOT: {
        async fetch(request: Request) {
          requests.push(request)
          const path = new URL(request.url).pathname
          if (path === '/api/account/session') {
            return Response.json({
              user: {
                accountId: 'account-uuid',
                playerId: '100000000000000001',
                displayName: 'Player',
                avatarUrl: null,
              },
            })
          }
          if (path === '/api/account/discord')
            return new Response(null, {
              status: 302,
              headers: {
                'Location': 'https://discord.com/oauth2/authorize',
                'Set-Cookie': '__Host-gau-oauth-transaction-example=opaque; Secure; HttpOnly',
                'X-CivUp-Internal-Secret': 'never-expose',
              },
            })
          return Response.json({ status: 'available' })
        },
      } as unknown as Fetcher,
    },
  }
}

test('the lobby preview only allows authenticated reads', async () => {
  const { env, requests } = setup()
  const path = '/api/games/match-a/lobby-context'
  expect(isClientApiRequest('POST', path)).toBe(false)
  const response = await worker.fetch(
    new Request(origin + path, { headers: { Authorization: 'Bearer synthetic' } }),
    env,
  )
  expect(response.status).toBe(200)
  expect(requests.map(request => new URL(request.url).pathname)).toContain(path)
})

test('the desktop app can reach every game route it calls', async () => {
  const { env, requests } = setup()
  for (const [method, path] of [
    ['GET', '/api/games/current-capture-context'],
    ['GET', '/api/games/save-requests'],
    ['GET', '/api/games/session-a/capture-context'],
    ['GET', '/api/games/session-a/lobby-context'],
    ['GET', '/api/games/session-a/analysis-review'],
    ['POST', '/api/games/session-a/automatic-attempt'],
    ['POST', '/api/games/session-a/civ-lobby'],
    ['POST', '/api/games/session-a/attempts'],
    ['POST', '/api/games/session-a/attempts/attempt-a/analysis'],
    ['POST', '/api/games/session-a/attempts/attempt-a/uploads'],
    ['POST', '/api/games/session-a/attempts/attempt-a/report'],
    ['POST', '/api/games/session-a/save-requests/120'],
    ['POST', '/api/games/save-requests/request-a'],
  ] as const) {
    const response = await worker.fetch(
      new Request(origin + path, {
        method,
        headers: { Authorization: 'Bearer synthetic' },
        ...(method === 'POST' ? { body: '{}' } : {}),
      }),
      env,
    )
    expect(response.status, path).toBe(200)
    expect(new URL(requests.at(-1)!.url).pathname).toBe(path)
  }
  expect(isClientApiRequest('GET', '/api/games/session-a/civ-lobby')).toBe(false)
  expect(isClientApiRequest('POST', '/api/games/session-a/automatic-result')).toBe(false)
})
test('account test-player routes forward only supported modes and retain normal authentication and origin checks', async () => {
  const { env, requests } = setup()
  for (const mode of ['ffa', '1v1', '2v2', '3v3', '4v4', '5v5', '6v6']) {
    for (const method of ['GET', 'POST']) {
      const path = `/api/lobby/${mode}/fill-test`
      expect(isClientApiRequest(method, path)).toBe(true)
      const response = await worker.fetch(
        new Request(`${origin}${path}`, {
          method,
          headers: { Cookie: cookie, Origin: origin },
          ...(method === 'POST' ? { body: '{"userId":"synthetic-host"}' } : {}),
        }),
        env,
      )
      expect(response.status).toBe(200)
      expect(new URL(requests.at(-1)!.url).pathname).toBe(path)
      expect(requests.at(-1)!.headers.get('Cookie')).toBe(cookie)
    }
  }
  const forwarded = requests.length
  for (const path of [
    '/api/lobby/invalid/fill-test',
    '/api/lobby/FFA/fill-test',
    '/api/lobby/7v7/fill-test',
    '/api/lobby/1v2/fill-test',
    '/api/lobby//fill-test',
    '/api/lobby/%66fa/fill-test',
    '/api/lobby/ffa/fill-test/',
    '/api/lobby/ffa/fill-test/extra',
  ]) {
    for (const method of ['GET', 'POST']) {
      expect(isClientApiRequest(method, path)).toBe(false)
      expect(
        (
          await worker.fetch(
            new Request(`${origin}${path}`, { method, headers: { Cookie: cookie, Origin: origin } }),
            env,
          )
        ).status,
      ).toBe(404)
    }
  }
  for (const method of ['PUT', 'DELETE', 'PATCH', 'HEAD'])
    expect(isClientApiRequest(method, '/api/lobby/ffa/fill-test')).toBe(false)
  for (const headers of [
    new Headers({ Cookie: cookie }),
    new Headers({ Cookie: cookie, Origin: 'https://other.example' }),
  ]) {
    expect(
      (
        await worker.fetch(
          new Request(`${origin}/api/lobby/ffa/fill-test`, { method: 'POST', headers, body: '{}' }),
          env,
        )
      ).status,
    ).toBe(403)
  }
  expect((await worker.fetch(new Request(`${origin}/api/lobby/ffa/fill-test`), env)).status).toBe(401)
  expect(requests).toHaveLength(forwarded)
})

test.each([403, 404])(
  'account test-player routes preserve BOT authorization or feature-disabled status %s',
  async status => {
    const { env } = setup()
    env.BOT.fetch = (async () => Response.json({ error: 'Not available.' }, { status })) as typeof env.BOT.fetch
    const response = await worker.fetch(
      new Request(`${origin}/api/lobby/ffa/fill-test`, {
        method: 'POST',
        headers: { Authorization: 'Bearer synthetic-account' },
        body: '{}',
      }),
      env,
    )
    expect(response.status).toBe(status)
    expect(await response.json()).toEqual({ error: 'Not available.' })
  },
)

test('account login preserves provider query and cookies while stripping all supplied trusted headers in both directions', async () => {
  const { env, requests } = setup()
  const response = await worker.fetch(
    new Request(`${origin}/api/account/discord?prompt=none&redirectTo=%2Fweb%2Fhome`, {
      headers: {
        'Cookie': `${cookie}; private-other-cookie=drop`,
        'Origin': origin,
        'Authorization': 'Bearer native-token',
        'X-CivUp-Internal-Secret': 'spoof',
        'X-CivUp-Activity-User-Id': 'other-player',
        'X-CivUp-Activity-Guild-Permissions': '8',
      },
    }),
    env,
  )
  expect(response.status).toBe(302)
  expect(requests[0]!.url).toContain('prompt=none&redirectTo=%2Fweb%2Fhome')
  expect(requests[0]!.headers.get('Cookie')).toBe(cookie)
  expect(requests[0]!.headers.get('Authorization')).toBe('Bearer native-token')
  expect([...requests[0]!.headers.keys()].some(name => name.startsWith('x-civup-'))).toBe(false)
  expect(response.headers.get('Set-Cookie')).toContain('__Host-gau-oauth-transaction-example=opaque')
  expect(response.headers.get('X-CivUp-Internal-Secret')).toBeNull()
})

test('browser account bootstrap and canonical API/socket work without a configured guild or legacy browser admission', async () => {
  const { env, requests } = setup()
  const bootstrap = await worker.fetch(
    new Request(`${origin}/api/browser/session/match`, { headers: { Cookie: cookie } }),
    env,
  )
  expect(await bootstrap.json()).toEqual({
    identity: { userId: '100000000000000001', displayName: 'Player', avatarUrl: null },
    context: { status: 'available' },
  })
  for (const [method, path] of [
    ['GET', '/api/sessions?limit=20'],
    ['POST', '/api/sessions'],
    ['GET', '/api/sessions/match'],
    ['POST', '/api/sessions/match/join'],
    ['GET', '/api/games/match/capture-context'],
    ['POST', '/api/games/match/attempts/attempt/uploads'],
    ['POST', '/api/games/match/attempts/attempt/report'],
    ['GET', '/api/game-artifacts/artifact'],
    ['POST', '/api/game-artifacts/artifact/analyze'],
    ['POST', '/api/external-games'],
    ['POST', '/api/external-games/game/uploads'],
    ['GET', '/api/social/inbox?filter=unread'],
    ['POST', '/api/social/invites/invite/respond'],
    ['PUT', '/api/social/preferences'],
    ['DELETE', '/api/social/friends/100000000000000001'],
    ['GET', '/api/match/match/changes'],
    ['POST', '/api/match/match/changes'],
    ['GET', '/api/moderation/matches/audit'],
    ['GET', '/api/moderation/activity-features'],
    ['POST', '/api/moderation/activity-features'],
    ['POST', '/api/moderation/accounts/account/role'],
    ['POST', '/api/moderation/players/100000000000000001/trophies'],
    ['DELETE', '/api/moderation/players/100000000000000001/trophies/trophy'],
    ['POST', '/api/lobby/1v1/config'],
    ['GET', '/api/parties/session/match?accessToken=scoped'],
  ] as const) {
    const socket = path.includes('/parties/')
    const response = await worker.fetch(
      new Request(`${origin}${path}`, {
        method,
        headers: { Cookie: cookie, Origin: origin, ...(socket ? { Upgrade: 'websocket' } : {}) },
        ...(method === 'POST' || method === 'PUT' ? { body: '{}' } : {}),
      }),
      env,
    )
    expect(response.status).toBe(200)
  }
  expect(new URL(requests.at(-1)!.url).pathname).toBe('/parties/session/match')
  expect(
    requests.every(
      request => request.headers.get('Cookie') === cookie && !request.headers.has('X-CivUp-Internal-Secret'),
    ),
  ).toBe(true)
})

test('cookie origin forging and internal command proxy paths never reach BOT', async () => {
  const { env, requests } = setup()
  for (const path of [
    '/api/sessions',
    '/api/sessions/match/join',
    '/api/lobby/1v1/config',
    '/api/account/unlink/steam',
  ]) {
    for (const Origin of [undefined, 'https://evil.example']) {
      const response = await worker.fetch(
        new Request(`${origin}${path}`, {
          method: 'POST',
          headers: {
            'Cookie': cookie,
            ...(Origin ? { Origin } : {}),
            'Referer': `${origin}/`,
            'Sec-Fetch-Site': 'same-origin',
          },
          body: '{}',
        }),
        env,
      )
      expect(response.status).toBe(403)
    }
  }
  for (const path of [
    '/api/account/delete-user',
    '/api/parties/session/match/commands/start-draft',
    '/api/activity/internal/command',
    '/api/sessions/match/commands/create',
    '/api/games/match/commands/report',
    '/api/game-analysis/jobs/claim',
    '/api/social/internal/command',
    '/api/moderation/accounts/account/password-reset',
    '/api/moderation/players/100000000000000001/trophies/trophy/extra',
  ]) {
    expect(
      (await worker.fetch(new Request(`${origin}${path}`, { headers: { Cookie: cookie, Origin: origin } }), env))
        .status,
    ).toBe(404)
  }
  expect(requests).toHaveLength(0)
  expect((await worker.fetch(new Request(`${origin}/api/browser/session/match`), env)).status).toBe(401)
  expect(requests).toHaveLength(0)
})

test('anonymous statistics discard even expired account cookies and internal spoof headers', async () => {
  const { env, requests } = setup()
  expect(
    (
      await worker.fetch(
        new Request(`${origin}/api/public/statistics/matches`, {
          headers: {
            'Cookie': '__gau-session-token=expired',
            'Authorization': 'Bearer expired',
            'X-CivUp-Internal-Secret': 'spoof',
          },
        }),
        env,
      )
    ).status,
  ).toBe(200)
  expect(requests).toHaveLength(1)
  expect([...requests[0]!.headers.keys()]).toEqual(['accept'])
})

test('embedded credentials cannot grant trusted HTTP command access through a party path', async () => {
  const { env, requests } = setup()
  const token = await createActivitySession(env.CIVUP_SECRET, {
    userId: '100000000000000001',
    displayName: null,
    avatarUrl: null,
  })
  const response = await worker.fetch(
    new Request(`${origin}/api/parties/session/match`, {
      method: 'POST',
      headers: { 'X-CivUp-Activity-Session': token },
      body: '{}',
    }),
    env,
  )
  expect(response.status).toBe(403)
  expect(requests).toHaveLength(0)
})

test('external contributions expose only the two manual POST routes', async () => {
  const { env, requests } = setup()
  for (const [method, path] of [
    ['GET', '/api/external-games'],
    ['GET', '/api/external-games/game'],
    ['PUT', '/api/external-games'],
    ['DELETE', '/api/external-games/game'],
    ['GET', '/api/external-games/game/uploads'],
    ['GET', '/api/games/match/attempts/attempt/report'],
    ['PUT', '/api/games/match/attempts/attempt/report'],
    ['POST', '/api/games/match/attempts/attempt/report/extra'],
    ['POST', '/api/commands/automatic-result'],
    ['PUT', '/api/external-games/game/uploads'],
    ['POST', '/api/external-games/game'],
    ['POST', '/api/external-games/game/complete'],
    ['POST', '/api/external-games/game/uploads/artifact'],
    ['POST', '/api/external-games/game/commands/report'],
    ['POST', '/api/external-games/game/jobs/claim'],
    ['POST', '/api/game-analysis/jobs/claim'],
  ] as const) {
    const response = await worker.fetch(
      new Request(`${origin}${path}`, {
        method,
        headers: { Cookie: cookie, Origin: origin },
        ...(!['GET', 'HEAD'].includes(method) ? { body: '{}' } : {}),
      }),
      env,
    )
    expect(response.status).toBe(404)
  }
  expect(requests).toHaveLength(0)
})

test('legacy cookies do not authenticate while browser sign-in is not set up and never override or accompany Gau credentials', async () => {
  const { env, requests } = setup()
  const token = await createActivitySession(env.CIVUP_SECRET, {
    userId: 'former-player',
    displayName: null,
    avatarUrl: null,
  })
  const legacy = `__Host-civup-session=${token}; __Host-civup-oauth=obsolete`
  for (const path of ['/api/browser/session/match', '/api/browser/channel/channel', '/api/match/state/match']) {
    const response = await worker.fetch(new Request(`${origin}${path}`, { headers: { Cookie: legacy } }), env)
    expect(response.status).toBe(401)
  }
  expect(requests).toHaveLength(0)
  for (const path of ['/api/browser/session/match', '/api/browser/channel/channel']) {
    const response = await worker.fetch(
      new Request(`${origin}${path}`, { headers: { Cookie: `${legacy}; ${cookie}` } }),
      env,
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ identity: { userId: '100000000000000001' } })
  }
  expect(requests.every(request => request.headers.get('Cookie') === cookie)).toBe(true)
})

test('browser sign-in cookies fall through to the Activity worker instead of the account sign-in prompt', async () => {
  const { proxyAccountTransport } = await import('../src/server/account-proxy')
  const env = {
    ACTIVITY_PUBLIC_ORIGIN: origin,
    BOT: { fetch: async () => new Response('unused') } as unknown as Fetcher,
  }
  for (const path of ['/api/browser/session/match', '/api/browser/channel/channel']) {
    const withCookie = await proxyAccountTransport(
      new Request(`${origin}${path}`, { headers: { Cookie: '__Host-civup-session=signed' } }),
      env,
    )
    expect(withCookie).toBeNull()
    const signedOut = await proxyAccountTransport(new Request(`${origin}${path}`), env)
    expect(signedOut?.status).toBe(401)
    const account = await proxyAccountTransport(
      new Request(`${origin}${path}`, { headers: { Cookie: `__Host-civup-session=signed; ${cookie}` } }),
      env,
    )
    expect(account).not.toBeNull()
  }
})

test.each(['header', 'query'])(
  'explicit Embedded %s credentials take precedence over incidental account cookies',
  async kind => {
    const { env, requests } = setup()
    const token = await createActivitySession(env.CIVUP_SECRET, {
      userId: 'embedded-player',
      displayName: 'Embedded',
      avatarUrl: null,
    })
    for (const value of [token, 'invalid']) {
      const query = kind === 'query' ? `?activitySession=${encodeURIComponent(value)}` : ''
      const response = await worker.fetch(
        new Request(`${origin}/api/match/state/match${query}`, {
          headers: {
            Cookie: `${cookie}; __Host-civup-session=obsolete`,
            ...(kind === 'header' ? { 'X-CivUp-Activity-Session': value } : {}),
          },
        }),
        env,
      )
      expect(response.status).toBe(value === token ? 200 : 401)
    }
    expect(requests).toHaveLength(1)
    expect(requests[0]!.headers.get('X-CivUp-Activity-User-Id')).toBe('embedded-player')
    expect(requests[0]!.headers.has('Cookie')).toBe(false)
    expect(new URL(requests[0]!.url).search).toBe('')
  },
)

test('Gau callbacks use the canonical account route and preserve transaction cookies', async () => {
  const { env, requests } = setup()
  const response = await worker.fetch(
    new Request(`${origin}/api/account/callback/discord?code=code&state=state`, {
      headers: {
        Accept: 'text/html',
        Cookie: '__Host-gau-oauth-transaction-example=opaque; __Host-civup-oauth=obsolete',
      },
    }),
    env,
  )
  expect(response.status).toBe(200)
  expect(requests[0]!.url).toBe('https://bot.internal/api/account/callback/discord?code=code&state=state')
  expect(requests[0]!.headers.get('Cookie')).toBe('__Host-gau-oauth-transaction-example=opaque')
})

test('account downloads stream their body and attachment headers without trusted identity headers', async () => {
  const { env, requests } = setup()
  const bytes = new Uint8Array([80, 75, 3, 4, 255])
  env.BOT.fetch = (async (request: Request) => {
    requests.push(request)
    return new Response(bytes, {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="match.zip"',
        'ETag': 'archive',
      },
    })
  }) as typeof env.BOT.fetch
  const response = await worker.fetch(
    new Request(`${origin}/api/match/match/civblitz/download`, { headers: { Cookie: cookie } }),
    env,
  )
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
  expect(response.headers.get('Content-Disposition')).toBe('attachment; filename="match.zip"')
  expect(response.headers.get('ETag')).toBe('archive')
  expect(requests[0]!.headers.get('Cookie')).toBe(cookie)
  expect(requests[0]!.headers.has('X-CivUp-Activity-User-Id')).toBe(false)
})
