import type { BenchmarkData } from './pace-review.ts'
import type { Benchmark, BenchmarkCohort, PaceMetric, ShippedCohort } from './pace/types.ts'
import type { BenchmarksAnswer, Comparison, RequestFor } from './query-types.ts'
import { ALL_LEADERS, benchmarkLookup, shippedCohort } from './pace/benchmarks.ts'
import { check, list, page, range } from './query-page.ts'
import { BENCHMARK_METRICS } from './query-types.ts'

type Packed = [ShippedCohort, PaceMetric, [number, number, number, number, number][]]
export interface BenchmarkBundle {
  series: Packed[]
  references: BenchmarkData['references']
}

function replayBenchmarks(): BenchmarkBundle {
  try {
    // oxlint-disable-next-line typescript/no-require-imports -- Bun embeds optional files in a guarded require.
    return require('../../../.local/game-data/benchmark-data.json')
  } catch {
    return { series: [], references: [] }
  }
}

export async function bundled(
  leader: string,
  mode: BenchmarkCohort['mode'],
  army?: BenchmarkCohort['army'],
  data = replayBenchmarks(),
): Promise<BenchmarkData> {
  const benchmarks: Benchmark[] = []
  for (const [shipped, metric, points] of data.series) {
    const cohort = shippedCohort(shipped, mode)
    if (!cohort || cohort.army !== army) continue
    if (cohort.leader !== leader && cohort.leader !== ALL_LEADERS) continue
    benchmarks.push({ cohort, metric, points: points.map(([turn, n, p25, p50, p75]) => ({ turn, n, p25, p50, p75 })) })
  }
  return { benchmarks, references: data.references }
}

export function comparison(c: BenchmarkCohort): Comparison {
  return {
    leader: c.leader,
    mode: c.mode,
    army: c.army ?? 'all',
    speed: c.speed,
    source: c.source,
    basis: c.basis ?? 'log',
  }
}

export async function queryBenchmarks(
  input: RequestFor<'benchmarks'>['input'],
  data?: BenchmarkBundle,
): Promise<BenchmarksAnswer> {
  const { leader = ALL_LEADERS, mode, army = 'all' } = input
  check(typeof leader === 'string' && (leader === ALL_LEADERS || /^LEADER_[A-Z0-9_]{1,96}$/.test(leader)))
  check(['duel', 'duo', 'squad', 'ffa'].includes(mode) && ['all', 'freesim', 'war'].includes(army))
  const metrics = list(input.metrics, BENCHMARK_METRICS, 'unknown_metric')
  const inRange = range(input)
  const target: BenchmarkCohort = {
    leader,
    mode,
    rankBand: null,
    source: 'civgg',
    speed: 'GAMESPEED_ONLINE',
    army: army === 'all' ? undefined : army,
  }
  const { benchmarks } = await bundled(leader, mode, target.army, data)
  const lookup = benchmarkLookup(benchmarks)
  const turns = new Set<number>()
  for (const b of benchmarks) {
    if (b.cohort.source === target.source && b.cohort.speed === target.speed)
      for (const p of b.points) if (inRange(p.turn)) turns.add(p.turn)
  }
  return page(
    [...turns].sort((a, b) => a - b),
    input,
    (slice, next) => ({
      rows: slice.map(turn => ({
        turn,
        metrics: Object.fromEntries(
          metrics.map(metric => {
            const hit = lookup(target, metric, turn)
            if (!hit) return [metric, null]
            const { n, p25, p50, p75 } = hit.point
            return [metric, { n, p25, p50, p75, games: comparison(hit.cohort) }]
          }),
        ),
      })),
      next,
    }),
  )
}
