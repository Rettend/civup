import type { AnalysisView } from './analysis-view'

/** Whole-game gold per sender and recipient, largest first. Per-turn deals count one payment per turn played. */
export function goldSent(view: Pick<AnalysisView, 'coverage' | 'subjects' | 'transfers'>) {
  const last = view.coverage.turns.at(-1) ?? 0
  const until = new Map(
    view.subjects.map(subject => [
      subject.key,
      subject.turns.find(point => point.coverage === 'eliminated')?.turn ?? last,
    ]),
  )
  const pairs = new Map<string, { from: string; to: string; amount: number }>()
  for (const { turn, from, to, amount, duration } of view.transfers ?? []) {
    const end = Math.min(until.get(from) ?? last, until.get(to) ?? last)
    const payments = duration > 0 ? Math.min(duration, Math.max(0, end - turn)) : 1
    if (!payments || !amount) continue
    const key = `${from}\n${to}`
    const pair = pairs.get(key) ?? { from, to, amount: 0 }
    pair.amount += amount * payments
    pairs.set(key, pair)
  }
  return [...pairs.values()].sort((a, b) => b.amount - a.amount)
}
