import type { CivReplayTurnSnapshot } from './civreplay/snapshot.ts'
import type { CivupMayhemLog } from './mayhem-log.ts'
import type { MilitaryPlayer } from './postgame-types.ts'
import { civHash } from './hash.ts'

interface Position {
  x: number
  y: number
}
type Counts = NonNullable<MilitaryPlayer['pillaged']>
const empty = () => ({ improvements: 0, buildings: 0, districts: 0 })

function adjacent(a: Position, b: Position, wrap: number) {
  const x = a.x - Math.floor(a.y / 2) - b.x + Math.floor(b.y / 2)
  const y = a.y - b.y
  const near = (dx: number) => Math.max(Math.abs(dx), Math.abs(y), Math.abs(dx + y)) <= 1
  return near(x) || (wrap > 0 && (near(x - wrap) || near(x + wrap)))
}

export class Pillages {
  private byTurn
  private wars = new Set<string>()
  private counts = new Map<number, Counts>()
  private seen = 0
  private attributed = 0

  constructor(log: CivupMayhemLog | null) {
    this.byTurn = Map.groupBy(log?.events ?? [], e => e.turn)
    this.seen = log?.events.filter(e => e.type.endsWith(' Pillaged')).length ?? 0
  }

  add(before: CivReplayTurnSnapshot, after: CivReplayTurnSnapshot, turn: number) {
    const events = this.byTurn.get(turn)
    if (!events) return
    const wrap = after.map.wrapX ? after.map.width : 0
    for (const { attacker, defender, type } of events) {
      if (type !== 'Declare war' || attacker == null || defender == null) continue
      this.wars.add(`${attacker}:${defender}`)
      this.wars.add(`${defender}:${attacker}`)
    }
    const used = new Set<string>()
    for (const { defender, type, defenderType } of events) {
      if (!type.endsWith(' Pillaged') || defender == null || !defenderType) continue
      const victim = before.players.players.find(p => p.id === defender)
      const next = after.players.players.find(p => p.id === defender)
      if (!victim || !next) continue
      const hash = civHash(defenderType)
      let targets: Position[]
      let kind: keyof Counts
      if (type === 'Improvement Pillaged') {
        kind = 'improvements'
        targets = victim.improvements.filter(tile => {
          const index = tile.y * after.map.width + tile.x
          return (
            before.map.tiles[index]?.improvement === hash &&
            !before.map.tiles[index]?.pillage &&
            after.map.tiles[index]?.pillage
          )
        })
      } else if (type === 'District Pillaged') {
        kind = 'districts'
        targets = victim.districts.filter(
          d => d.type === hash && !d.pillage && next.districts.some(n => n.id === d.id && n.pillage),
        )
      } else {
        kind = 'buildings'
        targets = victim.cities.filter(c => {
          const item = c.builtItems.find(i => i.hash === hash)
          const later = next.cities.find(n => n.id === c.id)?.builtItems.find(i => i.hash === hash)
          const tile = c.y * after.map.width + c.x
          return (
            item &&
            later &&
            later.value !== item.value &&
            !before.map.tiles[tile]?.pillage &&
            after.map.tiles[tile]?.pillage
          )
        })
      }
      if (targets.length !== 1) continue
      const tile = targets[0]!
      const key = `${kind}:${tile.x}:${tile.y}:${hash}`
      if (used.has(key)) continue
      used.add(key)
      const possible = after.players.players.filter(
        p => this.wars.has(`${p.id}:${defender}`) && p.units.some(u => adjacent(u, tile, wrap)),
      )
      if (possible.length !== 1) continue
      const slot = possible[0]!.id
      const row = this.counts.get(slot) ?? empty()
      row[kind]++
      this.counts.set(slot, row)
      this.attributed++
    }
  }

  totals(slot: number) {
    return this.attributed < 0.8 * this.seen ? null : (this.counts.get(slot) ?? empty())
  }
}
