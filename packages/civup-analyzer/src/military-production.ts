import type { CivReplayPlayerSnapshot, CivReplayUnitSnapshot } from './civreplay/players.ts'
import type { CivReplayTurnSnapshot } from './civreplay/snapshot.ts'
import type { MilitaryPlayer } from './postgame-types.ts'
import { civHash } from './civ-hash.ts'
import { checkSize, integerField, mergeTurnRuns, typeField } from './turn-log.ts'

interface Build {
  turn: number
  city: string
  type: string
  added: number
  current: number
  cost: number
}

interface Unit {
  turn: number
  type: string
}

function parse(text: string): Build[] {
  checkSize(text)
  const rows: Build[] = []
  for (const line of text.split(/\r?\n/)) {
    const fields = line.split(',').map(s => s.trim())
    const [t, city, production, type, progress, needed] = fields
    const turn = integerField(t, 1, 10000)
    const added = Number(production),
      current = Number(progress),
      cost = Number(needed)
    if (
      fields.length !== 7 ||
      turn == null ||
      !city ||
      !type ||
      !typeField(type) ||
      ![added, current, cost].every(n => Number.isFinite(n) && n >= 0 && n < 1000000)
    )
      continue
    rows.push({ turn, city, type, added, current, cost })
  }
  return rows
}

const military = (type: string) =>
  /^UNIT_[A-Z0-9_]+$/.test(type) &&
  !/^UNIT_(SETTLER|BUILDER|TRADER|SPY|MISSIONARY|APOSTLE|INQUISITOR|GURU|NATURALIST|ARCHAEOLOGIST|ROCK_BAND|SOOTHSAYER|COMANDANTE_GENERAL|GREAT_.*)$/.test(
    type,
  )
const productionYield = civHash('YIELD_PRODUCTION')
const upgrades = [
  'WARRIOR SWORDSMAN MAN_AT_ARMS MUSKETMAN SULEIMAN_JANISSARY LINE_INFANTRY INFANTRY MECHANIZED_INFANTRY FRENCH_GARDE_IMPERIALE',
  'SLINGER ARCHER CROSSBOWMAN FIELD_CANNON MACHINE_GUN',
  'SPEARMAN PIKEMAN PIKE_AND_SHOT AT_CREW MODERN_AT',
  'HEAVY_CHARIOT KNIGHT CUIRASSIER TANK GERMAN_PANZER MODERN_ARMOR',
  'HORSEMAN COURSER CAVALRY RUSSIAN_COSSACK HELICOPTER',
  'CATAPULT TREBUCHET BOMBARD ARTILLERY ROCKET_ARTILLERY',
  'SCOUT SKIRMISHER RANGER SPEC_OPS',
  'GALLEY CARAVEL IRONCLAD DESTROYER',
  'QUADRIREME FRIGATE BATTLESHIP MISSILE_CRUISER',
  'PRIVATEER SUBMARINE NUCLEAR_SUBMARINE',
  'BIPLANE FIGHTER JET_FIGHTER',
  'BOMBER JET_BOMBER',
].map(line => line.split(' ').map(type => civHash(`UNIT_${type}`)))

function removed(before: CivReplayPlayerSnapshot, after: CivReplayPlayerSnapshot) {
  const ids = new Set(after.units.map(u => u.id))
  return before.units.filter(u => !ids.has(u.id))
}

function distance(a: CivReplayUnitSnapshot, b: CivReplayUnitSnapshot) {
  const x = a.x - Math.floor(a.y / 2) - b.x + Math.floor(b.y / 2)
  const y = a.y - b.y
  return Math.max(Math.abs(x), Math.abs(y), Math.abs(x + y))
}

export class Army {
  private builds = new Map<number, Build[]>()
  private costs = new Map<string, Build[]>()
  private spent = new Map<number, Map<string, number>>()
  private made = new Map<number, Map<string, number>>()
  private incomplete = new Set<number>()
  private matched = 0
  private last: CivReplayTurnSnapshot | null = null

  constructor(
    texts: string[],
    restarts: number[],
    private names: Map<number, string>,
  ) {
    try {
      const rows = mergeTurnRuns(texts.map(parse), restarts).records
      const units = rows.filter(r => military(r.type))
      for (const row of units) this.names.set(civHash(row.type), row.type)
      this.builds = Map.groupBy(rows, r => r.turn)
      this.costs = Map.groupBy(
        units.filter(r => r.cost > 0),
        r => r.type,
      )
    } catch {
      this.builds.clear()
    }
  }

  get available() {
    return this.matched > 0
  }

  private spend(snapshot: CivReplayTurnSnapshot, next: CivReplayTurnSnapshot | null) {
    const players = snapshot.players.players
    const cities = Map.groupBy(
      players.flatMap(p => p.cities.map(city => ({ city, slot: p.id }))),
      row => row.city.name,
    )
    const seen = new Set<string>()
    const completions = new Map<string, number>()
    for (const row of this.builds.get(snapshot.turnFromName!) ?? []) {
      const owners = cities.get(row.city)
      if (!owners || owners.length !== 1) continue
      this.matched++
      const first = !seen.has(row.city)
      seen.add(row.city)
      if (!military(row.type) || row.cost <= 0 || !row.added) continue
      const { city, slot } = owners[0]!
      const later = next?.players.players
        .find(p => p.id === slot)
        ?.cities.find(c => c.id === city.id && c.x === city.x && c.y === city.y)
      // The next save includes incoming overflow. Later rows in the same city are separate contributions such as chops.
      const base = first ? (later ?? city).yields.find(i => i.hash === productionYield)?.value : null
      const used = Math.max(0, row.added - Math.max(0, row.current - row.cost))
      const paid = base && row.added > base ? (used * base) / row.added : used
      const spent = this.spent.get(slot) ?? new Map<string, number>()
      spent.set(row.type, (spent.get(row.type) ?? 0) + paid)
      this.spent.set(slot, spent)
      if (row.current >= row.cost) {
        const key = `${slot}:${row.type}`
        completions.set(key, (completions.get(key) ?? 0) + 1)
      }
    }
    return completions
  }

  add(snapshot: CivReplayTurnSnapshot, previous: CivReplayTurnSnapshot | null, turn: number) {
    if (!this.builds.size) return
    this.last = snapshot
    const players = snapshot.players.players
    if (!previous) {
      if (turn !== 1) for (const p of players) this.incomplete.add(p.id)
      return
    }
    const completions = this.spend(previous, snapshot)
    const gone = previous.players.players.flatMap(p => {
      const after = players.find(v => v.id === p.id)
      return (after ? removed(p, after) : p.units).map(unit => ({ slot: p.id, unit }))
    })
    for (const p of players) {
      const old = previous.players.players.find(other => other.id === p.id)
      if (!old) continue
      const made = this.made.get(p.id) ?? new Map<string, number>()
      for (const unit of removed(p, old)) {
        const type = this.names.get(unit.type)
        if (!type || !military(type)) continue
        const key = `${p.id}:${type}`
        const built = completions.get(key) ?? 0
        // Upgrading often retires one id and creates another on the same tile.
        const path = upgrades.find(line => line.includes(unit.type))
        const transferred = gone.findIndex(({ slot, unit: prior }) => {
          const range = distance(unit, prior)
          if (slot !== p.id)
            return prior.type === unit.type && (range === 0 || (!built && range <= 3 && prior.xp === unit.xp))
          if (prior.type === unit.type) return prior.army < unit.army && range <= 1 && !built
          if (!military(this.names.get(prior.type) ?? '')) return false
          return range === 0 || (!built && range <= 3 && path?.includes(prior.type) && unit.xp >= prior.xp)
        })
        if (transferred !== -1) {
          gone.splice(transferred, 1)
          continue
        }
        if (built) completions.set(key, built - 1)
        made.set(type, (made.get(type) ?? 0) + 1)
      }
      this.made.set(p.id, made)
    }
  }

  finish() {
    if (this.last) this.spend(this.last, null)
    this.last = null
  }

  private worth(units: Unit[]) {
    let sum = 0
    for (const unit of units) {
      const rows = this.costs.get(unit.type)
      if (!rows?.length) return null
      const nearest = rows.reduce((a, b) => (Math.abs(a.turn - unit.turn) <= Math.abs(b.turn - unit.turn) ? a : b))
      sum += nearest.cost
    }
    return Math.round(sum)
  }

  totals(
    slot: number,
    end: number,
    entry: (type: string) => MilitaryPlayer['units'][number],
    deaths: { killed: Unit[]; lost: Unit[] } | null,
  ) {
    if (!this.available || this.incomplete.has(slot) || end < 2) return null
    let production = 0,
      made = 0
    for (const [type, spent] of this.spent.get(slot) ?? []) {
      entry(type).production = Math.round(spent)
      production += Math.round(spent)
    }
    for (const [type, count] of this.made.get(slot) ?? []) {
      entry(type).made = count
      made += count
    }
    return {
      production,
      made,
      killedWorth: deaths ? this.worth(deaths.killed) : null,
      lostWorth: deaths ? this.worth(deaths.lost) : null,
    }
  }
}
