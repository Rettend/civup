import type { AnalysisView } from '../src/client/client/analysis-view'
import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen, within } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test'
import * as benchmarks from '../src/client/client/benchmarks'
import { PaceReview } from '../src/client/client/PaceReview'
import { chooseLanguage } from '../src/client/client/preferences'
import { duelView, localGameView, SPAWNS, uploadedGameView, winChanceView } from '../src/client/gallery/fixtures-game'

const mocks = vi.hoisted(() => ({ embedded: false }))
vi.mock('../src/client/platform/desktop-platform', async importOriginal => ({
  ...(await importOriginal<object>()),
  isEmbedded: () => mocks.embedded,
}))

beforeEach(() => {
  mocks.embedded = false
  chooseLanguage('en')
  flush()
  vi.spyOn(benchmarks, 'loadBenchmarks').mockResolvedValue([])
  vi.spyOn(benchmarks, 'benchmarkReferences').mockResolvedValue([])
})
afterEach(() => void vi.restoreAllMocks())

function show(view: AnalysisView, part?: 'player' | 'teams') {
  window.history.replaceState(null, '', '/game')
  const Review = () => (
    <PaceReview
      part={part}
      view={view}
      cursor={view.coverage.turns.at(-1) ?? 0}
      search={{ player: 'p-ana' }}
      update={() => {}}
    />
  )
  const Router = createRouter({ routes: [{ path: '/game', component: Review }] })
  return render(() => <Router />)
}
const leadValues = (page: Element) => [...page.querySelectorAll('.pg-lead-sides strong')].map(node => node.textContent)
const board = () => screen.getByRole('region', { name: 'Players' })

test('a team game has team blocks and one row per player under each result', () => {
  const { container } = show(uploadedGameView())
  expect(container.querySelectorAll('.pg-lead-sides > span')).toHaveLength(2)
  expect(container.querySelectorAll('.pg-lines g[data-series]')).toHaveLength(8)
  expect(within(board()).getByText('Victory')).toBeTruthy()
  expect(within(board()).getByText('Defeat')).toBeTruthy()
  expect(container.querySelectorAll('.pg-board-row:not(.pg-board-header)')).toHaveLength(8)
  expect(screen.queryByText('Win chance')).toBeNull()
  expect(screen.queryByText('Spawns')).toBeNull()
})

test('a team total is left out when one player has no value, and an eliminated player counts as zero', () => {
  const view = uploadedGameView()
  const end = view.coverage.turns.at(-1)!
  const without = (coverage: 'missing' | 'eliminated'): AnalysisView => ({
    ...view,
    subjects: view.subjects.map((subject, index) =>
      index
        ? subject
        : {
            ...subject,
            turns: subject.turns.map(point =>
              point.turn === end
                ? {
                    ...point,
                    coverage,
                    values: { ...point.values, production: null },
                  }
                : point,
            ),
          },
    ),
  })
  const team = view.subjects[0]!.team
  const sum = (turn: number, subjects = view.subjects.filter(subject => subject.team === team)) =>
    Math.round(
      subjects.reduce((sum, { turns }) => sum + turns.find(point => point.turn === turn)!.values.production!, 0),
    ).toLocaleString('en')
  const missing = show(without('missing'))
  expect(leadValues(missing.container)).toContain(sum(end - 1))
  missing.unmount()
  const others = view.subjects.slice(1).filter(subject => subject.team === team)
  expect(leadValues(show(without('eliminated')).container)).toContain(sum(end, others))
})

test('next to a scoreboard, the team part keeps win chance, the comparison and spawns', () => {
  const { container } = show({ ...winChanceView(), spawns: SPAWNS }, 'teams')
  for (const name of [/^Win chance/, 'Production', 'Spawns']) expect(screen.getByRole('heading', { name })).toBeTruthy()
  expect(container.querySelector('.pg-board, .pg-strip')).toBeNull()
})

test('the player part has only that player', () => {
  const { container } = show({ ...uploadedGameView(), spawns: SPAWNS }, 'player')
  expect(container.querySelector('.pg-player-result')).toBeTruthy()
  expect(container.querySelector('.pg-compare, .dt-card, .pg-board, .pg-starts')).toBeNull()
})

test('a duel has the lead over both lines and a free-for-all only the lines', () => {
  const duel = show(duelView())
  expect(duel.container.querySelectorAll('.pg-lead-sides > span')).toHaveLength(2)
  expect(duel.container.querySelector('.pg-lead-sides')!.textContent).not.toContain('Team')
  expect(duel.container.querySelectorAll('.pg-lines g[data-series]')).toHaveLength(2)
  expect(within(board()).queryByText('Victory')).toBeNull()
  duel.unmount()
  const view = uploadedGameView()
  const { container } = show({ ...view, subjects: view.subjects.map(subject => ({ ...subject, team: null })) })
  expect(container.querySelector('.pg-lead')).toBeNull()
  expect(container.querySelectorAll('.pg-lines g[data-series]')).toHaveLength(8)
  expect(container.querySelectorAll('.pg-board-row:not(.pg-board-header)')).toHaveLength(8)
})

test('more than two teams are listed team by team, in the order of the player buttons', () => {
  const view = uploadedGameView()
  const subjects = view.subjects.map((subject, index) => ({ ...subject, team: 3 - (index >> 1), placement: null }))
  const { container } = show({ ...view, subjects })
  expect([...container.querySelectorAll('.pg-board-teamname')].map(node => node.textContent)).toEqual([
    'Team 1',
    'Team 2',
    'Team 3',
    'Team 4',
  ])
  expect(container.querySelector('.pg-lead')).toBeNull()
  expect(container.querySelectorAll('.pg-lines g[data-series]')).toHaveLength(8)
})

test('the lead and the player lines share the turn picked in either of them', () => {
  const { container } = show(uploadedGameView())
  const plots = ['.pg-lead .cu-chart-plot', '.pg-plot'].map(selector => container.querySelector<HTMLElement>(selector)!)
  const last = leadValues(container)
  for (const plot of plots) {
    fireEvent.keyDown(plot, { key: 'ArrowLeft' })
    flush()
    expect(container.querySelectorAll('.pg-compare .cu-chart-cursor')).toHaveLength(2)
    expect(screen.getByRole('status').textContent).toContain('Turn 79')
    expect(leadValues(container)).not.toEqual(last)
    fireEvent.keyDown(plot, { key: 'Escape' })
    flush()
    expect(container.querySelector('.pg-compare .cu-chart-cursor')).toBeNull()
    expect(leadValues(container)).toEqual(last)
  }
})

test('the team lead names its zero line and colours each side by its team', () => {
  const { container } = show(uploadedGameView())
  const grid = [...container.querySelectorAll<HTMLElement>('.pg-lead .cu-chart-grid')]
    .toSorted((a, b) => Number.parseFloat(a.style.top) - Number.parseFloat(b.style.top))
    .map(line => [line.getAttribute('data-team'), line.textContent])
  expect(grid).toEqual([
    ['1', expect.any(String)],
    [null, '0'],
    ['2', expect.any(String)],
  ])
})

test('a team game is only compared with team games, never with one team size', async () => {
  const cohort = { leader: 'LEADER_TRAJAN', rankBand: null, speed: 'GAMESPEED_ONLINE' }
  const point = { turn: 80, p25: 9, p50: 10, p75: 11 }
  vi.mocked(benchmarks.loadBenchmarks).mockResolvedValue([
    { cohort: { ...cohort, mode: 'squad', source: 'civup' }, metric: 'production', points: [{ ...point, n: 40 }] },
    {
      cohort: { ...cohort, mode: 'squad', source: 'civgg', pooled: true },
      metric: 'production',
      points: [{ ...point, turn: 79, n: 14 }],
    },
  ])
  const view = uploadedGameView()
  show({ ...view, subjects: view.subjects }, 'player')
  await vi.waitFor(() =>
    expect(screen.getAllByRole('img', { name: /Team games, 14 games$/ }).length).toBeGreaterThan(0),
  )
  expect(screen.queryByRole('img', { name: /Squad|CivGG/ })).toBeNull()
  expect(screen.queryByRole('combobox', { name: 'Compare with' })).toBeNull()
})

test('each player keeps their own strongest chip, which is also at the top when they are selected', async () => {
  vi.mocked(benchmarks.loadBenchmarks).mockImplementation(async ({ leader, speed }) => {
    const cohort = {
      leader,
      speed,
      mode: 'squad' as const,
      pooled: true as const,
      rankBand: null,
      source: 'archive' as const,
    }
    const typical = leader.length * 9
    const points = Array.from({ length: 80 }, (_, index) => ({
      turn: index + 1,
      n: 30,
      p25: typical * 0.9,
      p50: typical,
      p75: typical * 1.1,
    }))
    return (['production', 'science', 'culture'] as const).map(metric => ({ cohort, metric, points }))
  })
  const view = uploadedGameView()
  const read = async (slot: number) => {
    window.history.replaceState(null, '', '/game')
    const Router = createRouter({
      routes: [
        {
          path: '/game',
          component: () => (
            <PaceReview view={view} cursor={80} search={{ pacePlayer: String(slot) }} update={() => {}} />
          ),
        },
      ],
    })
    const { container, unmount } = render(() => <Router />)
    const chips = () =>
      new Map(
        [...container.querySelectorAll('.pg-board-row:not(.pg-board-header)')].map(row => [
          row.querySelector('.pg-board-name')!.textContent,
          row.querySelector('.cu-kw')?.textContent,
        ]),
      )
    await vi.waitFor(() => {
      expect([...chips().values()].filter(Boolean).length).toBeGreaterThan(5)
      expect(container.querySelector('.pg-verdicts .cu-kw')).toBeTruthy()
    })
    const own = container.querySelector('.pg-board-row[data-you] .pg-board-name')!.textContent
    const result = {
      own,
      chips: chips(),
      top: [...container.querySelectorAll('.pg-verdicts .cu-kw')].map(n => n.textContent),
    }
    unmount()
    return result
  }
  const [first, second] = [await read(view.subjects[0]!.slot!), await read(view.subjects[5]!.slot!)]
  expect(second.chips).toEqual(first.chips)
  for (const { own, chips, top } of [first, second]) expect(top).toContain(chips.get(own))
})

test('a game longer than the similar ones is still compared up to their last turn', async () => {
  const cohort = {
    leader: 'LEADER_TRAJAN',
    mode: 'squad' as const,
    pooled: true as const,
    rankBand: null,
    speed: 'GAMESPEED_ONLINE',
    source: 'archive' as const,
  }
  const points = Array.from({ length: 60 }, (_, index) => ({ turn: index + 1, n: 12, p25: 9, p50: 10, p75: 11 }))
  vi.mocked(benchmarks.loadBenchmarks).mockResolvedValue([{ cohort, metric: 'production', points }])
  const { container } = show(uploadedGameView(), 'player')
  await vi.waitFor(() => expect(container.querySelector('.pg-cohort')).toBeTruthy())
  expect(screen.queryByText('No similar games to compare with yet')).toBeNull()
  expect(container.querySelector('[data-metric="production"] .cu-chart-median')!.getAttribute('d')).toMatch(/^M/)
  expect(container.querySelector('[data-metric="culture"] .cu-chart-median')?.getAttribute('d') ?? '').toBe('')
})

test('the embedded Activity counts districts by type, with the discounted ones marked', () => {
  mocks.embedded = true
  const { container } = show(uploadedGameView())
  const [first] = container.querySelectorAll('.pg-district-row:not(.pg-district-header)')
  expect(first!.querySelector('strong')!.textContent).toBe('5')
  expect(first!.querySelectorAll('.pg-district-type')).toHaveLength(4)
  expect(first!.querySelectorAll('.pg-discount')).toHaveLength(1)
  expect([...first!.querySelectorAll(':scope > .cu-num')].map(node => node.textContent)).toEqual(['5', '1', '4'])
  expect(container.querySelector('.pg-district-header')!.textContent).toMatch(/TotalDiscountedFull price$/)
})

test('a game without pace data keeps the team blocks and the board', () => {
  const { pace: _pace, ...view } = localGameView()
  const { container } = show(view)
  expect(container.querySelectorAll('.pg-lead-sides > span')).toHaveLength(2)
  expect(container.querySelector('.dt-card')).toBeNull()
  expect(board()).toBeTruthy()
})

test('win chance keeps its gap and stays inside 10 to 90 percent', () => {
  const view = winChanceView()
  const chances = view.winChance!.points.flatMap(point => point.probability ?? [])
  expect(Math.min(...chances)).toBeGreaterThanOrEqual(0.1)
  expect(Math.max(...chances)).toBeLessThanOrEqual(0.9)
  show(view)
  expect(screen.getByText('Experimental')).toBeTruthy()
  const line = screen.getByRole('img', { name: /chance to win/ }).querySelector('.cu-adv-line')!
  expect(line.getAttribute('d')!.match(/M/g)).toHaveLength(2)
})

test('a game without a first save has no spawns section', () => {
  const { container } = show({ ...uploadedGameView(), spawns: undefined })
  expect(container.querySelector('.pg-starts')).toBeNull()
})
