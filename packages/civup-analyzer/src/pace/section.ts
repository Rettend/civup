import type { BenchmarkCohort, PaceMetrics } from './types.ts'
import { packColumn, roundAnalysisValue, unpackColumn } from '../postgame-compact.ts'
import { PACE_METRICS } from './types.ts'

export interface CivupPaceTurn {
  turn: number
  mines: number | null
  buildersBuilt: number | null
  builderChargesUsed: number | null
  productionPerCitizen: number | null
  productionSource: 'log' | 'save' | null
}

/** A district a player placed. The turns are the first ones it was seen in a save, and seen finished. */
export interface CivupPaceDistrict {
  type: number
  placed: number
  /** The placing player's city number in acquisition order, or null when unknown. */
  city?: number | null
  built: number | null
  /** Null unless the cost locked in at placement fits only one of the full and the discounted price. */
  discounted: boolean | null
}

export interface CivupPacePlayer {
  slot: number
  leader: string | null
  isHuman: boolean | null
  /** Rows of Civ's stats log matched to this player. Empty without the log or when two rows can't be told apart. */
  log: { turn: number; metrics: PaceMetrics }[]
  turns: CivupPaceTurn[]
  timings: Record<string, number>
  /** In the order they were placed. Missing from older analyses. */
  districts?: CivupPaceDistrict[]
}

export interface CivupPaceSection {
  speed: string | null
  mode: BenchmarkCohort['mode']
  players: CivupPacePlayer[]
}

type Column = ReturnType<typeof packColumn<number>>
export interface CivupCompactPace {
  speed: string | null
  mode: BenchmarkCohort['mode']
  players: {
    slot: number
    leader: string | null
    isHuman: boolean | null
    turns: number[]
    mines?: Column
    buildersBuilt?: Column
    builderChargesUsed?: Column
    productionPerCitizen?: Column
    productionSource?: ReturnType<typeof packColumn<string>>
    logTurns?: number[]
    log?: Partial<Record<(typeof PACE_METRICS)[number], Column>>
    timings: Record<string, number>
    districts?: CivupPaceDistrict[]
    /** Military strength on each of the report player's turns. Older servers turn it down among the values. */
    strength?: Column
  }[]
}

const TURN_FIELDS = ['mines', 'buildersBuilt', 'builderChargesUsed', 'productionPerCitizen'] as const
const MODES = new Set<unknown>(['duel', 'duo', 'squad', 'ffa', null])
const MAX_TURNS = 4096
const integer = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const record = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value)
const ascending = (turns: unknown): turns is number[] =>
  Array.isArray(turns) &&
  turns.length <= MAX_TURNS &&
  turns.every((turn, index) => integer(turn) && (index === 0 || turn > turns[index - 1]))

export function packPace(section: CivupPaceSection): CivupCompactPace {
  return {
    speed: section.speed,
    mode: section.mode,
    players: section.players.map(player => {
      const columns: Record<string, unknown> = {}
      for (const field of TURN_FIELDS) {
        const column = packColumn(player.turns.map(row => (row[field] == null ? null : roundAnalysisValue(row[field]))))
        if (column !== undefined) columns[field] = column
      }
      const source = packColumn(player.turns.map(row => row.productionSource))
      if (source !== undefined) columns.productionSource = source
      const log: Record<string, Column> = {}
      for (const metric of PACE_METRICS) {
        const column = packColumn(player.log.map(row => row.metrics[metric] ?? null))
        if (column !== undefined) log[metric] = column
      }
      return {
        slot: player.slot,
        leader: player.leader,
        isHuman: player.isHuman,
        turns: player.turns.map(row => row.turn),
        ...columns,
        ...(player.log.length && { logTurns: player.log.map(row => row.turn), log }),
        timings: player.timings,
        ...(player.districts && { districts: player.districts }),
      }
    }),
  }
}

function validTimings(value: unknown): value is Record<string, number> {
  return (
    record(value) &&
    Object.keys(value).length <= 64 &&
    Object.entries(value).every(([key, turn]) => /^[a-zA-Z0-9]{1,40}$/.test(key) && integer(turn))
  )
}

function validDistricts(value: unknown): value is CivupPaceDistrict[] {
  return (
    Array.isArray(value) &&
    value.length <= 2048 &&
    value.every(
      item =>
        record(item) &&
        integer(item.type) &&
        integer(item.placed) &&
        (item.city == null || (integer(item.city) && item.city > 0)) &&
        (item.built === null || integer(item.built)) &&
        (item.discounted === null || typeof item.discounted === 'boolean'),
    )
  )
}

/** Accepts the stored and the full form. Null when anything is malformed. */
export function unpackPace(value: unknown, ignoreUnknownFields = false): CivupPaceSection | null {
  if (!record(value) || !Array.isArray(value.players) || value.players.length > 64) return null
  if (!(value.speed === null || (typeof value.speed === 'string' && value.speed.length <= 128))) return null
  if (!MODES.has(value.mode)) return null
  const players: CivupPacePlayer[] = []
  const slots = new Set<number>()
  for (const item of value.players) {
    if (!record(item) || !integer(item.slot) || item.slot > 63 || slots.has(item.slot)) return null
    slots.add(item.slot)
    if (!(item.leader === null || (typeof item.leader === 'string' && /^LEADER_\w{1,96}$/.test(item.leader))))
      return null
    if (!(item.isHuman === null || typeof item.isHuman === 'boolean') || !validTimings(item.timings)) return null
    if (item.districts !== undefined && !validDistricts(item.districts)) return null
    const turns = Array.isArray(item.log) ? null : item.turns
    if (turns !== null && !ascending(turns)) return null
    let rows: CivupPaceTurn[]
    let log: CivupPacePlayer['log']
    if (turns) {
      const columns = TURN_FIELDS.map(field => unpackColumn(item[field], turns.length, finite))
      const source = unpackColumn(
        item.productionSource,
        turns.length,
        (v): v is 'log' | 'save' => v === 'log' || v === 'save',
      )
      if (columns.some(column => !column) || !source) return null
      rows = turns.map((turn, index) => ({
        turn,
        mines: columns[0]![index]!,
        buildersBuilt: columns[1]![index]!,
        builderChargesUsed: columns[2]![index]!,
        productionPerCitizen: columns[3]![index]!,
        productionSource: source[index]!,
      }))
      const logTurns = item.logTurns ?? []
      if (!ascending(logTurns) || (item.log !== undefined && !record(item.log))) return null
      const packed = (item.log ?? {}) as Record<string, unknown>
      if (!ignoreUnknownFields && Object.keys(packed).some(key => !(PACE_METRICS as readonly string[]).includes(key)))
        return null
      log = logTurns.map(turn => ({ turn, metrics: {} as PaceMetrics }))
      for (const metric of PACE_METRICS) {
        const column = unpackColumn(packed[metric], logTurns.length, finite)
        if (!column) return null
        column.forEach((v, index) => {
          if (v != null) log[index]!.metrics[metric] = v
        })
      }
    } else {
      if (!Array.isArray(item.turns) || !Array.isArray(item.log) || item.log.length > MAX_TURNS) return null
      rows = []
      for (const row of item.turns) {
        if (
          !record(row) ||
          !integer(row.turn) ||
          !TURN_FIELDS.every(field => row[field] === null || finite(row[field])) ||
          ![null, 'log', 'save'].includes(row.productionSource as string)
        )
          return null
        rows.push(row as unknown as CivupPaceTurn)
      }
      if (!ascending(rows.map(row => row.turn))) return null
      log = []
      for (const row of item.log) {
        if (!record(row) || !integer(row.turn) || !record(row.metrics)) return null
        const metrics = row.metrics
        if (
          !Object.entries(metrics).every(([key, v]) => (PACE_METRICS as readonly string[]).includes(key) && finite(v))
        )
          return null
        log.push({ turn: row.turn, metrics: metrics as PaceMetrics })
      }
      if (!ascending(log.map(row => row.turn))) return null
    }
    players.push({
      slot: item.slot,
      leader: item.leader,
      isHuman: item.isHuman,
      log,
      turns: rows,
      timings: item.timings,
      ...(item.districts && {
        districts: item.districts.map(({ type, placed, built, discounted, city }) =>
          city === undefined ? { type, placed, built, discounted } : { type, placed, built, discounted, city },
        ),
      }),
    })
  }
  return { speed: value.speed, mode: value.mode as BenchmarkCohort['mode'], players }
}

/** Keeps only the given slots, for public reports. */
export function selectPace(section: CivupPaceSection, slots: ReadonlySet<number>): CivupPaceSection {
  return { ...section, players: section.players.filter(player => slots.has(player.slot)) }
}
