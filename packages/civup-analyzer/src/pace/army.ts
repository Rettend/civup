import type { BenchmarkCohort, PaceMetrics } from './types.ts'

export type ArmyGroup = 'all' | 'freesim' | 'war'
export type ArmyThreshold = readonly [turn: number, seats: number, low: number, high: number]

export function automaticArmyGroup(
  mode: BenchmarkCohort['mode'],
  rows: readonly { turn: number; metrics: PaceMetrics }[],
  thresholds: readonly ArmyThreshold[],
): ArmyGroup {
  if (!mode || mode === 'ffa') return 'all'
  const start = mode === 'duel' ? 60 : 45
  const cutoffs = new Map(thresholds.map(row => [row[0], row]))
  // A repeated turn replaces that turn and a reload discards its abandoned future.
  const history: (typeof rows)[number][] = []
  for (const row of rows) {
    while (history.length && history.at(-1)!.turn >= row.turn) history.pop()
    history.push(row)
  }

  let selected: ArmyGroup = 'all'
  let pending: ArmyGroup | undefined
  for (const [index, { turn, metrics }] of history.entries()) {
    if (turn < start) continue
    const limits = cutoffs.get(turn)
    if (!limits || limits[2] >= limits[3]) {
      selected = 'all'
      pending = undefined
      continue
    }
    const value = metrics.militaryStrength
    if (value == null || !Number.isFinite(value)) {
      pending = undefined
      continue
    }
    let next: ArmyGroup = 'all'
    if (value >= limits[3]) {
      next = 'war'
    } else if (value <= limits[2]) {
      const prior = history.slice(Math.max(0, index - 15), index)
      const peak =
        prior.length === 15 && prior[0]!.turn === turn - 15
          ? Math.max(...prior.map(row => row.metrics.militaryStrength ?? NaN))
          : NaN
      next = peak > 0 && value <= peak * 0.6 ? 'all' : 'freesim'
    }
    if (turn === start || (pending === next && history[index - 1]?.turn === turn - 1)) selected = next
    pending = next
  }
  return selected
}
