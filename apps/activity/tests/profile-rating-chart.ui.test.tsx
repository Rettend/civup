import type { PlayerProfile } from '../src/client/client/public-data'
import type { PublicModeRank, PublicRatingHistory } from '../src/client/components/stats/profile-data'
import { createRouter } from '@solidjs/router'
import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test'
import { chooseLanguage } from '../src/client/client/preferences'
import ProfilePage from '../src/client/client/ProfilePage'

const PLAYER = { playerId: '101', displayName: 'Ana', avatarUrl: null }
const SEASON = { selection: 'current', id: 'season-id-4', number: 4, label: 'Season 4' } as const

const rating = (mode: PublicModeRank['mode'], games: number): PublicModeRank => ({
  mode,
  system: 'rp',
  rating: 1000,
  rank: null,
  champion: false,
  tier: null,
  divisionMinimum: null,
  label: null,
  games,
  wins: Math.floor(games / 2),
  peak: null,
  averageEnemy: null,
})

const profile = (ratings: PublicModeRank[]): PlayerProfile => ({
  player: PLAYER,
  playType: 'all',
  season: SEASON,
  ratingSeason: { id: SEASON.id, number: SEASON.number, label: SEASON.label },
  record: { games: 40, wins: 20, firstPlaceRate: null },
  ratings,
  overall: { tier: null, divisionMinimum: null, label: null },
  ratingsReady: true,
  rankingsReady: true,
  leaders: [],
  recent: { games: 0, wins: 0, ratingChange: null, streak: null, results: [], leaders: [] },
  lastPlayedAt: null,
  summaryUpdatedAt: null,
  tags: [],
  trophies: [],
  analysis: { status: 'unavailable' },
})

const history = (mode: PublicRatingHistory['mode'], totalGames: number): PublicRatingHistory => ({
  player: PLAYER,
  season: SEASON,
  mode,
  system: 'rp',
  ready: true,
  start: 1000,
  current: 1030,
  totalGames,
  points: [10, 20].map((change, index) => ({
    matchId: `match-${index}`,
    at: 1_700_000_000_000 + index * 3_600_000,
    rating: 1000 + (index + 1) * change,
    change,
    decay: 0,
    leaderId: null,
    result: 'win' as const,
    placement: 1,
  })),
  bands: [],
})

function serve(ratings: PublicModeRank[], totalGames = 2) {
  const requests: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      requests.push(`${url.pathname}${url.search}`)
      if (url.pathname.endsWith('/rating-history'))
        return Response.json(history(url.searchParams.get('mode') as PublicRatingHistory['mode'], totalGames))
      if (url.pathname.endsWith(`/players/${PLAYER.playerId}`)) return Response.json(profile(ratings))
      return Response.json({ items: [], nextCursor: null, season: SEASON })
    }),
  )
  return requests
}

function renderProfile() {
  window.history.replaceState(null, '', `/p/${PLAYER.playerId}`)
  const Router = createRouter({ routes: [{ path: '/p/:playerId', component: ProfilePage }] })
  render(() => <Router />)
}

const historyRequests = (requests: string[]) => requests.filter(url => url.includes('/rating-history'))

// Read profiles stay cached between tests, so each test opens another player.
beforeEach(() => {
  PLAYER.playerId = String(Number(PLAYER.playerId) + 1)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

test('the profile shows provisional ratings without a label and carried modes as unranked', async () => {
  chooseLanguage('en')
  flush()
  serve([
    { ...rating('duel', 1), provisional: true, needsModeRank: true },
    { ...rating('duo', 0), unplayed: true, rating: null },
  ])
  renderProfile()
  await waitFor(() => expect(document.querySelector('.cu-profile-ranks')?.textContent).toContain('Duel'))
  expect(document.body.textContent).not.toContain('Provisional')
  const ranks = document.querySelectorAll('.cu-profile-rank')
  expect(ranks[0]?.textContent).toContain('Unranked')
  expect(ranks[0]?.textContent).toContain('RP')
  expect(ranks[0]?.textContent).not.toContain('Not enough games this season.')
  expect(ranks[1]?.textContent).toContain('Duo')
  expect(ranks[1]?.textContent).not.toContain('Not enough games this season.')
  expect(ranks[1]?.textContent).toContain('Unranked')
  expect(ranks[1]?.textContent).not.toContain('Provisional')
  expect(ranks[1]?.textContent).not.toContain('RP')
})

test('the RP chart reads the rating history and loads it again when the games or mode change', async () => {
  chooseLanguage('en')
  flush()
  const requests = serve([rating('duel', 30), rating('duo', 10)], 812)
  renderProfile()
  const path = `/api/public/statistics/players/${PLAYER.playerId}/rating-history`
  await waitFor(() => expect(historyRequests(requests)).toEqual([`${path}?mode=duel&season=4&games=50`]))
  await waitFor(() => expect(document.querySelector('.cu-rank-graph')).toBeTruthy())
  expect(screen.queryByText(/Last 2 of/)).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: 'All' }))
  flush()
  await waitFor(() => expect(historyRequests(requests).at(-1)).toBe(`${path}?mode=duel&season=4&games=all`))
  await waitFor(() => expect(screen.getByText('Last 2 of 812 games')).toBeTruthy())

  const mode = screen.getByRole('combobox', { name: 'Mode' })
  vi.spyOn(mode, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 200, 34))
  fireEvent.click(mode)
  flush()
  await waitFor(() => expect(screen.getByRole('option', { name: 'Duo' })).toBeTruthy())
  fireEvent.click(screen.getByRole('option', { name: 'Duo' }))
  flush()
  await waitFor(() => expect(historyRequests(requests).at(-1)).toBe(`${path}?mode=duo&season=4&games=all`))
  expect(historyRequests(requests)).toHaveLength(3)
})

test('the RP chart shows the profile season, and a failed read says so', async () => {
  chooseLanguage('en')
  flush()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/rating-history')) return new Response('nope', { status: 500 })
      if (url.pathname.endsWith(`/players/${PLAYER.playerId}`)) return Response.json(profile([rating('duel', 30)]))
      return Response.json({ items: [], nextCursor: null, season: SEASON })
    }),
  )
  renderProfile()
  await waitFor(() => expect(screen.getByText('Could not load the rating chart.')).toBeTruthy())
  expect(screen.getByText('Season 4')).toBeTruthy()
})

test('the RP chart is hidden when the player has no rated games', async () => {
  chooseLanguage('en')
  flush()
  const requests = serve([rating('duel', 0)])
  renderProfile()
  await waitFor(() => expect(screen.getByRole('heading', { name: 'Ana' })).toBeTruthy())
  expect(historyRequests(requests)).toEqual([])
  expect(document.querySelector('.cu-rating-panel')).toBeNull()
})
