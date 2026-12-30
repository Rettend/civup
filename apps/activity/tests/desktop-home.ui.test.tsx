import type { AccountUser } from '../src/client/client/account'
import type { HomeSession, HomeViewProps } from '../src/client/client/HomePage'
import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { beforeEach, expect, test, vi } from 'vite-plus/test'
import HomePage, { HomeView } from '../src/client/client/HomePage'
import { LOBBY_REFRESH_MS } from '../src/client/client/lobby-refresh'
import { staticFeed } from '../src/client/client/match-feed'
import OverviewPage from '../src/client/client/OverviewPage'
import { chooseLanguage } from '../src/client/client/preferences'
import { buttonClass } from '../src/client/components/ui/Button'

const state = vi.hoisted(() => ({
  account: null as AccountUser | null,
  matches: {
    user: vi.fn(),
    selected: vi.fn(),
    page: vi.fn(),
    isMember: vi.fn(),
    discover: vi.fn(),
    refreshLobbies: vi.fn(),
    signInRequired: vi.fn(),
    busy: vi.fn(),
    pendingCreate: vi.fn(),
    discovering: vi.fn(),
    failed: vi.fn(),
    discoveryFailed: vi.fn(),
    discovered: vi.fn(),
    create: vi.fn(),
  },
}))
vi.mock('../src/client/client/MatchProvider', () => ({ useMatches: () => state.matches }))
vi.mock('../src/client/client/account', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/client/client/account')>()),
  account: () => state.account,
}))

const session = {
  sessionId: 'sample-lobby',
  matchId: null,
  phase: 'open',
  mode: '2v2',
  hostId: '101',
  version: 1,
  participantCount: 2,
  targetSize: 4,
  closed: false,
  createdAt: 1000,
  updatedAt: 2000,
}

const profile = {
  player: { playerId: '101', displayName: 'Player One', avatarUrl: null },
  playType: 'all',
  season: { selection: 'current', id: 'sample-season', number: 1, label: 'Season 1' },
  ratingSeason: null,
  record: { games: 0, wins: 0, firstPlaceRate: null },
  ratings: [],
  overall: { tier: null, divisionMinimum: null, label: null },
  ratingsReady: true,
  rankingsReady: true,
  leaders: [],
  analysis: { status: 'unavailable' },
}

/** Public reads: the player's profile and an empty match list. */
function publicReads() {
  return vi.fn(async (input: RequestInfo | URL) =>
    new URL(String(input), 'http://localhost').pathname.endsWith('/players/101')
      ? Response.json(profile)
      : Response.json({ items: [], nextCursor: null, season: { label: 'All time' } }),
  )
}
const matchReads = (read: ReturnType<typeof publicReads>) =>
  read.mock.calls
    .map(([input]) => new URL(String(input), 'http://localhost'))
    .filter(url => url.pathname.endsWith('/matches'))

beforeEach(() => {
  vi.clearAllMocks()
  chooseLanguage('en')
  flush()
  state.account = {
    accountId: 'sample-account',
    playerId: '101',
    discordId: '101',
    displayName: 'Player One',
    avatarUrl: null,
    steamId: null,
    isModerator: false,
  }
  state.matches.user.mockReturnValue({ playerId: '101', accountId: 'sample-account' })
  state.matches.selected.mockReturnValue({
    session,
    roster: [{ playerId: '101', displayName: 'Player One', avatarUrl: null, slotIndex: 0 }],
    lobby: null,
  })
  state.matches.page.mockReturnValue({ sessions: [session], nextCursor: null })
  state.matches.isMember.mockReturnValue(true)
  state.matches.discover.mockResolvedValue(undefined)
  state.matches.signInRequired.mockReturnValue(false)
  state.matches.busy.mockReturnValue(false)
  state.matches.pendingCreate.mockReturnValue(null)
  state.matches.discovering.mockReturnValue(false)
  state.matches.failed.mockReturnValue(false)
  state.matches.discoveryFailed.mockReturnValue(false)
  state.matches.discovered.mockReturnValue(true)
})

test('Home uses the current roster and public recent matches once, without embedding a second overview or invented stats', async () => {
  const read = publicReads()
  vi.stubGlobal('fetch', read)
  window.history.replaceState(null, '', '/')
  const Router = createRouter({ routes: [{ path: '/', component: HomePage }] })
  render(() => <Router />)
  await waitFor(() => expect(screen.getByText('Your matches will show up here after your first game.')).toBeTruthy())
  expect(screen.getByRole('heading', { level: 1, name: 'Home' })).toBeTruthy()
  expect(screen.queryByRole('link', { name: 'See all' })).toBeNull()
  expect(screen.getByText('Your lobby')).toBeTruthy()
  expect(screen.getAllByText('2/4').length).toBeGreaterThan(0)
  expect(screen.getByRole('link', { name: 'Player One' }).getAttribute('href')).toBe('/p/101')
  expect(screen.getByRole('link', { name: /Return to match/ }).getAttribute('href')).toBe('/match/sample-lobby')
  expect(screen.queryByRole('heading', { name: 'Lobby Overview' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Create lobby' })).toBeNull()
  expect(matchReads(read)).toHaveLength(1)
  const url = matchReads(read)[0]!
  expect(url.searchParams.get('playerId')).toBe('101')
  expect(url.searchParams.get('limit')).toBe('5')
  expect(state.matches.discover).toHaveBeenCalledTimes(1)
})

test('the lobby grid puts your match first and shows each public draft once', () => {
  const match = (sessionId: string, phase: string) => ({ ...session, sessionId, hostId: 'other', phase, players: [] })
  const own = match('my-draft', 'active')
  state.matches.isMember.mockImplementation(id => id === own.sessionId)
  state.matches.selected.mockReturnValue({ session: own, roster: [] })
  const [failed, setFailed] = createSignal(false)
  state.matches.discoveryFailed.mockImplementation(failed)
  const [page, setPage] = createSignal({
    sessions: [match('open', 'open')],
    running: [match('draft', 'draft'), match('swaps', 'swap'), own, match('finished', 'active')],
    nextCursor: '1:old',
  })
  state.matches.page.mockImplementation(page)
  window.history.replaceState(null, '', '/overview')
  const Router = createRouter({ routes: [{ path: '/overview', component: OverviewPage }] })
  render(() => <Router />)
  const links = screen.getAllByRole('link')
  expect(links.map(link => link.getAttribute('href'))).toEqual([
    '/match/my-draft',
    '/match/open',
    '/match/draft',
    '/match/swaps',
    '/match/finished',
  ])
  expect(links[0]!.textContent).toContain('Joined')
  expect(links[2]!.textContent).toContain('Drafting')
  expect(screen.getAllByText('Completed')).toHaveLength(3)
  links[1]!.focus()
  setPage(previous => ({ ...previous, sessions: [match('open', 'open'), match('another', 'open')] }))
  flush()
  expect(document.activeElement).toBe(links[1])
  expect(screen.getByText('More lobbies')).toBeTruthy()
  setFailed(true)
  flush()
  expect(screen.queryByText('More lobbies')).toBeNull()
})

test('lobbies and drafts reload on their own until the page closes', async () => {
  vi.useFakeTimers()
  try {
    window.history.replaceState(null, '', '/overview')
    const Router = createRouter({ routes: [{ path: '/overview', component: OverviewPage }] })
    const view = render(() => <Router />)
    await vi.advanceTimersByTimeAsync(LOBBY_REFRESH_MS * 2 + 100)
    expect(state.matches.discover).toHaveBeenCalledTimes(1)
    expect(state.matches.refreshLobbies).toHaveBeenCalledTimes(2)
    expect(state.matches.refreshLobbies).toHaveBeenLastCalledWith(undefined, true)
    view.unmount()
    await vi.advanceTimersByTimeAsync(LOBBY_REFRESH_MS * 2)
    expect(state.matches.refreshLobbies).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})

test('a selected spectator match is not presented as the player’s current lobby', async () => {
  state.matches.isMember.mockReturnValue(false)
  vi.stubGlobal('fetch', publicReads())
  window.history.replaceState(null, '', '/')
  const Router = createRouter({ routes: [{ path: '/', component: HomePage }] })
  render(() => <Router />)
  await waitFor(() => expect(screen.getByText('Your matches will show up here after your first game.')).toBeTruthy())
  expect(screen.queryByText('Your lobby')).toBeNull()
  expect(screen.queryByRole('link', { name: /Return to match/ })).toBeNull()
})

test('Lobbies holds the space of its cards until the first list arrives', async () => {
  state.matches.isMember.mockReturnValue(false)
  state.matches.selected.mockReturnValue(null)
  state.matches.page.mockReturnValue({ sessions: [], nextCursor: null })
  const [discovered, setDiscovered] = createSignal(false)
  state.matches.discovered.mockImplementation(discovered)
  window.history.replaceState(null, '', '/overview')
  const Router = createRouter({ routes: [{ path: '/overview', component: OverviewPage }] })
  const view = render(() => <Router />)
  expect(screen.getByRole('status', { name: 'Loading…' })).toBeTruthy()
  expect(screen.queryByText(/Loading/)).toBeNull()
  expect(view.container.querySelectorAll('.lobbies-grid .lobby-card')).toHaveLength(3)
  setDiscovered(true)
  flush()
  expect(screen.getByText('Open lobbies will show up here.')).toBeTruthy()
  expect(screen.queryByRole('status')).toBeNull()
})

test('overview keeps one heading and the existing selection while its compact controls create the chosen real lobby type', async () => {
  state.matches.create.mockResolvedValue({ sessionId: 'created-lobby', isCurrent: () => true })
  window.history.replaceState(null, '', '/overview')
  const Router = createRouter({
    routes: [
      { path: '/overview', component: OverviewPage },
      { path: '/match/:sessionId', component: () => <p>Opened match</p> },
    ],
  })
  render(() => <Router />)
  expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)
  expect(screen.getByRole('link', { name: /Host/ }).getAttribute('href')).toBe('/match/sample-lobby')
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  await waitFor(() => expect(state.matches.discover).toHaveBeenCalledTimes(2))
  fireEvent.click(within(screen.getByRole('group', { name: 'Show lobbies' })).getByRole('button', { name: '1v1' }))
  flush()
  await waitFor(() => expect(state.matches.discover).toHaveBeenLastCalledWith('1v1', { running: true }))
  fireEvent.click(screen.getByRole('button', { name: 'Create lobby' }))
  flush()
  const menu = await screen.findByRole('dialog', { name: 'Create lobby' })
  fireEvent.click(within(menu).getByRole('button', { name: '4v4+' }))
  fireEvent.click(within(menu).getByRole('button', { name: 'Ranked' }))
  flush()
  fireEvent.click(within(menu).getByRole('button', { name: 'Create' }))
  await waitFor(() =>
    expect(state.matches.create).toHaveBeenCalledWith('4v4', expect.objectContaining({ playType: 'ranked' }), {
      closed: false,
    }),
  )
  await waitFor(() => expect(window.location.pathname).toBe('/match/created-lobby'))
})

const openLobby = (id: string, count: number, target: number): HomeSession => ({
  sessionId: id,
  title: id,
  count,
  target,
  seats: [],
})

function renderHome(props: Partial<HomeViewProps>) {
  window.history.replaceState(null, '', '/')
  const Router = createRouter({
    routes: [
      {
        path: '/',
        component: () => (
          <HomeView
            playerId="101"
            current={null}
            lobbies={[]}
            recent={staticFeed([])}
            profile={null}
            friends={null}
            {...props}
          />
        ),
      },
      { path: '/match/:sessionId', component: () => <p>Opened match</p> },
    ],
  })
  render(() => <Router />)
}

const friendIn = (name: string, sessionId: string, presence: 'in_lobby' | 'drafting' = 'in_lobby') => ({
  player: { playerId: name, displayName: name, avatarUrl: null },
  state: presence,
  sessionId,
})
const friendLink = (name: string) => within(screen.getByText(name).closest('li')!).getAllByRole('link').at(-1)!

test('a friend gets Join only for a listed lobby with a free seat, and it opens that lobby', async () => {
  renderHome({
    lobbies: [openLobby('free', 6, 8), openLobby('full', 8, 8)],
    friends: [
      friendIn('Free', 'free'),
      friendIn('Full', 'full'),
      friendIn('Unlisted', 'private'),
      friendIn('Started', 'free', 'drafting'),
    ],
  })
  expect(friendLink('Free').textContent).toBe('Join')
  for (const name of ['Full', 'Unlisted', 'Started']) expect(friendLink(name).textContent).toBe('View match')
  expect(screen.getByText('free', { selector: 'strong' }).closest('li')!.textContent).toContain('6/8')
  fireEvent.click(friendLink('Free'))
  await waitFor(() => expect(window.location.pathname).toBe('/match/free'))
})

test('a friend keeps View match while you are in a lobby of your own', () => {
  renderHome({
    current: { sessionId: 'mine', title: '2v2', count: 2, target: 4, lobby: true, roster: [] },
    lobbies: [openLobby('free', 1, 8)],
    friends: [friendIn('Free', 'free')],
  })
  expect(friendLink('Free').textContent).toBe('View match')
})

test.each([
  { listed: 3, moreLobbies: false, label: null },
  { listed: 5, moreLobbies: false, label: 'See all 5' },
  { listed: 25, moreLobbies: true, label: 'See all' },
])('$listed listed lobbies offer $label', ({ listed, moreLobbies, label }) => {
  renderHome({
    moreLobbies,
    lobbies: Array.from({ length: listed }, (_, index) => openLobby(`lobby-${index}`, 1, 2)),
  })
  const link = screen.queryByRole('link', { name: /^See all/ })
  expect(link?.textContent?.trim() ?? null).toBe(label)
  if (link) expect(link.getAttribute('href')).toBe('/overview')
})

test.each([
  { name: 'before the first read', discovered: false, failed: false, says: null, gold: false },
  { name: 'after a failed read', discovered: false, failed: true, says: 'Could not load open lobbies.', gold: false },
  {
    name: 'with no open lobbies',
    discovered: true,
    failed: false,
    says: 'Open lobbies will show up here.',
    gold: true,
  },
])('Home $name', async ({ discovered, failed, says, gold }) => {
  state.matches.isMember.mockReturnValue(false)
  state.matches.page.mockReturnValue({ sessions: [], nextCursor: null })
  state.matches.discovered.mockReturnValue(discovered)
  state.matches.discoveryFailed.mockReturnValue(failed)
  vi.stubGlobal('fetch', publicReads())
  window.history.replaceState(null, '', '/')
  const Router = createRouter({ routes: [{ path: '/', component: HomePage }] })
  render(() => <Router />)
  const shown = says ? await screen.findByText(says) : await screen.findByRole('heading', { name: 'Open lobbies' })
  const panel = within(shown.closest('section')!)
  expect(panel.queryByRole('status', { name: 'Loading…' }) !== null).toBe(says === null)
  expect(panel.getByRole('link', { name: 'Create lobby' }).className === buttonClass('primary', 'sm')).toBe(gold)
  expect(screen.queryByText('Open lobbies will show up here.') !== null).toBe(gold)
  if (!failed) return expect(panel.queryByRole('button', { name: 'Try again' })).toBeNull()
  const before = state.matches.discover.mock.calls.length
  fireEvent.click(panel.getByRole('button', { name: 'Try again' }))
  expect(state.matches.discover).toHaveBeenCalledTimes(before + 1)
})

test('Home waits to read open lobbies until the signed-in player is ready', async () => {
  const [user, setUser] = createSignal<{ playerId: string; accountId: string } | null>(null)
  state.matches.user.mockImplementation(user)
  vi.stubGlobal('fetch', publicReads())
  window.history.replaceState(null, '', '/')
  const Router = createRouter({ routes: [{ path: '/', component: HomePage }] })
  render(() => <Router />)
  await screen.findByRole('heading', { level: 1, name: 'Home' })
  expect(state.matches.discover).not.toHaveBeenCalled()
  setUser({ playerId: '101', accountId: 'sample-account' })
  flush()
  await waitFor(() => expect(state.matches.discover).toHaveBeenCalledTimes(1))
})
