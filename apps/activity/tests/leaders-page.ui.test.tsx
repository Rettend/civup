import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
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

test('Leaders keeps the BBG version across sorting and abilities and shares season panels across versions', async () => {
  const requests: URL[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    requests.push(url)
    if (url.pathname.endsWith('/matches')) return Response.json({ items: [], nextCursor: null })
    if (url.pathname.endsWith(`/leaders/${getLeaders()[0]!.id}`)) {
      return Response.json({
        leaderId: getLeaders()[0]!.id,
        scope: url.searchParams.get('scope'),
        season: { label: 'Season 1' },
        players: [],
        partners: [{ leaderId: getLeaders()[0]!.id, games: 12, wins: 9, delta: 8, expectedRate: 50 }],
        opponents: [],
      })
    }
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
  const panels = await Promise.all(
    ['Best players', 'Leader guide', 'Strong with', 'History'].map(label => screen.findByText(label)),
  )
  const seasonReads = () =>
    requests.filter(
      url => url.pathname.endsWith('/matches') || url.pathname.endsWith(`/leaders/${getLeaders()[0]!.id}`),
    )
  expect(seasonReads()).toHaveLength(2)
  expect(within(document.querySelector('.cu-page-heading')!).getByRole('button', { name: 'FFA' })).toBeTruthy()
  expect(Object.fromEntries(new URLSearchParams(window.location.search))).toMatchObject({
    scope: 'duel',
    sort: 'pickRate',
    version: 'beta',
  })
  fireEvent.click(screen.getByRole('button', { name: /^Live / }))
  await screen.findByText(getLeaders()[0]!.ability.name)
  expect(window.location.search).not.toContain('version=')
  expect(window.location.search).toContain('scope=duel')
  expect(seasonReads()).toHaveLength(2)
  expect(panels.every(panel => panel.isConnected)).toBe(true)
  fireEvent.click(within(document.querySelector('.cu-page-heading')!).getByRole('button', { name: 'FFA' }))
  await waitFor(() => expect(window.location.search).toContain('scope=ffa'))
  fireEvent.click(screen.getByRole('button', { name: 'Beta 1.2.3' }))
  await screen.findByText('Beta ability')
  expect(
    within(document.querySelector('.cu-page-heading')!)
      .getByRole('button', { name: 'FFA' })
      .getAttribute('aria-pressed'),
  ).toBe('true')
  expect(document.querySelector('.cu-leader-summary')?.textContent).not.toMatch(/\d/)
  expect(screen.getByText('History')).toBeTruthy()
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

test('the tier table keeps its label during a version change and returns before a refresh finishes', async () => {
  let answer!: (response: Response) => void
  const requests: string[] = []
  vi.stubGlobal(
    'fetch',
    (input: RequestInfo | URL) =>
      new Promise<Response>(resolve => {
        requests.push(String(input))
        answer = resolve
      }),
  )
  const reply = (label: string, picks: number) =>
    answer(
      Response.json({
        ready: true,
        completedMatchCount: 100,
        period: { label },
        nextOffset: null,
        items: [{ leaderId: getLeaders()[0]!.id, leaderName: 'First', picks, bans: 2, wins: 4, poolGames: 100 }],
      }),
    )
  window.history.replaceState(null, '', '/leaders?scope=squad')
  const Router = createRouter({ routes: [{ path: '/leaders/:leaderId?', component: LeadersPage }] })
  render(() => <Router />)
  await waitFor(() => expect(requests).toHaveLength(1))
  reply('Live sample', 20)
  const table = await screen.findByRole('table')
  fireEvent.click(screen.getByRole('button', { name: 'Beta 1.2.3' }))
  await waitFor(() => expect(requests.at(-1)).toContain('version=beta'))
  expect(screen.getByText('Live sample')).toBeTruthy()
  expect(within(table).getByText('20')).toBeTruthy()
  reply('Beta sample', 32)
  await screen.findByText('Beta sample')
  expect(within(table).getByText('32')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: /^Live / }))
  await waitFor(() => expect(requests).toHaveLength(3))
  expect(screen.getByText('Live sample')).toBeTruthy()
  expect(within(table).getByText('20')).toBeTruthy()
})

test('a leader page whose statistics fail offers a retry instead of empty figures', async () => {
  const leader = getLeaders()[0]!
  let failing = true
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/matches')) return Response.json({ items: [], nextCursor: null })
    if (!url.pathname.endsWith('/leaders')) return Response.json({ error: 'Not found.' }, { status: 404 })
    if (failing) return Response.json({ error: 'Unavailable.' }, { status: 503 })
    return Response.json({
      ready: true,
      completedMatchCount: 100,
      period: { label: 'Sample period' },
      nextOffset: null,
      items: [
        { leaderId: leader.id, leaderName: leader.name, picks: 0, bans: 30, banRate: 30, wins: 0, poolGames: 100 },
      ],
    })
  })
  window.history.replaceState(null, '', `/leaders/${leader.id}?scope=duo`)
  const Router = createRouter({ routes: [{ path: '/leaders/:leaderId?', component: LeadersPage }] })
  render(() => <Router />)
  const error = await screen.findByRole('alert')
  await waitFor(() => expect(document.querySelector('.cu-skeleton-rows')).toBeNull())
  expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1)
  expect(document.querySelector('.cu-leader-summary')).toBeNull()
  failing = false
  fireEvent.click(within(error).getByRole('button', { name: 'Try again' }))
  await screen.findByText('Sample period')
  expect(document.querySelector('.cu-leader-summary')?.textContent).toContain('30%')
  expect(screen.queryByRole('alert')).toBeNull()
})
