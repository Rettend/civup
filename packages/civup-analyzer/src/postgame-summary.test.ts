import type {
  CivupAnalysisEvent,
  CivupAnalysisPlayer,
  CivupAnalysisValues,
  CivupPostgameReport,
} from './postgame-types.ts'
import { expect, test } from 'bun:test'
import { civHash } from './civ-hash.ts'
import { summarizeParticipants } from './postgame-summary.ts'
import { CIVUP_ANALYSIS_METRICS } from './postgame-types.ts'

type Turn = [turn: number, values: Partial<CivupAnalysisValues>, coverage?: 'observed' | 'partial' | 'missing']

function player(slot: number, turns: Turn[], classification: CivupAnalysisPlayer['classification'] = 'major') {
  const empty = Object.fromEntries(Object.keys(CIVUP_ANALYSIS_METRICS).map(key => [key, null])) as CivupAnalysisValues
  return {
    slot,
    classification,
    identities: [],
    turns: turns.map(([turn, values, coverage = 'observed']) => ({
      turn,
      sourceIndex: 0,
      coverage,
      identity: null,
      values: { ...empty, ...values },
    })),
  } satisfies CivupAnalysisPlayer
}

function event(slot: number, type: CivupAnalysisEvent['type'], turn: number, details: CivupAnalysisEvent['details']) {
  return {
    id: `${slot}:${type}:${turn}`,
    type,
    turn,
    previousTurn: turn - 1,
    slot,
    sourceIndex: 0,
    evidence: 'snapshot-difference',
    parserType: type,
    details,
  } satisfies CivupAnalysisEvent
}

function report(players: CivupAnalysisPlayer[], events: CivupAnalysisEvent[] = [], turns = [1]): CivupPostgameReport {
  return {
    tool: 'civup-analyzer',
    kind: 'postgame-analysis',
    schemaVersion: 1,
    analysisVersion: 1,
    generatedAt: '2026-01-01T00:00:00.000Z',
    attempt: { id: 'attempt', authority: 'local-unverified' },
    source: {
      kind: 'snapshot-timeline',
      sha256: 'a'.repeat(64),
      byteLength: 1,
      parserVersion: 'test',
      inputSchemaVersion: 1,
    },
    contexts: [],
    metrics: CIVUP_ANALYSIS_METRICS,
    coverage: {
      state: 'partial',
      wholeMatch: 'unknown',
      turns,
      gaps: [],
      failed: [],
      unnumberedSourceIndexes: [],
      duplicateSnapshots: 0,
      excludedSlots: [],
    },
    captures: [],
    players,
    teams: [],
    events,
    logs: {
      combat: {
        status: 'unavailable',
        sha256: null,
        rows: 0,
        skippedRows: 0,
        reloads: 0,
        supersededRows: 0,
        excessRemoved: 0,
        firstTurn: null,
        lastTurn: null,
      },
      mayhem: {
        status: 'unavailable',
        sha256: null,
        rows: 0,
        skippedRows: 0,
        reloads: 0,
        supersededRows: 0,
        firstTurn: null,
        lastTurn: null,
      },
      deals: {
        status: 'unavailable',
        sha256: null,
        rows: 0,
        skippedRows: 0,
        reloads: 0,
        supersededRows: 0,
        firstTurn: null,
        lastTurn: null,
      },
    },
    goldTransfers: null,
    performance: { status: 'unavailable', reason: 'not-calibrated' },
  }
}

const district = (type: string, built?: number) => ({
  districtType: civHash(type),
  ...(built == null ? {} : { built }),
})
const governor = (type: string) => ({ governorType: civHash(type), governorId: 1 })

test('build order lists completed districts and first governor appointments, dropping unknown types', () => {
  const events = [
    event(0, 'districtBuilt', 5, district('DISTRICT_CITY_CENTER')),
    event(0, 'districtBuilt', 10, district('DISTRICT_CAMPUS')),
    // Placed and finished between two recorded turns.
    event(0, 'districtFirstObserved', 12, district('DISTRICT_HOLY_SITE', 1)),
    // Placed but not finished.
    event(0, 'districtFirstObserved', 13, district('DISTRICT_COMMERCIAL_HUB', 0)),
    event(0, 'districtBuilt', 14, { districtType: civHash('DISTRICT_MODDED_PLAZA') }),
    event(1, 'districtBuilt', 15, district('DISTRICT_ENCAMPMENT')),
    event(0, 'governorAssigned', 15, governor('GOVERNOR_THE_EDUCATOR')),
    event(0, 'governorAssigned', 18, governor('GOVERNOR_THE_MERCHANT')),
    event(0, 'governorAssigned', 20, governor('GOVERNOR_MODDED')),
    event(0, 'governorAssigned', 25, governor('GOVERNOR_THE_EDUCATOR')),
    event(0, 'districtBuilt', 30, district('DISTRICT_THEATER')),
  ]
  const summaries = summarizeParticipants(
    report(
      [
        player(0, [
          [10, { cities: 2 }],
          [30, { cities: 4 }],
          [40, { cities: 3 }],
        ]),
        player(1, [[10, { cities: 1 }]]),
      ],
      events,
    ),
  )
  expect(summaries.get(0)!.build).toEqual({
    districts: ['DISTRICT_CAMPUS', 'DISTRICT_HOLY_SITE', 'DISTRICT_THEATER'],
    maxCities: 4,
    governors: ['GOVERNOR_THE_EDUCATOR', 'GOVERNOR_THE_MERCHANT'],
  })
  expect(summaries.get(0)!.style.firstDistrictTurn).toBe(10)
  expect(summaries.get(1)!.build).toEqual({ districts: ['DISTRICT_ENCAMPMENT'], maxCities: 1, governors: [] })

  const many = Array.from({ length: 15 }, (_, index) =>
    event(0, 'districtBuilt', 50 + index, district('DISTRICT_CAMPUS')),
  )
  expect(summarizeParticipants(report([player(0, [])], many)).get(0)!.build.districts).toHaveLength(12)
})

test('standing compares only the match players on each turn and records lost cities', () => {
  const players = [
    player(0, [
      [1, { science: 10, cities: 1 }],
      [2, { science: 30 }],
    ]),
    player(1, [
      [1, { science: 20, cities: 1 }],
      [2, { science: 5 }, 'missing'],
    ]),
    player(2, [[1, { science: 20, cities: 3 }]]),
    // City-states are not compared.
    player(60, [[1, { science: 99, cities: 9 }]], 'city-state'),
  ]
  const events = [
    event(1, 'cityOwnerChanged', 30, { previousOwner: 0, currentOwner: 1 }),
    event(60, 'cityOwnerChanged', 31, { previousOwner: 0, currentOwner: 60 }),
  ]
  const all = summarizeParticipants(report(players, events, [1, 2]))
  // Turn 1: science ranks 0, 0.75, 0.75 (a tie counts half); cities 0.25, 0.25, 1. Turn 2 has one recorded player.
  expect([0, 1, 2].map(slot => all.get(slot)!.standing)).toEqual([
    { turns: [1], values: [0.13], citiesLost: [30, 31] },
    { turns: [1], values: [0.5], citiesLost: [] },
    { turns: [1], values: [0.88], citiesLost: [] },
  ])
  expect(all.has(60)).toBe(false)

  const pair = summarizeParticipants(report(players, events, [1, 2]), [0, 1])
  expect(pair.get(0)!.standing.values).toEqual([0.25])
  expect(pair.get(1)!.standing.values).toEqual([0.75])
  expect(pair.has(2)).toBe(false)
})

test('style inputs that need a complete recording stay empty when turns are missing', () => {
  const turns: Turn[] = Array.from({ length: 60 }, (_, index) => [
    index + 1,
    {
      cities: Math.min(6, 1 + Math.floor(index / 10)),
      population: 12,
      technologiesBoosted: index === 59 ? 6 : null,
      science: 10,
    },
  ])
  const huts = [
    event(0, 'goodyHutCategoryCountChanged', 8, { previousValue: 0, currentValue: 1 }),
    event(0, 'goodyHutCategoryCountChanged', 39, { previousValue: 1, currentValue: 3 }),
    event(0, 'goodyHutCategoryCountChanged', 41, { previousValue: 3, currentValue: 4 }),
  ]
  const complete = summarizeParticipants(
    report(
      [player(0, turns)],
      huts,
      turns.map(([turn]) => turn),
    ),
  ).get(0)!.style
  expect(complete).toMatchObject({
    citiesAtTurn50: 5,
    // The recording ends at turn 60.
    citiesAtTurn75: null,
    maxCities: 6,
    hutsByTurn40: 3,
    technologiesBoostedPer100Turns: 10,
    science: 10,
    faith: null,
  })
  // 12 citizens over 1 to 6 cities, ten turns each.
  expect(complete.populationPerCity).toBe(4.9)

  const late = turns.slice(10)
  const partial = summarizeParticipants(
    report(
      [player(0, late)],
      huts,
      late.map(([turn]) => turn),
    ),
  ).get(0)!.style
  expect(partial.hutsByTurn40).toBeNull()
  const gap = report(
    [player(0, turns)],
    huts,
    turns.map(([turn]) => turn),
  )
  gap.coverage.gaps = [{ fromTurn: 20, toTurn: 22 }]
  expect(summarizeParticipants(gap).get(0)!.style.hutsByTurn40).toBeNull()
})
