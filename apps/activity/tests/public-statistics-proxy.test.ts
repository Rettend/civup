import { expect, test } from 'vitest'
import activityWorker from '../src/server'

type Env = Parameters<typeof activityWorker.fetch>[1]

test('public statistics proxy allows only historical read routes without forwarding identity or credentials', async () => {
  const forwarded: Request[] = []
  const env = {
    CIVUP_SECRET: 'internal-secret',
    BOT: {
      async fetch(request: Request) {
        forwarded.push(request)
        return new Response('{"items":[]}', {
          headers: {
            'Cache-Control': 'public, max-age=30',
            'Set-Cookie': 'not-public=1',
            'X-Internal-Detail': 'private',
          },
        })
      },
    },
  } as unknown as Env
  const response = await activityWorker.fetch(
    new Request('https://activity.example/api/public/statistics/matches?limit=2&playType=normal', {
      headers: {
        'Cookie': 'session=private',
        'Authorization': 'Bearer private',
        'x-civup-activity-session': 'private',
        'x-civup-internal-secret': 'untrusted',
      },
    }),
    env,
  )
  expect(response.status).toBe(200)
  expect(response.headers.get('Cache-Control')).toBe('public, max-age=30')
  expect(response.headers.has('Set-Cookie')).toBe(false)
  expect(response.headers.has('X-Internal-Detail')).toBe(false)
  expect([...forwarded[0]!.headers.entries()]).toEqual([['accept', 'application/json']])
  expect(new URL(forwarded[0]!.url).search).toBe('?limit=2&playType=normal')
  for (const path of [
    '/api/public/statistics/matches/one/raw',
    '/api/public/statistics/match/state/one',
    '/api/public/statistics/uploads',
    '/api/public/statistics-extra/matches',
    '/api/public/games/match/analysis/raw',
    '/api/public/games/match/attempts',
  ]) {
    expect((await activityWorker.fetch(new Request(`https://activity.example${path}`), env)).status).toBe(404)
  }
  expect(
    (
      await activityWorker.fetch(
        new Request('https://activity.example/api/public/statistics/matches', { method: 'POST' }),
        env,
      )
    ).status,
  ).toBe(405)
  expect(
    (
      await activityWorker.fetch(
        new Request('https://activity.example/api/public/statistics/matches?activitySession=private'),
        env,
      )
    ).status,
  ).toBe(400)
  expect(forwarded).toHaveLength(1)
})

test('player reads pass the rank chart and scouting filters through', async () => {
  const forwarded: Request[] = []
  const env = {
    BOT: {
      async fetch(request: Request) {
        forwarded.push(request)
        return new Response('{}')
      },
    },
  } as unknown as Env
  const read = (path: string) => activityWorker.fetch(new Request(`https://activity.example${path}`), env)
  expect((await read('/api/public/statistics/players/101/rating-history?mode=duel&season=3&games=all')).status).toBe(
    200,
  )
  expect((await read('/api/public/statistics/players?ids=101,102&mode=duel&season=current')).status).toBe(200)
  expect(forwarded.map(request => new URL(request.url).pathname + new URL(request.url).search)).toEqual([
    '/api/public/statistics/players/101/rating-history?mode=duel&season=3&games=all',
    '/api/public/statistics/players?ids=101,102&mode=duel&season=current',
  ])
  // Each player read accepts only its own filters.
  expect((await read('/api/public/statistics/players/101?games=all')).status).toBe(400)
  expect((await read('/api/public/statistics/players/101/rating-history?playType=ranked')).status).toBe(400)
  expect((await read('/api/public/statistics/players/101/rating-history/raw')).status).toBe(404)
  expect(forwarded).toHaveLength(2)
})

test('matchup and leader reads pass only their own filters through', async () => {
  const forwarded: string[] = []
  const env = {
    BOT: {
      async fetch(request: Request) {
        const url = new URL(request.url)
        forwarded.push(url.pathname + url.search)
        return new Response('{}')
      },
    },
  } as unknown as Env
  const read = async (path: string) =>
    (await activityWorker.fetch(new Request(`https://activity.example${path}`), env)).status
  const allowed = [
    '/api/public/statistics/players/101/matchups?season=4&mode=2v2&playType=ranked',
    '/api/public/statistics/leaders/some-leader?season=4&scope=duo',
  ]
  for (const path of allowed) expect(await read(path)).toBe(200)
  expect(forwarded).toEqual(allowed)
  expect(await read('/api/public/statistics/players/101/matchups?scope=duo')).toBe(400)
  expect(await read('/api/public/statistics/leaders/some-leader?mode=2v2')).toBe(400)
  expect(await read('/api/public/statistics/leaders/some-leader/players')).toBe(404)
  expect(forwarded).toHaveLength(2)
})

test('the public Activity features read is never cached or allowed to write', async () => {
  const forwarded: Request[] = []
  const env = {
    BOT: {
      async fetch(request: Request) {
        forwarded.push(request)
        return Response.json({ enabled: true }, { headers: { 'Cache-Control': 'max-age=300' } })
      },
    },
  } as unknown as Env
  const url = 'https://activity.example/api/public/activity-features'
  const response = await activityWorker.fetch(new Request(url, { headers: { Cookie: 'session=private' } }), env)
  expect(await response.json()).toEqual({ enabled: true })
  expect(response.headers.get('Cache-Control')).toBe('no-store')
  expect(forwarded[0]?.headers.has('Cookie')).toBe(false)
  expect((await activityWorker.fetch(new Request(url, { method: 'POST' }), env)).status).toBe(405)
  expect(forwarded).toHaveLength(1)
})

test('player search and ladder reads pass only their own filters through', async () => {
  const forwarded: Request[] = []
  const env = {
    BOT: {
      async fetch(request: Request) {
        forwarded.push(request)
        return new Response('{}')
      },
    },
  } as unknown as Env
  const read = (path: string) => activityWorker.fetch(new Request(`https://activity.example${path}`), env)
  expect((await read('/api/public/statistics/search/players?q=ann')).status).toBe(200)
  const leaders = '/api/public/statistics/leaders?version=beta&scope=duel&sort=bans&offset=0&limit=20'
  expect((await read(leaders)).status).toBe(200)
  expect(
    (await read('/api/public/statistics/leaderboards/red-death?season=2&offset=50&limit=25&player=101')).status,
  ).toBe(200)
  expect(forwarded.map(request => new URL(request.url).pathname + new URL(request.url).search)).toEqual([
    '/api/public/statistics/search/players?q=ann',
    leaders,
    '/api/public/statistics/leaderboards/red-death?season=2&offset=50&limit=25&player=101',
  ])
  expect((await read('/api/public/statistics/search/players?q=ann&season=2')).status).toBe(400)
  expect((await read('/api/public/statistics/leaderboards/duel?mode=duel')).status).toBe(400)
  expect((await read('/api/public/statistics/leaderboards/duel?limit=5&limit=6')).status).toBe(400)
  expect((await read('/api/public/statistics/leaderboards')).status).toBe(404)
  expect((await read('/api/public/statistics/leaderboards/duel/101')).status).toBe(404)
  expect((await read('/api/public/statistics/search/leaders?q=ann')).status).toBe(404)
  expect((await read('/api/public/statistics/leaders?version=live&version=beta')).status).toBe(400)
  expect((await read('/api/public/statistics/leaderboards/duel?version=beta')).status).toBe(400)
  expect(forwarded).toHaveLength(3)
})

test('match lists and their summary pass teammate and opponent filters through', async () => {
  const forwarded: Request[] = []
  const env = {
    BOT: {
      async fetch(request: Request) {
        forwarded.push(request)
        return new Response('{}')
      },
    },
  } as unknown as Env
  const read = (path: string) => activityWorker.fetch(new Request(`https://activity.example${path}`), env)
  expect((await read('/api/public/statistics/matches?playerId=101&with=102&against=103,104&limit=20')).status).toBe(200)
  expect((await read('/api/public/statistics/matches/summary?playerId=101&against=103&mode=1v1&season=4')).status).toBe(
    200,
  )
  expect(forwarded.map(request => new URL(request.url).pathname + new URL(request.url).search)).toEqual([
    '/api/public/statistics/matches?playerId=101&with=102&against=103,104&limit=20',
    '/api/public/statistics/matches/summary?playerId=101&against=103&mode=1v1&season=4',
  ])
  // The summary has no pages.
  expect((await read('/api/public/statistics/matches/summary?playerId=101&cursor=next')).status).toBe(400)
  expect((await read('/api/public/statistics/matches/summary?playerId=101&limit=20')).status).toBe(400)
  expect(forwarded).toHaveLength(2)
})

test.each(['games', 'external-games'])(
  '%s recordings stream without credentials or cached authorization and reject redirects and unsupported filters',
  async namespace => {
    const forwarded: Request[] = []
    const bytes = new Uint8Array([80, 75, 3, 4, 0, 255])
    let redirect = false
    const env = {
      BOT: {
        async fetch(request: Request) {
          forwarded.push(request)
          if (redirect)
            return new Response(null, { status: 302, headers: { Location: 'https://other.example/private' } })
          return new Response(bytes, {
            headers: {
              'Content-Type': 'application/zip',
              'Content-Disposition': 'attachment; filename="recording-artifact.zip"',
              'Content-Length': String(bytes.length),
              'ETag': '"verified-source"',
              'Cache-Control': 'public, max-age=3600',
              'Set-Cookie': 'private=value',
            },
          })
        },
      },
    } as unknown as Env
    const base = `https://activity.example/api/public/${namespace}/match`
    const url = `${base}/files/artifact`
    const response = await activityWorker.fetch(
      new Request(url, { headers: { Cookie: '__gau-session-token=expired', Authorization: 'Bearer private' } }),
      env,
    )
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
    expect(response.headers.get('Content-Type')).toBe('application/zip')
    expect(response.headers.get('Content-Disposition')).toBe('attachment; filename="recording-artifact.zip"')
    expect(response.headers.get('ETag')).toBe('"verified-source"')
    expect(response.headers.get('Access-Control-Expose-Headers')).toBe('Content-Disposition, Content-Length, ETag')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(response.headers.has('Set-Cookie')).toBe(false)
    expect([...forwarded[0]!.headers.entries()]).toEqual([['accept', 'application/zip']])
    const head = await activityWorker.fetch(new Request(url, { method: 'HEAD' }), env)
    expect(await head.text()).toBe('')
    expect(head.headers.get('Content-Length')).toBe(String(bytes.length))
    expect(forwarded[1]!.method).toBe('HEAD')
    for (const suffix of ['/analysis?after=one', '/files?after=one&after=two', '/files/artifact?accessToken=private']) {
      expect((await activityWorker.fetch(new Request(`${base}${suffix}`), env)).status).toBe(400)
    }
    expect(forwarded).toHaveLength(2)
    redirect = true
    expect((await activityWorker.fetch(new Request(url), env)).status).toBe(503)
    expect(forwarded.at(-1)!.redirect).toBe('manual')
  },
)

test.each(['games', 'external-games'])(
  '%s archive reads accept only exact anonymous paths and filters',
  async namespace => {
    const forwarded: Request[] = []
    const env = {
      BOT: {
        async fetch(request: Request) {
          forwarded.push(request)
          return Response.json({ status: 'pending' }, { headers: { 'Set-Cookie': 'private=value' } })
        },
      },
    } as unknown as Env
    const base = `https://activity.example/api/public/${namespace}/game`
    for (const method of ['GET', 'HEAD']) {
      for (const suffix of ['/analysis', '/files?after=cursor_one']) {
        const response = await activityWorker.fetch(
          new Request(`${base}${suffix}`, {
            method,
            headers: {
              'Cookie': '__gau-session-token=expired',
              'Authorization': 'Bearer expired',
              'X-CivUp-Activity-Session': 'expired',
              'X-CivUp-Internal-Secret': 'spoofed',
              'X-CivUp-Activity-User-Id': 'spoofed',
            },
          }),
          env,
        )
        expect(response.status).toBe(200)
        expect(response.headers.get('Cache-Control')).toBe('no-store')
        expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
        expect(response.headers.has('Set-Cookie')).toBe(false)
        expect(response.headers.has('Access-Control-Allow-Credentials')).toBe(false)
        const upstream = forwarded.at(-1)!
        expect(upstream.method).toBe(method)
        expect(upstream.url.endsWith(suffix)).toBe(true)
        expect([...upstream.headers.entries()]).toEqual([['accept', 'application/json']])
        if (method === 'HEAD') expect(await response.text()).toBe('')
      }
    }
    for (const [suffix, status] of [
      ['/analysis/raw', 404],
      ['/files/artifact/raw', 404],
      ['/attempts', 404],
      ['/jobs/claim', 404],
      ['/analysis?after=cursor', 400],
      ['/files?after=one&after=two', 400],
      ['/files?activitySession=private', 400],
      ['/files/artifact?after=cursor', 400],
    ] as const) {
      expect((await activityWorker.fetch(new Request(`${base}${suffix}`), env)).status).toBe(status)
    }
    for (const method of ['POST', 'PUT', 'DELETE']) {
      expect((await activityWorker.fetch(new Request(`${base}/analysis`, { method }), env)).status).toBe(405)
    }
    expect(forwarded).toHaveLength(4)
  },
)

test('external recording downloads return before the source stream finishes', async () => {
  let source!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      source = controller
    },
  })
  const env = {
    BOT: {
      async fetch() {
        return new Response(body)
      },
    },
  } as unknown as Env
  const response = await activityWorker.fetch(
    new Request('https://activity.example/api/public/external-games/game/files/artifact'),
    env,
  )
  const reader = response.body!.getReader()
  source.enqueue(new Uint8Array([80, 75]))
  expect((await reader.read()).value).toEqual(new Uint8Array([80, 75]))
  source.enqueue(new Uint8Array([3, 4]))
  source.close()
  expect((await reader.read()).value).toEqual(new Uint8Array([3, 4]))
  expect((await reader.read()).done).toBe(true)
})

test('the app can tell that a public page is missing on this server', async () => {
  const response = await activityWorker.fetch(
    new Request('https://activity.example/api/public/statistics/players/101/matchups/missing?season=current', {
      headers: { Origin: 'http://tauri.localhost' },
    }),
    {} as Env,
  )
  expect(response.status).toBe(404)
  expect(await response.text()).toBe('')
  expect(Object.fromEntries(response.headers)).toEqual({
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
  })
})
