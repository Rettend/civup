import type { LeaderDetail, LeaderPage } from '../src/client/client/public-data'
import type { PublicExpectedRecord, PublicPlayerMatchups } from '@civup/session/public-statistics'
import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { beforeEach, expect, test, vi } from 'vite-plus/test'
import { getLeaders } from '@civup/game'
import LeadersPage from '../src/client/client/LeadersPage'
import { chooseLanguage } from '../src/client/client/preferences'
import ProfilePage from '../src/client/client/ProfilePage'
import { strongest } from '../src/client/components/stats/Matchups'

const [strong, weak, rare] = getLeaders('live')
const season = { selection: 4, id: 'season-4', label: 'Season 4' } as unknown as PublicPlayerMatchups['season']
const record = (games: number, wins: number, delta: number, expectedRate: number | null = 50) =>
  ({ games, wins, delta, expectedRate }) satisfies PublicExpectedRecord
const player = (playerId: string, displayName: string) => ({ playerId, displayName, avatarUrl: null })

function serve(reads: Record<string, unknown>) {
  const requested: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input instanceof Request ? input.url : input), 'http://localhost')
      requested.push(url.pathname.replace(/^.*\/statistics/, '') + url.search)
      const match = Object.entries(reads).find(([path]) => url.pathname.endsWith(path))
      return Response.json(match ? match[1] : { items: [], nextCursor: null, season })
    }),
  )
  return requested
}

function open(path: string, route: string, component: typeof LeadersPage) {
  window.history.replaceState(null, '', path)
  const Router = createRouter({ routes: [{ path: route, component }] })
  return render(() => <Router />)
}

const rowNames = (table: HTMLElement) =>
  within(table)
    .getAllByRole('rowheader')
    .map(cell => cell.textContent)

beforeEach(() => {
  chooseLanguage('en')
  flush()
})

const leaderRow = (
  leader: typeof strong,
  picks: number,
  wins: number,
  tier: 'S' | 'D' | null,
  delta: number | null,
) => ({
  tier,
  delta,
  leaderId: leader!.id,
  leaderName: leader!.name,
  picks,
  wins,
  bans: 5,
  poolGames: 100,
  pickRate: picks,
  banRate: 5,
  firstPlaceRate: (wins / picks) * 100,
})
const page: LeaderPage = {
  items: [leaderRow(strong, 40, 30, 'S', 16), leaderRow(weak, 80, 24, 'D', -16), leaderRow(rare, 4, 4, null, null)],
  nextOffset: null,
  period: { id: 'one', label: 'Draft period', updatedAt: 1000 },
  ready: true,
  averageFirstPlaceRate: 50,
  completedMatchCount: 100,
}

test('the leader list sorts by tier first and keeps leaders with few picks last by win rate', async () => {
  const requested = serve({ '/leaders': page })
  open('/leaders', '/leaders/:leaderId?', LeadersPage)
  await waitFor(() => expect(screen.getByRole('table')).toBeTruthy())
  expect(requested).toContain('/leaders?scope=all&sort=tier&limit=200')
  expect(rowNames(screen.getByRole('table'))).toEqual([strong!.name, weak!.name, rare!.name])
  fireEvent.click(screen.getByRole('button', { name: 'Games' }))
  await waitFor(() => expect(rowNames(screen.getByRole('table'))[0]).toBe(weak!.name))
  fireEvent.click(screen.getByRole('button', { name: 'Win rate' }))
  await waitFor(() => expect(rowNames(screen.getByRole('table'))).toEqual([strong!.name, weak!.name, rare!.name]))
})

const detail = (aboveExpected: number | null): LeaderDetail => ({
  leaderId: strong!.id,
  scope: 'duo',
  season,
  players: [
    { player: player('101', 'First'), games: 30, wins: 20, ratedGames: 30, aboveExpected },
    { player: player('102', 'Second'), games: 12, wins: 9, ratedGames: 11, aboveExpected: null },
  ],
  games: 42,
  minimumGames: 5,
  partners: [{ leaderId: weak!.id, ...record(12, 8, 6) }],
  opponents: [{ leaderId: rare!.id, ...record(12, 3, -9) }],
})

test('a leader page lists its best players, partners and opponents', async () => {
  serve({ '/leaders': page, [`/leaders/${strong!.id}`]: detail(7.4) })
  open(`/leaders/${strong!.id}?scope=duo`, '/leaders/:leaderId?', LeadersPage)
  await waitFor(() => expect(screen.getByText('Best players')).toBeTruthy())
  const table = screen.getByRole('table')
  expect(rowNames(table)).toEqual([expect.stringContaining('First'), expect.stringContaining('Second')])
  expect(within(table).getByRole('button', { name: 'Vs expected' })).toBeTruthy()
  expect(within(table).getByText('+7')).toBeTruthy()
  expect(screen.getByText('Strong with')).toBeTruthy()
  expect(screen.getByText('Weak against')).toBeTruthy()
  expect(screen.queryByText('Strong against')).toBeNull()
  fireEvent.click(within(table).getByRole('button', { name: 'Win rate' }))
  await waitFor(() => expect(rowNames(table)[0]).toContain('Second'))
})

test('a leader page leaves out the comparison with RP when no player has one', async () => {
  serve({ '/leaders': page, [`/leaders/${strong!.id}`]: detail(null) })
  open(`/leaders/${strong!.id}`, '/leaders/:leaderId?', LeadersPage)
  await waitFor(() => expect(screen.getByText('Best players')).toBeTruthy())
  expect(screen.queryByRole('button', { name: 'Vs expected' })).toBeNull()
})

test('the Players tab hides win rates below the minimum number of games', async () => {
  const matchups: PublicPlayerMatchups = {
    season,
    games: 40,
    minimumGames: 5,
    players: [
      { player: player('102', 'Regular'), with: record(20, 14, 10), against: record(2, 2, 5), lastPlayedAt: 1000 },
      { player: player('103', 'Rival'), with: null, against: record(12, 3, -9), lastPlayedAt: 1000 },
    ],
    pairs: [],
    opponents: [],
  }
  const requested = serve({
    '/players/101/matchups': matchups,
    '/players/101': {
      player: player('101', 'Ana'),
      season,
      record: { games: 40, wins: 20, losses: 20, draws: 0, podiums: 0, firstPlaceRate: 50 },
      leaders: [],
      factions: [],
      ranks: [],
      ratings: [],
      modes: [],
    },
  })
  open('/p/101/players?season=4&mode=2v2', '/p/:playerId/:tab?', ProfilePage)
  await waitFor(() => expect(screen.getByText('Best teammates')).toBeTruthy())
  expect(requested).toContainEqual(expect.stringMatching(/^\/players\/101\/matchups\?.*mode=2v2/))
  const table = screen.getByRole('table')
  expect(within(table).getByText('70%')).toBeTruthy()
  expect(within(table).queryByText('100%')).toBeNull()
  expect(screen.getByText('Weak against')).toBeTruthy()
})

test('lists rank by the difference from the expected rate and skip even records', () => {
  const rows = [record(20, 11, 0.3), record(5, 5, 8), record(40, 28, 13), record(20, 5, -11)].map(value => ({
    record: value,
  }))
  expect(strongest(rows, 'best').map(row => row.record.delta)).toEqual([13, 8])
  expect(strongest(rows, 'worst').map(row => row.record.delta)).toEqual([-11])
})
