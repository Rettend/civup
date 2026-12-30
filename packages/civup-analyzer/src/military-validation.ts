import type { CivupPostgameReport, MilitaryTotals } from './postgame-types.ts'

const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const optional = (v: unknown) => v === null || integer(v)
const name = (v: unknown) => typeof v === 'string' && /^[A-Z0-9_]{1,96}$/.test(v)
const totals = ['dealt', 'taken', 'killed', 'lost'] as const
export function validMilitary(
  report: CivupPostgameReport,
  allowed: (v: Record<string, unknown>, fields: string[]) => boolean,
) {
  const keys = (v: unknown, fields: string[]) =>
    v != null && typeof v === 'object' && !Array.isArray(v) && allowed(v as Record<string, unknown>, fields)
  const valid = (row: MilitaryTotals, ...fields: string[]) =>
    keys(row, [...fields, ...totals]) && totals.every(key => integer(row[key]))
  const section = report.military
  if (!section) return false
  const majors = new Map(report.players.filter(p => p.classification === 'major').map(p => [p.slot, p]))
  const turns = new Set(report.coverage.turns)
  if (!keys(section, ['players']) || !Array.isArray(section.players) || section.players.length !== majors.size)
    return false
  const seen = new Set<number>()
  for (const player of section.players) {
    if (!keys(player, ['slot', 'healed', 'units', 'opponents', 'bestUnit', 'army', 'pillaged'])) return false
    const { slot, healed, units, opponents, bestUnit, army, pillaged } = player
    const major = majors.get(slot)
    if (!major || seen.has(slot)) return false
    seen.add(slot)
    if (healed !== null) {
      if (!Array.isArray(healed) || healed.length > turns.size || report.logs.combat.status !== 'recorded') return false
      let previous = -1
      for (const row of healed) {
        if (
          !keys(row, ['turn', 'hp']) ||
          !integer(row.hp) ||
          !turns.has(row.turn) ||
          !turns.has(row.turn + 1) ||
          row.turn <= previous
        )
          return false
        previous = row.turn
      }
    }
    if (!Array.isArray(units) || units.length > 1024 || !Array.isArray(opponents) || opponents.length > majors.size)
      return false
    if (
      !units.every(
        u => valid(u, 'type', 'made', 'production') && name(u.type) && integer(u.made) && integer(u.production),
      )
    )
      return false
    if (!opponents.every(o => valid(o, 'slot') && majors.has(o.slot) && o.slot !== slot)) return false
    if (
      new Set(units.map(u => u.type)).size !== units.length ||
      new Set(opponents.map(o => o.slot)).size !== opponents.length
    )
      return false
    if (
      bestUnit !== null &&
      (!keys(bestUnit, ['type', 'dealt', 'kills']) ||
        !name(bestUnit.type) ||
        !integer(bestUnit.dealt) ||
        !optional(bestUnit.kills) ||
        !units.some(u => u.type === bestUnit.type))
    )
      return false
    if (
      army !== null &&
      (!keys(army, ['production', 'made', 'killedWorth', 'lostWorth']) ||
        !integer(army.production) ||
        !integer(army.made) ||
        !optional(army.killedWorth) ||
        !optional(army.lostWorth) ||
        units.reduce((n, u) => n + u.production, 0) !== army.production ||
        units.reduce((n, u) => n + u.made, 0) !== army.made)
    )
      return false
    if (
      pillaged !== null &&
      (report.logs.mayhem.status !== 'recorded' ||
        !keys(pillaged, ['buildings', 'districts', 'improvements']) ||
        !integer(pillaged.buildings) ||
        !integer(pillaged.districts) ||
        !integer(pillaged.improvements))
    )
      return false
    const last = major.turns.findLast(t => t.coverage === 'observed' || t.coverage === 'partial')?.values
    const expected = { dealt: last?.damageDealt, taken: last?.damageTaken, killed: last?.kills, lost: last?.unitsLost }
    for (const k of totals) {
      if (
        opponents.reduce((n, o) => n + o[k], 0) !== (expected[k] ?? 0) ||
        units.reduce((n, u) => n + u[k], 0) !== (expected[k] ?? 0)
      )
        return false
    }
  }
  return true
}
