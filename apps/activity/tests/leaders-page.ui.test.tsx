import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { expect, test, vi } from 'vite-plus/test'
import { getLeaders } from '@civup/game'
import LeadersPage from '../src/client/client/LeadersPage'

vi.mock('@civup/game', async importOriginal => {
  const game = await importOriginal<typeof import('@civup/game')>()
  const live = game.getLeaders()[0]!
  const beta = { ...live, name: 'Beta leader', ability: { ...live.ability, name: 'Beta ability' } }
  return {
    ...game,
    hasBetaLeaderData: true,
    betaLeaderDataVersionLabel: '1.2.3',
    getLeaders: (version: string) => [version === 'beta' ? beta : live],
    getLeader: (id: string, version: string) => (version === 'beta' && id === beta.id ? beta : game.getLeader(id)),
  }
})

test('Leaders keeps the BBG version across sorting and abilities and excludes mixed history from beta', async () => {
  const requests: URL[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    requests.push(url)
    if (url.pathname.endsWith('/matches')) return Response.json({ items: [], nextCursor: null })
    if (!url.pathname.endsWith('/leaders')) return Response.json({ error: 'Not found.' }, { status: 404 })
    const leader = getLeaders(url.searchParams.get('version') === 'beta' ? 'beta' : 'live')[0]!
    return Response.json({
      ready: true,
      completedMatchCount: 20,
      period: { label: 'Sample period' },
      nextOffset: null,
      items: [{ leaderId: leader.id, leaderName: leader.name, picks: 10, bans: 2, wins: 3, poolGames: 20 }],
    })
  })
  window.history.replaceState(null, '', '/leaders?scope=duel&sort=banRate')
  const Router = createRouter({ routes: [{ path: '/leaders/:leaderId?', component: LeadersPage }] })
  render(() => <Router />)
  await screen.findByText(getLeaders()[0]!.name)
  expect(requests[0]!.searchParams.has('version')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Beta 1.2.3' }))
  await screen.findByText('Beta leader')
  expect(Object.fromEntries(requests.at(-1)!.searchParams)).toEqual({
    scope: 'duel',
    sort: 'tier',
    version: 'beta',
    limit: '200',
  })
  fireEvent.click(screen.getByRole('button', { name: 'Pick rate' }))
  await waitFor(() => expect(window.location.search).toContain('sort=pickRate'))
  expect(window.location.search).toContain('version=beta')
  fireEvent.click(screen.getByRole('button', { name: 'Abilities' }))
  await waitFor(() => expect(window.location.search).toContain('view=abilities'))
  fireEvent.click(await screen.findByText('Beta leader'))
  await screen.findByText('Beta ability')
  expect(requests.every(url => url.pathname.endsWith('/leaders'))).toBe(true)
  expect(Object.fromEntries(new URLSearchParams(window.location.search))).toMatchObject({
    scope: 'duel',
    sort: 'pickRate',
    version: 'beta',
  })
  fireEvent.click(screen.getByRole('button', { name: /^Live / }))
  await screen.findByText(getLeaders()[0]!.ability.name)
  expect(window.location.search).not.toContain('version=')
  expect(window.location.search).toContain('scope=duel')
})

test('an unpublished beta leaderboard explains when the first leaders will appear', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({
      ready: false,
      completedMatchCount: 0,
      period: { id: null, label: '', updatedAt: null },
      nextOffset: null,
      items: [],
    }),
  )
  window.history.replaceState(null, '', '/leaders?version=beta')
  const Router = createRouter({ routes: [{ path: '/leaders/:leaderId?', component: LeadersPage }] })
  render(() => <Router />)
  await screen.findByText('Leaders will show up here after the first game.')
})
