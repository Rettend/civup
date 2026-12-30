import type { AnalysisView } from '../src/client/client/analysis-view'
import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen, within } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test'
import { localAnalysisView } from '../src/client/client/analysis-view'
import * as benchmarks from '../src/client/client/benchmarks'
import { PaceReview } from '../src/client/client/PaceReview'
import { chooseLanguage } from '../src/client/client/preferences'
import { duelView, localGameView, STARTS, uploadedGameView, winChanceView } from '../src/client/gallery/fixtures-game'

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
const board = () => screen.getByRole('region', { name: 'Players' })

test('a team game has team blocks and one row per player under each result', () => {
  const { container } = show(uploadedGameView())
  expect(screen.getByRole('heading', { name: 'Team lead' })).toBeTruthy()
  expect(container.querySelectorAll('.pg-side')).toHaveLength(2)
  expect(within(board()).getByText('Victory')).toBeTruthy()
  expect(within(board()).getByText('Defeat')).toBeTruthy()
  expect(container.querySelectorAll('.pg-board-row:not(.pg-board-header)')).toHaveLength(8)
  expect(screen.queryByText('Win chance')).toBeNull()
  expect(screen.queryByText('Starts')).toBeNull()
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
                    values: { ...point.values, science: null, culture: null, production: null, cities: null },
                  }
                : point,
            ),
          },
    ),
  })
  const shown = ({ container }: ReturnType<typeof show>) =>
    container.querySelector('.pg-sides > .pg-muted')?.textContent
  const missing = show(without('missing'))
  expect(shown(missing)).toBe(`Turn ${end - 1}`)
  missing.unmount()
  expect(shown(show(without('eliminated')))).toBe(`Turn ${end}`)
})

test('next to a scoreboard, the team part keeps win chance, team lead and starts', () => {
  const { container } = show({ ...winChanceView(), starts: STARTS }, 'teams')
  for (const name of [/^Win chance/, 'Team lead', 'Starts']) expect(screen.getByRole('heading', { name })).toBeTruthy()
  expect(container.querySelector('.pg-board, .pg-strip')).toBeNull()
})

test('the player part has only that player', () => {
  const { container } = show({ ...uploadedGameView(), starts: STARTS }, 'player')
  expect(container.querySelector('.pg-player-result')).toBeTruthy()
  expect(container.querySelector('.pg-sides, .dt-card, .pg-board, .pg-start')).toBeNull()
})

test('a duel compares the two players and a free-for-all has only the board', () => {
  const duel = show(duelView())
  expect(screen.getByRole('heading', { name: 'Lead' })).toBeTruthy()
  expect(within(board()).queryByText('Victory')).toBeNull()
  duel.unmount()
  const view = uploadedGameView()
  const { container } = show({ ...view, subjects: view.subjects.map(subject => ({ ...subject, team: null })) })
  expect(container.querySelector('.pg-sides')).toBeNull()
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
  expect(container.querySelector('.pg-sides')).toBeNull()
})

test('the team lead shows both values at the turn picked with the arrow keys', () => {
  const { container } = show(uploadedGameView())
  const plot = container.querySelector<HTMLElement>('.pg-sides + .cu-chart .cu-chart-plot')!
  const values = () => [...container.querySelectorAll('.pg-side strong')].map(node => node.textContent)
  const last = values()
  fireEvent.keyDown(plot, { key: 'ArrowLeft' })
  flush()
  expect(container.querySelector('.pg-sides > .pg-muted')!.textContent).toBe('Turn 79')
  expect(values()).not.toEqual(last)
  fireEvent.keyDown(plot, { key: 'Escape' })
  flush()
  expect(values()).toEqual(last)
})

test('the team lead names its zero line and colours each side by its team', () => {
  const { container } = show(uploadedGameView())
  const grid = [...container.querySelectorAll<HTMLElement>('.pg-sides + .cu-chart .cu-chart-grid')]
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
  expect(container.querySelectorAll('.pg-side')).toHaveLength(2)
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

test('starts list every player, with one neutral icon for resources without art', () => {
  const resources = ['P0K_OPAL', 'MADE_UP', 'ALSO_MADE_UP'].map(
    type => ({ type: `RESOURCE_${type}`, kind: 'luxury', distance: 2 }) as const,
  )
  const starts = STARTS.map((start, index) => (index ? start : { ...start, resources }))
  const { container } = show({ ...uploadedGameView(), starts })
  expect(container.querySelectorAll('.pg-start')).toHaveLength(8)
  expect(container.querySelector('.pg-start')?.hasAttribute('data-you')).toBe(true)
  expect(screen.getByRole('img', { name: 'Opal, 2' }).tagName).toBe('IMG')
  const neutral = ['Made Up, 2', 'Also Made Up, 2'].map(name => screen.getByRole('img', { name }))
  expect(neutral[0]!.className).toBe(neutral[1]!.className)
  expect(neutral[0]!.textContent).toBe('')
})

test('starts show every water kind, unknown distances and resources past the eighth', () => {
  const water = ['river', 'lake', 'oasis', 'coast', 'none'] as const
  const starts = STARTS.map((start, index) => ({
    ...start,
    from: (['start', 'settler', 'capital'] as const)[index % 3]!,
    water: water[index % water.length]!,
    resources: index
      ? []
      : Array.from({ length: 37 }, (_, at) => ({
          type: at < 36 ? 'RESOURCE_WHEAT' : 'RESOURCE_IRON',
          kind: at < 36 ? ('bonus' as const) : ('strategic' as const),
          distance: Math.min(3, 1 + (at >> 2)),
        })),
    nearestAlly: index ? start.nearestAlly : null,
    nearestEnemy: index ? start.nearestEnemy : null,
    naturalWonder: index ? null : 'FEATURE_CRATER_LAKE',
  }))
  const { container } = show({ ...uploadedGameView(), starts })
  for (const name of ['River', 'Lake', 'Oasis', 'Coast', 'No fresh water'])
    expect(screen.getAllByRole('img', { name }).length).toBeGreaterThan(0)
  const ana = container.querySelector<HTMLElement>(`.pg-start[aria-label="Ana"]`)!
  const rest = within(ana).getByText('+29')
  expect(rest.getAttribute('aria-label')).toContain('Iron, 3')
  expect(within(ana).getByRole('img', { name: 'Crater Lake' })).toBeTruthy()
  expect(ana.querySelector('.pg-start-near')!.textContent).toBe('')
})

test('the mark on a start bar is the median of the starts in that game', () => {
  const starts = STARTS.slice(0, 4).map((start, index) => ({ ...start, food: [10, 20, 30, 40][index]! }))
  const { container } = show({ ...uploadedGameView(), starts })
  const marks = [...container.querySelectorAll<HTMLElement>('.pg-start')].map(
    row => row.querySelector<HTMLElement>('.cu-refbar-mark')!.style.left,
  )
  expect(marks).toEqual(Array.from({ length: 4 }, () => '62.5%'))
})

test('a game read on this computer keeps its starts', () => {
  const report = { coverage: { turns: [], gaps: [], failed: [] }, players: [], events: [], goldTransfers: null }
  expect(localAnalysisView({ ...report, starts: STARTS } as never, String).starts).toEqual(STARTS)
  expect(localAnalysisView(report as never, String)).not.toHaveProperty('starts')
})
