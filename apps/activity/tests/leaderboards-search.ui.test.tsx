import type { LeaderboardReader } from '../src/client/client/LeaderboardsPage'
import type { SearchServices } from '../src/client/client/title-search'
import type { PublicLeaderboardPage, PublicLeaderboardRow } from '@civup/session/public-statistics'
import { createRouter } from '@solidjs/router'
import { render, screen, waitFor } from '@solidjs/testing-library'
import userEvent from '@testing-library/user-event'
import { flush } from 'solid-js'
import { expect, test, vi } from 'vite-plus/test'
import LeaderboardsPage from '../src/client/client/LeaderboardsPage'
import { chooseLanguage } from '../src/client/client/preferences'
import { mergePlayers, SearchServicesContext } from '../src/client/client/title-search'
import { TitleSearch } from '../src/client/client/TitleSearch'

vi.mock('../src/client/client/ScoutingProvider', () => import('./scouting-off'))
vi.mock('../src/client/client/MatchProvider', () => ({ useMatches: () => ({ create: async () => null }) }))
vi.mock('../src/client/client/account', async original => {
  const actual = await original<typeof import('../src/client/client/account')>()
  return { ...actual, account: () => ({ accountId: 'a-me', playerId: 'p-me', displayName: 'Me' }) }
})

const identity = (playerId: string, displayName = playerId) => ({ playerId, displayName, avatarUrl: null })

function row(position: number): PublicLeaderboardRow {
  const playerId = position === 75 ? 'p-me' : `p-${position}`
  return {
    position,
    player: identity(playerId, `Player ${position}`),
    rank: {
      mode: 'duel',
      system: 'rp',
      rating: 2400 - position,
      rank: position,
      champion: false,
      games: 20,
      wins: 10,
      peak: null,
      averageEnemy: null,
      tier: 'tier3',
      label: 'Gladiator I',
      divisionMinimum: null,
    },
    leaders: [],
  } as PublicLeaderboardRow
}

function ladder(offset: number, limit: number, focus: boolean): PublicLeaderboardPage {
  return {
    mode: 'duel',
    season: { selection: 'current', id: 'season-1', number: 1, label: 'Season 1' },
    system: 'rp',
    ready: true,
    total: 120,
    minimumGames: 10,
    distribution: null,
    updatedAt: null,
    offset,
    items: Array.from({ length: Math.min(limit, 120 - offset) }, (_, index) => row(offset + index + 1)),
    nextOffset: offset + limit < 120 ? offset + limit : null,
    focus: focus ? { playerId: 'p-me', position: 75 } : null,
  }
}

test('Jump to me reads the page around the viewer and highlights their row', async () => {
  chooseLanguage('en')
  flush()
  window.history.replaceState(null, '', '/leaderboards/duel')
  const paths: string[] = []
  const read: LeaderboardReader = async path => {
    paths.push(path)
    const query = new URL(path, 'http://test').searchParams
    const limit = Number(query.get('limit'))
    if (query.get('player') === 'p-me') return { status: 'ready', data: ladder(limit === 1 ? 74 : 50, limit, true) }
    return { status: 'ready', data: ladder(Number(query.get('offset') ?? 0), limit, false) }
  }
  const Router = createRouter({
    routes: [{ path: '/leaderboards/:mode?', component: () => <LeaderboardsPage read={read} /> }],
  })
  const { container } = render(() => <Router />)
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: 'Jump to me' }))

  await waitFor(() => expect(container.querySelector('tr[data-self]')?.getAttribute('data-player')).toBe('p-me'))
  const jump = paths.find(path => path.includes('player=p-me') && path.includes('limit=50'))
  expect(jump).toBeTruthy()
  expect(jump).not.toContain('offset=')
  expect(container.querySelector('tr[data-self]')?.hasAttribute('data-focused')).toBe(true)
  expect(container.querySelector('tr[data-player="p-51"]')).toBeTruthy()
})

test('the Overall tab reads the overall leaderboard and explains its minimum across modes', async () => {
  chooseLanguage('en')
  flush()
  window.history.replaceState(null, '', '/leaderboards/overall')
  const paths: string[] = []
  const read: LeaderboardReader = async path => {
    paths.push(path)
    const page = ladder(0, 50, false)
    return {
      status: 'ready',
      data: {
        ...page,
        mode: 'overall',
        minimumGames: 18,
        minimumIncludesEarlierSeasons: true,
        minimumSeasonGames: 5,
        overallLeaderboard: true,
        items: page.items.map(item => ({ ...item, rank: { ...item.rank, mode: 'overall' as const } })),
      },
    }
  }
  const Router = createRouter({
    routes: [{ path: '/leaderboards/:mode?', component: () => <LeaderboardsPage read={read} /> }],
  })
  const { container } = render(() => <Router />)
  const tabs = await screen.findAllByRole('link')
  expect(tabs.slice(0, 6).map(tab => tab.textContent)).toEqual(['Overall', 'Duel', 'Duo', 'Squad', 'FFA', 'Red Death'])
  expect(screen.getByRole('link', { name: 'Overall' }).getAttribute('aria-current')).toBe('page')
  await waitFor(() => expect(container.querySelector('tr[data-player="p-1"]')).toBeTruthy())
  expect(paths.every(path => path.startsWith('/leaderboards/overall'))).toBe(true)
  expect(container.innerHTML).toContain(
    'Players appear here after 18 games across Duel, Duo, Squad and FFA, including earlier seasons. Imported games count as half. They also need 5 rated games across these modes this season.',
  )
})

async function renderLadder(url: string, data: Partial<PublicLeaderboardPage>) {
  chooseLanguage('en')
  flush()
  window.history.replaceState(null, '', url)
  const read: LeaderboardReader = async () => ({ status: 'ready', data: { ...ladder(0, 50, false), ...data } })
  const Router = createRouter({
    routes: [{ path: '/leaderboards/:mode?', component: () => <LeaderboardsPage read={read} /> }],
  })
  const { container } = render(() => <Router />)
  await waitFor(() => expect(container.querySelector('tr[data-player="p-1"]')).toBeTruthy())
  return { container, tabs: (await screen.findAllByRole('link')).slice(0, 6).map(tab => tab.textContent) }
}

test('the FFA ladder shows provisional RP without a Provisional label or hiding the position', async () => {
  const first = row(1)
  first.rank = { ...first.rank, mode: 'ffa', provisional: true, games: 6, wins: 3 }
  const { container } = await renderLadder('/leaderboards/ffa', { mode: 'ffa', items: [first] })
  expect(container.querySelector('.cu-ladder-rating')?.textContent).not.toContain('Provisional')
  expect(container.querySelector('tbody .cu-ladder-position')?.textContent).toBe('1')
})

test('a mode ladder counting earlier seasons says so, and a season with the combined rank has an Overall tab', async () => {
  const { container, tabs } = await renderLadder('/leaderboards/duel', {
    minimumGames: 18,
    minimumIncludesEarlierSeasons: true,
    minimumSeasonGames: 5,
    overallLeaderboard: true,
  })
  expect(tabs).toEqual(['Overall', 'Duel', 'Duo', 'Squad', 'FFA', 'Red Death'])
  expect(container.innerHTML).toContain(
    'Players appear here after 18 games in this mode, including earlier seasons. Imported games count as half. They also need 5 rated games in this mode this season.',
  )
})

test('an empty FFA ladder early in the season says how many games this season a position needs', async () => {
  chooseLanguage('en')
  flush()
  window.history.replaceState(null, '', '/leaderboards/ffa')
  const read: LeaderboardReader = async () => ({
    status: 'ready',
    data: {
      ...ladder(0, 50, false),
      mode: 'ffa',
      total: 0,
      items: [],
      nextOffset: null,
      distribution: null,
      minimumGames: 5,
      minimumIncludesEarlierSeasons: false,
      minimumSeasonGames: 5,
    },
  })
  const Router = createRouter({
    routes: [{ path: '/leaderboards/:mode?', component: () => <LeaderboardsPage read={read} /> }],
  })
  const { container } = render(() => <Router />)
  await waitFor(() =>
    expect(container.querySelector('.cu-list-message')?.textContent).toBe(
      'Players appear here after 5 rated games in this mode this season.',
    ),
  )
})

test('a past season without the combined rank has no Overall tab and counts rated games', async () => {
  const { container, tabs } = await renderLadder('/leaderboards/duel?season=8', {
    season: { selection: 8, id: 'season-8', number: 8, label: 'Season 8' },
    minimumGames: 5,
    minimumIncludesEarlierSeasons: false,
    overallLeaderboard: false,
  })
  expect(tabs.slice(0, 5)).toEqual(['Duel', 'Duo', 'Squad', 'FFA', 'Red Death'])
  expect(container.innerHTML).toContain('Players appear here after 5 rated games.')
})

test('player results keep public matches first and list each player once', () => {
  const merged = mergePlayers(
    [identity('p-1', 'Sam'), identity('p-2', 'Samira')],
    [
      { playerId: 'p-2', username: 'samira', displayName: 'Samira', avatarUrl: null },
      { playerId: 'p-3', username: 'sam_k', displayName: 'Kim', avatarUrl: null },
    ],
  )
  expect(merged.map(player => [player.playerId, player.username])).toEqual([
    ['p-1', null],
    ['p-2', 'samira'],
    ['p-3', 'sam_k'],
  ])
  expect(
    mergePlayers(
      Array.from({ length: 6 }, (_, index) => identity(`p-${index}`)),
      [{ playerId: 'p-9', username: 'nine', displayName: 'Nine', avatarUrl: null }],
      5,
    ),
  ).toHaveLength(5)
})

test('search options follow the arrow keys and Enter opens the active one', async () => {
  chooseLanguage('en')
  flush()
  window.history.replaceState(null, '', '/')
  const services: SearchServices = {
    players: async () => [identity('p-sela', 'Sela'), identity('p-selma', 'Selma')],
    socialPlayers: async () => [],
    match: async () => ({ status: 'missing' }),
  }
  const Router = createRouter({
    routes: [
      {
        path: '/*',
        component: () => (
          <SearchServicesContext value={services}>
            <TitleSearch />
          </SearchServicesContext>
        ),
      },
    ],
  })
  render(() => <Router />)
  const user = userEvent.setup()
  const field = screen.getByRole('combobox')
  await user.type(field, 'sel')
  await screen.findByRole('option', { name: 'Selma' })
  const selected = () => screen.getAllByRole('option').find(option => option.getAttribute('aria-selected') === 'true')

  expect(selected()?.id).toMatch(/player-p-sela$/)
  await user.keyboard('{ArrowDown}')
  expect(selected()?.id).toMatch(/player-p-selma$/)
  expect(field.getAttribute('aria-activedescendant')).toBe(selected()?.id)
  await user.keyboard('{ArrowUp}{ArrowUp}')
  expect(selected()).toBe(screen.getAllByRole('option').at(-1))
  await user.keyboard('{Home}{ArrowDown}{Enter}')
  await waitFor(() => expect(window.location.pathname).toBe('/p/p-selma'))
  expect(field.getAttribute('aria-expanded')).toBe('false')
})
