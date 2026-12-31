import type { BenchmarkData } from '../src/client/client/pace-review'
import type { CivupPaceSection } from '@civup/analyzer/pace'
import type { PublicExternalGameAnalysis } from '@civup/session/game-archive'
import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, expect, test, vi } from 'vite-plus/test'
import { CIVUP_ANALYSIS_METRICS } from '@civup/analyzer/postgame'
import { compactPublicExternalGameAnalysis } from '@civup/session/game-archive'
import * as benchmarks from '../src/client/client/benchmarks'
import { ExternalGamePage } from '../src/client/client/ExternalGamePage'
import { compareTurn, compareValue, referenceFinder } from '../src/client/client/pace-review'
import { chooseLanguage } from '../src/client/client/preferences'
import { forgetPublicPages } from '../src/client/client/public-data'

const metadata = {
  archiveKind: 'external',
  gameId: 'sample-pace',
  completion: 'uploader-attested',
  contributedAt: Date.UTC(2026, 0, 1),
} as const
const TURNS = Array.from({ length: 10 }, (_, index) => index + 1)
const values = (production: number) =>
  Object.fromEntries(
    Object.keys(CIVUP_ANALYSIS_METRICS).map(key => [key, key === 'production' ? production : null]),
  ) as PublicExternalGameAnalysis['slots'][number]['turns'][number]['values']
const speed = 'GAMESPEED_ONLINE'
const pace: CivupPaceSection = {
  speed,
  mode: 'duel',
  players: [
    {
      slot: 0,
      leader: 'LEADER_SAMPLE_ONE',
      isHuman: true,
      log: TURNS.map(turn => ({ turn, metrics: { production: 10 + turn, science: 5, food: turn === 5 ? 2 : 4 } })),
      turns: TURNS.map(turn => ({
        turn,
        mines: 0,
        buildersBuilt: null,
        builderChargesUsed: null,
        productionPerCitizen: null,
        productionSource: null,
      })),
      timings: { firstSettler: 8, secondCity: 25 },
      districts: [],
    },
    {
      slot: 4,
      leader: 'LEADER_SAMPLE_TWO',
      isHuman: true,
      log: [],
      turns: TURNS.map(turn => ({
        turn,
        mines: 0,
        buildersBuilt: null,
        builderChargesUsed: null,
        productionPerCitizen: null,
        productionSource: null,
      })),
      timings: {},
    },
  ],
}
function report(pace: CivupPaceSection, turnValues = values): PublicExternalGameAnalysis {
  return {
    ...metadata,
    schemaVersion: 1,
    status: 'completed',
    analysisVersion: 1,
    metrics: CIVUP_ANALYSIS_METRICS,
    coverage: { state: 'partial', wholeMatch: 'unknown', turns: TURNS, gaps: [], failedCaptures: 0 },
    slots: [0, 4].map(slot => ({
      slot,
      team: null,
      identity: 'unverified' as const,
      turns: TURNS.map(turn => ({ turn, coverage: 'observed' as const, values: turnValues(turn * 3) })),
    })),
    events: [],
    pace,
    performance: { status: 'unavailable', reason: 'not-calibrated' },
  }
}
const cohort = (leader: string, source: 'archive' | 'civgg') => ({
  leader,
  mode: 'duel' as const,
  rankBand: null,
  speed,
  source,
})
const series = (n: number, p50: number) => TURNS.map(turn => ({ turn, n, p25: p50 - 2, p50, p75: p50 + 2 }))
const reference = (metric: string, turn: number | null, p50: number) => ({
  cohort: cohort('*', 'archive'),
  metric,
  turn,
  n: 12,
  p25: p50 - 1,
  p50,
  p75: p50 + 1,
})
const data: BenchmarkData = {
  benchmarks: [
    { cohort: cohort('LEADER_SAMPLE_ONE', 'archive'), metric: 'production', points: series(12, 10) },
    { cohort: cohort('LEADER_SAMPLE_ONE', 'archive'), metric: 'science', points: series(5, 5) },
    { cohort: cohort('LEADER_SAMPLE_ONE', 'civgg'), metric: 'production', points: series(30, 25) },
  ],
  references: [
    reference('firstSettler', null, 10),
    reference('secondCity', null, 20),
    reference('currency', null, 9),
    reference('food', 5, 4),
  ],
}

function open(search: string, section = pace, served = data.benchmarks, turnValues = values) {
  chooseLanguage('en')
  flush()
  vi.spyOn(benchmarks, 'loadBenchmarks').mockResolvedValue(served)
  vi.spyOn(benchmarks, 'benchmarkReferences').mockResolvedValue(data.references)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      Response.json(
        String(input).endsWith('/analysis')
          ? JSON.parse(JSON.stringify(compactPublicExternalGameAnalysis(report(section, turnValues))))
          : { ...metadata, files: [], nextCursor: null },
      ),
    ),
  )
  window.history.replaceState(null, '', `/games/${metadata.gameId}${search}`)
  const Router = createRouter({ routes: [{ path: '/games/:gameId', component: ExternalGamePage }] })
  return render(() => <Router />)
}

const verdicts = (container: Element) =>
  Object.fromEntries(
    [...container.querySelectorAll('.pg-verdicts dt')].map(label => [
      label.textContent,
      [...label.nextElementSibling!.children].map(pill => pill.textContent),
    ]),
  )

afterEach(() => {
  forgetPublicPages()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test('findings prefer a matching historical cohort and use human medians only for missing points', () => {
  const player = pace.players[0]!
  const section = {
    ...pace,
    players: [
      player,
      { ...player, slot: 1, log: [{ turn: 5, metrics: { production: 19, food: 6 } }] },
      { ...player, slot: 2, isHuman: false },
    ],
  }
  const target = { ...cohort(player.leader!, 'archive'), rankBand: 'elite' as const }
  const find = referenceFinder([], section, data.benchmarks, target)
  expect(find('production', 5)).toMatchObject({ p50: 10, n: 12, cohort: { rankBand: null } })
  expect(find('food', 5)).toMatchObject({ p50: 4, n: 2, cohort: null })
  expect(find('food', 6)).toBeNull()
})

test('team games compare timings with pooled team games of the same leader', () => {
  const player = pace.players[0]!
  const team = (leader: string, p50: number) => ({
    ...reference('campus', null, p50),
    cohort: { ...cohort(leader, 'civgg'), mode: 'team' as const },
    p75: null,
  })
  const references = [team('LEADER_OTHER', 20), team(player.leader!, 35)]
  const find = (mode: 'duel' | 'duo' | 'squad') =>
    referenceFinder(references, { ...pace, mode }, [], { ...cohort(player.leader!, 'civgg'), mode })('campus', null)
  expect(find('duo')).toMatchObject({ p50: 35, cohort: { mode: 'duo', pooled: true } })
  expect(find('squad')).toMatchObject({ p50: 35, cohort: { mode: 'squad', pooled: true } })
  expect(find('duel')).toBeNull()
})

test('duels prefer their own leader, then every leader, and never another one', () => {
  const player = pace.players[0]!
  const of = (leader: string, p50: number) => ({ ...reference('campus', null, p50), cohort: cohort(leader, 'archive') })
  const find = (references: BenchmarkData['references']) =>
    referenceFinder(references, pace, [], cohort(player.leader!, 'archive'))('campus', null)
  expect(find([of('*', 30), of(player.leader!, 35)])).toMatchObject({ p50: 35 })
  expect(find([of('LEADER_OTHER', 20), of('*', 30)])).toMatchObject({ p50: 30 })
  expect(find([of('LEADER_OTHER', 20)])).toBeNull()
})

test('pace colours follow the median band and stay off below ten games', () => {
  const point = { turn: 10, n: 12, p25: 8, p50: 10, p75: 12 }
  expect(compareValue(10.5, point)).toEqual({ difference: 0.5, color: 'gray' })
  expect(compareValue(10.75, point)?.color).toBe('gray')
  expect(compareValue(10.76, point)?.color).toBe('green')
  expect(compareValue(9, point)).toEqual({ difference: -1, color: 'red' })
  expect(compareValue(20, { ...point, n: 9 })).toEqual({ difference: 10, color: null })
  expect(compareTurn(8, 10)).toBe('green')
  expect(compareTurn(10, 10)).toBe('gray')
  expect(compareTurn(12, 10)).toBe('red')
  expect(compareTurn(null, 10)).toBeNull()
})

test('the review compares the stats log with the cohort band, timings and verdicts', async () => {
  const view = open('?turn=10&paceSource=archive')
  await waitFor(() => expect(screen.getAllByRole('img', { name: /12 games$/ }).length).toBeGreaterThan(0))
  const chart = (metric: string) => view.container.querySelector(`.pg-chart[data-metric="${metric}"]`)!
  expect(chart('production').querySelector('.cu-chart-band')).toBeTruthy()
  const production = chart('production').querySelector('.cu-delta')
  expect(production?.textContent).toBe('+10')
  expect(production?.getAttribute('data-tone')).toBe('good')
  expect(chart('production').querySelector('.cu-cell-caption')?.textContent).toBe('Production, typical 10')
  expect(chart('science').querySelector('.cu-delta')).toBeNull()
  expect(chart('science').querySelector('.cu-cell-caption')?.textContent).toBe('Science')
  expect(view.container.querySelector('.pg-game')?.textContent).toContain('Turn 10')
  expect(view.container.querySelector('.pg-timings .cu-cohort')?.textContent).toContain('All leaders')
  expect(screen.getByRole('combobox', { name: 'Compare with' })).toBeTruthy()

  const timeline = screen.getByRole('group', { name: 'Your timings against typical turns' })
  const settler = within(timeline).getByRole('img', { name: 'First Settler' }).closest('.cu-tl-item')!
  expect(settler.querySelector('.cu-tl-turn')?.getAttribute('data-tone')).toBe('good')
  const second = within(timeline).getByRole('img', { name: 'Second city' }).closest('.cu-tl-item')!
  expect(second.querySelector('.cu-tl-turn')?.getAttribute('data-tone')).toBe('bad')
  expect(view.container.querySelector('.pg-missed')?.textContent).toContain('Currency')

  expect(settler.querySelector('.cu-tl-name')?.textContent).toBe('First Settler')

  expect(verdicts(view.container)).toEqual({
    'Went well': ['High production T10', 'Early First Settler T8'],
    'Work on': ['Low food T5', 'Late Second city T25'],
  })
  expect(view.container.querySelector('.pg-detail')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Low food T5' }))
  flush()
  const food = screen.getByRole('region', { name: 'Low food T5' })
  expect(food.querySelector('.cu-cohort')?.textContent).toContain('12')
  expect(within(food).getByText('\u22122')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Low food T5' }).getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: 'Late Second city T25' }))
  flush()
  expect(screen.queryByRole('region', { name: 'Low food T5' })).toBeNull()
  expect(screen.getByRole('region', { name: 'Late Second city T25' }).querySelector('.cu-tl')).toBeTruthy()
  expect(view.container.querySelectorAll('.pg-board .pg-board-row:not(.pg-board-header)')).toHaveLength(2)
  const late = [...view.container.querySelectorAll('.cu-kw')].filter(pill => pill.textContent?.startsWith('Late '))
  expect(late.length).toBeGreaterThan(0)
  expect(late.every(pill => pill.getAttribute('data-tone') === 'bad')).toBe(true)
})

test('names of close timings go on separate lines and stay inside the row', async () => {
  const WIDTH = 200
  const width = (element: HTMLElement) =>
    element.classList.contains('cu-tl-name') ? element.textContent!.length * 6 : WIDTH
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(WIDTH)
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return width(this)
  })
  vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) {
    return (Number.parseFloat(this.style.left) / 100) * WIDTH
  })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly resized: (entries: []) => void) {}
      observe() {
        queueMicrotask(() => this.resized([]))
      }
      disconnect() {}
    },
  )
  const player = pace.players[0]!
  const timings = { firstSettler: 1, firstBuilder: 5, secondCity: 9, thirdCity: 10 }
  const view = open('?turn=10', { ...pace, players: [{ ...player, timings }, pace.players[1]!] })
  const rows = await waitFor(() => {
    const found = [...view.container.querySelectorAll<HTMLElement>('.pg-timings .cu-tl-row')]
    expect(found[0]?.style.getPropertyValue('--lines')).toBeTruthy()
    return found
  })
  const placed = rows.map(row =>
    [...row.querySelectorAll<HTMLElement>('.cu-tl-name')].map(name => {
      const left =
        name.parentElement!.offsetLeft - width(name) / 2 + Number.parseFloat(name.style.getPropertyValue('--shift'))
      return { line: name.style.getPropertyValue('--line'), left, right: left + width(name) }
    }),
  )
  expect(placed.flat()).toHaveLength(4)
  expect(placed.flat().some(name => name.line !== '0')).toBe(true)
  for (const names of placed) {
    for (const [index, name] of names.entries()) {
      expect(name.left).toBeGreaterThanOrEqual(0)
      expect(name.right).toBeLessThanOrEqual(WIDTH)
      for (const other of names.slice(index + 1).filter(entry => entry.line === name.line))
        expect(name.right <= other.left || other.right <= name.left).toBe(true)
    }
  }
})

/** The first player's log up to a turn, with the first city in the given turn. */
const shortened = (last: number, founded: number): CivupPaceSection => ({
  ...pace,
  players: pace.players.map(player => ({
    ...player,
    log: player.log
      .filter(row => row.turn <= last)
      .map(row => ({ ...row, metrics: { ...row.metrics, cities: Number(row.turn >= founded) } })),
    turns: player.turns.filter(row => row.turn <= last),
    timings: Object.fromEntries(Object.entries(player.timings).filter(([, turn]) => turn <= last)),
  })),
})

test('a recording that ends before turn ten has no verdicts but still compares yields', async () => {
  const view = open('?turn=10&paceSource=archive', shortened(9, 1))
  await waitFor(() => expect(view.container.querySelector('.pg-chart .cu-delta')?.textContent).toBe('+9'))
  expect(view.container.querySelector('.cu-kw')).toBeNull()
  expect(view.container.querySelector('.pg-detail')).toBeNull()
})

test('a turn before the first city is not judged', async () => {
  const view = open('?turn=10&paceSource=archive', shortened(10, 11))
  await waitFor(() => expect(view.container.querySelector('.pg-chart .cu-chart-band')).toBeTruthy())
  expect(view.container.querySelector('.pg-chart .cu-delta')).toBeNull()
  expect(verdicts(view.container)).toEqual({ 'Went well': ['Early First Settler T8'] })
})

test('a player without a stats log is never compared with log benchmarks', async () => {
  const view = open('?turn=10&pacePlayer=4')
  await waitFor(() => expect(screen.getByText('No similar games to compare with yet')).toBeTruthy())
  expect(view.container.querySelectorAll('.pg-chart').length).toBeGreaterThan(0)
  expect(view.container.querySelector('.pg-chart .cu-chart-band')).toBeNull()
  expect(view.container.querySelector('.pg-chart .cu-delta')).toBeNull()
})

function openGold(source: 'archive' | 'civgg', goldIncome: number, maintenance: number, typical: number) {
  const player = pace.players[0]!
  const section = {
    ...pace,
    players: [
      { ...player, log: player.log.map(row => ({ ...row, metrics: { ...row.metrics, gold: 200 } })) },
      pace.players[1]!,
    ],
  }
  const gold = { cohort: cohort('LEADER_SAMPLE_ONE', source), metric: 'gold' as const, points: series(12, typical) }
  return open(`?turn=10&paceSource=${source}`, section, [...data.benchmarks, gold], turn => ({
    ...values(turn),
    goldIncome,
    maintenance,
  }))
}

const goldChart = (view: ReturnType<typeof open>) => view.container.querySelector('.pg-chart[data-metric="gold"]')!
const goldKeywords = (view: ReturnType<typeof open>) =>
  [...view.container.querySelectorAll('.cu-kw')].map(pill => pill.textContent!).filter(text => /gold/i.test(text))

test.each([
  ['CivGG', 'civgg', true],
  ['archived', 'archive', false],
] as const)(
  'gold after upkeep, from the save, is compared with %s games only if theirs is too',
  async (_, source, compared) => {
    const view = openGold(source, 200, 196, 50)
    await waitFor(() => expect(view.container.querySelector('.pg-chart .cu-chart-band')).toBeTruthy())
    expect(goldChart(view).textContent).toContain('4')
    expect(goldChart(view).textContent).not.toContain('200')
    expect(!!goldChart(view).querySelector('.cu-delta')).toBe(compared)
    expect(!!goldChart(view).querySelector('.cu-chart-band')).toBe(compared)
    expect(goldKeywords(view).length > 0).toBe(compared)
  },
)

test('a smaller loss than typical is shown ahead but not praised', async () => {
  const view = openGold('civgg', 10, 40, -60)
  await waitFor(() => expect(goldChart(view).querySelector('.cu-delta')).toBeTruthy())
  expect(goldChart(view).querySelector('.cu-delta')!.textContent).toBe('+30')
  expect(goldKeywords(view)).toEqual([])
})
