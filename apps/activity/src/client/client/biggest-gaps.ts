import type { AnalysisSubject, AnalysisView } from './analysis-view'
import type { CivupAnalysisMetric } from '@civup/analyzer/postgame'
import { STAT_ORDER } from './stat-order'

export interface Difference {
  metric: CivupAnalysisMetric
  turn: number
  /** The first or the second side. */
  ahead: 0 | 1
  values: [number, number]
}

/** The stat a gap belongs to, and opens. */
export const statOf = (metric: CivupAnalysisMetric) => (metric === 'citiesConquered' ? 'cities' : metric)

const FROM_TURN = 20
/** A gap must hold this many turns before and after the turn shown, so a spike at the end never counts. */
const BEFORE = 3
const AFTER = 2
const MIN_SHARE = 0.15
/** A small stat can be several times larger without mattering, so size stops counting here. */
const FULL_SHARE = 0.5
const COUNTS: readonly CivupAnalysisMetric[] = ['cities', 'population']
const MIN_YIELD = 30
const SAME_STORY: Partial<Record<CivupAnalysisMetric, CivupAnalysisMetric>> = { food: 'population', population: 'food' }

/** The largest lasting gaps between two sides, compared with their size and weighed by the order of stats. */
export function differences(
  view: Pick<AnalysisView, 'coverage'>,
  sides: [AnalysisSubject[], AnalysisSubject[]],
  total: (side: AnalysisSubject[], metric: CivupAnalysisMetric, turn: number) => number | null,
): Difference[] {
  const turns = view.coverage.turns
  const gaps = STAT_ORDER.flatMap((metric, rank) => {
    const shares = turns.map(turn => {
      const values = sides.map(side => total(side, metric, turn)) as [number | null, number | null]
      const [own, other] = values
      const share = own == null || other == null ? null : (own - other) / Math.max(own, other, 1)
      return { turn, values, share }
    })
    let best: (Difference & { size: number }) | null = null
    for (let i = BEFORE; i < shares.length - AFTER; i++) {
      const point = shares[i]!
      if (point.turn < FROM_TURN || !point.share) continue
      const sign = Math.sign(point.share)
      const run = shares.slice(i - BEFORE, i + AFTER + 1).map(entry => (entry.share ?? 0) * sign)
      const lasting = Math.min(...run)
      if (lasting < MIN_SHARE) continue
      const [own, other] = point.values as [number, number]
      if (COUNTS.includes(metric) ? Math.abs(own - other) < 2 : Math.max(own, other) < MIN_YIELD) continue
      const size = Math.min(FULL_SHARE, lasting) * (1 - rank * 0.1) * (0.5 + (0.5 * point.turn) / turns.at(-1)!)
      if (!best || size > best.size)
        best = { metric, turn: point.turn, ahead: sign > 0 ? 0 : 1, values: point.values as [number, number], size }
    }
    return best ? [best] : []
  }).sort((a, b) => b.size - a.size)
  const picked: Difference[] = []
  for (const { size: _, ...gap } of gaps)
    if (picked.length < 3 && !picked.some(entry => SAME_STORY[entry.metric] === gap.metric)) picked.push(gap)

  const rank = (gap: Difference) => STAT_ORDER.findIndex(metric => metric === statOf(gap.metric))
  const ordered = (list: Difference[]) => list.toSorted((a, b) => rank(a) - rank(b))
  const winner = sides.findIndex(side => side.some(subject => subject.placement === 1))
  if (winner < 0 || sides.every(side => side.some(subject => subject.placement === 1))) return ordered(picked)
  if (!picked.length || picked.some(entry => entry.ahead === winner)) return ordered(picked)
  const last = turns.at(-1)!
  const taken = sides.map(side => total(side, 'citiesConquered', last))
  const own = gaps.find(entry => entry.ahead === winner)
  if (taken[0] != null && taken[1] != null && taken[winner]! > taken[1 - winner]!) {
    const conquered: Difference = {
      metric: 'citiesConquered',
      turn: last,
      ahead: winner as 0 | 1,
      values: [taken[0], taken[1]],
    }
    return ordered([...picked.slice(0, 2), conquered])
  }
  return ordered(own ? [...picked.slice(0, 2), own] : picked)
}
