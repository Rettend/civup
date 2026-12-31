import type { CivupPaceSection } from './pace/section.ts'
import type { CivupAnalysisEvent, CivupAnalysisValues, CivupPostgameReport } from './postgame-types.ts'
import { expect, test } from 'bun:test'
import { compactPostgameReport, packColumn, packRows, unpackColumn, unpackRows } from './postgame-compact.ts'
import { buildAnalysisTeams } from './postgame-teams.ts'
import { CIVUP_ANALYSIS_METRICS } from './postgame-types.ts'
import { parsePostgameReport } from './postgame.ts'

const TURNS = Array.from({ length: 10 }, (_, index) => index + 1)
const empty = () =>
  Object.fromEntries(Object.keys(CIVUP_ANALYSIS_METRICS).map(key => [key, null])) as CivupAnalysisValues

function event(index: number, turn: number, details: CivupAnalysisEvent['details']): CivupAnalysisEvent {
  return {
    id: `${turn - 1}:${index}`,
    type: 'techCompleted',
    turn,
    previousTurn: turn - 1,
    slot: 0,
    sourceIndex: turn - 1,
    evidence: 'snapshot-difference',
    parserType: 'techCompleted',
    details,
  }
}

function report(): CivupPostgameReport {
  const value: CivupPostgameReport = {
    tool: 'civup-analyzer',
    kind: 'postgame-analysis',
    schemaVersion: 1,
    analysisVersion: 1,
    generatedAt: '2026-01-01T00:00:00.000Z',
    attempt: { id: 'attempt', authority: 'local-unverified' },
    source: {
      kind: 'autosave-zip',
      sha256: 'a'.repeat(64),
      byteLength: 1,
      parserVersion: 'test',
      inputSchemaVersion: null,
    },
    contexts: [],
    metrics: CIVUP_ANALYSIS_METRICS,
    coverage: {
      state: 'partial',
      wholeMatch: 'unknown',
      turns: TURNS,
      gaps: [],
      failed: [],
      unnumberedSourceIndexes: [],
      duplicateSnapshots: 0,
      excludedSlots: [],
    },
    captures: TURNS.map(turn => ({
      sourceIndex: turn - 1,
      sha256: 'b'.repeat(64),
      hashBasis: 'save-bytes' as const,
      turn,
      turnBasis: 'save-metadata' as const,
      duplicateOf: null,
    })),
    players: [
      {
        slot: 0,
        classification: 'major',
        identities: [],
        turns: TURNS.map(turn => ({
          turn,
          sourceIndex: turn - 1,
          coverage: turn === 4 ? ('partial' as const) : ('observed' as const),
          identity: null,
          values: { ...empty(), science: turn + 0.234, treasury: 50, culture: turn < 4 ? turn : null },
        })),
      },
      {
        slot: 1,
        classification: 'city-state',
        identities: [],
        turns: TURNS.slice(0, 5).map(turn => ({
          turn,
          sourceIndex: turn - 1,
          coverage: 'observed' as const,
          identity: null,
          values: empty(),
        })),
      },
    ],
    teams: [],
    events: TURNS.slice(1)
      .flatMap(turn => [
        { hash: 1000 + (turn % 2), unit: [5, 6] },
        { hash: 1000, unit: [5] },
      ])
      .map((details, index) => event(index, Math.floor(index / 2) + 2, details)),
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
  return { ...value, teams: buildAnalysisTeams(value) }
}

const reread = (value: unknown) => parsePostgameReport(JSON.parse(JSON.stringify(value)))

test('the compact form reads back as the full report with values rounded to tenths', () => {
  const original = report()
  const compact = compactPostgameReport(original)
  expect(compact.schemaVersion).toBe(2)
  expect(compact).not.toHaveProperty('metrics')
  expect(compact).not.toHaveProperty('teams')
  expect(compact.players[0]).not.toHaveProperty('turns')
  expect(compact.players[0]!.values).toEqual({
    science: [1.2, 2.2, 3.2, 4.2, 5.2, 6.2, 7.2, 8.2, 9.2, 10.2],
    treasury: 50,
    culture: [1, 2, 3],
  })
  expect(compact.players[1]).toMatchObject({ turns: [1, 2, 3, 4, 5], values: {} })
  expect(compact.events.values).toEqual([5, 1000, 6, 1001])
  expect(compact.events).not.toHaveProperty('ids')

  const rounded = report()
  for (const point of rounded.players[0]!.turns) point.values.science = Math.round(point.values.science! * 10) / 10
  rounded.teams = buildAnalysisTeams(rounded)
  expect(reread(compact)).toEqual(parsePostgameReport(rounded))
  expect(reread(original)).toEqual(parsePostgameReport(report()))
})

test('event IDs that differ from their position are kept', () => {
  const original = report()
  original.events[3]!.id = 'custom'
  const compact = compactPostgameReport(original)
  expect(compact.events.ids?.[3]).toBe('custom')
  expect(reread(compact).events.map(event => event.id)).toEqual(original.events.map(event => event.id))
})

test('columns use the shortest form and read back to one value per turn', () => {
  expect(packColumn([null, null])).toBeUndefined()
  expect(packColumn(['observed', 'observed'])).toBe('observed')
  expect(packColumn([1, 2, null, null])).toEqual([1, 2])
  const long = [...Array.from({ length: 40 }, () => 3), ...Array.from({ length: 40 }, () => null)]
  expect(packColumn([1, ...long])).toEqual({ runs: [1, 1, 3, 40, null, 40] })
  const integer = (value: unknown): value is number => typeof value === 'number'
  for (const values of [
    [null, null],
    [4, 4],
    [1, 2, null, null],
    [1, ...long],
  ])
    expect(unpackColumn(packColumn(values), values.length, integer)).toEqual(values)
  expect(unpackColumn({ runs: [1, 3] }, 2, integer)).toBeNull()
  expect(unpackColumn([1, 2, 3], 2, integer)).toBeNull()
  expect(unpackColumn('text', 2, integer)).toBeNull()
})

test('event rows keep detail order, references and own property names across changing shapes', () => {
  const events = Array.from({ length: 8 }, (_, i) => ({
    head: ['a'],
    fixed: [i],
    details: { hash: 5, items: [8, 9], mixed: i ? 1 : [1], ['__proto__']: true },
  }))
  const other = { head: ['a'], fixed: [8], details: { items: [8, 9], hash: 5, mixed: 1, ['__proto__']: true } }
  const rows = [...events, other, events[0]!]
  const packed = packRows(rows)
  expect(packed.shapes).toEqual([
    ['a', 'hash', 'items', 'mixed', '__proto__'],
    ['a', 'items', 'hash', 'mixed', '__proto__'],
  ])
  expect(packed.refs).toEqual([[0, 1], []])
  expect(packed.values).toEqual([5, 8, 9])
  const restored = unpackRows(packed, 1, 1)!
  expect(JSON.stringify(restored)).toBe(JSON.stringify(rows))
  expect(Object.getPrototypeOf(restored[0]!.details)).toBe(Object.prototype)
})

test('malformed compact reports are rejected', () => {
  const broken = [
    (value: any) => (value.players[0].values.unknownMetric = 1),
    (value: any) => (value.players[0].values.science = { runs: [1, 11] }),
    (value: any) => (value.players[1].turns = [1, 2, 99]),
    (value: any) => value.events.rows[0].push(1),
    (value: any) => (value.events.rows[0][0] = 99),
    (value: any) => (value.events.rows[0][3] = 999),
    (value: any) => (value.events.refs = []),
    (value: any) => (value.events.ids = ['too-short']),
  ]
  for (const change of broken) {
    const value = JSON.parse(JSON.stringify(compactPostgameReport(report())))
    change(value)
    expect(() => parsePostgameReport(value)).toThrow()
  }
})

function withPace(base = report()): CivupPostgameReport & { pace: CivupPaceSection } {
  const [first, second] = base.players
  return {
    ...base,
    pace: {
      speed: 'GAMESPEED_ONLINE',
      mode: 'duel',
      players: [
        {
          slot: first!.slot,
          leader: 'LEADER_SAMPLE_ONE',
          isHuman: true,
          log: [1, 2, 3].map(turn => ({ turn, metrics: { production: turn * 2.5, food: 3 } })),
          turns: TURNS.map(turn => ({
            turn,
            mines: turn > 5 ? 1 : 0,
            buildersBuilt: turn > 3 ? 1 : null,
            builderChargesUsed: null,
            productionPerCitizen: turn > 5 ? 2.25 : null,
            productionSource: turn > 5 ? 'save' : null,
          })),
          timings: { firstSettler: 4, eraChange1: 9 },
        },
        { slot: second!.slot, leader: null, isHuman: false, log: [], turns: [], timings: {} },
      ],
    },
  }
}

test('military strength stays out of the values that older servers check', () => {
  const original = withPace()
  original.players[0]!.turns.forEach(point => (point.values.militaryStrength = point.turn * 20))
  original.teams = buildAnalysisTeams(original)
  const compact = compactPostgameReport(original)
  expect(compact.players[0]!.values).not.toHaveProperty('militaryStrength')
  expect(reread(compact).players[0]!.turns.map(point => point.values.militaryStrength)).toEqual(TURNS.map(t => t * 20))
  const broken = JSON.parse(JSON.stringify(compact))
  broken.pace.players[0].strength = 'high'
  expect(() => reread(broken)).toThrow()
})

test('the pace section survives the compact form and is checked', () => {
  const original = withPace()
  const compact = compactPostgameReport(original)
  expect(compact.pace!.players[0]).toMatchObject({ turns: TURNS, logTurns: [1, 2, 3], timings: { firstSettler: 4 } })
  expect(compact.pace!.players[0]).not.toHaveProperty('builderChargesUsed')
  const expected = withPace()
  expected.pace.players[0]!.turns.forEach(row => (row.productionPerCitizen &&= 2.3))
  expect(reread(compact)?.pace).toEqual(expected.pace)
  expect(reread(original)?.pace).toEqual(original.pace)
  expect(reread(report())).not.toHaveProperty('pace')

  const foreign = withPace()
  foreign.pace.players[1]!.slot = 40
  expect(() => reread(foreign)).toThrow()
  const leader = JSON.parse(JSON.stringify(compact))
  leader.pace.players[0].leader = '<script>'
  expect(() => reread(leader)).toThrow()
  const short = JSON.parse(JSON.stringify(compact))
  short.pace.players[0].logTurns = [1, 2]
  expect(() => reread(short)).toThrow()
  const unknown = JSON.parse(JSON.stringify(compact))
  unknown.pace.players[0].log.score = [1, 2, 3]
  expect(() => reread(unknown)).toThrow()
})
