import type { Benchmark, BenchmarkCohort, BenchmarkMode, BenchmarkPoint, PaceMetric, RankBand } from './types'
import type { GameMode } from '@civup/game'
import { ALL_LEADERS, benchmarkChoices, paceComparison } from '@civup/analyzer/pace/benchmarks'

export { ALL_LEADERS } from '@civup/analyzer/pace/benchmarks'

/** Fewer samples than this at a turn leave the comparison uncoloured. */
export const MIN_COHORT = 10
const SOURCES: BenchmarkCohort['source'][] = ['civup', 'archive', 'civgg']

export type PaceTone = 'ahead' | 'even' | 'behind'
export interface PaceQuery {
  army?: BenchmarkCohort['army']
  leader: string
  mode: BenchmarkMode | null
  rankBand: RankBand | null
  speed: string | null
}
export interface PaceComparison {
  metric: PaceMetric
  value: number
  point: BenchmarkPoint | null
  difference: number | null
  tone: PaceTone | null
}
export interface PaceCohortChoice {
  cohort: BenchmarkCohort
  n: number
}

export function benchmarkMode(mode: GameMode | string | null | undefined): BenchmarkMode | null {
  if (mode === '1v1') return 'duel'
  if (mode === '2v2') return 'duo'
  if (mode === '3v3' || mode === '4v4' || mode === '5v5' || mode === '6v6') return 'squad'
  if (mode === 'ffa') return 'ffa'
  return null
}

export function rankBand(tier: string | null | undefined): RankBand | null {
  if (tier === 'tier1') return 'elite'
  if (tier === 'tier2') return 'legion'
  if (tier === 'tier3') return 'gladiator'
  if (tier === 'tier4') return 'squire'
  return null
}

export { comparableBenchmarks } from '@civup/analyzer/pace-review'

/** Green above, red below, gray within the band of the median. No colour for small cohorts. */
export function paceTone(value: number, median: number, n: number): PaceTone | null {
  const { color } = paceComparison(value, { turn: 1, n, p50: median, p25: median, p75: median })
  return color === 'green' ? 'ahead' : color === 'red' ? 'behind' : color === 'gray' ? 'even' : null
}

/** The latest point at or shortly before the turn. */
export function pointAt(points: readonly BenchmarkPoint[], turn: number, maxAge = 2): BenchmarkPoint | null {
  let found: BenchmarkPoint | null = null
  for (const point of points)
    if (point.turn <= turn && turn - point.turn <= maxAge && (!found || point.turn > found.turn)) found = point
  return found
}

function sameCohort(a: BenchmarkCohort, b: BenchmarkCohort) {
  return (
    a.army === b.army &&
    a.leader === b.leader &&
    a.mode === b.mode &&
    a.rankBand === b.rankBand &&
    a.speed === b.speed &&
    a.estimate === b.estimate &&
    (a.basis ?? 'log') === (b.basis ?? 'log') &&
    a.source === b.source
  )
}

/**
 * The narrowest cohort with enough games for most of the shown metrics at this turn: leader, mode and rank, then
 * leader and mode, then leader. Other leaders never stand in for the player's own. The header follows this choice. Without
 * one, the narrowest cohort with any games is used and stays uncoloured.
 */
export function pickCohort(
  benchmarks: readonly Benchmark[],
  query: PaceQuery,
  metrics: readonly PaceMetric[],
  turn: number,
): PaceCohortChoice | null {
  if (!query.speed) return null
  let fallback: PaceCohortChoice | null = null
  const target: BenchmarkCohort = { ...query, speed: query.speed, source: 'civup' }
  const steps = [
    ...(query.army ? [query.mode, null].map(mode => ({ ...target, mode, rankBand: null })) : []),
    ...benchmarkChoices({ ...target, army: undefined }),
  ]
  for (const step of steps) {
    if (step.leader === ALL_LEADERS && query.leader !== ALL_LEADERS) continue
    for (const source of SOURCES) {
      const cohort = { ...step, source }
      const matching = benchmarks.filter(
        benchmark => sameCohort(benchmark.cohort, cohort) && metrics.includes(benchmark.metric),
      )
      const counts = matching
        .map(benchmark => pointAt(benchmark.points, turn, step.army ? 0 : 2)?.n ?? 0)
        .filter(n => n > 0)
      if (!counts.length) continue
      const choice = { cohort: matching[0]!.cohort, n: Math.max(...counts) }
      if (counts.filter(n => n >= MIN_COHORT).length * 2 >= metrics.length) return choice
      if (!step.army) fallback ??= choice
    }
  }
  return fallback
}

function metricSeries(benchmarks: readonly Benchmark[], cohort: BenchmarkCohort, metric: PaceMetric) {
  const exact = benchmarks.find(candidate => candidate.metric === metric && sameCohort(candidate.cohort, cohort))
  if (exact || metric !== 'militaryStrength' || cohort.source !== 'civup' || cohort.army) return exact
  return benchmarks.find(
    ({ cohort: c, metric: key }) =>
      key === metric &&
      c.source === 'civgg' &&
      !c.army &&
      !c.rankBand &&
      c.leader === cohort.leader &&
      c.mode === cohort.mode &&
      c.speed === cohort.speed,
  )
}

/** The cohort's points for one metric, keeping only turns with enough games. */
export function cohortSeries(
  benchmarks: readonly Benchmark[],
  cohort: BenchmarkCohort | null,
  metric: PaceMetric,
): BenchmarkPoint[] {
  if (!cohort) return []
  const benchmark = metricSeries(benchmarks, cohort, metric)
  return benchmark?.points.filter(point => point.n >= MIN_COHORT) ?? []
}

export function comparePace(
  benchmarks: readonly Benchmark[],
  cohort: BenchmarkCohort | null,
  metric: PaceMetric,
  turn: number,
  value: number,
): PaceComparison {
  const benchmark = cohort ? metricSeries(benchmarks, cohort, metric) : undefined
  const point = benchmark ? pointAt(benchmark.points, turn, cohort?.army ? 0 : 2) : null
  if (!point) return { metric, value, point: null, difference: null, tone: null }
  return { metric, value, point, difference: value - point.p50, tone: paceTone(value, point.p50, point.n) }
}
