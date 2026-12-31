import type { CivupCompactPace } from './pace/section.ts'
import type {
  CivupAnalysisEvent,
  CivupAnalysisMetric,
  CivupAnalysisPlayer,
  CivupAnalysisValues,
  CivupPostgameReport,
} from './postgame-types.ts'
import { packPace, unpackPace } from './pace/section.ts'
import { buildAnalysisTeams, emptyAnalysisValues } from './postgame-teams.ts'
import { CIVUP_ANALYSIS_METRICS } from './postgame-types.ts'

/**
 * One value per turn: left out when every value is null, a single value when every turn has the same one,
 * an array with one entry per turn (trailing nulls left out), or runs of `[value, count, value, count, ...]`.
 */
export type CivupColumn<T extends string | number> = T | (T | null)[] | { runs: (T | number | null)[] }

export type CivupPackedValues = Partial<Record<CivupAnalysisMetric, CivupColumn<number>>>

export type CivupRowDetail = CivupAnalysisEvent['details'][string]

/** A list of records with varying detail keys, stored as rows. */
export interface CivupPackedRows {
  /** Fixed labels such as the event type, then the detail keys; shared by every row of that shape. */
  shapes: string[][]
  /** Shape index, the fixed numbers, then one value per detail key. */
  rows: (number | CivupRowDetail)[][]
  /** Repeated detail values. `refs[shape]` lists the detail keys whose row values are indexes into it. */
  values?: (string | number)[]
  refs?: number[][]
}

export interface CivupRow {
  head: string[]
  fixed: number[]
  details: Record<string, CivupRowDetail>
}

type PackedContact = [number, number, number, boolean | null, boolean | null, (number | null)?]

/** Stored form of a report: series by metric instead of an object per turn, and events as rows. */
export interface CivupCompactPostgameReport extends Omit<
  CivupPostgameReport,
  'schemaVersion' | 'metrics' | 'players' | 'teams' | 'events' | 'pace' | 'frontContacts'
> {
  schemaVersion: 2
  pace?: CivupCompactPace
  frontContacts?: PackedContact[]
  players: {
    slot: number
    classification: CivupAnalysisPlayer['classification']
    identities: CivupAnalysisPlayer['identities']
    /** Left out when the player has every report turn. */
    turns?: number[]
    coverage?: CivupColumn<CivupAnalysisPlayer['turns'][number]['coverage']>
    identity?: CivupColumn<number>
    values: CivupPackedValues
  }[]
  /** Shapes start with the event type and parser type; rows hold the turn and slot. */
  events: CivupPackedRows & {
    /** Only when an ID differs from `<sourceIndex>:<position>`. */
    ids?: string[]
  }
}

export const CIVUP_COMPACT_REPORT_LIMITS = { playerTurns: 100_000 } as const

const integer = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const text = (value: unknown): value is string => typeof value === 'string'
const record = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value)

/** Yields are fractions of 1/256; a tenth is as precise as any chart or table shows. */
export function roundAnalysisValue(value: number) {
  return Number.isInteger(value) ? value : Math.round(value * 10) / 10
}

export function packColumn<T extends string | number>(values: readonly (T | null)[]): CivupColumn<T> | undefined {
  if (values.every(value => value === null)) return undefined
  if (values.every(value => value === values[0])) return values[0]!
  let end = values.length
  while (values[end - 1] === null) end--
  const list = values.slice(0, end)
  const runs: (T | number | null)[] = []
  for (const value of values) {
    if (runs.length && runs[runs.length - 2] === value) (runs[runs.length - 1] as number)++
    else runs.push(value, 1)
  }
  return JSON.stringify(runs).length + 9 < JSON.stringify(list).length ? { runs } : list
}

/** Null when the column is malformed. */
export function unpackColumn<T extends string | number>(
  column: unknown,
  length: number,
  valid: (value: unknown) => value is T,
): (T | null)[] | null {
  if (column === undefined) return Array.from({ length }, () => null)
  if (Array.isArray(column)) {
    if (column.length > length || !column.every(value => value === null || valid(value))) return null
    return [...(column as (T | null)[]), ...Array.from({ length: length - column.length }, () => null)]
  }
  if (record(column)) {
    const runs = column.runs
    if (!Array.isArray(runs) || runs.length % 2 || Object.keys(column).length !== 1) return null
    const values: (T | null)[] = []
    for (let index = 0; index < runs.length; index += 2) {
      const value = runs[index]
      const count = runs[index + 1]
      if ((value !== null && !valid(value)) || !integer(count) || count < 1 || values.length + count > length)
        return null
      for (let repeat = 0; repeat < count; repeat++) values.push(value as T | null)
    }
    return values.length === length ? values : null
  }
  return valid(column) ? Array.from({ length }, () => column) : null
}

export function packAnalysisValues(points: readonly { values: CivupAnalysisValues }[]): CivupPackedValues {
  const packed: CivupPackedValues = {}
  for (const metric of Object.keys(CIVUP_ANALYSIS_METRICS) as CivupAnalysisMetric[]) {
    const column = packColumn(
      points.map(point => {
        const value = point.values[metric] ?? null
        return value === null ? null : roundAnalysisValue(value)
      }),
    )
    if (column !== undefined) packed[metric] = column
  }
  return packed
}

/** Null when a series is malformed or names an unknown metric. */
export function unpackAnalysisValues(packed: unknown, length: number): CivupAnalysisValues[] | null {
  if (!record(packed)) return null
  const metrics = Object.keys(CIVUP_ANALYSIS_METRICS) as CivupAnalysisMetric[]
  if (Object.keys(packed).some(key => !metrics.includes(key as CivupAnalysisMetric))) return null
  const values = Array.from({ length }, emptyAnalysisValues)
  for (const metric of metrics) {
    const column = unpackColumn(packed[metric], length, finite)
    if (!column) return null
    for (let index = 0; index < length; index++) values[index]![metric] = column[index]!
  }
  return values
}

function matchesShape(shape: string[], head: string[], keys: string[]) {
  if (shape.length !== head.length + keys.length) return false
  for (let i = 0; i < head.length; i++) if (shape[i] !== head[i]) return false
  for (let i = 0; i < keys.length; i++) if (shape[head.length + i] !== keys[i]) return false
  return true
}

export function packRows(items: readonly CivupRow[]): CivupPackedRows
export function packRows<T>(items: readonly T[], project: (item: T, index: number) => CivupRow): CivupPackedRows
export function packRows<T>(items: readonly T[], project?: (item: T, index: number) => CivupRow): CivupPackedRows {
  const shapes: string[][] = []
  const shapeIndex = new Map<string, number>()
  const recent = new Map<string, { at: number; headLength: number }>()
  const rows: (number | CivupRowDetail)[][] = []
  const fixedLength = new Map<number, number>()
  for (let i = 0; i < items.length; i++) {
    const item = project ? project(items[i]!, i) : (items[i] as CivupRow)
    const keys = Object.keys(item.details)
    const type = item.head[0]!
    const previous = recent.get(type)
    let at: number | undefined
    if (previous && previous.headLength === item.head.length && matchesShape(shapes[previous.at]!, item.head, keys)) {
      at = previous.at
    } else {
      const shape = [...item.head, ...keys]
      const key = JSON.stringify([item.head.length, shape])
      at = shapeIndex.get(key)
      if (at === undefined) {
        at = shapes.push(shape) - 1
        shapeIndex.set(key, at)
        fixedLength.set(at, 1 + item.fixed.length)
      }
      recent.set(type, { at, headLength: item.head.length })
    }
    const row: (number | CivupRowDetail)[] = [at]
    row.length = 1 + item.fixed.length + keys.length
    let pos = 1
    for (const value of item.fixed) row[pos++] = value
    for (const name of keys) row[pos++] = item.details[name]!
    rows.push(row)
  }
  // A key goes through the table when it holds only strings and numbers, or only number lists, and repeats a lot.
  const byShape = shapes.map(() => [] as (number | CivupRowDetail)[][])
  for (const row of rows) byShape[row[0] as number]!.push(row)
  const refs = shapes.map((_shape, at) => {
    const start = fixedLength.get(at)!
    const keyCount = rows.length && byShape[at]!.length ? byShape[at]![0]!.length - start : 0
    return Array.from({ length: keyCount }, (_, keyAt) => keyAt).filter(keyAt => {
      let count = 0
      let lists: boolean | undefined
      const distinct = new Set<number | string>()
      for (const row of byShape[at]!) {
        const value = row[start + keyAt]
        if (value === null) continue
        if (Array.isArray(value)) {
          if (lists === false) return false
          lists = true
          for (const entry of value) {
            if (typeof entry !== 'number') return false
            count++
            distinct.add(entry)
          }
        } else {
          if (lists || (typeof value !== 'number' && typeof value !== 'string')) return false
          lists = false
          count++
          distinct.add(value)
        }
      }
      return count >= 8 && distinct.size * 2 <= count
    })
  })
  if (!refs.some(list => list.length)) return { shapes, rows }
  const counts = new Map<string | number, number>()
  const each = (visit: (row: (number | CivupRowDetail)[], index: number) => void) => {
    for (const row of rows) {
      const start = fixedLength.get(row[0] as number)!
      for (const keyAt of refs[row[0] as number]!) visit(row, start + keyAt)
    }
  }
  const count = (item: string | number) => counts.set(item, (counts.get(item) ?? 0) + 1)
  each((row, index) => {
    const value = row[index]
    if (typeof value === 'string' || typeof value === 'number') count(value)
    else if (Array.isArray(value)) for (const item of value as number[]) count(item)
  })
  const values = [...counts].sort((left, right) => right[1] - left[1]).map(([value]) => value)
  const valueIndex = new Map(values.map((value, at) => [value, at]))
  each((row, index) => {
    const value = row[index]
    row[index] = Array.isArray(value)
      ? (value as number[]).map(item => valueIndex.get(item)!)
      : value === null
        ? null
        : valueIndex.get(value as string | number)!
  })
  return { shapes, rows, values, refs }
}

const detail = (value: unknown): value is CivupRowDetail =>
  value === null ||
  typeof value === 'string' ||
  typeof value === 'boolean' ||
  finite(value) ||
  (Array.isArray(value) && value.every(item => finite(item) || (Array.isArray(item) && item.every(finite))))

/** Null when the rows are malformed. Shapes must start with `headLength` labels and rows with `fixedLength` integers. */
export function unpackRows(packed: unknown, headLength: number, fixedLength: number): CivupRow[] | null {
  return mapRows(packed, headLength, fixedLength, (shape, row, details) => ({
    head: shape.slice(0, headLength),
    fixed: row.slice(1, 1 + fixedLength) as number[],
    details,
  }))
}

function mapRows<T>(
  packed: unknown,
  headLength: number,
  fixedLength: number,
  project: (shape: string[], row: unknown[], details: CivupRow['details'], index: number) => T,
): T[] | null {
  if (!record(packed) || !Array.isArray(packed.shapes) || !Array.isArray(packed.rows)) return null
  const shapes = packed.shapes
  if (!shapes.every(shape => Array.isArray(shape) && shape.length >= headLength && shape.every(text))) return null
  const table = packed.values === undefined ? [] : packed.values
  const refs = packed.refs === undefined ? shapes.map(() => []) : packed.refs
  if (
    !Array.isArray(table) ||
    !table.every(item => text(item) || finite(item)) ||
    !Array.isArray(refs) ||
    refs.length !== shapes.length ||
    !refs.every(
      (list, at) =>
        Array.isArray(list) &&
        list.every(keyAt => integer(keyAt) && keyAt < (shapes[at] as string[]).length - headLength),
    )
  )
    return null
  const lookup = (at: unknown) => (integer(at) && at < table.length ? table[at] : undefined)
  const items: T[] = []
  const values: unknown[] = []
  for (const row of packed.rows) {
    if (!Array.isArray(row) || !integer(row[0]) || row[0] >= shapes.length) return null
    const shape = shapes[row[0]] as string[]
    if (row.length !== 1 + fixedLength + shape.length - headLength) return null
    for (let i = 1; i <= fixedLength; i++) if (!integer(row[i])) return null
    values.length = shape.length - headLength
    for (let i = 0; i < values.length; i++) values[i] = row[1 + fixedLength + i]
    for (const keyAt of refs[row[0]] as number[]) {
      const value = values[keyAt]
      if (Array.isArray(value)) {
        const resolved = value.map(lookup)
        if (resolved.some(item => item === undefined)) return null
        values[keyAt] = resolved
      } else if (value !== null) {
        const resolved = lookup(value)
        if (resolved === undefined) return null
        values[keyAt] = resolved
      }
    }
    const details: CivupRow['details'] = {}
    for (let i = 0; i < values.length; i++) {
      const value = values[i]
      if (!detail(value)) return null
      const key = shape[headLength + i]!
      if (key === '__proto__')
        Object.defineProperty(details, key, { value, enumerable: true, configurable: true, writable: true })
      else details[key] = value
    }
    items.push(project(shape, row, details, items.length))
  }
  return items
}

function canonicalSources(report: Pick<CivupPostgameReport, 'captures' | 'coverage'>) {
  const failed = new Set(
    report.coverage.failed.filter(failure => failure.stage === 'save').map(failure => failure.sourceIndex),
  )
  const byTurn = new Map<number, number>()
  for (const capture of report.captures) {
    if (
      capture.turn != null &&
      capture.duplicateOf == null &&
      !failed.has(capture.sourceIndex) &&
      !byTurn.has(capture.turn)
    )
      byTurn.set(capture.turn, capture.sourceIndex)
  }
  return byTurn
}

const sameTurns = (left: readonly number[], right: readonly number[]) =>
  left.length === right.length && left.every((turn, index) => turn === right[index])

/**
 * Leaves out what a reader rebuilds: metric definitions, team totals, each turn's save index, event
 * `previousTurn`, `evidence` and default IDs. Yields are rounded to tenths.
 */
export function compactPostgameReport(report: CivupPostgameReport): CivupCompactPostgameReport {
  const sources = canonicalSources(report)
  const source = (turn: number, sourceIndex: number) => {
    if (sources.get(turn) !== sourceIndex) throw new Error(`Turn ${turn} does not use its canonical save.`)
  }
  const { metrics: _metrics, teams: _teams, events, players, pace, frontContacts, ...rest } = report
  for (const event of events) {
    source(event.turn, event.sourceIndex)
    if (event.previousTurn !== event.turn - 1 || event.evidence !== 'snapshot-difference')
      throw new Error('Events must compare consecutive turns.')
  }
  const customIds = events.some((event, index) => event.id !== `${event.sourceIndex}:${index}`)
  const packedPace = pace && packPace(pace)
  return {
    ...rest,
    schemaVersion: 2,
    ...(packedPace && { pace: packedPace }),
    ...(frontContacts && {
      frontContacts: frontContacts.map<PackedContact>(({ turn, slot, enemy, outgoing, incoming, units }) =>
        units === undefined ? [turn, slot, enemy, outgoing, incoming] : [turn, slot, enemy, outgoing, incoming, units],
      ),
    }),
    players: players.map(player => {
      for (const point of player.turns) source(point.turn, point.sourceIndex)
      const turns = player.turns.map(point => point.turn)
      const coverage = packColumn(player.turns.map(point => point.coverage))
      const identity = packColumn(player.turns.map(point => point.identity))
      const values = packAnalysisValues(player.turns)
      const pacePlayer = packedPace?.players.find(entry => entry.slot === player.slot)
      if (pacePlayer && values.militaryStrength !== undefined) {
        pacePlayer.strength = values.militaryStrength
        delete values.militaryStrength
      }
      return {
        slot: player.slot,
        classification: player.classification,
        identities: player.identities,
        ...(!sameTurns(turns, report.coverage.turns) && { turns }),
        ...(coverage !== undefined && { coverage }),
        ...(identity !== undefined && { identity }),
        values,
      }
    }),
    events: {
      ...packRows(events, event => ({
        head: [event.type, event.parserType],
        fixed: [event.turn, event.slot],
        details: event.details,
      })),
      ...(customIds && { ids: events.map(event => event.id) }),
    },
  }
}

/**
 * Rebuilds the full report from its stored form. Throws on malformed input; the result still needs
 * `parsePostgameReport`'s checks.
 */
export function expandCompactReport(
  value: Record<string, unknown>,
  ignoreUnknownFields = false,
): Record<string, unknown> {
  const fail = (): never => {
    throw new Error('Malformed compact report.')
  }
  const coverage = record(value.coverage) ? value.coverage : fail()
  const reportTurns = Array.isArray(coverage.turns) && coverage.turns.every(integer) ? coverage.turns : fail()
  if (!Array.isArray(value.players) || !Array.isArray(value.captures) || !Array.isArray(coverage.failed)) fail()
  if (!(value.captures as unknown[]).every(record) || !(coverage.failed as unknown[]).every(record)) fail()
  const sources = canonicalSources(value as unknown as CivupPostgameReport)
  const sourceOf = (turn: number) => sources.get(turn) ?? fail()
  const pacePlayers = record(value.pace) && Array.isArray(value.pace.players) ? value.pace.players.filter(record) : []
  let playerTurns = 0
  const players = (value.players as unknown[]).map(item => {
    const player = record(item) ? item : fail()
    const {
      turns: packedTurns,
      coverage: packedCoverage,
      identity: packedIdentity,
      values: packedValues,
      ...rest
    } = player
    const turns =
      packedTurns === undefined
        ? reportTurns
        : Array.isArray(packedTurns) && packedTurns.every(integer)
          ? packedTurns
          : fail()
    playerTurns += turns.length
    if (playerTurns > CIVUP_COMPACT_REPORT_LIMITS.playerTurns) fail()
    const coverages = unpackColumn(packedCoverage, turns.length, text) ?? fail()
    const identities = unpackColumn(packedIdentity, turns.length, integer) ?? fail()
    if (ignoreUnknownFields && record(packedValues)) {
      for (const field of Object.keys(packedValues))
        if (!Object.hasOwn(CIVUP_ANALYSIS_METRICS, field)) delete packedValues[field]
    }
    const values = unpackAnalysisValues(packedValues, turns.length) ?? fail()
    const strength = pacePlayers.find(entry => entry.slot === player.slot)?.strength
    if (strength !== undefined) {
      const column = unpackColumn(strength, turns.length, finite) ?? fail()
      values.forEach((point, index) => (point.militaryStrength = column[index]!))
    }
    return {
      ...rest,
      turns: turns.map((turn, index) => ({
        turn,
        sourceIndex: sourceOf(turn),
        coverage: coverages[index] ?? fail(),
        identity: identities[index],
        values: values[index],
      })),
    }
  })
  const packedEvents = record(value.events) ? value.events : fail()
  if (!Array.isArray(packedEvents.rows)) return fail()
  const ids =
    packedEvents.ids === undefined
      ? null
      : Array.isArray(packedEvents.ids) &&
          packedEvents.ids.length === packedEvents.rows.length &&
          packedEvents.ids.every(text)
        ? (packedEvents.ids as string[])
        : fail()
  const { schemaVersion: _version, players: _players, events: _events, pace: packedPace, ...rest } = value
  const pace = packedPace === undefined ? undefined : (unpackPace(packedPace, ignoreUnknownFields) ?? fail())
  if (value.frontContacts !== undefined) {
    if (!Array.isArray(value.frontContacts)) return fail()
    rest.frontContacts = value.frontContacts.map(row => {
      if (!Array.isArray(row) || (row.length !== 5 && row.length !== 6)) return fail()
      const [turn, slot, enemy, outgoing, incoming, units] = row
      return { turn, slot, enemy, outgoing, incoming, ...(row.length === 6 && { units }) }
    })
  }
  const expanded = {
    ...rest,
    ...(pace && { pace }),
    schemaVersion: 1,
    metrics: CIVUP_ANALYSIS_METRICS,
    players,
    events:
      mapRows(packedEvents, 2, 2, (head, row, details, index) => {
        const turn = row[1] as number
        const sourceIndex = sourceOf(turn)
        return {
          id: ids?.[index] ?? `${sourceIndex}:${index}`,
          type: head[0],
          turn,
          previousTurn: turn - 1,
          slot: row[2],
          sourceIndex,
          evidence: 'snapshot-difference',
          parserType: head[1],
          details,
        }
      }) ?? fail(),
  }
  return { ...expanded, teams: buildAnalysisTeams(expanded as unknown as CivupPostgameReport) }
}
