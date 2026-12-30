import type { BenchmarkCohort, PaceMetrics } from './types.ts'

export type ArmyGroup = 'all' | 'freesim' | 'war'
export type ArmyThreshold = readonly [turn: number, seats: number, low: number, high: number]

/** War with a big army, Freesim while every city is still held, otherwise All. */
export function automaticArmyGroup(
  mode: BenchmarkCohort['mode'],
  rows: readonly { turn: number; metrics: PaceMetrics }[],
  thresholds: readonly ArmyThreshold[],
): ArmyGroup {
  if (!mode || mode === 'ffa') return 'all'
  const start = mode === 'duel' ? 60 : 45
  const cutoffs = new Map(thresholds.map(row => [row[0], row[3]]))
  // A repeated turn replaces that turn and a reload discards its abandoned future.
  const history: (typeof rows)[number][] = []
  for (const row of rows) {
    while (history.length && history.at(-1)!.turn >= row.turn) history.pop()
    history.push(row)
  }

  let selected: ArmyGroup = 'all'
  let pending: ArmyGroup | undefined
  let cities = 0
  let lostCity = false
  for (const [index, { turn, metrics }] of history.entries()) {
    if (metrics.cities != null) {
      lostCity ||= metrics.cities < cities
      cities = metrics.cities
    }
    if (turn < start) continue
    const high = cutoffs.get(turn)
    if (high === undefined) {
      selected = 'all'
      pending = undefined
      continue
    }
    const value = metrics.militaryStrength
    if (value == null || !Number.isFinite(value)) {
      pending = undefined
      continue
    }
    const next: ArmyGroup = value >= high ? 'war' : lostCity ? 'all' : 'freesim'
    if (turn === start || (pending === next && history[index - 1]?.turn === turn - 1)) selected = next
    pending = next
  }
  return selected
}
