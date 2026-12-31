import type { Benchmark, CivupPacePlayer, CivupPaceSection, PaceMetric, ShippedCohort } from './pace/index.ts'
import { expect, test } from 'bun:test'
import {
  createCohortFinder,
  paceBasis,
  paceSources,
  paceTarget,
  paceValues,
  referenceFinder,
  timingRows,
} from './pace-review.ts'
import { ALL_LEADERS, shippedCohort } from './pace/index.ts'
import { emptyAnalysisValues } from './postgame-teams.ts'

const player: CivupPacePlayer = {
  slot: 1,
  isHuman: true,
  leader: 'LEADER_EXAMPLE',
  log: [],
  turns: [],
  timings: { campus: 24 },
}
const team: ShippedCohort = {
  mode: 'team',
  leader: player.leader!,
  source: 'civgg',
  speed: 'GAMESPEED_ONLINE',
  rankBand: null,
}
const point = { turn: 24, n: 12, p25: 18, p50: 20, p75: 22 }
const compatible = [
  'cities',
  'population',
  'production',
  'food',
  'science',
  'culture',
  'faith',
  'gold',
  'militaryStrength',
] as const

test('a sparse stats log can fill a missing yield, never gold after upkeep', () => {
  const logged = { ...player, log: [{ turn: 1, metrics: { gold: 80, production: 5 } }] }
  const turns = [{ turn: 1, coverage: 'observed', values: emptyAnalysisValues() }] as const
  expect(paceValues(logged, turns, 'save', 'production')[0]?.value).toBe(5)
  expect(paceValues(logged, turns, 'save', 'gold')[0]?.value).toBeNull()
})

for (const mode of ['duo', 'squad'] as const) {
  const section: CivupPaceSection = { players: [player], speed: team.speed, mode }
  const target = paceTarget(section, player, paceBasis(player), 'civgg')!
  const series = (metric: PaceMetric, leader = team.leader): Benchmark => ({
    cohort: shippedCohort({ ...team, leader }, mode)!,
    metric,
    points: [{ ...point, turn: 23 }],
  })
  const reference = (leader: string) => ({ ...point, cohort: { ...team, leader }, metric: 'campus', turn: null })

  test(`${mode} saves use matching CivGG team rows for comparable metrics and typical turns`, () => {
    const rows = compatible.map(metric => series(metric))
    expect(target.basis).toBe('save')
    expect(paceSources(rows, target)).toEqual(['civgg'])
    expect(
      paceSources(
        rows.map(row => ({ ...row, cohort: { ...row.cohort, source: 'archive' } })),
        target,
      ),
    ).toEqual([])
    const find = createCohortFinder(rows)
    for (const metric of compatible) expect(find(target, metric, 24)?.point).toEqual(point)
    expect(find(target, 'science', 23)).toBeNull()
    expect(find(target, 'gold', 24)?.points).toEqual([point])
    const findReference = referenceFinder([reference(team.leader)], section, rows, target)
    expect(findReference('food', 24)?.p50).toBe(20)
    expect(timingRows(player, findReference, 24)).toMatchObject([
      { id: 'campus', turn: 24, difference: 4, reference: { p50: 20, cohort: { leader: team.leader } } },
    ])
    const missed = { ...player, timings: {} }
    expect(timingRows(missed, findReference, 24)).toEqual([])
    expect(timingRows({ ...missed, districts: [] }, findReference, 24)).toMatchObject([{ id: 'campus', turn: null }])
    const log = paceTarget(section, player, 'log', 'civgg')
    expect(find(log, 'science', 24)?.point).toEqual(point)
    expect(referenceFinder([reference(team.leader)], section, rows, log)('campus', null)?.p50).toBe(20)
  })

  test(`${mode} saves never fall back to another leader or the all-leader pool`, () => {
    const others = [ALL_LEADERS, 'LEADER_OTHER']
    const rows = others.map(leader => series('food', leader))
    expect(paceSources(rows, target)).toEqual([])
    expect(createCohortFinder(rows)(target, 'food', 24)).toBeNull()
    expect(referenceFinder(others.map(reference), section, rows, target)('campus', null)).toBeNull()
  })
}
