import { expect, test, vi } from 'vitest'
import activityWorker from '../src/server'

type ActivityEnv = Parameters<typeof activityWorker.fetch>[1]
const assets = new Map([
  ['/', ['<!doctype html><main id="root"></main>', 'text/html']],
  ['/assets/app.js', ['export {}', 'text/javascript']],
  ['/robots.txt', ['User-agent: *', 'text/plain']],
])
const env: ActivityEnv = {
  DISCORD_CLIENT_ID: 'client',
  DISCORD_CLIENT_SECRET: 'secret',
  ASSETS: {
    async fetch(request: Request) {
      const asset = assets.get(new URL(request.url).pathname)
      const cache = new URL(request.url).pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : ''
      const headers: Record<string, string> = cache ? { 'Cache-Control': cache } : {}
      if (!asset) return new Response(null, { status: 404, headers })
      const [body, type] = asset
      return new Response(request.method === 'HEAD' ? null : body, {
        headers: { ...headers, 'Content-Type': type! },
      })
    },
  } as Fetcher,
}

function request(path: string, method = 'GET', accept = 'text/html,application/xhtml+xml,*/*;q=0.8') {
  return activityWorker.fetch(
    new Request(`https://activity.example.com${path}`, { method, headers: { Accept: accept } }),
    env,
  )
}

test.each([
  '/',
  '/overview',
  '/match/match-fixture',
  '/settings/account?signin=success',
  '/leaderboards/duel',
  '/web/session/session-fixture',
])('serves the app for direct navigation to %s', async path => {
  const response = await request(path)
  expect(response.status).toBe(200)
  expect(response.headers.get('Content-Type')).toBe('text/html')
  expect(await response.text()).toContain('id="root"')
})

test.each(['/web/session/session-fixture', '/overview'])('serves headers without a body for %s', async path => {
  const response = await request(path, 'HEAD')
  expect(response.status).toBe(200)
  expect(await response.text()).toBe('')
})

test('supports older /web/ clients and keeps a non-navigation request out of the app shell', async () => {
  expect((await request('/web/session/session-fixture', 'GET', '*/*')).status).toBe(200)
  expect((await request('/overview', 'GET', 'application/json')).status).toBe(404)
  expect((await request('/overview', 'GET', 'application/json,text/html;q=0')).status).toBe(404)
  expect((await request('/overview', 'POST')).status).toBe(404)
})

test('serves assets and robots.txt without rewriting them', async () => {
  const script = await request('/assets/app.js')
  expect(script.headers.get('Content-Type')).toBe('text/javascript')
  expect(await script.text()).toBe('export {}')
  expect(await (await request('/robots.txt')).text()).toBe('User-agent: *')
})

test('a file missing during a deploy is asked for again, while existing files stay cached', async () => {
  expect((await request('/assets/missing.js')).headers.get('Cache-Control')).toBe('no-store')
  expect((await request('/assets/app.js')).headers.get('Cache-Control')).toContain('immutable')
})

test.each(['/api', '/api/unknown', '/assets/missing.js', '/assets/missing', '/missing.ico'])(
  'returns 404 for %s even with an HTML Accept header',
  async path => {
    const response = await request(path)
    expect(response.status).toBe(404)
    expect(response.headers.get('Content-Type')).not.toBe('text/html')
  },
)

test('dev logs only read and log the body in development', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  const send = () =>
    new Request('https://activity.example.com/api/dev-log', {
      method: 'POST',
      body: JSON.stringify({ message: 'lobby opened' }),
    })
  const previous = import.meta.env.DEV
  try {
    vi.stubEnv('DEV', false)
    const production = send()
    expect((await activityWorker.fetch(production, env)).status).toBe(204)
    expect(production.bodyUsed).toBe(false)
    expect(log).not.toHaveBeenCalled()
    vi.stubEnv('DEV', true)
    expect((await activityWorker.fetch(send(), env)).status).toBe(204)
    expect(log).toHaveBeenCalledWith('[activity-dev-log]', '[info]', 'lobby opened', expect.anything())
  } finally {
    log.mockRestore()
    vi.stubEnv('DEV', previous)
  }
})
