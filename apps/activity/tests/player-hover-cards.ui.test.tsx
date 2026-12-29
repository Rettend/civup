import type { PlayerProfile } from '../src/client/client/public-data'
import type { PublicModeRank, PublicRecentResult } from '../src/client/components/stats/profile-data'
import { createRouter } from '@solidjs/router'
import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { For, flush } from 'solid-js'
import { afterEach, expect, test, vi } from 'vite-plus/test'
import { createPlayerSummaries, playerSummaryFromProfile } from '../src/client/client/player-summaries'
import { chooseLanguage } from '../src/client/client/preferences'
import { StatsDataContext } from '../src/client/components/stats/context'
import { PlayerName } from '../src/client/components/stats/Identity'

const ANA = { playerId: 'p-ana', displayName: 'Ana', avatarUrl: null }
const BOB = { playerId: 'p-bob', displayName: 'Bob', avatarUrl: null }
const SEASON = { selection: 'current', id: 'season-id-4', number: 4, label: 'Season 4' } as const

const rating = (mode: PublicModeRank['mode'], games: number, tier: string | null): PublicModeRank => ({
  mode,
  system: 'rp',
  rating: 1000 + games,
  rank: null,
  champion: false,
  tier,
  divisionMinimum: null,
  label: tier ? `Label ${tier}` : null,
  games,
  wins: Math.floor(games / 2),
  peak: null,
  averageEnemy: null,
})

const result = (index: number): PublicRecentResult => ({
  matchId: `match-${index}`,
  at: 1_700_000_000_000 - index * 3_600_000,
  mode: 'duel',
  leaderId: null,
  result: index % 3 === 0 ? 'loss' : 'win',
  placement: null,
  ratingChange: null,
})

const profile = (player = ANA, overrides: Partial<PlayerProfile> = {}): PlayerProfile => ({
  player,
  playType: 'all',
  season: SEASON,
  ratingSeason: { id: SEASON.id, number: SEASON.number, label: SEASON.label },
  record: { games: 40, wins: 20, firstPlaceRate: null },
  ratings: [rating('duel', 30, 'tier2'), rating('duo', 0, null), rating('squad', 12, 'tier4')],
  overall: { tier: null, divisionMinimum: null, label: null },
  ratingsReady: true,
  rankingsReady: true,
  leaders: [
    { leaderId: 'LEADER_A', games: 5, wins: 2, firstPlaceRate: null },
    { leaderId: 'LEADER_B', games: 20, wins: 12, firstPlaceRate: null },
    { leaderId: 'LEADER_C', games: 9, wins: 3, firstPlaceRate: null },
    { leaderId: 'LEADER_D', games: 1, wins: 1, firstPlaceRate: null },
  ],
  recent: {
    games: 14,
    wins: 9,
    ratingChange: null,
    streak: null,
    results: Array.from({ length: 14 }, (_, index) => result(index)),
    leaders: [],
  },
  lastPlayedAt: null,
  summaryUpdatedAt: null,
  tags: [{ id: 'hot-streak', values: { games: 4 }, sample: null }],
  trophies: [],
  analysis: { status: 'unavailable' },
  ...overrides,
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

test('a profile becomes hover card facts: ranks with games, the last 10 results, the top three leaders and the tags', () => {
  const summary = playerSummaryFromProfile(profile())
  expect(summary.username).toBeUndefined()
  expect(summary.ranks).toEqual([
    { mode: 'duel', tier: 'tier2', label: 'Label tier2', rating: 1030 },
    { mode: 'squad', tier: 'tier4', label: 'Label tier4', rating: 1012 },
  ])
  expect(summary.recent).toHaveLength(10)
  expect(summary.recent.slice(0, 4)).toEqual(['loss', 'win', 'win', 'loss'])
  expect(summary.leaders).toEqual([
    { leaderId: 'LEADER_B', games: 20, wins: 12 },
    { leaderId: 'LEADER_C', games: 9, wins: 3 },
    { leaderId: 'LEADER_A', games: 5, wins: 2 },
  ])
  expect(summary.tags).toEqual([{ id: 'hot-streak', values: { games: 4 }, sample: null }])
})

test('Placement hover keeps RP until qualification and hides carried RP in unplayed modes', async () => {
  chooseLanguage('en')
  flush()
  const ratings = [
    { ...rating('duel', 1, null), rating: 973, needsModeRank: true },
    { ...rating('duo', 0, null), rating: null, unplayed: true },
  ]
  vi.stubGlobal('fetch', async () => Response.json(profile(ANA, { ratings })))
  renderNames([ANA])
  fireEvent.focusIn(link('Ana'))
  const card = await screen.findByRole('tooltip')
  const rows = card.querySelectorAll('.cu-hover-card-ranks li')
  expect(rows[0]?.textContent).toContain('Unranked')
  expect(rows[0]?.textContent).toContain('973 RP')
  expect(rows[0]?.textContent).not.toContain('Not enough games this season.')
  expect(rows[1]?.textContent).toContain('Unranked')
  expect(rows[1]?.textContent).not.toContain('RP')
})

test('ranks and RP stay hidden until the server has them final', () => {
  const summary = playerSummaryFromProfile(profile(ANA, { ratingsReady: false, rankingsReady: false }))
  expect(summary.ranks[0]).toEqual({ mode: 'duel', tier: null, label: null, rating: null })
})

function renderNames(names: (typeof ANA)[], summaries = createPlayerSummaries()) {
  window.history.replaceState(null, '', '/names')
  const Router = createRouter({
    routes: [
      {
        path: '/names',
        component: () => (
          <StatsDataContext value={summaries}>
            <For each={names}>{player => <PlayerName player={player} />}</For>
          </StatsDataContext>
        ),
      },
    ],
  })
  render(() => <Router />)
}

const link = (name: string) => screen.getByRole('link', { name })

test('names load a profile only when the pointer or focus arrives, once per player, and open the card when it is ready', async () => {
  chooseLanguage('en')
  flush()
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    return Response.json(profile(url.pathname.endsWith('/p-bob') ? BOB : ANA))
  })
  vi.stubGlobal('fetch', fetch)
  renderNames([ANA, ANA, ANA, BOB])
  expect(fetch).not.toHaveBeenCalled()

  const [first, second] = screen.getAllByRole('link', { name: 'Ana' })
  fireEvent.pointerOver(first!)
  fireEvent.focusIn(second!)
  fireEvent.pointerOver(first!)
  const card = await screen.findByRole('tooltip')
  expect(card.textContent).toContain('Ana')
  expect(card.textContent).toContain('Label tier2')
  expect(card.querySelectorAll('[data-tone]')).toHaveLength(10)
  expect(card.querySelectorAll('.cu-hover-card-leaders li')).toHaveLength(3)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(String(fetch.mock.calls[0]![0])).toBe('/api/public/statistics/players/p-ana')

  fireEvent.pointerOver(screen.getAllByRole('link', { name: 'Ana' })[2]!)
  expect(fetch).toHaveBeenCalledTimes(1)
  fireEvent.pointerOver(link('Bob'))
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
  expect(String(fetch.mock.calls[1]![0])).toBe('/api/public/statistics/players/p-bob')
})

test('the card waits for the facts and opens if the pointer is still there when they arrive', async () => {
  chooseLanguage('en')
  flush()
  let respond!: (value: Response) => void
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise<Response>(resolve => (respond = resolve))),
  )
  renderNames([ANA])
  fireEvent.pointerOver(link('Ana'))
  await new Promise(resolve => setTimeout(resolve, 400))
  expect(screen.queryByRole('tooltip')).toBeNull()
  respond(Response.json(profile()))
  expect(await screen.findByRole('tooltip')).toBeTruthy()
})

test('a loaded profile is reused for a few minutes, a failed read is retried later', async () => {
  chooseLanguage('en')
  flush()
  let clock = 1_000_000
  const reads = vi.fn(async () => Response.json(profile()))
  vi.stubGlobal('fetch', reads)
  const summaries = createPlayerSummaries({ now: () => clock })
  summaries.requestSummary('p-ana')
  await waitFor(() => expect(summaries.summary('p-ana')).not.toBeNull())
  clock += 4 * 60_000
  summaries.requestSummary('p-ana')
  expect(reads).toHaveBeenCalledTimes(1)
  clock += 2 * 60_000
  summaries.requestSummary('p-ana')
  expect(reads).toHaveBeenCalledTimes(2)
  // The last facts stay available while the newer read runs.
  expect(summaries.summary('p-ana')).not.toBeNull()

  const failing = vi.fn(async () => new Response('nope', { status: 500 }))
  vi.stubGlobal('fetch', failing)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  summaries.requestSummary('p-bob')
  await waitFor(() => expect(failing).toHaveBeenCalledTimes(1))
  await new Promise(resolve => setTimeout(resolve, 20))
  summaries.requestSummary('p-bob')
  expect(failing).toHaveBeenCalledTimes(1)
  expect(summaries.summary('p-bob')).toBeNull()
  clock += 31_000
  summaries.requestSummary('p-bob')
  expect(failing).toHaveBeenCalledTimes(2)
})
