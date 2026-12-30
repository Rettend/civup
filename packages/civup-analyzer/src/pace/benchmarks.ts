import type { Benchmark, BenchmarkSample, BenchmarkCohort, PaceMetric, ShippedCohort } from './types.ts'
import { PACE_METRICS } from './types.ts'
export * from './types.ts'
export * from './army.ts'

export function inferPaceMode(teams: readonly (number | null)[]): BenchmarkCohort['mode'] {
  if (teams.length < 2 || teams.includes(null)) return null
  const groups = Map.groupBy(teams, id => id)
  if (groups.size === teams.length) return teams.length === 2 ? 'duel' : 'ffa'
  if (groups.size < 2 || [...groups.values()].some(t => t.length !== teams.length / groups.size)) return null
  return teams.length / groups.size === 2 ? 'duo' : 'squad'
}

export const isTeamMode = (mode: string | null) => mode === 'duo' || mode === 'squad'

/** A shipped cohort as the mode reads it, or null when it covers other games. */
export function shippedCohort(cohort: ShippedCohort, mode: BenchmarkCohort['mode']): BenchmarkCohort | null {
  if (cohort.mode === 'team') return isTeamMode(mode) ? { ...cohort, mode, pooled: true } : null
  return cohort.mode === null || cohort.mode === mode ? { ...cohort, mode: cohort.mode } : null
}

/** A shipped reference's cohort as this game reads it. Only duels and FFA also use the whole mode. */
export function referenceCohort(
  shipped: ShippedCohort,
  game: { leader?: string | null; mode: BenchmarkCohort['mode']; speed: string | null },
): BenchmarkCohort | null {
  const cohort = shippedCohort(shipped, game.mode)
  if (!cohort || cohort.mode !== game.mode || cohort.speed !== game.speed) return null
  if (cohort.leader === game.leader) return cohort
  return isTeamMode(game.mode) || cohort.leader !== ALL_LEADERS ? null : cohort
}

export const ALL_LEADERS = '*'
function cohorts({ leader, mode, rankBand, speed, source, basis }: BenchmarkCohort) {
  const base: BenchmarkCohort = { leader, mode, rankBand: null, speed, source, ...(basis ? { basis } : {}) }
  return [
    ...(mode && rankBand ? [{ ...base, rankBand }] : []),
    ...(mode ? [base] : []),
    { ...base, mode: null },
    ...(mode ? [{ ...base, leader: ALL_LEADERS }] : []),
  ]
}
function key(c: BenchmarkCohort) {
  return JSON.stringify([c.leader, c.mode, c.rankBand, c.speed, c.source, c.estimate, c.basis ?? 'log', c.army])
}

export function percentile(sorted: readonly number[], fraction: number) {
  const pos = (sorted.length - 1) * fraction
  const low = sorted[Math.floor(pos)]!
  return low + (sorted[Math.ceil(pos)]! - low) * (pos % 1)
}

export function buildBenchmarks(
  samples: Iterable<BenchmarkSample>,
  source: BenchmarkCohort['source'] = 'civup',
  basis?: BenchmarkCohort['basis'],
): Benchmark[] {
  const groups = new Map<string, { cohort: BenchmarkCohort; metrics: Map<PaceMetric, Map<number, number[]>> }>()
  const unique = new Map<string, BenchmarkSample>()
  for (const s of samples) unique.set(JSON.stringify([s.matchId, s.playerId, s.turn]), s)
  for (const s of unique.values()) {
    if (!s.leader.startsWith('LEADER_') || !s.speed || !Number.isSafeInteger(s.turn) || s.turn < 0) continue
    const targets = cohorts({ ...s, source, basis })
    if (s.mode && s.rankBand) {
      targets.push({
        leader: ALL_LEADERS,
        mode: s.mode,
        rankBand: s.rankBand,
        source,
        speed: s.speed,
        ...(basis ? { basis } : {}),
      })
    }
    for (const cohort of targets) {
      const id = key(cohort)
      let group = groups.get(id)
      if (!group) groups.set(id, (group = { cohort, metrics: new Map() }))
      for (const metric of PACE_METRICS) {
        const value = s.metrics[metric]
        if (value == null || !Number.isFinite(value)) continue
        let turns = group.metrics.get(metric)
        if (!turns) group.metrics.set(metric, (turns = new Map()))
        let values = turns.get(s.turn)
        if (!values) turns.set(s.turn, (values = []))
        values.push(value)
      }
    }
  }
  const result: Benchmark[] = []
  for (const { cohort, metrics } of groups.values()) {
    for (const [metric, turns] of metrics) {
      const points = Array.from(turns, ([turn, values]) => {
        values.sort((a, b) => a - b)
        return {
          turn,
          n: values.length,
          p25: percentile(values, 0.25),
          p50: percentile(values, 0.5),
          p75: percentile(values, 0.75),
        }
      }).sort((a, b) => a.turn - b.turn)
      result.push({ cohort, metric, points })
    }
  }
  return result.concat(rankEstimates(result))
}

function rankEstimates(raw: Benchmark[]): Benchmark[] {
  const index = new Map(raw.map(b => [key(b.cohort) + b.metric, b]))
  const estimates: Benchmark[] = []
  for (const { cohort, metric, points } of raw) {
    if (!cohort.mode || cohort.rankBand || cohort.leader === ALL_LEADERS || !points.some(p => p.n >= 10)) continue
    const mode = { ...cohort, leader: ALL_LEADERS }
    const all = index.get(key(mode) + metric)
    if (!all) continue
    const base = new Map(all.points.map(p => [p.turn, p]))
    for (const rankBand of ['squire', 'gladiator', 'legion', 'elite'] as const) {
      const ranked = index.get(key({ ...mode, rankBand }) + metric)
      if (!ranked) continue
      const ratios = new Map<number, { factor: number; rankN: number; modeN: number }>()
      for (const rank of ranked.points) {
        const total = base.get(rank.turn)
        if (!total || total.n < 10 || rank.n < 10 || total.p50 <= 0 || rank.p50 < 0) continue
        ratios.set(rank.turn, { factor: rank.p50 / total.p50, rankN: rank.n, modeN: total.n })
      }
      const adjusted: Benchmark['points'] = []
      for (const { turn, n, p25, p50, p75 } of points) {
        const ratio = ratios.get(turn)
        if (!ratio || n < 10) continue
        const window = [turn - 1, turn, turn + 1].flatMap(t => ratios.get(t) ?? [])
        const factor = window.reduce((sum, r) => sum + r.factor, 0) / window.length
        adjusted.push({
          turn,
          n,
          rankN: ratio.rankN,
          modeN: ratio.modeN,
          p25: p25 * factor,
          p50: p50 * factor,
          p75: p75 * factor,
        })
      }
      if (adjusted.length)
        estimates.push({ cohort: { ...cohort, rankBand, estimate: 'rank-adjusted' }, metric, points: adjusted })
    }
  }
  return estimates
}

/** Team games are only compared with team games of the same leader. */
export const ownLeaderOnly = (target: Pick<BenchmarkCohort, 'leader' | 'mode'>) =>
  isTeamMode(target.mode) && target.leader !== ALL_LEADERS

export function benchmarkChoices(target: BenchmarkCohort) {
  if (target.army) {
    const own = { ...target, rankBand: null }
    return ownLeaderOnly(target) ? [own] : [own, { ...own, leader: ALL_LEADERS }]
  }
  const choices: BenchmarkCohort[] = cohorts(target)
  if (target.mode && target.rankBand && target.leader !== ALL_LEADERS)
    choices.splice(1, 0, { ...choices[0]!, estimate: 'rank-adjusted' })
  if (ownLeaderOnly(target)) return choices.filter(c => c.leader === target.leader && c.mode)
  return choices
}

export function benchmarkLookup(benchmarks: readonly Benchmark[]) {
  const index = new Map(benchmarks.map(b => [key(b.cohort) + b.metric, b]))
  return (target: BenchmarkCohort, metric: PaceMetric, turn: number) => {
    for (const c of benchmarkChoices(target)) {
      const benchmark = index.get(key(c) + metric)
      const point = benchmark?.points.find(p => p.turn === turn)
      if (benchmark && point && point.n >= 10) return { cohort: benchmark.cohort, point }
    }
    return null
  }
}

export function benchmarkMedians(
  lookup: ReturnType<typeof benchmarkLookup>,
  cohort: BenchmarkCohort,
  metric: PaceMetric,
  turns: readonly number[],
) {
  return turns.map(turn => {
    const result = lookup(cohort, metric, turn)
    return result ? { cohort: result.cohort, ...result.point } : null
  })
}

export function paceComparison(value: number, { turn, n, p50 }: Benchmark['points'][number]) {
  const difference = value - p50
  const threshold = Math.abs(p50) * 0.075
  return {
    difference,
    color: turn < 1 || n < 10 ? null : difference > threshold ? 'green' : difference < -threshold ? 'red' : 'gray',
  }
}
