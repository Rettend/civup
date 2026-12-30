import type { Benchmark, BenchmarkCohort } from '@civup/analyzer/pace/benchmarks'
import { ALL_LEADERS, isTeamMode, shippedCohort } from '@civup/analyzer/pace/benchmarks'
import { readPublic } from './public-data.ts'

const shipped = () => import('virtual:civup/benchmarks')

export type BenchmarkTarget = Omit<BenchmarkCohort, 'source' | 'estimate'>
const cache = new Map<string, { until: number; request: Promise<Benchmark[]> }>()

/** A file that fails to load counts as empty, as in a tab left open across a website update. */
export async function benchmarkReferences() {
  return shipped()
    .then(index => index.referenceFile())
    .then(
      file => file.default,
      () => [],
    )
}

/** The shipped rows for one leader and mode, with the all-leader rows they are compared with. */
async function bundledBenchmarks(
  leader: string,
  mode: BenchmarkCohort['mode'],
  army?: BenchmarkCohort['army'],
): Promise<Benchmark[]> {
  const pool = isTeamMode(mode) ? 'team' : mode
  const keys = army ? [`${pool}-${army}`, `any-${army}`] : [...new Set(['any', mode, pool])].filter(key => key !== null)
  const index = await shipped().catch(() => undefined)
  const names = [...new Set([leader, ALL_LEADERS])]
  const files = await Promise.all(
    keys.map(async key => {
      const lookup = await index?.benchmarkFiles[key]?.().catch(() => undefined)
      return Promise.all(names.map(name => lookup?.default[name]?.().catch(() => undefined)))
    }),
  )
  return files.flat().flatMap(file =>
    (file?.default ?? []).flatMap(([shipped, metric, values]) => {
      const cohort = shippedCohort(shipped, mode)
      return cohort
        ? [{ cohort, metric, points: values.map(([turn, n, p25, p50, p75]) => ({ turn, n, p25, p50, p75 })) }]
        : []
    }),
  )
}

export async function loadBenchmarks(target: BenchmarkTarget, bootstrap?: readonly Benchmark[]): Promise<Benchmark[]> {
  const { leader, mode, rankBand, speed, army } = target
  if (army) {
    const [rows, all] = await Promise.all([
      bootstrap ?? bundledBenchmarks(leader, mode, army),
      loadBenchmarks({ ...target, army: undefined }, bootstrap),
    ])
    const own = rows.filter(
      ({ cohort: c }) => c.army === army && c.speed === speed && (!c.mode || c.mode === mode) && c.leader === leader,
    )
    return [...own, ...all]
  }
  const query = new URLSearchParams({ speed })
  if (mode) query.set('mode', mode)
  if (mode && rankBand) query.set('rankBand', rankBand)
  const path = `/benchmarks/${encodeURIComponent(leader)}?${query}`
  let entry = cache.get(path)
  if (!entry || entry.until <= Date.now()) {
    const request = readPublic<Benchmark[]>(path, AbortSignal.timeout(8000)).then(result => {
      if (result.status !== 'ready' || !Array.isArray(result.data)) {
        cache.delete(path)
        return []
      }
      return result.data.filter(b => b?.cohort?.source === 'civup' && Array.isArray(b.points))
    })
    if (cache.size >= 64) cache.delete(cache.keys().next().value!)
    entry = { until: Date.now() + 300000, request }
    cache.set(path, entry)
  }
  const local = bootstrap ?? (await bundledBenchmarks(leader, mode))
  return [
    ...(await entry.request),
    ...local.filter(
      ({ cohort: c }) =>
        !c.army &&
        (c.source === 'archive' || c.source === 'civgg') &&
        c.speed === speed &&
        (c.leader === leader || c.leader === ALL_LEADERS) &&
        (!c.mode || c.mode === mode) &&
        (!c.rankBand || c.rankBand === rankBand),
    ),
  ]
}
