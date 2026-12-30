/** Civ VI's own CombatLog.csv: one row per resolved combat. In multiplayer every client logs every combat. */
import { MAX_CIV_LOG_BYTES, mergeTurnRuns } from './turn-log.ts'

export const MAX_COMBAT_LOG_BYTES = MAX_CIV_LOG_BYTES
export const COMBAT_UNIT_MAX_HP = 100

const OBJECT_UNIT = 1
const OBJECT_DISTRICT = 3

export interface CivupCombatSide {
  player: number
  /** 1 is a unit, 3 is a district (city centre or encampment). */
  objectType: number
  /** Packed component ID; the low 16 bits are the index used in saves. */
  id: number
  type: string
}

export interface CivupCombatRow {
  turn: number
  attacker: CivupCombatSide
  defender: CivupCombatSide
  /** Health the attacker lost in this combat, as logged. */
  attackerDamage: number
  /** Health the defender lost in this combat, as logged. */
  defenderDamage: number
}

export interface CivupCombatLog {
  rows: CivupCombatRow[]
  skippedRows: number
  /** Times the turn went backwards inside a file, meaning an earlier save was loaded. */
  reloads: number
  /** Rows from an abandoned timeline that a reload or a later file replaced. */
  supersededRows: number
}

/**
 * Parse CombatLog.csv files in the order they were written. A turn that goes backwards inside a file
 * (a reload in the same Civ session) or a later file replaces earlier rows from that turn on.
 */
export function parseCombatLog(
  texts: readonly string[],
  options: { restartTurns?: readonly number[] } = {},
): CivupCombatLog {
  let skippedRows = 0
  const versions = texts.map(text => {
    if (text.length > MAX_COMBAT_LOG_BYTES) throw new Error('The combat log exceeds its size limit.')
    const rows: CivupCombatRow[] = []
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || /^game turn\b/i.test(trimmed)) continue
      const row = parseRow(trimmed)
      if (row) rows.push(row)
      else skippedRows++
    }
    return rows
  })
  const merged = mergeTurnRuns(versions, options.restartTurns)
  return { rows: merged.records, skippedRows, reloads: merged.reloads, supersededRows: merged.supersededRows }
}

function parseRow(line: string): CivupCombatRow | null {
  if (line.length > 512) return null
  const fields = line.split(',').map(field => field.trim())
  if (fields.length < 13) return null
  const [turnText, attackerText, defenderText, objects, ids, attackerType, defenderType] = fields
  const turn = integer(turnText, 0, 10_000)
  const attackerPlayer = integer(attackerText, 0, 63)
  const defenderPlayer = integer(defenderText, 0, 63)
  const objectTypes = pair(objects, 0xffff)
  const objectIds = pair(ids, 0xffffffff)
  const attackerDamage = integer(fields[11], 0, 10_000)
  const defenderDamage = integer(fields[12], 0, 10_000)
  if (
    turn == null ||
    attackerPlayer == null ||
    defenderPlayer == null ||
    !objectTypes ||
    !objectIds ||
    attackerDamage == null ||
    defenderDamage == null ||
    !typeName(attackerType) ||
    !typeName(defenderType)
  )
    return null
  return {
    turn,
    attacker: { player: attackerPlayer, objectType: objectTypes[0], id: objectIds[0], type: attackerType! },
    defender: { player: defenderPlayer, objectType: objectTypes[1], id: objectIds[1], type: defenderType! },
    attackerDamage,
    defenderDamage,
  }
}

function integer(value: string | undefined, min: number, max: number) {
  if (value == null || !/^\d{1,10}$/.test(value)) return null
  const parsed = Number(value)
  return parsed >= min && parsed <= max ? parsed : null
}

function pair(value: string | undefined, max: number): [number, number] | null {
  const parts = value?.split(':')
  if (parts?.length !== 2) return null
  const first = integer(parts[0], 0, max)
  const second = integer(parts[1], 0, max)
  return first == null || second == null ? null : [first, second]
}

function typeName(value: string | undefined) {
  return value != null && /^[A-Z0-9_]{1,96}$/.test(value)
}

export type CivupCombatOpponent = 'major' | 'other'
export type CivupCombatTarget = 'units' | 'cities'
export type CivupCombatTotals = Record<CivupCombatOpponent, Record<CivupCombatTarget, number>>

/** One player's damage in one turn. "other" is city-states, free cities and barbarians. */
export interface CivupCombatTurnDamage {
  dealt: CivupCombatTotals
  taken: CivupCombatTotals
}

export interface CivupCombatDamageOptions {
  /** Slots of major players. Everyone else counts as "other". */
  majorSlots: ReadonlySet<number>
  onCombat?: (row: CivupCombatRow, toDefender: number, toAttacker: number) => void
  /**
   * Damage a unit already had at the start of the turn, from that turn's save, or null when it isn't
   * known; the unit is then assumed to start the turn unhurt. `type` is null when the log doesn't name it.
   */
  unitDamageAtTurnStart?: (turn: number, player: number, index: number, type: string | null) => number | null
}

export interface CivupCombatDamage {
  /** turn -> player slot -> damage in that turn */
  byTurn: Map<number, Map<number, CivupCombatTurnDamage>>
  /** Logged damage beyond the health a unit had left, which is not counted. */
  excessRemoved: number
}

/**
 * Attribute both directions of every exchange: the attacker dealt the defender's loss and the
 * defender dealt the attacker's. Damage to a unit is capped at the health it had left; units have
 * 100 HP and only heal between turns. District damage is counted as logged.
 */
export function combatDamage(log: CivupCombatLog, options: CivupCombatDamageOptions): CivupCombatDamage {
  const byTurn = new Map<number, Map<number, CivupCombatTurnDamage>>()
  const takenThisTurn = new Map<string, number>()
  let currentTurn: number | null = null
  let excessRemoved = 0
  const entry = (turn: number, player: number) => {
    let players = byTurn.get(turn)
    if (!players) byTurn.set(turn, (players = new Map()))
    let value = players.get(player)
    if (!value) players.set(player, (value = emptyTurnDamage()))
    return value
  }
  const removed = (turn: number, side: CivupCombatSide, logged: number, typeKnown: boolean) => {
    if (side.objectType !== OBJECT_UNIT || logged === 0) return logged
    const key = `${side.player}:${side.id}`
    const before =
      takenThisTurn.get(key) ??
      options.unitDamageAtTurnStart?.(turn, side.player, side.id & 0xffff, typeKnown ? side.type : null) ??
      0
    const amount = Math.max(0, Math.min(logged, COMBAT_UNIT_MAX_HP - before))
    takenThisTurn.set(key, before + amount)
    excessRemoved += logged - amount
    return amount
  }
  const record = (turn: number, dealer: number, target: CivupCombatSide, amount: number) => {
    if (amount <= 0) return
    const kind: CivupCombatTarget = target.objectType === OBJECT_UNIT ? 'units' : 'cities'
    entry(turn, dealer).dealt[options.majorSlots.has(target.player) ? 'major' : 'other'][kind] += amount
    entry(turn, target.player).taken[options.majorSlots.has(dealer) ? 'major' : 'other'][kind] += amount
  }
  for (const row of log.rows) {
    if (row.turn !== currentTurn) {
      takenThisTurn.clear()
      currentTurn = row.turn
    }
    // When a district attacks, Civ writes the district's type in both type columns.
    const defenderTypeKnown = row.attacker.objectType !== OBJECT_DISTRICT
    const toDefender = removed(row.turn, row.defender, row.defenderDamage, defenderTypeKnown)
    const toAttacker = removed(row.turn, row.attacker, row.attackerDamage, true)
    options.onCombat?.(row, toDefender, toAttacker)
    record(row.turn, row.attacker.player, row.defender, toDefender)
    record(row.turn, row.defender.player, row.attacker, toAttacker)
  }
  return { byTurn, excessRemoved }
}

export function emptyTurnDamage(): CivupCombatTurnDamage {
  return {
    dealt: { major: { units: 0, cities: 0 }, other: { units: 0, cities: 0 } },
    taken: { major: { units: 0, cities: 0 }, other: { units: 0, cities: 0 } },
  }
}
