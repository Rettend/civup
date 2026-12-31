import type { CivReplayMapTileSnapshot } from './civreplay/map.ts'
import type { CivReplayUnitDefinition, CivReplayUnitSnapshot } from './civreplay/players.ts'
import type { FrontContact } from './postgame-types.ts'
import { civHash } from './civ-hash.ts'

const scout = civHash('UNIT_SCOUT')

interface ContactSave {
  map: { width: number; tiles: readonly Pick<CivReplayMapTileSnapshot, 'owner'>[] }
  players: {
    players: readonly {
      id: number
      units: readonly Pick<CivReplayUnitSnapshot, 'x' | 'y' | 'type'>[]
      unitDefinitions?: readonly Pick<CivReplayUnitDefinition, 'type' | 'attack'>[]
    }[]
  }
}

/** Turn t ends at the start of autosave t + 1. Supply only major slots, grouped by team. */
export function frontContacts(
  turn: number,
  save: ContactSave | null,
  teams: ReadonlyMap<number, number>,
): FrontContact[] {
  const visits = new Map<number, Map<number, number>>()
  if (save && save.map.width > 0 && save.map.tiles[0]?.owner !== undefined) {
    const { width, tiles } = save.map
    for (const { id, units, unitDefinitions } of save.players.players) {
      if (!teams.has(id) || !unitDefinitions) continue
      const combat = new Set(unitDefinitions.filter(d => d.attack > 0 && d.type !== scout).map(d => d.type))
      const counts = new Map<number, number>()
      visits.set(id, counts)
      for (const unit of units) {
        if (!combat.has(unit.type) || unit.x < 0 || unit.x >= width) continue
        const owner = tiles[unit.y * width + unit.x]?.owner
        if (owner != null) counts.set(owner, (counts.get(owner) ?? 0) + 1)
      }
    }
  }
  function count(slot: number, enemy: number) {
    const counts = visits.get(slot)
    return counts ? (counts.get(enemy) ?? 0) : null
  }
  const result: FrontContact[] = []
  for (const [slot, team] of teams) {
    for (const [enemy, other] of teams) {
      if (team === other) continue
      const units = count(slot, enemy)
      const visitors = count(enemy, slot)
      result.push({
        turn,
        slot,
        enemy,
        outgoing: units == null ? null : units >= 2,
        incoming: visitors == null ? null : visitors >= 2,
        units,
      })
    }
  }
  return result
}

/** The scoring baseline spreads each enemy's visits evenly from first contact to last. */
export function contactColumns(rows: readonly FrontContact[], slot: number, turns: number) {
  const own = rows.filter(row => row.slot === slot)
  const enemies = Map.groupBy(own, row => row.enemy)
  function cumulative(direction: 'outgoing' | 'incoming') {
    const values = new Float32Array(turns + 1)
    const observed = new Uint16Array(turns + 1)
    for (const visits of enemies.values()) {
      let first = Infinity,
        last = 0,
        count = 0
      for (const row of visits) {
        if (row[direction] == null) continue
        if (row.turn <= turns) observed[row.turn]!++
        if (!row[direction]) continue
        first = Math.min(first, row.turn)
        last = Math.max(last, row.turn)
        count++
      }
      if (!count) continue
      const per = count / (last - first + 1)
      for (let t = first; t <= Math.min(last, turns); t++) values[t]! += per
    }
    for (let t = 1; t <= turns; t++) values[t]! += values[t - 1]!
    for (let t = 1; t <= turns; t++) if (!enemies.size || observed[t] !== enemies.size) values[t] = NaN
    return values
  }
  return { contactOut: cumulative('outgoing'), contactIn: cumulative('incoming') }
}
