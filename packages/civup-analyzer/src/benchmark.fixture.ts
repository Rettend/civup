import type { ShippedCohort } from './pace/types.ts'
import type { BenchmarkBundle } from './query-benchmarks.ts'

export function benchmarkFixture(): BenchmarkBundle {
  const series: BenchmarkBundle['series'] = []
  function add(leader: string, mode: ShippedCohort['mode'], army?: ShippedCohort['army']) {
    const cohort: ShippedCohort = {
      leader,
      mode,
      speed: 'GAMESPEED_ONLINE',
      source: 'civgg',
      rankBand: null,
      ...(army && { army }),
    }
    const start = army ? (mode === 'duel' ? 60 : 45) : 1
    for (const metric of ['production', 'science'] as const) {
      const points: BenchmarkBundle['series'][number][2] = []
      for (let turn = start; turn <= 65; turn++) {
        const value = turn * (metric === 'production' ? 3 : 2)
        points.push([turn, 12, value - 1, value, value + 1])
      }
      series.push([cohort, metric, points])
    }
  }
  add('LEADER_TRAJAN', null)
  add('LEADER_TRAJAN', 'team')
  for (const mode of ['duel', 'team', 'ffa'] as const) {
    for (const army of [undefined, 'war', 'freesim'] as const) {
      add('*', mode, army)
      add('LEADER_PERICLES', mode, army)
    }
  }
  const cohort = { leader: '*', mode: 'squad', speed: 'GAMESPEED_ONLINE', source: 'archive', rankBand: null } as const
  const references = (
    [
      ['secondCity', null, 18],
      ['mines', 50, 5],
      ['campus', null, 35],
      ['productionPerCitizen', 50, 3],
      ['builderChargesUsed', 30, 4],
    ] as const
  ).map(([metric, turn, p50]) => ({ cohort, metric, turn, n: 12, p25: p50 - 1, p50, p75: p50 + 1 }))
  return { series, references }
}
