import { afterEach, expect, test, vi } from 'vitest'
import { ApiError } from '@civup/utils'
import { readMatchVotes, setMatchVote } from '../src/client/client/match-votes'
import { forgetServer, serverHas } from '../src/client/client/server-features'
import { nativeApiRequest } from '../src/client/platform/native-transport'
import { proxyAccountTransport } from '../src/server/account-proxy'

vi.mock('../src/client/platform/native-transport', () => ({ nativeApiRequest: vi.fn() }))
afterEach(() => {
  forgetServer()
  vi.resetAllMocks()
})

test('an older server hides voting after the first missing route, but a temporary error does not', async () => {
  const request = vi.mocked(nativeApiRequest)
  request.mockRejectedValueOnce(new ApiError('Unavailable', 503)).mockRejectedValueOnce(new ApiError('Missing', 404))
  await expect(readMatchVotes('one')).rejects.toMatchObject({ status: 503 })
  expect(serverHas('match-votes')).toBeUndefined()
  expect(await readMatchVotes('one')).toBeNull()
  expect(await readMatchVotes('two')).toBeNull()
  expect(request).toHaveBeenCalledTimes(2)
  expect(serverHas('match-votes')).toBe(false)
})

test('the app can read and clear a single team without sending a voter ID', async () => {
  const request = vi.mocked(nativeApiRequest)
  const votes = { open: true, picks: { 1: 'player' } }
  request.mockResolvedValueOnce(votes)
  expect(await readMatchVotes('game')).toEqual(votes)
  expect(serverHas('match-votes')).toBe(true)
  await setMatchVote('game', 1, null)
  expect(request.mock.calls).toEqual([
    ['/api/match/game/votes'],
    ['/api/match/game/votes', { method: 'POST', body: { team: 1, playerId: null } }],
  ])
})

test('only native account requests reach the vote routes through the app proxy', async () => {
  const origin = 'https://app.example'
  const fetch = vi.fn(async (request: Request) => {
    expect(request.headers.get('Authorization')).toBe('Bearer synthetic')
    expect(new URL(request.url).pathname).toBe('/api/match/game/votes')
    return Response.json({ open: true, picks: { 1: null } })
  })
  const env = { ACTIVITY_PUBLIC_ORIGIN: origin, BOT: { fetch } as unknown as Fetcher }
  const send = (method: string, headers: Record<string, string>) =>
    proxyAccountTransport(new Request(`${origin}/api/match/game/votes`, { method, headers }), env)
  const auth = { Authorization: 'Bearer synthetic' }
  for (const method of ['GET', 'POST']) {
    expect((await send(method, auth))?.status).toBe(200)
    expect((await send(method, { Cookie: '__gau-session-token=session' }))?.status).toBe(404)
    expect((await send(method, { ...auth, Origin: origin }))?.status).toBe(404)
    expect(await send(method, { ...auth, 'X-CivUp-Activity-Session': 'activity' })).toBeNull()
  }
  expect((await send('PUT', auth))?.status).toBe(404)
  expect(fetch).toHaveBeenCalledTimes(2)
})
