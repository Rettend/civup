import type { CivReplayTurnSnapshot } from './civreplay/snapshot.ts'
import type { CivupCombatRow, CivupCombatSide } from './combat-log.ts'
import type { CivupMayhemLog } from './mayhem-log.ts'
import type { CivupPostgameReport, MilitaryPlayer } from './postgame-types.ts'
import { civHash, createHashResolver } from './hash.ts'
import { Pillages } from './military-pillages.ts'
import { Army } from './military-production.ts'

const zero = () => ({ dealt: 0, taken: 0, killed: 0, lost: 0 })
const key = (turn: number, slot: number, id: number) => `${turn}:${slot}:${id & 0xffff}`

class Seat {
  types = new Map<string, MilitaryPlayer['units'][number]>()
  opponents = new Map<number, MilitaryPlayer['opponents'][number]>()
  fighters = new Map<number, { type: string; dealt: number; kills: null }>()
  healed = new Map<number, number>()
  unexplainedDamage = false
  killed: { turn: number; type: string }[] = []
  lost: { turn: number; type: string }[] = []

  constructor(
    readonly slot: number,
    readonly end: number,
  ) {}

  type(type: string) {
    let entry = this.types.get(type)
    if (!entry) this.types.set(type, (entry = { type, ...zero(), made: 0, production: 0 }))
    return entry
  }

  opponent(slot: number) {
    let entry = this.opponents.get(slot)
    if (!entry) this.opponents.set(slot, (entry = { slot, ...zero() }))
    return entry
  }
}

export class Military {
  private seats = new Map<number, Seat>()
  private survivors = new Map<
    string,
    { turn: number; slot: number; before: number; after: number; type: number; taken: number }
  >()
  private hits = new Set<string>()
  private districts = new Map<string, string>()
  private names = new Map(createHashResolver({ loadDefaultTypesDb: false }).entries())
  private army: Army
  private pillages: Pillages

  constructor(builds: string[], restarts: number[], mayhem: CivupMayhemLog | null, fights: readonly CivupCombatRow[]) {
    for (const { attacker, defender, turn } of fights) {
      for (const side of [attacker, defender]) {
        if (side.objectType === 1) this.hits.add(key(turn, side.player, side.id))
        if (side.objectType === 3) this.districts.set(key(turn, side.player, side.id), side.type)
        if (side.type.startsWith('UNIT_')) this.names.set(civHash(side.type), side.type)
      }
    }
    for (const event of mayhem?.events ?? []) {
      for (const type of [event.attackerType, event.defenderType])
        if (type?.startsWith('UNIT_')) this.names.set(civHash(type), type)
    }
    this.army = new Army(builds, restarts, this.names)
    this.pillages = new Pillages(mayhem)
  }

  add(snapshot: CivReplayTurnSnapshot, previous: CivReplayTurnSnapshot | null, turn: number) {
    const before = previous?.turnFromName === turn - 1 ? previous : null
    this.army.add(snapshot, before, turn)
    for (const player of snapshot.players.players) {
      for (const district of player.districts) {
        const id = key(turn, player.id, district.id)
        const type = this.names.get(district.type)
        if (type && this.districts.has(id)) this.districts.set(id, type)
      }
    }
    if (!before) return
    this.pillages.add(before, snapshot, turn - 1)
    for (const player of snapshot.players.players) {
      const earlier = before.players.players.find(p => p.id === player.id)
      if (!earlier) continue
      const old = new Map(earlier.units.map(u => [u.id, u]))
      for (const unit of player.units) {
        const prior = old.get(unit.id)
        if (
          !prior ||
          prior.type !== unit.type ||
          prior.army !== unit.army ||
          prior.level > unit.level ||
          prior.xp > unit.xp
        )
          continue
        const id = key(turn - 1, player.id, unit.id)
        if (prior.damage === unit.damage && !this.hits.has(id)) continue
        this.survivors.set(id, {
          turn: turn - 1,
          slot: player.id,
          before: prior.damage,
          after: unit.damage,
          type: unit.type,
          taken: 0,
        })
      }
    }
  }

  prepare(report: CivupPostgameReport) {
    for (const p of report.players) {
      if (p.classification !== 'major') continue
      const end = p.turns.findLast(t => t.coverage === 'observed' || t.coverage === 'partial')?.turn ?? -1
      this.seats.set(p.slot, new Seat(p.slot, end))
    }
  }

  combat(row: CivupCombatRow, toDefender: number, toAttacker: number, defenderType?: number) {
    const { turn, attacker, defender } = row
    const record = (side: CivupCombatSide, enemy: number, dealt: number, taken: number, type: string) => {
      const seat = this.seats.get(side.player)
      if (!seat || turn > seat.end) return
      if (side.objectType === 3) type = this.districts.get(key(turn, side.player, side.id)) ?? type
      if (side.objectType === 1) {
        const survivor = this.survivors.get(key(turn, side.player, side.id))
        if (survivor && (type === 'UNKNOWN' || survivor.type === civHash(type))) survivor.taken += taken
      }
      if (!this.seats.has(enemy) || (!dealt && !taken)) return
      for (const totals of [seat.opponent(enemy), seat.type(type)]) {
        totals.dealt += dealt
        totals.taken += taken
      }
      if (side.objectType === 1) {
        const prior = seat.fighters.get(side.id)
        seat.fighters.set(side.id, { type, dealt: (prior?.dealt ?? 0) + dealt, kills: null })
      }
    }
    const target =
      attacker.objectType === 3 && defender.objectType === 1
        ? ((defenderType == null ? null : this.names.get(defenderType)) ?? 'UNKNOWN')
        : defender.type
    record(attacker, defender.player, toDefender, toAttacker, attacker.type)
    record(defender, attacker.player, toAttacker, toDefender, target)
  }

  finish(report: CivupPostgameReport, mayhem: CivupMayhemLog | null) {
    this.army.finish()
    const combat = report.logs.combat.status === 'recorded'
    const deaths = report.logs.mayhem.status === 'recorded'
    if (!combat && !deaths && !this.army.available) return
    if (deaths) {
      for (const event of mayhem?.events ?? []) {
        const { attacker, defender, turn } = event
        if (event.type !== 'Death' || attacker == null || defender == null) continue
        const winner = this.seats.get(attacker)
        const loser = this.seats.get(defender)
        if (!winner || !loser) continue
        const type = event.defenderType ?? 'UNKNOWN'
        if (turn <= winner.end) {
          winner.opponent(defender).killed++
          winner.type(event.attackerType ?? 'UNKNOWN').killed++
          winner.killed.push({ turn, type })
        }
        if (turn <= loser.end) {
          loser.opponent(attacker).lost++
          loser.type(type).lost++
          loser.lost.push({ turn, type })
        }
      }
    }
    const consecutive =
      !report.coverage.gaps.length && !report.coverage.failed.length && report.coverage.turns.length > 1
    const healing = combat && report.logs.combat.rows > 0 && consecutive
    if (healing) {
      for (const unit of this.survivors.values()) {
        const seat = this.seats.get(unit.slot)
        if (!seat || unit.turn >= seat.end || unit.before + unit.taken >= 100) continue
        const hp = unit.before + unit.taken - unit.after
        if (hp < 0) seat.unexplainedDamage = true
        if (hp > 0) seat.healed.set(unit.turn, (seat.healed.get(unit.turn) ?? 0) + hp)
      }
    }
    const players = Array.from(this.seats.values(), (seat): MilitaryPlayer => {
      const army = this.army.totals(seat.slot, seat.end, type => seat.type(type), deaths ? seat : null)
      const best = [...seat.fighters.values()].sort((a, b) => b.dealt - a.dealt)[0]
      return {
        slot: seat.slot,
        units: [...seat.types.values()],
        opponents: [...seat.opponents.values()],
        healed: healing && !seat.unexplainedDamage ? Array.from(seat.healed, ([turn, hp]) => ({ turn, hp })) : null,
        bestUnit: best?.dealt ? best : null,
        army,
        pillaged: deaths && consecutive ? this.pillages.totals(seat.slot) : null,
      }
    })
    report.military = { players }
  }
}
