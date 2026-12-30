import type { SavePaceTurn } from './saves.ts'
import type { CivupPacePlayer } from './section.ts'
import type { Finding, PaceRow } from './types.ts'

export interface PaceTurn extends SavePaceTurn {
  productionPerCitizen: number | null
  productionSource: 'log' | 'save' | null
}

export interface PaceSeries {
  turns: PaceTurn[]
  timings: Record<string, number>
  pace: readonly PaceRow[]
}

export function playerSeries(
  saves: readonly SavePaceTurn[],
  points: readonly { turn: number; population: number | null; production: number | null }[],
  playerRows: readonly PaceRow[],
): PaceSeries {
  const timings: Record<string, number> = {}
  const counts: Record<string, number> = {}
  let founded = 0
  let complete = true
  const turns = saves.map((save, i) => {
    complete &&= i === 0 ? save.turn <= 1 : saves[i - 1]?.turn === save.turn - 1
    if (complete) {
      founded += save.citiesFounded ?? 0
      if (founded >= 2) timings.secondCity ??= save.turn
      if (founded >= 3) timings.thirdCity ??= save.turn
      if (founded >= 4) timings.fourthCity ??= save.turn
    }
    for (const id of save.milestones) {
      if (id === 'eraChange' || id === 'goldenAge') {
        counts[id] = (counts[id] ?? 0) + 1
        timings[id + counts[id]] = save.turn
      } else if (save.turn <= 1 || (saves[i - 1]?.turn === save.turn - 1 && !saves[i - 1]?.milestones.includes(id))) {
        timings[id] ??= save.turn
      }
    }
    const log = playerRows.find(p => p.turn === save.turn)?.metrics
    const point = log ?? points.find(p => p.turn === save.turn)
    const productionPerCitizen =
      point?.population && point.production != null ? point.production / point.population : null
    const productionSource = productionPerCitizen == null ? null : log ? ('log' as const) : ('save' as const)
    return { ...save, productionPerCitizen, productionSource }
  })
  return { turns, timings, pace: playerRows }
}

/** A recording that ends before this turn is too short to judge. */
export const FIRST_JUDGED_END = 10

export function recordingEnd({ turns, timings, pace }: PaceSeries) {
  return Math.max(0, turns.at(-1)?.turn ?? 0, pace.at(-1)?.turn ?? 0, ...Object.values(timings))
}

/** False for turns before the first city. Turns without a recorded city count are assumed to have one. */
export function settledTurns(cities: readonly { turn: number; value: number | null | undefined }[]) {
  const known = cities.filter(row => row.value != null)
  const founded = known.find(row => row.value! > 0)?.turn ?? Infinity
  return (turn: number) => turn >= founded || !known.some(row => row.turn <= turn)
}

export type FindingLookup = (metric: string, turn: number | null) => Pick<Finding, 'reference' | 'referenceKind'> | null

export function findingValues({ turns, timings, pace }: PaceSeries) {
  const values: { metric: string; turn: number | null; value: number }[] = []
  for (const { turn, metrics } of pace) {
    if (turn < 3 || turn > 20) continue
    for (const metric of ['production', 'food'] as const) {
      const value = metrics[metric]
      if (value != null) values.push({ metric, turn, value })
    }
  }
  for (const [metric, value] of Object.entries(timings)) values.push({ metric, turn: null, value })
  for (const [i, row] of turns.entries()) {
    const { turn, mines, buildersBuilt, productionPerCitizen } = row
    if ([40, 50, 60, 70].includes(turn)) values.push({ metric: 'mines', turn, value: mines })
    if (turn === 50) {
      if (buildersBuilt != null) values.push({ metric: 'buildersBuilt', turn, value: buildersBuilt })
      if (productionPerCitizen != null)
        values.push({ metric: 'productionPerCitizen', turn, value: productionPerCitizen })
    }
    if (turn > 0 && turn % 10 === 0 && i >= 9) {
      const window = turns.slice(i - 9, i + 1)
      if (window.every((p, j) => p.turn === turn - 9 + j && p.builderChargesUsed != null)) {
        values.push({
          metric: 'builderChargesUsed',
          turn,
          value: window.reduce((n, r) => n + r.builderChargesUsed!, 0),
        })
      }
    }
  }
  return values
}

export function detectFindings(
  series: PaceSeries,
  lookup: FindingLookup,
  settled = settledTurns(series.pace.map(row => ({ turn: row.turn, value: row.metrics.cities }))),
): Finding[] {
  if (recordingEnd(series) < FIRST_JUDGED_END) return []
  const findings: Finding[] = []
  for (const { metric, turn, value } of findingValues(series)) {
    if ((turn ?? value) <= 2 || (turn != null && !settled(turn))) continue
    const reference = lookup(metric, turn)
    if (!reference || !Number.isFinite(reference.reference) || !Number.isFinite(value)) continue
    const delta = (value - reference.reference) * (turn === null ? -1 : 1)
    const band = Math.abs(reference.reference) * 0.075
    findings.push({
      id: metric,
      metric,
      turn: turn ?? value,
      value,
      ...reference,
      severity: delta > band ? 'good' : delta < -band ? 'bad' : 'neutral',
    })
  }
  const score = (f: Finding) => Math.abs(f.value - f.reference) / Math.max(1, Math.abs(f.reference))
  const order = { bad: 0, neutral: 1, good: 2 }
  return findings.sort((a, b) => order[a.severity] - order[b.severity] || score(b) - score(a))
}

/** What `findingValues` and `detectFindings` read. */
export function paceSeries(player: CivupPacePlayer): PaceSeries {
  return {
    turns: player.turns.map(row => ({ ...row, mines: row.mines ?? 0, milestones: [] }) as PaceTurn),
    timings: player.timings,
    pace: player.log.map(row => ({ slot: player.slot, ...row })),
  }
}
