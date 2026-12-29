import { afterEach, describe, expect, test, vi } from 'vitest'
import { CIVUP_ACTIVITY_USER_ID_HEADER, CIVUP_INTERNAL_SECRET_HEADER, createActivitySession } from '@civup/utils'
import activityWorker from '../src/server'

const SECRET = 'server-party-proxy-secret'
type ActivityEnv = Parameters<typeof activityWorker.fetch>[1]
const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
  vi.restoreAllMocks()
})

describe('activity party proxy', () => {
  test('marks rejected sign-in before forwarding a result to the bot', async () => {
    const forwardedRequests: Request[] = []
    const response = await activityWorker.fetch(
      new Request('https://activity.example.com/api/match/match-1/report', {
        method: 'POST',
        headers: { 'x-civup-activity-session': 'stale-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ placements: ['player-1'] }),
      }),
      createEnv(forwardedRequests),
    )

    expect(response.status).toBe(401)
    expect(response.headers.get('X-CivUp-Activity-Session-Rejected')).toBe('1')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(forwardedRequests).toHaveLength(0)
  })

  test('proxies launch lookups through the bot service binding', async () => {
    const forwardedRequests: Request[] = []
    const token = await createActivitySession(SECRET, {
      userId: 'player-1',
      displayName: 'Player One',
      avatarUrl: null,
    })

    const response = await activityWorker.fetch(
      new Request('https://activity.example.com/api/activity/launch/333333333333333333/player-1', {
        headers: {
          'x-civup-activity-session': token,
        },
      }),
      createEnv(forwardedRequests),
    )

    expect(response.status).toBe(200)
    expect(await response.text()).toBe('ok')
    expect(forwardedRequests).toHaveLength(1)
    const forwarded = requireForwardedRequest(forwardedRequests)
    expect(new URL(forwarded.url).pathname).toBe('/api/activity/launch/333333333333333333/player-1')
    expect(forwarded.headers.get(CIVUP_INTERNAL_SECRET_HEADER)).toBe(SECRET)
    expect(forwarded.headers.get(CIVUP_ACTIVITY_USER_ID_HEADER)).toBe('player-1')
  })

  test.each([
    [200, '{"ok":true}'],
    [204, null],
    [404, '{"error":"Lobby not found."}'],
    [500, '{"error":"Could not load this lobby."}'],
  ])('passes a %i answer from the bot through', async (status, body) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const token = await createActivitySession(SECRET, {
      userId: 'player-1',
      displayName: 'Player One',
      avatarUrl: null,
    })

    const response = await activityWorker.fetch(
      new Request('https://activity.example.com/api/lobby/333333333333333333', {
        headers: { 'x-civup-activity-session': token },
      }),
      createEnv([], () => new Response(body, { status })),
    )

    expect(response.status).toBe(status)
    expect(await response.text()).toBe(body ?? '')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
  })

  test('rewrites stale main selected-session websocket paths to SessionDO', async () => {
    const forwardedRequests: Request[] = []
    const token = await createActivitySession(SECRET, {
      userId: 'player-1',
      displayName: 'Player One',
      avatarUrl: null,
    })

    const response = await activityWorker.fetch(
      new Request(
        `https://activity.example.com/api/parties/main/session-fixture?_pk=socket-1&accessToken=draft-room.v1.test&activitySession=${encodeURIComponent(token)}`,
        {
          headers: {
            'connection': 'Upgrade',
            'sec-websocket-key': 'test-key',
            'sec-websocket-version': '13',
            'upgrade': 'websocket',
          },
        },
      ),
      createEnv(forwardedRequests),
    )

    expect(response.status).toBe(200)
    expect(forwardedRequests).toHaveLength(1)
    const forwarded = requireForwardedRequest(forwardedRequests)
    const forwardedUrl = new URL(forwarded.url)
    expect(forwardedUrl.pathname).toBe('/parties/session/session-fixture')
    expect(forwardedUrl.searchParams.get('accessToken')).toBe('draft-room.v1.test')
    expect(forwardedUrl.searchParams.has('activitySession')).toBe(false)
    expect(forwarded.headers.get(CIVUP_INTERNAL_SECRET_HEADER)).toBe(SECRET)
    expect(forwarded.headers.get(CIVUP_ACTIVITY_USER_ID_HEADER)).toBe('player-1')
  })

  test('rewrites stale main open-lobby rooms without access token to SessionDO', async () => {
    const forwardedRequests: Request[] = []
    const token = await createActivitySession(SECRET, { userId: 'player-1', displayName: null, avatarUrl: null })

    const response = await activityWorker.fetch(
      new Request(
        `https://activity.example.com/api/parties/main/lobby-short-id?_pk=socket-2&activitySession=${encodeURIComponent(token)}`,
      ),
      createEnv(forwardedRequests),
    )

    expect(response.status).toBe(200)
    expect(forwardedRequests).toHaveLength(1)
    expect(new URL(requireForwardedRequest(forwardedRequests).url).pathname).toBe('/parties/session/lobby-short-id')
  })

  test('rewrites stale main Discord channel rooms to the activity feed', async () => {
    const forwardedRequests: Request[] = []
    const token = await createActivitySession(SECRET, { userId: 'player-1', displayName: null, avatarUrl: null })

    const response = await activityWorker.fetch(
      new Request(
        `https://activity.example.com/api/parties/main/333333333333333333?_pk=socket-3&activitySession=${encodeURIComponent(token)}`,
      ),
      createEnv(forwardedRequests),
    )

    expect(response.status).toBe(200)
    expect(forwardedRequests).toHaveLength(1)
    expect(new URL(requireForwardedRequest(forwardedRequests).url).pathname).toBe(
      '/parties/activity/333333333333333333',
    )
  })

  test('uses the fixed local bot origin for recognized development hosts', async () => {
    const forwardedRequests: Request[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      forwardedRequests.push(new Request(input, init))
      return new Response('local')
    }) as typeof fetch
    const token = await createActivitySession(SECRET, { userId: 'player-1', displayName: null, avatarUrl: null })

    const response = await activityWorker.fetch(
      new Request('http://activity-dev.localhost/api/activity/launch/channel/player-1', {
        headers: { 'x-civup-activity-session': token },
      }),
      { ...createEnv([]), BOT: undefined },
    )

    expect(response.status).toBe(200)
    expect(forwardedRequests).toHaveLength(1)
    expect(forwardedRequests[0]!.url).toBe('http://127.0.0.1:8787/api/activity/launch/channel/player-1')
  })

  test('returns 503 instead of using public fetch when the production binding is absent', async () => {
    const token = await createActivitySession(SECRET, { userId: 'player-1', displayName: null, avatarUrl: null })
    const response = await activityWorker.fetch(
      new Request('https://activity.example.com/api/activity/launch/channel/player-1', {
        headers: { 'x-civup-activity-session': token },
      }),
      { ...createEnv([]), BOT: undefined },
    )

    expect(response.status).toBe(503)
    expect((await response.json()) as unknown).toEqual({ error: 'Bot service is not configured' })
  })

  test('streams upload bodies and init metadata through the service binding', async () => {
    const forwardedRequests: Request[] = []
    const token = await createActivitySession(SECRET, { userId: 'player-1', displayName: null, avatarUrl: null })
    const metadata = { fileName: 'autosaves.zip', fileSizeBytes: 123, channelId: 'channel-1', matchId: 'match-1' }
    const response = await activityWorker.fetch(
      new Request('https://activity.example.com/api/uploads/autosaves/init', {
        method: 'POST',
        headers: { 'x-civup-activity-session': token, 'Content-Type': 'application/json' },
        body: JSON.stringify(metadata),
      }),
      createEnv(forwardedRequests),
    )

    expect(response.status).toBe(200)
    const forwarded = requireForwardedRequest(forwardedRequests)
    expect(forwarded.method).toBe('POST')
    expect(forwarded.headers.get('Content-Type')).toBe('application/json')
    expect((await forwarded.json()) as unknown).toEqual(metadata)
  })

  test('preserves a safe upload part content length through the service binding', async () => {
    const forwardedRequests: Request[] = []
    const token = await createActivitySession(SECRET, { userId: 'player-1', displayName: null, avatarUrl: null })
    const response = await activityWorker.fetch(
      new Request('https://activity.example.com/api/uploads/autosaves/upload-1/parts/1', {
        method: 'PUT',
        headers: {
          'x-civup-activity-session': token,
          'Content-Length': '4',
          'Content-Type': 'application/octet-stream',
        },
        body: new Uint8Array([1, 2, 3, 4]),
      }),
      createEnv(forwardedRequests),
    )

    expect(response.status).toBe(200)
    const forwarded = requireForwardedRequest(forwardedRequests)
    expect(forwarded.headers.get('Content-Length')).toBe('4')
    expect(new Uint8Array(await forwarded.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]))
  })
})

function createEnv(forwardedRequests: Request[], answer = () => new Response('ok')): ActivityEnv {
  return {
    BOT: {
      async fetch(request: Request) {
        forwardedRequests.push(request)
        return answer()
      },
    } as unknown as Fetcher,
    CIVUP_SECRET: SECRET,
    DISCORD_CLIENT_ID: 'test-client',
    DISCORD_CLIENT_SECRET: 'test-client-secret',
  }
}

function requireForwardedRequest(requests: Request[]): Request {
  const request = requests[0]
  if (!request) throw new Error('Expected a forwarded request')
  return request
}
