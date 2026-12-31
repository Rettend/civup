import type { Benchmark, LivePace } from '../src/client/client/pace/types'
import { cleanup, fireEvent, render, screen, within } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, expect, test } from 'vitest'
import {
  benchmarkMode,
  cohortSeries,
  comparePace,
  comparableBenchmarks,
  paceTone,
  pickCohort,
} from '../src/client/client/pace/benchmarks'
import { PaceCard } from '../src/client/client/pace/PaceCard'
import { ownRankBand } from '../src/client/client/pace/rank-band'

afterEach(cleanup)

const LEADER = 'LEADER_ELEANOR_ENGLAND'

function pace(turn: number, metrics: LivePace['rows'][number]['metrics']): LivePace {
  return {
    status: 'ready',
    leader: LEADER,
    civilization: 'CIVILIZATION_ENGLAND',
    speed: 'GAMESPEED_ONLINE',
    sessionId: null,
    updatedAt: 1,
    rows: [{ turn, metrics }],
  }
}

function benchmark(
  metric: Benchmark['metric'],
  p50: number,
  n: number,
  turn: number,
  cohort: Partial<Benchmark['cohort']> = {},
): Benchmark {
  return {
    metric,
    cohort: {
      leader: LEADER,
      mode: 'duel',
      rankBand: 'gladiator',
      speed: 'GAMESPEED_ONLINE',
      source: 'civup',
      ...cohort,
    },
    points: [{ turn, n, p25: p50 - Math.abs(p50) * 0.2, p50, p75: p50 + Math.abs(p50) * 0.2 }],
  }
}

function card(props: { pace: LivePace | null; benchmarks: Benchmark[] }) {
  return render(() => (
    <PaceCard
      pace={props.pace}
      benchmarks={props.benchmarks}
      mode="duel"
      rankBand="gladiator"
      leader={() => ({ name: 'Eleanor of Aquitaine (England)' })}
    />
  ))
}

function row(metric: string) {
  return document.querySelector<HTMLElement>(`[data-metric="${metric}"]`)!
}

const cohort = (name: string) => screen.getByRole('img', { name })

test('rows are green above the median, gray on pace and red below, with the signed difference', () => {
  card({
    pace: pace(40, { cities: 6, population: 20, science: 37, culture: 30, production: 40, gold: 18, faith: 4 }),
    benchmarks: [
      benchmark('cities', 5, 34, 40),
      benchmark('population', 20, 34, 40),
      benchmark('science', 40, 34, 40),
      benchmark('culture', 25, 34, 40),
      benchmark('production', 40, 34, 40),
      benchmark('gold', 20, 34, 40),
      benchmark('faith', 4, 34, 40),
    ],
  })
  expect(cohort('Eleanor of Aquitaine (England), Duel, Gladiator, 34 games')).toBeTruthy()
  expect(row('cities').dataset.tone).toBe('ahead')
  expect(within(row('cities')).getByText('+1')).toBeTruthy()
  expect(row('population').dataset.tone).toBe('even')
  expect(within(row('population')).getByText('0')).toBeTruthy()
  expect(row('science').dataset.tone).toBe('even')
  expect(within(row('science')).getByText('−3')).toBeTruthy()
  // Uploaded games' gold is from before upkeep, so it has no tone, bar, difference or median.
  expect(row('gold').dataset.tone).toBeUndefined()
  expect(row('gold').textContent).toBe('18–')
  expect(row('gold').querySelector('.cu-refbar, .cu-delta')).toBeNull()
  expect(screen.getByLabelText('2 above the median')).toBeTruthy()
  expect(screen.getByLabelText('0 below the median')).toBeTruthy()
})

test('small early values are coloured from the first turns and read as whole differences', () => {
  card({
    pace: pace(3, { production: 4, population: 1 }),
    benchmarks: [benchmark('production', 3, 12, 3), benchmark('population', 1, 12, 3)],
  })
  expect(screen.getByLabelText('Turn 3').textContent).toBe('T3')
  expect(row('production').dataset.tone).toBe('ahead')
  expect(within(row('production')).getByText('+1')).toBeTruthy()
  expect(row('population').dataset.tone).toBe('even')
})

test('cohorts with fewer than ten games show the numbers without colour', () => {
  card({
    pace: pace(30, { cities: 5, science: 20 }),
    benchmarks: [benchmark('cities', 3, 6, 30), benchmark('science', 30, 6, 30)],
  })
  expect(cohort('Eleanor of Aquitaine (England), Duel, Gladiator, 6 games')).toBeTruthy()
  expect(row('cities').dataset.tone).toBeUndefined()
  expect(within(row('cities')).getByText('+2')).toBeTruthy()
  expect(row('science').dataset.tone).toBeUndefined()
})

test('a missing rank cohort falls back to the leader in the mode, then to the leader', () => {
  const metrics = ['cities', 'science'] as const
  const query = { leader: LEADER, mode: 'duel' as const, rankBand: 'elite' as const, speed: 'GAMESPEED_ONLINE' }
  const byMode = metrics.map(metric => benchmark(metric, 3, 20, 30, { rankBand: null }))
  const byLeader = metrics.map(metric => benchmark(metric, 3, 50, 30, { mode: null, rankBand: null }))
  expect(pickCohort([...byLeader, ...byMode], query, metrics, 30)?.cohort).toMatchObject({
    mode: 'duel',
    rankBand: null,
  })
  expect(pickCohort(byLeader, query, metrics, 30)?.cohort).toMatchObject({ mode: null, rankBand: null })
  const allLeaders = metrics.map(metric => benchmark(metric, 3, 80, 30, { leader: '*', rankBand: null }))
  expect(pickCohort(allLeaders, query, metrics, 30)).toBeNull()
  expect(pickCohort(allLeaders, { ...query, leader: '*' }, metrics, 30)).toMatchObject({
    cohort: { leader: '*' },
    n: 80,
  })
  const archive = metrics.map(metric => benchmark(metric, 3, 40, 30, { source: 'archive', rankBand: 'elite' }))
  const thin = metrics.map(metric => benchmark(metric, 3, 4, 30, { rankBand: 'elite' }))
  expect(pickCohort([...thin, ...archive], query, metrics, 30)?.cohort.source).toBe('archive')
  expect(benchmarkMode('2v2')).toBe('duo')
  expect(paceTone(0, 0, 30)).toBe('even')
})

test('leader comparisons beat all-leader averages across sources, including standalone games', () => {
  const query = { leader: LEADER, mode: 'duel' as const, rankBand: null, speed: 'GAMESPEED_ONLINE' }
  const archive = benchmark('culture', 10, 80, 30, { leader: '*', source: 'archive', rankBand: null })
  const pooled = benchmark('culture', 20, 50, 30, { mode: null, source: 'civgg', rankBand: null })
  const duel = benchmark('culture', 15, 12, 30, { source: 'civgg', rankBand: null })
  const rows = [archive, pooled, duel]
  expect(pickCohort(rows, query, ['culture'], 30)?.cohort).toEqual(duel.cohort)
  expect(pickCohort(rows, { ...query, mode: null }, ['culture'], 30)?.cohort).toEqual(pooled.cohort)
  expect(pickCohort([archive, pooled], query, ['culture'], 30)?.cohort).toEqual(pooled.cohort)
})

test('army comparisons fall back to all games with this leader, never to other leaders', () => {
  const query = { leader: LEADER, speed: 'GAMESPEED_ONLINE', mode: 'duel', rankBand: 'elite', army: 'war' } as const
  const own = benchmark('science', 80, 10, 60, { army: 'war', rankBand: null, source: 'civgg' })
  const all = benchmark('science', 70, 100, 60, { rankBand: null, source: 'civgg' })
  const wrong = [
    benchmark('science', 40, 100, 60, { ...own.cohort, leader: '*' }),
    benchmark('science', 50, 100, 60, { ...own.cohort, army: 'freesim' }),
    benchmark('science', 60, 100, 60, { ...own.cohort, mode: 'duo' }),
  ]
  const pick = (rows: Benchmark[]) => pickCohort(rows, query, ['science'], 60)?.cohort
  expect(pick([...wrong, all, own])).toEqual(own.cohort)
  own.points[0]!.n = 9
  expect(pick([...wrong, all, own])).toEqual(all.cohort)
  own.points[0]!.n = 12
  own.points[0]!.turn = 59
  expect(pick([...wrong, own])).toBeUndefined()
  expect(pick([...wrong, all, own])).toEqual(all.cohort)
})
test('without benchmarks the card still shows the numbers', () => {
  card({ pace: pace(12, { cities: 2 }), benchmarks: [] })
  expect(screen.getByText('No games to compare yet')).toBeTruthy()
  expect(within(row('cities')).getByText('2')).toBeTruthy()
})

test('a row opens the curve so far against the typical range', () => {
  const live = pace(40, { science: 37 })
  live.rows.unshift({ turn: 20, metrics: { science: 12 } })
  card({ pace: live, benchmarks: [benchmark('science', 40, 34, 40)] })
  const button = within(row('science')).getByRole('button', { name: 'Science 37, Median 40' })
  expect(button.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(button)
  flush()
  expect(button.getAttribute('aria-expanded')).toBe('true')
  expect(row('science').querySelector('.pace-curve svg')).toBeTruthy()
  fireEvent.click(button)
  flush()
  expect(row('science').querySelector('.pace-curve')).toBeNull()
})

test('the overlay shows each number with its difference in two columns', () => {
  render(() => (
    <PaceCard
      compact
      pace={pace(40, { cities: 6, gold: 18 })}
      benchmarks={[benchmark('cities', 5, 34, 40), benchmark('gold', 20, 34, 40)]}
      mode="duel"
      rankBand="gladiator"
      leader={() => ({ name: 'Eleanor of Aquitaine (England)' })}
    />
  ))
  expect(within(row('cities')).getByText('+1')).toBeTruthy()
  expect(row('gold').dataset.tone).toBeUndefined()
  expect(row('gold').textContent).toBe('18')
  expect(row('gold').querySelector('.cu-refbar, .cu-delta')).toBeNull()
})

test.each([
  ['after upkeep', 4, '4'],
  ['below zero', -28, '-28'],
  ['unknown', undefined, '–'],
])('gold %s and missing numbers keep their place in the overlay pairs', (_, gold, shown) => {
  render(() => (
    <PaceCard
      compact
      pace={pace(40, { cities: 6, gold, faith: 4 })}
      benchmarks={[benchmark('gold', 200, 34, 40)]}
      mode="duel"
      rankBand="gladiator"
      leader={() => ({ name: 'Eleanor of Aquitaine (England)' })}
    />
  ))
  expect([...document.querySelectorAll<HTMLElement>('.pace-grid > li')].map(item => item.dataset.metric)).toEqual([
    'food',
    'production',
    'culture',
    'science',
    'gold',
    'faith',
    'population',
    'cities',
    'militaryStrength',
  ])
  expect(row('gold').textContent).toBe(shown)
  // Gold games alone don't make a cohort.
  expect(screen.getByText('No games to compare yet')).toBeTruthy()
})

test.each([
  ['CivGG', 'civgg', true],
  ['uploaded', 'civup', false],
] as const)('gold is compared with %s games only if their gold is after upkeep', (_, source, compared) => {
  card({
    pace: pace(40, { cities: 6, gold: 18 }),
    benchmarks: [benchmark('cities', 20, 34, 40, { source }), benchmark('gold', 20, 34, 40, { source })],
  })
  expect(row('gold').dataset.tone).toBe(compared ? 'behind' : undefined)
  expect(screen.getByLabelText(`${compared ? 2 : 1} below the median`)).toBeTruthy()
  fireEvent.click(within(row('gold')).getByRole('button'))
  flush()
  expect(!!row('gold').querySelector('.cu-chart-band')).toBe(compared)
})

test('gold from a source not known to be after upkeep is left out', () => {
  const sources = ['civgg', 'archive', 'civup', undefined] as Benchmark['cohort']['source'][]
  const kept = comparableBenchmarks(sources.map(source => benchmark('gold', 20, 34, 40, { source })))
  expect(kept.map(entry => entry.cohort.source)).toEqual(['civgg'])
})

test('losing gold against a typical loss fills the bar short of the median', () => {
  card({ pace: pace(40, { gold: -28 }), benchmarks: [benchmark('gold', -10, 34, 40, { source: 'civgg' })] })
  expect(row('gold').dataset.tone).toBe('behind')
  expect(within(row('gold')).getByText('−18')).toBeTruthy()
  const at = (part: string, side: 'width' | 'left') =>
    parseFloat(row('gold').querySelector<HTMLElement>(part)!.style[side])
  expect(at('.cu-refbar-fill', 'width')).toBeLessThan(at('.cu-refbar-mark', 'left'))
})

test('an opened gold row draws the own curve without a typical range', () => {
  const live = pace(40, { gold: -3 })
  live.rows.unshift({ turn: 20, metrics: { gold: 9 } })
  card({ pace: live, benchmarks: [benchmark('cities', 5, 34, 40), benchmark('gold', 20, 34, 40)] })
  fireEvent.click(within(row('gold')).getByRole('button', { name: 'Gold -3' }))
  flush()
  expect(row('gold').querySelector('.pace-curve svg')).toBeTruthy()
  expect(row('gold').querySelector('.cu-chart-band')).toBeNull()
})

test('missing logs and an unknown player say what happened', () => {
  const empty = (status: LivePace['status']): LivePace => ({ ...pace(1, {}), status, rows: [] })
  card({ pace: empty('noLogs'), benchmarks: [] })
  expect(screen.getByText("Civ is not saving game statistics. Turn on Civ's game logs in Settings.")).toBeTruthy()
  cleanup()
  card({ pace: empty('ambiguous'), benchmarks: [] })
  expect(screen.getByText('Another player has your civilization, so your numbers cannot be shown.')).toBeTruthy()
  expect(document.querySelector('[data-metric]')).toBeNull()
})

test('the own rank band comes from the mode rank, then the overall role', () => {
  const lobbyEntry = { balanceRating: { modeRank: { tier: 'tier1' } }, rankedRole: { tier: 'tier3' } }
  expect(ownRankBand({ lobbyEntry, modeRank: { tier: 'tier2' } })).toBe('elite')
  expect(ownRankBand({ lobbyEntry: { rankedRole: { tier: 'tier3' } }, modeRank: { tier: 'tier2' } })).toBe('legion')
  expect(ownRankBand({ lobbyEntry: { rankedRole: { tier: 'tier3' } }, modeRank: null })).toBe('gladiator')
  expect(ownRankBand({ lobbyEntry: { rankedRole: { tier: 'tier5' } } })).toBeNull()
  expect(ownRankBand({})).toBeNull()
})

test('a ranked server comparison borrows only strength from the same leader and mode', () => {
  const served = benchmark('science', 80, 14, 60)
  const local = { source: 'civgg', rankBand: null } as const
  const rows = [
    served,
    benchmark('militaryStrength', 500, 23, 60, { ...local, mode: null }),
    benchmark('militaryStrength', 400, 22, 60, { ...local, leader: '*' }),
    benchmark('militaryStrength', 350, 18, 60, { ...local, army: 'war' }),
    benchmark('militaryStrength', 240, 15, 60, local),
    benchmark('science', 99, 15, 60, local),
  ]
  expect(comparePace(rows, served.cohort, 'science', 60, 90).difference).toBe(10)
  expect(comparePace(rows, served.cohort, 'militaryStrength', 60, 250).difference).toBe(10)
  expect(cohortSeries(rows, served.cohort, 'militaryStrength').map(p => p.p50)).toEqual([240])
  expect(comparePace(rows, { ...served.cohort, mode: 'duo' }, 'militaryStrength', 60, 250).point).toBeNull()
})
