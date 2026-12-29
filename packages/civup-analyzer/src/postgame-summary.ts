import type {
  CivupAnalysisEvent,
  CivupAnalysisMetric,
  CivupAnalysisPlayerTurn,
  CivupPostgameReport,
} from './postgame-types.ts'
import { civHash, DISTRICT_TYPE_NAMES, GOVERNOR_TYPE_NAMES } from './civ-hash.ts'

/** Bump when a field changes meaning, so stored summaries can be told apart. */
export const PARTICIPANT_SUMMARY_VERSION = 1

export interface CivupBuildSummary {
  /** District types in the order they were completed, without city centres; at most 12. */
  districts: string[]
  /** Most cities owned on any recorded turn. */
  maxCities: number | null
  /** Governor types in order of first appointment. */
  governors: string[]
}

export interface CivupStandingCurve {
  /** Recorded turns, ascending. */
  turns: number[]
  /**
   * Standing on each turn among the match's players: 1 is ahead of everyone, 0 behind everyone.
   * Averaged over science, culture, production, cities and population, where recorded.
   */
  values: number[]
  /** Turns on which another player took one of this player's cities. */
  citiesLost: number[]
}

/** Raw play-style measures; null when the recording can't support the value. */
export interface CivupStyleInputs {
  citiesAtTurn50: number | null
  citiesAtTurn75: number | null
  maxCities: number | null
  populationPerCity: number | null
  /** Average city yields per recorded turn. */
  science: number | null
  culture: number | null
  faith: number | null
  gold: number | null
  technologiesBoostedPer100Turns: number | null
  civicsBoostedPer100Turns: number | null
  /** Tribal villages entered up to turn 40; null unless every turn up to 40 was recorded. */
  hutsByTurn40: number | null
  firstDistrictTurn: number | null
  /** Health removed from other major players over the recorded game; null without a combat log. */
  damageDealtToMajors?: number | null
  /** Health lost to other major players over the recorded game; null without a combat log. */
  damageTakenFromMajors?: number | null
  /** Units of other major players destroyed; null without a mayhem log. */
  unitsDefeated?: number | null
  /** Cities captured from any player; null without a mayhem log. */
  citiesCaptured?: number | null
  /** One-time gold sent in deals; null without a deal log. */
  goldSent?: number | null
}

export interface CivupParticipantSummary {
  build: CivupBuildSummary
  standing: CivupStandingCurve
  style: CivupStyleInputs
}

const STANDING_METRICS = [
  'science',
  'culture',
  'production',
  'cities',
  'population',
] as const satisfies readonly CivupAnalysisMetric[]
const MAX_BUILD_DISTRICTS = 12
const HUT_TURNS = 40

const DISTRICTS = new Map<number, string>(DISTRICT_TYPE_NAMES.map(type => [civHash(type), type]))
const GOVERNORS = new Map<number, string>(GOVERNOR_TYPE_NAMES.map(type => [civHash(type), type]))
const CITY_CENTER = 'DISTRICT_CITY_CENTER'

/**
 * Per-player build, standing curve and play-style inputs for the given game slots (by default every
 * major player). Standing compares only these players. Work is linear in turns and events.
 */
export function summarizeParticipants(
  report: CivupPostgameReport,
  slots: readonly number[] = report.players
    .filter(player => player.classification === 'major')
    .map(player => player.slot),
): Map<number, CivupParticipantSummary> {
  const wanted = new Set(slots)
  const turnsBySlot = new Map<number, Map<number, CivupAnalysisPlayerTurn>>()
  for (const player of report.players) {
    if (!wanted.has(player.slot)) continue
    const turns = new Map<number, CivupAnalysisPlayerTurn>()
    for (const point of player.turns)
      if (point.coverage === 'observed' || point.coverage === 'partial') turns.set(point.turn, point)
    turnsBySlot.set(player.slot, turns)
  }
  const eventsBySlot = new Map<number, CivupAnalysisEvent[]>(slots.map(slot => [slot, []]))
  const citiesLost = new Map<number, number[]>(slots.map(slot => [slot, []]))
  for (const event of report.events) {
    if (event.type === 'cityOwnerChanged') {
      const previous = event.details.previousOwner
      if (typeof previous === 'number' && previous !== event.slot) citiesLost.get(previous)?.push(event.turn)
    }
    eventsBySlot.get(event.slot)?.push(event)
  }

  const standing = standingCurves(turnsBySlot)
  const hutsRecorded = recordedFromStart(report, HUT_TURNS)
  const summaries = new Map<number, CivupParticipantSummary>()
  for (const slot of slots) {
    const turns = [...(turnsBySlot.get(slot)?.values() ?? [])].sort((left, right) => left.turn - right.turn)
    const events = [...(eventsBySlot.get(slot) ?? [])].sort((left, right) => left.turn - right.turn)
    const districts = completedDistricts(events)
    const maxCities = maximum(turns.map(point => point.values.cities))
    summaries.set(slot, {
      build: {
        districts: districts.map(district => district.type).slice(0, MAX_BUILD_DISTRICTS),
        maxCities,
        governors: [
          ...new Set(
            events.flatMap(event => {
              if (event.type !== 'governorAssigned') return []
              const type = GOVERNORS.get(Number(event.details.governorType))
              return type ? [type] : []
            }),
          ),
        ],
      },
      standing: {
        turns: standing.get(slot)?.turns ?? [],
        values: standing.get(slot)?.values ?? [],
        citiesLost: (citiesLost.get(slot) ?? []).sort((left, right) => left - right),
      },
      style: {
        citiesAtTurn50: valueAtTurn(turns, 'cities', 50),
        citiesAtTurn75: valueAtTurn(turns, 'cities', 75),
        maxCities,
        populationPerCity: round(
          average(
            turns.flatMap(point =>
              point.values.population != null && point.values.cities
                ? [point.values.population / point.values.cities]
                : [],
            ),
          ),
        ),
        science: round(average(turns.map(point => point.values.science))),
        culture: round(average(turns.map(point => point.values.culture))),
        faith: round(average(turns.map(point => point.values.faithIncome))),
        gold: round(average(turns.map(point => point.values.goldIncome))),
        // The counts are totals since the start of the game, so the last recorded turn gives the rate.
        technologiesBoostedPer100Turns: perHundredTurns(turns, 'technologiesBoosted'),
        civicsBoostedPer100Turns: perHundredTurns(turns, 'civicsBoosted'),
        hutsByTurn40: hutsRecorded
          ? events
              .filter(event => event.type === 'goodyHutCategoryCountChanged' && event.turn <= HUT_TURNS)
              .reduce(
                (sum, event) =>
                  sum + Math.max(0, Number(event.details.currentValue) - Number(event.details.previousValue) || 0),
                0,
              )
          : null,
        firstDistrictTurn: districts[0]?.turn ?? null,
        damageDealtToMajors: lastValue(turns, 'damageDealt'),
        damageTakenFromMajors: lastValue(turns, 'damageTaken'),
        unitsDefeated: lastValue(turns, 'kills'),
        citiesCaptured: lastValue(turns, 'citiesConquered'),
        goldSent: lastValue(turns, 'goldGiven'),
      },
    })
  }
  return summaries
}

function standingCurves(turnsBySlot: ReadonlyMap<number, ReadonlyMap<number, CivupAnalysisPlayerTurn>>) {
  const turnSet = new Set<number>()
  for (const turns of turnsBySlot.values()) for (const turn of turns.keys()) turnSet.add(turn)
  const allTurns = [...turnSet].sort((left, right) => left - right)
  const curves = new Map<number, { turns: number[]; values: number[] }>()
  for (const turn of allTurns) {
    const totals = new Map<number, { sum: number; count: number }>()
    for (const metric of STANDING_METRICS) {
      const values: Array<[number, number]> = []
      for (const [slot, turns] of turnsBySlot) {
        const value = turns.get(turn)?.values[metric]
        if (value != null) values.push([slot, value])
      }
      if (values.length < 2) continue
      for (const [slot, value] of values) {
        // Ties count half, so equal players share the same standing.
        let ahead = 0
        for (const [other, otherValue] of values) {
          if (other === slot) continue
          if (value > otherValue) ahead += 1
          else if (value === otherValue) ahead += 0.5
        }
        const total = totals.get(slot) ?? { sum: 0, count: 0 }
        total.sum += ahead / (values.length - 1)
        total.count += 1
        totals.set(slot, total)
      }
    }
    for (const [slot, total] of totals) {
      const curve = curves.get(slot) ?? { turns: [], values: [] }
      curve.turns.push(turn)
      curve.values.push(Math.round((total.sum / total.count) * 100) / 100)
      curves.set(slot, curve)
    }
  }
  return curves
}

function completedDistricts(events: readonly CivupAnalysisEvent[]) {
  return events.flatMap(event => {
    // A district placed and finished between two recorded turns appears once, already built.
    const completed =
      event.type === 'districtBuilt' ||
      (event.type === 'districtFirstObserved' && event.details.built != null && event.details.built !== 0)
    if (!completed) return []
    const type = DISTRICTS.get(Number(event.details.districtType))
    return type && type !== CITY_CENTER ? [{ type, turn: event.turn }] : []
  })
}

/** True when every turn from the start of the game up to `turn` was recorded. */
function recordedFromStart(report: CivupPostgameReport, turn: number) {
  const first = report.coverage.turns[0]
  const last = report.coverage.turns.at(-1)
  if (first == null || last == null || first > 2 || last < turn) return false
  return !report.coverage.gaps.some(gap => gap.fromTurn <= turn)
}

function valueAtTurn(turns: readonly CivupAnalysisPlayerTurn[], metric: CivupAnalysisMetric, turn: number) {
  if (!turns.some(point => point.turn >= turn)) return null
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const point = turns[index]!
    if (point.turn <= turn && point.values[metric] != null) return point.values[metric]
  }
  return null
}

function lastValue(turns: readonly CivupAnalysisPlayerTurn[], metric: CivupAnalysisMetric) {
  return turns.findLast(point => point.values[metric] != null)?.values[metric] ?? null
}

function perHundredTurns(turns: readonly CivupAnalysisPlayerTurn[], metric: CivupAnalysisMetric) {
  const last = turns.findLast(point => point.values[metric] != null)
  return last && last.turn > 0 ? round((last.values[metric]! / last.turn) * 100) : null
}

function maximum(values: ReadonlyArray<number | null>) {
  const present = values.filter((value): value is number => value != null)
  return present.length ? Math.max(...present) : null
}

function average(values: ReadonlyArray<number | null>) {
  const present = values.filter((value): value is number => value != null)
  return present.length ? present.reduce((sum, value) => sum + value, 0) / present.length : null
}

function round(value: number | null) {
  return value == null ? null : Math.round(value * 100) / 100
}
