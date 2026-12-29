import type { PaceMetric, PaceMetrics, PaceRow } from './types.ts'
import { checkSize, mergeTurnRuns, integerField } from '../turn-log.ts'

export interface PaceSeat {
  slot: number
  civilization: string | null
  points?: readonly { turn: number; cities: number | null; population: number | null }[]
}

const columns: Record<Exclude<PaceMetric, 'militaryStrength'>, number> = {
  cities: 2,
  population: 3,
  techs: 4,
  civics: 5,
  landUnits: 6,
  navalUnits: 9,
  tilesOwned: 10,
  tilesImproved: 11,
  goldBalance: 12,
  faithBalance: 13,
  science: 14,
  culture: 15,
  gold: 16,
  faith: 17,
  production: 18,
  food: 19,
}

function readVersion(text: string) {
  checkSize(text)
  const rows: { turn: number; civ: string; metrics: PaceMetrics }[] = []
  // A writer can stop halfway through the last number.
  for (const line of text.slice(0, text.lastIndexOf('\n') + 1).split('\n')) {
    const fields = line.split(',').map(field => field.trim())
    if (fields.length !== 20) continue
    const turn = integerField(fields[0], 0, 10000)
    const civ = fields[1]
    if (turn === null || !civ || !/^CIVILIZATION_\w+$/.test(civ)) continue
    const metrics: PaceMetrics = {}
    for (const [key, i] of Object.entries(columns)) {
      const value = fields[i]!
      if (/^-?\d+(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value))) metrics[key as PaceMetric] = Number(value)
    }
    if (metrics.cities != null && metrics.population != null) rows.push({ turn, civ, metrics })
  }
  return rows
}

export function parsePace(texts: readonly string[], majorSeats: readonly PaceSeat[]): PaceRow[] {
  const versions = texts.flatMap(text => {
    checkSize(text)
    return text.split(/^\s*Game Turn\s*,.*$/gim).map(readVersion)
  })
  const { records } = mergeTurnRuns(versions)
  const turns = Map.groupBy(records, r => r.turn)
  const seats = Map.groupBy(majorSeats, s => s.civilization)
  const result: PaceRow[] = []
  for (const [turn, rows] of turns) {
    for (const [civ, candidates] of Map.groupBy(rows, row => row.civ)) {
      const group = seats.get(civ)
      if (!group || group.length !== candidates.length) continue
      const assignments = group.map(seat => {
        const point = group.length === 1 ? undefined : seat.points?.find(p => p.turn === turn)
        const matches =
          group.length === 1
            ? candidates
            : candidates.filter(
                r => point && point.cities === r.metrics.cities && point.population === r.metrics.population,
              )
        return matches.length === 1 ? matches[0] : null
      })
      for (const [i, row] of assignments.entries()) {
        if (row && assignments.indexOf(row) === assignments.lastIndexOf(row))
          result.push({ turn, slot: group[i]!.slot, metrics: row.metrics })
      }
    }
  }
  result.sort((a, b) => a.turn - b.turn || a.slot - b.slot)
  for (const rows of Map.groupBy(result, row => row.slot).values()) {
    for (const metric of ['production', 'food', 'science', 'culture', 'gold', 'faith'] as const) {
      for (let i = 1; i < rows.length; i++) {
        const previous = rows[i - 1]!
        if ((previous.metrics[metric] ?? 0) <= 0 || rows[i]!.metrics[metric] !== 0) continue
        let end = i
        while (end < i + 2 && rows[end]?.metrics[metric] === 0) end++
        const next = rows[end]
        if (next && next.turn - previous.turn === end - i + 1 && (next.metrics[metric] ?? 0) > 0) {
          for (let j = i; j < end; j++) delete rows[j]!.metrics[metric]
        }
      }
    }
  }
  return result
}

export function paceAt(rows: readonly PaceRow[], slot: number, turn: number) {
  return rows.find(row => row.slot === slot && row.turn === turn) ?? null
}
