import type { CivupAnalysisEvent, CivupPostgameReport } from './postgame-types.ts'
import type { EventsAnswer, GameEvent, RequestFor } from './query-types.ts'
import { civHash, createHashResolver } from './hash.ts'
import { EVENT_TYPES } from './postgame-types.ts'
import { list, page, range } from './query-page.ts'
import { WONDERS } from './review-values.ts'

const types = createHashResolver({ loadDefaultTypesDb: false })
const wonders = new Map(Object.keys(WONDERS).map(key => [civHash(`BUILDING_${key}`), `BUILDING_${key}`]))
const fields: Partial<Record<CivupAnalysisEvent['type'], string>> = {
  techCompleted: 'hash',
  civicCompleted: 'hash',
  cityBuiltItemCompleted: 'itemHash',
  governmentChanged: 'currentGovernment',
  districtFirstObserved: 'districtType',
  districtBuilt: 'districtType',
  districtPlaced: 'districtType',
  districtOwnerChanged: 'districtType',
  governorAssigned: 'governorType',
  governorPromoted: 'governorType',
  unitFirstObserved: 'unitType',
  unitNoLongerObserved: 'unitType',
  unitTypeChanged: 'currentUnitType',
  tileImprovementChanged: 'currentImprovementType',
  cityProductionChanged: 'currentProductionType',
  dedicationChanged: 'currentHash',
}

function project({ type, turn, slot, details }: CivupAnalysisEvent): GameEvent {
  const field = fields[type]
  const value = field ? details[field] : null
  const hash = typeof value === 'number' ? value >>> 0 : null
  const wonder = type === 'cityBuiltItemCompleted' && hash !== null ? wonders.get(hash) : undefined
  const item = hash === null ? null : (wonder ?? types.resolve(hash))
  const row: GameEvent = { turn, player: slot, kind: type, item }
  if (type === 'cityBuiltItemCompleted') row.wonder = item == null ? null : !!wonder
  if (type === 'techCompleted' || type === 'civicCompleted')
    row.boosted = typeof details.boosted === 'boolean' ? details.boosted : null
  if (type === 'cityOwnerChanged' || type === 'districtOwnerChanged') {
    const owner = details.previousOwner
    row.previousOwner = typeof owner === 'number' && Number.isInteger(owner) && owner >= 0 && owner <= 63 ? owner : null
  }
  return row
}

export function highlights(report: CivupPostgameReport, slots: Set<number>) {
  const firstCaptures: GameEvent[] = []
  const firstWonders: GameEvent[] = []
  for (const e of report.events) {
    if (!slots.has(e.slot)) continue
    if (e.type === 'cityOwnerChanged') firstCaptures.push(project(e))
    if (e.type === 'cityBuiltItemCompleted') {
      const row = project(e)
      if (row.wonder) firstWonders.push(row)
    }
  }
  const first = (rows: GameEvent[]) => rows.sort((a, b) => a.turn - b.turn).slice(0, 3)
  return { firstCaptures: first(firstCaptures), firstWonders: first(firstWonders) }
}

export function queryEvents(
  report: CivupPostgameReport,
  input: RequestFor<'events'>['input'],
  slots: Set<number>,
): EventsAnswer {
  const kinds =
    input.kinds === undefined
      ? null
      : new Set(list(input.kinds, [...EVENT_TYPES, 'trade', 'capture', 'wonder'], 'unknown_kind'))
  const inRange = range(input)
  const rows: GameEvent[] = []
  for (const event of report.events) {
    if (!slots.has(event.slot) || !inRange(event.turn)) continue
    const row = project(event)
    if (
      !kinds ||
      kinds.has(row.kind) ||
      (row.wonder && kinds.has('wonder')) ||
      (row.kind === 'cityOwnerChanged' && kinds.has('capture'))
    )
      rows.push(row)
  }
  if (!kinds || kinds.has('trade')) {
    for (const t of report.goldTransfers ?? []) {
      if (inRange(t.turn) && (slots.has(t.from) || slots.has(t.to))) {
        rows.push({
          kind: 'trade',
          turn: t.turn,
          player: t.from,
          to: t.to,
          amount: t.amount,
          duration: t.duration,
          item: null,
        })
      }
    }
  }
  return page(
    rows.sort((a, b) => a.turn - b.turn),
    input,
    (events, next) => ({ events, next }),
  )
}
