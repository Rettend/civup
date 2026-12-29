import { describe, expect, test } from 'vitest'
import {
  CIVUP_ACTIVITY_GUILD_ID_HEADER,
  CIVUP_ACTIVITY_GUILD_PERMISSIONS_HEADER,
  CIVUP_ACTIVITY_SESSION_HEADER,
  CIVUP_ACTIVITY_USER_ID_HEADER,
  CIVUP_INTERNAL_SECRET_HEADER,
  createActivitySession,
} from '@civup/utils'
import activityWorker from '../src/server'
import { BROWSER_SESSION_COOKIE } from '../src/server/browser-auth'

const ORIGIN = 'https://civup-activity.example.com'
const SECRET = 'browser-proxy-secret'
type ActivityEnv = Parameters<typeof activityWorker.fetch>[1]

describe('browser cookie proxy', () => {
  test('serves the SPA entry document for stable browser routes', async () => {
    const assetPaths: string[] = []
    const env = {
      ...createEnv([], new Response('unused')),
      ASSETS: {
        async fetch(request: Request) {
          const path = new URL(request.url).pathname
          assetPaths.push(path)
          if (path !== '/') return new Response(null, { status: 404 })
          return new Response('<!doctype html><title>Draft</title>', { headers: { 'Content-Type': 'text/html' } })
        },
      } as unknown as Fetcher,
    }
    const response = await activityWorker.fetch(new Request(`${ORIGIN}/web/session/stable-session`), env)

    expect(response.status).toBe(200)
    expect(await response.text()).toContain('<title>Draft</title>')
    expect(assetPaths).toEqual(['/web/session/stable-session', '/'])
  })

  test('accepts cookie auth, strips credentials, and combines identity with direct context', async () => {
    const forwarded: Request[] = []
    const response = await activityWorker.fetch(
      new Request(`${ORIGIN}/api/browser/session/stable-session`, {
        headers: { Cookie: '__gau-session-token=account-session' },
      }),
      createEnv(
        forwarded,
        Response.json({ status: 'ended', sessionId: 'stable-session', matchId: 'match-1', phase: 'cancelled' }),
      ),
    )

    expect(response.status).toBe(200)
    expect((await response.json()) as unknown).toEqual({
      identity: { userId: 'player-1', displayName: 'Player', avatarUrl: null },
      context: { status: 'ended', sessionId: 'stable-session', matchId: 'match-1', phase: 'cancelled' },
    })
    expect(new URL(forwarded[0]!.url).pathname).toBe('/api/account/session')
    const upstream = forwarded[1]!
    expect(new URL(upstream.url).pathname).toBe('/api/activity/session/stable-session')
    expect(upstream.headers.get('Cookie')).toBe('__gau-session-token=account-session')
    expect(upstream.headers.get(CIVUP_ACTIVITY_SESSION_HEADER)).toBeNull()
    expect(upstream.headers.get(CIVUP_INTERNAL_SECRET_HEADER)).toBeNull()
  })

  test('requires exact Origin for cookie-authenticated unsafe requests and websocket upgrades', async () => {
    const cookie = '__gau-session-token=account-session'
    const env = createEnv([], new Response('ok'))

    const crossOriginPost = await activityWorker.fetch(
      new Request(`${ORIGIN}/api/lobby/1v1/config`, {
        method: 'POST',
        headers: { 'Cookie': cookie, 'Origin': 'https://evil.example', 'Content-Type': 'application/json' },
        body: '{}',
      }),
      env,
    )
    expect(crossOriginPost.status).toBe(403)

    const missingOriginSocket = await activityWorker.fetch(
      new Request(`${ORIGIN}/api/parties/session/stable-session`, {
        headers: { Cookie: cookie, Upgrade: 'websocket', Connection: 'Upgrade' },
      }),
      env,
    )
    expect(missingOriginSocket.status).toBe(403)

    const sameOriginSocket = await activityWorker.fetch(
      new Request(`${ORIGIN}/api/parties/session/stable-session`, {
        headers: { Cookie: cookie, Origin: ORIGIN, Upgrade: 'websocket', Connection: 'Upgrade' },
      }),
      env,
    )
    expect(sameOriginSocket.status).toBe(200)
  })

  test('keeps explicit embedded header auth working when browser auth is not configured', async () => {
    const forwarded: Request[] = []
    const token = await createActivitySession(SECRET, { userId: 'embedded', displayName: null, avatarUrl: null })
    const env = { ...createEnv(forwarded, new Response('ok')), ACTIVITY_PUBLIC_ORIGIN: undefined }
    const response = await activityWorker.fetch(
      new Request(`${ORIGIN}/api/activity/launch/channel/embedded`, {
        headers: { [CIVUP_ACTIVITY_SESSION_HEADER]: token },
      }),
      env,
    )
    expect(response.status).toBe(200)
    expect(forwarded).toHaveLength(1)
  })

  test('embedded players can use shared lobbies, recording context and social actions with verified identity', async () => {
    const forwarded: Request[] = []
    const token = await createActivitySession(SECRET, { userId: 'embedded', displayName: null, avatarUrl: null })
    for (const [method, path] of [
      ['GET', '/api/sessions'],
      ['POST', '/api/sessions/match/join'],
      ['GET', '/api/games/match/capture-context'],
      ['POST', '/api/games/match/attempts/attempt/uploads'],
      ['POST', '/api/external-games'],
      ['POST', '/api/external-games/game/uploads'],
      ['GET', '/api/social/inbox'],
      ['POST', '/api/social/sessions/match/chat'],
      ['PUT', '/api/social/preferences'],
      ['DELETE', '/api/social/friends/100000000000000001'],
    ] as const) {
      const response = await activityWorker.fetch(
        new Request(`${ORIGIN}${path}`, {
          method,
          headers: {
            [CIVUP_ACTIVITY_SESSION_HEADER]: token,
            [CIVUP_ACTIVITY_USER_ID_HEADER]: 'spoofed',
            Cookie: 'private=value',
          },
          ...(method === 'POST' || method === 'PUT' ? { body: '{}' } : {}),
        }),
        { ...createEnv(forwarded, Response.json({ accepted: true })), ACTIVITY_PUBLIC_ORIGIN: undefined },
      )
      expect(response.status).toBe(200)
      const upstream = forwarded.at(-1)!
      expect(new URL(upstream.url).pathname).toBe(path)
      expect(upstream.method).toBe(method)
      expect(upstream.headers.get(CIVUP_ACTIVITY_USER_ID_HEADER)).toBe('embedded')
      expect(upstream.headers.has(CIVUP_ACTIVITY_GUILD_ID_HEADER)).toBe(false)
      expect(upstream.headers.has(CIVUP_ACTIVITY_SESSION_HEADER)).toBe(false)
      expect(upstream.headers.has('Cookie')).toBe(false)
    }
    const before = forwarded.length
    for (const path of [
      '/api/game-analysis/jobs/claim',
      '/api/social/internal/command',
      '/api/games/match/report',
      '/api/external-games/game/report',
      '/api/external-games/game/jobs/claim',
    ]) {
      const response = await activityWorker.fetch(
        new Request(`${ORIGIN}${path}`, { method: 'POST', headers: { [CIVUP_ACTIVITY_SESSION_HEADER]: token } }),
        createEnv(forwarded, new Response('unused')),
      )
      expect(response.status).toBe(404)
    }
    expect(forwarded).toHaveLength(before)
  })

  test('streams player-data export pages without buffering them in the Activity Worker', async () => {
    const forwarded: Request[] = []
    const token = await createActivitySession(SECRET, {
      userId: 'data-admin',
      displayName: null,
      avatarUrl: null,
      guildId: '111111111111111111',
      guildPermissions: '32',
    })
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode('{"phase":"players"}'))
        controller.close()
      },
    })
    const upstream = new Response(body, { headers: { 'Content-Type': 'application/json', 'ETag': 'page-etag' } })

    const response = await activityWorker.fetch(
      new Request(`${ORIGIN}/api/activity/admin/player-data-export?cursor=next`, {
        headers: { [CIVUP_ACTIVITY_SESSION_HEADER]: token },
      }),
      createEnv(forwarded, upstream),
    )

    expect(await response.text()).toBe('{"phase":"players"}')
    expect(new URL(forwarded[0]!.url).searchParams.get('cursor')).toBe('next')
    expect(forwarded[0]!.headers.get(CIVUP_ACTIVITY_GUILD_ID_HEADER)).toBe('111111111111111111')
    expect(forwarded[0]!.headers.get(CIVUP_ACTIVITY_GUILD_PERMISSIONS_HEADER)).toBe('32')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(response.headers.get('ETag')).toBe('page-etag')
  })

  test('streams CivBlitz ZIP downloads through a short-lived match-scoped ticket', async () => {
    const forwarded: Request[] = []
    const token = await createActivitySession(SECRET, { userId: 'player-1', displayName: null, avatarUrl: null })
    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0x80, 0x01])
    const upstream = new Response(bytes, {
      headers: {
        'Content-Disposition': 'attachment; filename="civblitz-match.zip"',
        'Content-Length': String(bytes.byteLength),
        'Content-Type': 'application/zip',
        'ETag': 'mod-etag',
      },
    })

    const ticketResponse = await activityWorker.fetch(
      new Request(`${ORIGIN}/api/match/match-1/civblitz/download-ticket`, {
        method: 'POST',
        headers: { [CIVUP_ACTIVITY_SESSION_HEADER]: token },
      }),
      createEnv(forwarded, upstream),
    )
    const ticketPayload = await ticketResponse.json<{ ticket: string }>()
    expect(ticketResponse.status).toBe(200)
    expect(typeof ticketPayload.ticket).toBe('string')

    const response = await activityWorker.fetch(
      new Request(
        `${ORIGIN}/api/match/match-1/civblitz/download?civBlitzDownloadTicket=${encodeURIComponent(ticketPayload.ticket)}`,
      ),
      createEnv(forwarded, upstream),
    )

    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
    expect(response.headers.get('Content-Type')).toBe('application/zip')
    expect(response.headers.get('Content-Disposition')).toBe('attachment; filename="civblitz-match.zip"')
    expect(response.headers.get('Content-Length')).toBe(String(bytes.byteLength))
    expect(response.headers.get('ETag')).toBe('mod-etag')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(new URL(forwarded[0]!.url).pathname).toBe('/api/match/match-1/civblitz/download')
    expect(new URL(forwarded[0]!.url).search).toBe('')
    expect(forwarded[0]!.headers.get(CIVUP_ACTIVITY_USER_ID_HEADER)).toBe('player-1')

    const wrongMatch = await activityWorker.fetch(
      new Request(
        `${ORIGIN}/api/match/match-2/civblitz/download?civBlitzDownloadTicket=${encodeURIComponent(ticketPayload.ticket)}`,
      ),
      createEnv([], upstream),
    )
    expect(wrongMatch.status).toBe(401)

    const reusableSessionUrl = await activityWorker.fetch(
      new Request(`${ORIGIN}/api/match/match-1/civblitz/download?activitySession=${encodeURIComponent(token)}`),
      createEnv([], upstream),
    )
    expect(reusableSessionUrl.status).toBe(401)
  })

  test('the Embedded identity probe accepts only explicit Activity credentials', async () => {
    const token = await createActivitySession(SECRET, { userId: 'player-1', displayName: 'Player', avatarUrl: null })
    const env = createEnv([], new Response('ok'))
    const me = await activityWorker.fetch(
      new Request(`${ORIGIN}/api/activity/identity`, {
        headers: { [CIVUP_ACTIVITY_SESSION_HEADER]: token, Cookie: '__gau-session-token=incidental' },
      }),
      env,
    )
    expect(await me.json<any>()).toEqual({ userId: 'player-1', displayName: 'Player', avatarUrl: null })

    const accountOnly = await activityWorker.fetch(
      new Request(`${ORIGIN}/api/activity/identity`, { headers: { Cookie: '__gau-session-token=account-session' } }),
      env,
    )
    expect(accountOnly.status).toBe(401)
    expect(accountOnly.headers.get('X-CivUp-Activity-Session-Rejected')).toBe('1')

    const browser = await activityWorker.fetch(
      new Request(`${ORIGIN}/api/activity/identity`, { headers: { Cookie: `${BROWSER_SESSION_COOKIE}=${token}` } }),
      env,
    )
    expect(await browser.json<any>()).toEqual({ userId: 'player-1', displayName: 'Player', avatarUrl: null })
  })

  test('older Embedded sockets can probe their session without restoring browser cookie sign-in', async () => {
    const token = await createActivitySession(SECRET, { userId: 'player-1', displayName: 'Player', avatarUrl: null })
    const env = createEnv([], new Response('unused'))
    const probe = (headers: Record<string, string>) =>
      activityWorker.fetch(new Request(`${ORIGIN}/api/auth/me`, { headers }), env)
    const valid = await probe({ [CIVUP_ACTIVITY_SESSION_HEADER]: token })
    expect(await valid.json()).toMatchObject({ userId: 'player-1' })
    const rejected = await probe({ [CIVUP_ACTIVITY_SESSION_HEADER]: 'invalid' })
    expect(rejected.status).toBe(401)
    expect(rejected.headers.get('X-CivUp-Activity-Session-Rejected')).toBe('1')
    expect((await probe({ Cookie: `__Host-civup-session=${token}` })).status).toBe(404)
  })

  test('browser sign-in cookies open lobby links and reach the bot as the signed-in player', async () => {
    const forwarded: Request[] = []
    const token = await createActivitySession(SECRET, {
      userId: '333333333333333333',
      displayName: 'Browser Player',
      avatarUrl: null,
      guildId: '111111111111111111',
      guildPermissions: '0',
    })
    const cookie = `${BROWSER_SESSION_COOKIE}=${token}`
    const env = createEnv(forwarded, Response.json({ status: 'available', channelId: 'channel-1' }))

    const bootstrap = await activityWorker.fetch(
      new Request(`${ORIGIN}/api/browser/channel/channel-1`, { headers: { Cookie: cookie } }),
      env,
    )
    expect(bootstrap.status).toBe(200)
    expect(await bootstrap.json()).toEqual({
      identity: { userId: '333333333333333333', displayName: 'Browser Player', avatarUrl: null },
      context: { status: 'available', channelId: 'channel-1' },
    })
    expect(bootstrap.headers.get('Cache-Control')).toBe('no-store')
    const upstream = forwarded[0]!
    expect(new URL(upstream.url).pathname).toBe('/api/activity/channel/channel-1')
    expect(upstream.headers.get('Cookie')).toBeNull()
    expect(upstream.headers.get(CIVUP_INTERNAL_SECRET_HEADER)).toBe(SECRET)
    expect(upstream.headers.get(CIVUP_ACTIVITY_USER_ID_HEADER)).toBe('333333333333333333')
    expect(upstream.headers.get(CIVUP_ACTIVITY_GUILD_ID_HEADER)).toBe('111111111111111111')

    for (const [method, path] of [
      ['GET', '/api/activity/session/session-1'],
      ['GET', '/api/lobby-ranks/1v1/lobby-1'],
      ['GET', '/api/match/state/match-1'],
      ['GET', '/api/sessions'],
      ['POST', '/api/sessions'],
      ['POST', '/api/sessions/session-1/join'],
      ['POST', '/api/activity/target'],
      ['POST', '/api/lobby/lobby-1/place'],
      ['POST', '/api/lobby/lobby-1/config'],
      ['POST', '/api/lobby/lobby-1/start'],
      ['POST', '/api/match/match-1/report'],
      ['POST', '/api/match/match-1/civblitz/download-ticket'],
    ] as const) {
      const response = await activityWorker.fetch(
        new Request(`${ORIGIN}${path}`, {
          method,
          headers: { Cookie: cookie, Origin: ORIGIN, [CIVUP_ACTIVITY_USER_ID_HEADER]: 'spoofed' },
          ...(method === 'POST' ? { body: '{}' } : {}),
        }),
        env,
      )
      expect(response.status, `${method} ${path}`).toBe(200)
    }
    const proxied = forwarded.slice(1)
    expect(proxied.map(request => new URL(request.url).pathname)).toEqual([
      '/api/activity/session/session-1',
      '/api/lobby-ranks/1v1/lobby-1',
      '/api/match/state/match-1',
      '/api/sessions',
      '/api/sessions',
      '/api/sessions/session-1/join',
      '/api/activity/target',
      '/api/lobby/lobby-1/place',
      '/api/lobby/lobby-1/config',
      '/api/lobby/lobby-1/start',
      '/api/match/match-1/report',
    ])
    for (const request of proxied) {
      expect(request.headers.get(CIVUP_ACTIVITY_USER_ID_HEADER)).toBe('333333333333333333')
      expect(request.headers.get('Cookie')).toBeNull()
    }

    const socket = await activityWorker.fetch(
      new Request(`${ORIGIN}/api/parties/session/session-1?accessToken=scoped`, {
        headers: { Cookie: cookie, Origin: ORIGIN, Upgrade: 'websocket', Connection: 'Upgrade' },
      }),
      env,
    )
    expect(socket.status).toBe(200)
    expect(new URL(forwarded.at(-1)!.url).pathname).toBe('/parties/session/session-1')
    expect(new URL(forwarded.at(-1)!.url).searchParams.get('accessToken')).toBe('scoped')
  })

  test('browser sign-in cookies need this exact site for changes and sockets', async () => {
    const forwarded: Request[] = []
    const token = await createActivitySession(SECRET, { userId: 'player-1', displayName: null, avatarUrl: null })
    const cookie = `${BROWSER_SESSION_COOKIE}=${token}`
    const env = createEnv(forwarded, new Response('ok'))
    const send = (path: string, init: RequestInit) => activityWorker.fetch(new Request(`${ORIGIN}${path}`, init), env)

    for (const origin of ['https://evil.example', undefined]) {
      const headers: Record<string, string> = { 'Cookie': cookie, 'Content-Type': 'application/json' }
      if (origin) headers.Origin = origin
      expect((await send('/api/lobby/lobby-1/config', { method: 'POST', headers, body: '{}' })).status).toBe(403)
      expect((await send('/api/match/match-1/civblitz/download-ticket', { method: 'POST', headers })).status).toBe(403)
      expect(
        (
          await send('/api/parties/session/session-1', {
            headers: { ...headers, Upgrade: 'websocket', Connection: 'Upgrade' },
          })
        ).status,
      ).toBe(403)
    }
    expect(forwarded).toHaveLength(0)
    expect((await send('/api/match/state/match-1', { headers: { Cookie: cookie } })).status).toBe(200)
    expect(forwarded).toHaveLength(1)
  })

  test('browser lobby links ask to sign in without a session and ignore the cookie when browser sign-in is not set up', async () => {
    const forwarded: Request[] = []
    const token = await createActivitySession(SECRET, { userId: 'player-1', displayName: null, avatarUrl: null })
    const signedOut = await activityWorker.fetch(
      new Request(`${ORIGIN}/api/browser/session/session-1`),
      createEnv(forwarded, new Response('unused')),
    )
    expect(signedOut.status).toBe(401)
    const notSetUp = await activityWorker.fetch(
      new Request(`${ORIGIN}/api/browser/session/session-1`, {
        headers: { Cookie: `${BROWSER_SESSION_COOKIE}=${token}` },
      }),
      { ...createEnv(forwarded, new Response('unused')), ALLOWED_DISCORD_GUILD_ID: undefined },
    )
    expect(notSetUp.status).toBe(401)
    expect(forwarded).toHaveLength(0)
  })

  test('passes the bot answer through when a browser lobby link cannot open', async () => {
    const token = await createActivitySession(SECRET, { userId: 'player-1', displayName: null, avatarUrl: null })
    const response = await activityWorker.fetch(
      new Request(`${ORIGIN}/api/browser/session/session-1`, {
        headers: { Cookie: `${BROWSER_SESSION_COOKIE}=${token}` },
      }),
      createEnv(
        [],
        Response.json({ error: 'Playing in a web browser is turned off on this server.' }, { status: 503 }),
      ),
    )
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'Playing in a web browser is turned off on this server.' })
  })

  test('a website account takes precedence over the browser sign-in cookie', async () => {
    const forwarded: Request[] = []
    const token = await createActivitySession(SECRET, { userId: 'cookie-player', displayName: null, avatarUrl: null })
    const response = await activityWorker.fetch(
      new Request(`${ORIGIN}/api/browser/session/session-1`, {
        headers: { Cookie: `${BROWSER_SESSION_COOKIE}=${token}; __gau-session-token=account-session` },
      }),
      createEnv(forwarded, Response.json({ status: 'available' })),
    )
    expect(await response.json()).toMatchObject({ identity: { userId: 'player-1' } })
    expect(new URL(forwarded[0]!.url).pathname).toBe('/api/account/session')
    expect(forwarded.every(request => request.headers.get('Cookie') === '__gau-session-token=account-session')).toBe(
      true,
    )
  })

  test('signing out of the browser clears its cookie only for this exact site', async () => {
    const env = createEnv([], new Response('ok'))
    const rejected = await activityWorker.fetch(
      new Request(`${ORIGIN}/api/auth/logout`, { method: 'POST', headers: { Origin: 'https://evil.example' } }),
      env,
    )
    expect(rejected.status).toBe(403)
    const logout = await activityWorker.fetch(
      new Request(`${ORIGIN}/api/auth/logout`, { method: 'POST', headers: { Origin: ORIGIN } }),
      env,
    )
    expect(logout.status).toBe(204)
    expect(logout.headers.get('Set-Cookie')).toContain(`${BROWSER_SESSION_COOKIE}=;`)
    expect(logout.headers.get('Set-Cookie')).toContain('Max-Age=0')
  })

  test('rejects expired Embedded sessions', async () => {
    const token = await createActivitySession(
      SECRET,
      { userId: 'player-1', displayName: null, avatarUrl: null },
      {
        nowMs: Date.now() - 10_000,
        ttlSeconds: 1,
      },
    )
    const response = await activityWorker.fetch(
      new Request(`${ORIGIN}/api/activity/identity`, {
        headers: { [CIVUP_ACTIVITY_SESSION_HEADER]: token },
      }),
      createEnv([], new Response('ok')),
    )
    expect(response.status).toBe(401)
  })
})

function createEnv(forwarded: Request[], upstream: Response): ActivityEnv {
  return {
    ACTIVITY_PUBLIC_ORIGIN: ORIGIN,
    ALLOWED_DISCORD_GUILD_ID: '111111111111111111',
    CIVUP_SECRET: SECRET,
    DISCORD_CLIENT_ID: '222222222222222222',
    DISCORD_CLIENT_SECRET: 'client-secret',
    BOT: {
      async fetch(request: Request) {
        forwarded.push(request)
        if (new URL(request.url).pathname === '/api/account/session') {
          return Response.json({
            user: { accountId: 'account-uuid', playerId: 'player-1', displayName: 'Player', avatarUrl: null },
          })
        }
        return upstream.clone()
      },
    } as unknown as Fetcher,
  }
}
