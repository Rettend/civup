/**
 * Civ VI's AI_MayhemTracker.csv. Despite the name it records every player's wars, combats, kills,
 * captures and pillaging. Columns: Game Turn, Event, Attacker, Unit, Defender, Unit, Mayhem, Current Total.
 */
import { checkSize, integerField, mergeTurnRuns, typeField } from './turn-log.ts'

export const MAYHEM_EVENTS = [
  'Combat',
  'Death',
  'Unit Capture',
  'Building Pillaged',
  'Improvement Pillaged',
  'District Pillaged',
  'District Death',
  'Player Destroyed',
  'Declare war',
] as const
export type CivupMayhemEventType = (typeof MAYHEM_EVENTS)[number]

export interface CivupMayhemEvent {
  turn: number
  type: CivupMayhemEventType
  /** -1 when Civ doesn't name one, as for every pillage. */
  attacker: number | null
  attackerType: string | null
  defender: number | null
  /** The unit, district, building or improvement on the defending side. */
  defenderType: string | null
}

export interface CivupMayhemLog {
  events: CivupMayhemEvent[]
  skippedRows: number
  reloads: number
  supersededRows: number
}

export function parseMayhemLog(
  texts: readonly string[],
  options: { restartTurns?: readonly number[] } = {},
): CivupMayhemLog {
  let skippedRows = 0
  const versions = texts.map(text => {
    checkSize(text)
    const events: CivupMayhemEvent[] = []
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || /^game turn\b/i.test(trimmed)) continue
      const event = parseRow(trimmed)
      if (event) events.push(event)
      else skippedRows++
    }
    return events
  })
  const merged = mergeTurnRuns(versions, options.restartTurns)
  return { events: merged.records, skippedRows, reloads: merged.reloads, supersededRows: merged.supersededRows }
}

function parseRow(line: string): CivupMayhemEvent | null {
  if (line.length > 512) return null
  const fields = line.split(',').map(field => field.trim())
  if (fields.length !== 8) return null
  const turn = integerField(fields[0], 0, 10_000)
  const type = MAYHEM_EVENTS.find(name => name === fields[1])
  const attacker = fields[2] ? integerField(fields[2], -1, 63) : null
  const defender = fields[4] ? integerField(fields[4], -1, 63) : null
  if (turn == null || !type || (fields[2] && attacker == null) || (fields[4] && defender == null)) return null
  if ((fields[3] && !typeField(fields[3])) || (fields[5] && !typeField(fields[5]))) return null
  return {
    turn,
    type,
    attacker,
    attackerType: fields[3] || null,
    defender,
    defenderType: fields[5] || null,
  }
}

export interface CivupMayhemTurn {
  /** Units of other major players this player destroyed. */
  kills: number
  /** Units this player lost to other major players. */
  unitsLost: number
  /** Units of city-states, free cities and barbarians this player destroyed. */
  killsOther: number
  /** Units this player lost to city-states, free cities and barbarians. */
  unitsLostOther: number
  unitsCaptured: number
  citiesConquered: number
  citiesLost: number
  pillagedImprovements: number
  pillagedBuildings: number
  pillagedDistricts: number
}

export const MAYHEM_TOTAL_KEYS = [
  'kills',
  'unitsLost',
  'killsOther',
  'unitsLostOther',
  'unitsCaptured',
  'citiesConquered',
  'citiesLost',
  'pillagedImprovements',
  'pillagedBuildings',
  'pillagedDistricts',
] as const satisfies readonly (keyof CivupMayhemTurn)[]

/**
 * Per turn and player. A Death row's attacker is the player whose unit won, whichever side started the
 * fight. A District Death on a city centre is a captured city. Civ doesn't log who pillaged, so
 * pillaging is counted for the player whose tiles were pillaged.
 */
export function mayhemTotals(log: CivupMayhemLog, majorSlots: ReadonlySet<number>) {
  const byTurn = new Map<number, Map<number, CivupMayhemTurn>>()
  const entry = (turn: number, player: number) => {
    let players = byTurn.get(turn)
    if (!players) byTurn.set(turn, (players = new Map()))
    let value = players.get(player)
    if (!value) players.set(player, (value = emptyMayhemTurn()))
    return value
  }
  const major = (player: number | null) => player != null && majorSlots.has(player)
  for (const event of log.events) {
    const { attacker, defender, turn } = event
    const known = (player: number | null): player is number => player != null && player >= 0
    switch (event.type) {
      case 'Death':
        if (!known(attacker) || !known(defender)) break
        if (major(defender)) entry(turn, attacker).kills++
        else entry(turn, attacker).killsOther++
        if (major(attacker)) entry(turn, defender).unitsLost++
        else entry(turn, defender).unitsLostOther++
        break
      case 'Unit Capture':
        if (known(attacker)) entry(turn, attacker).unitsCaptured++
        break
      case 'District Death':
        if (event.defenderType !== 'DISTRICT_CITY_CENTER') break
        if (known(attacker)) entry(turn, attacker).citiesConquered++
        if (known(defender)) entry(turn, defender).citiesLost++
        break
      case 'Improvement Pillaged':
        if (known(defender)) entry(turn, defender).pillagedImprovements++
        break
      case 'Building Pillaged':
        if (known(defender)) entry(turn, defender).pillagedBuildings++
        break
      case 'District Pillaged':
        if (known(defender)) entry(turn, defender).pillagedDistricts++
        break
    }
  }
  return byTurn
}

export function emptyMayhemTurn(): CivupMayhemTurn {
  return Object.fromEntries(MAYHEM_TOTAL_KEYS.map(key => [key, 0])) as unknown as CivupMayhemTurn
}
