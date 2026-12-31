import type { CivReplayCitySnapshot, CivReplayPlayerSnapshot } from './civreplay/players.ts'
import type { CivReplaySnapshotTimeline, CivReplayTurnSnapshot } from './civreplay/snapshot.ts'
import type { SpawnWeights } from './spawn-weights.ts'
import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { constants, deflateSync } from 'node:zlib'
import { analyzeRankedRecording, localGameJson, rankedPayload } from '../scripts/desktop.ts'
import { parseCivReplayMap } from './civreplay/map.ts'
import * as replay from './civreplay/snapshot.ts'
import { SYNTHETIC_DEALS, SYNTHETIC_MAYHEM } from './game-logs.fixtures.ts'
import { civHash, crc32 } from './hash.ts'
import { localStartsAllowed } from './local-saves.ts'
import {
  analyzeLocalRecording,
  analyzePaceReportBytes,
  analyzePostgameReportWithPace,
  analyzeRankedReport,
  collectPaceInputs,
} from './pace/report.ts'
import { playerSpawns } from './player-spawns.ts'
import { analyzePostgameReportBytes, projectPostgameTimeline } from './postgame-report.ts'
import {
  playerRatingLabels,
  analysisSeries,
  compareAnalysisPlayersAtTurn,
  compactPostgameReport,
  parseLocalPostgameReport,
  parsePostgameReport,
  CIVUP_REPORT_IMPORT_LIMITS,
} from './postgame.ts'
import { extractSaveFilesFromSourceBytes, iterateSaveFilesFromSourceBytes, pickSaveFile } from './save-source.ts'
import { createScoreInputs } from './score-inputs.ts'
import { landScore } from './spawn-weights.ts'

test('keeps units, stockpiles and partial city yields separate without inventing unsupported metrics', () => {
  const complete = city({
    yields: [
      { hash: civHash('YIELD_SCIENCE'), value: 0 },
      { hash: civHash('YIELD_GOLD'), value: 8 },
    ],
  })
  const incomplete = city({ id: 2, yields: [{ hash: civHash('YIELD_GOLD'), value: 3 }] })
  const report = project([snapshot(1, [player({ gold: 100, maintenance: 4, cities: [complete, incomplete] })])])
  const values = report.players[0]!.turns[0]!.values
  expect(values).toMatchObject({
    science: null,
    goldIncome: 11,
    treasury: 100,
    maintenance: 4,
    cities: 2,
    population: 2,
    units: 0,
    technologies: null,
    damageDealt: null,
    damageTaken: null,
    goldNetIncome: null,
    goldGiven: null,
    goldReceived: null,
    citiesFounded: null,
    citiesConquered: null,
    wonders: null,
  })
  expect(report.metrics.goldIncome.unit).toBe('gold/turn')
  expect(report.metrics.treasury.unit).toBe('gold')
  expect(report.performance).toEqual({ status: 'unavailable', reason: 'not-calibrated' })
  expect(JSON.stringify(report)).not.toContain('saveName')
  expect(JSON.stringify(report)).not.toContain('tiles')
  expect(report.coverage.wholeMatch).toBe('unknown')
})

test('sums team members only with known membership and all values, preserving sparse players and real zero', () => {
  const snapshots = [
    snapshot(1, [player({ id: 0, gold: 0 }), player({ id: 1, gold: 20 })]),
    snapshot(2, [player({ id: 0, gold: 5 })]),
  ]
  snapshots[1]!.observedPlayers = snapshots[0]!.observedPlayers
  const report = project(snapshots)
  expect(report.teams[0]!.turns.map(turn => turn.values.treasury)).toEqual([20, null])
  expect(report.teams[0]!.turns[0]).toMatchObject({ slots: [0, 1], observedSlots: [0, 1], coverage: 'observed' })
  expect(report.players[1]!.turns[1]).toMatchObject({ coverage: 'missing', values: { treasury: null, units: null } })
  const comparison = compareAnalysisPlayersAtTurn(report, 'treasury', 2)
  expect(comparison).toMatchObject({
    baseline: 'within-match',
    sampleSlots: [0],
    missingSlots: [1],
    mean: 5,
    unit: 'gold',
  })
  snapshots[1]!.observedPlayers = [snapshots[1]!.observedPlayers![0]!]
  expect(project(snapshots).teams[0]!.turns[1]!.values.treasury).toBeNull()
})

test('does not treat an observed player with an unknown team as complete team coverage', () => {
  const input = snapshot(1, [player({ id: 0, gold: 10 }), player({ id: 1, gold: 20 })])
  input.observedPlayers![1]!.team = null
  const report = project([input])
  expect(report.teams[0]!.turns[0]).toMatchObject({ coverage: 'partial', values: { treasury: null } })
})

test('does not promote legacy headcount-based modes to observed game settings', () => {
  const input = snapshot(
    1,
    Array.from({ length: 8 }, (_, id) => player({ id })),
  )
  input.observedPlayers!.forEach((identity, index) => {
    identity.team = index
  })
  input.observedSettings = {
    gameMode: '4v4',
    gameSpeed: null,
    mapFile: null,
    mapSize: null,
    mods: [],
    bbgVersion: null,
  }
  expect(project([input]).contexts[0]!.gameMode).toBeNull()
  const legacy = project([input])
  legacy.contexts[0]!.gameMode = '4v4'
  expect(parsePostgameReport(legacy).contexts[0]!.gameMode).toBeNull()
})

test('does not repeat city first appearances when a player disappears from one snapshot', () => {
  const report = project([snapshot(1, [player()]), snapshot(2, []), snapshot(3, [player()])])
  expect(report.events.filter(event => event.type === 'cityFirstObserved')).toEqual([])
})

test('does not call a transferred existing district a new placement', () => {
  const district = {
    globalId: 10,
    id: 1,
    cityId: 1,
    x: 3,
    y: 4,
    type: 100,
    damage: 0,
    wallDamage: 0,
    wall: 0,
    cost: 10,
    built: 1,
    pillage: 0,
  }
  const report = project([
    snapshot(1, [player({ id: 0, districts: [district] }), player({ id: 1, cities: [] })]),
    snapshot(2, [player({ id: 0, cities: [] }), player({ id: 1, districts: [district] })]),
  ])
  expect(report.events.some(event => event.type === 'districtPlaced')).toBe(false)
  expect(report.events.find(event => event.type === 'districtOwnerChanged')?.details).toMatchObject({
    previousOwner: 0,
    currentOwner: 1,
  })
})

test('bounds imported reports by raw size, collection size and string size before rendering', () => {
  const report = project([snapshot(1, [player()])])
  expect(parsePostgameReport(JSON.stringify(report))).toEqual(report)
  expect(() => parsePostgameReport(' '.repeat(CIVUP_REPORT_IMPORT_LIMITS.bytes + 1))).toThrow('not a supported')
  expect(() =>
    parsePostgameReport({
      ...report,
      coverage: {
        ...report.coverage,
        turns: Array.from({ length: CIVUP_REPORT_IMPORT_LIMITS.turns + 1 }, (_, index) => index),
      },
    }),
  ).toThrow('not a supported')
  report.players[0]!.identities[0]!.playerName = 'x'.repeat(CIVUP_REPORT_IMPORT_LIMITS.stringLength + 1)
  expect(() => parsePostgameReport(report)).toThrow('not a supported')
})

test('rejects dangling duplicate references, events crossing gaps or citing another turn, and contradictory team totals', () => {
  const report = project([snapshot(1, [player()]), snapshot(3, [player({ gold: 20 })])])
  const duplicate = structuredClone(report)
  duplicate.captures.push({ ...duplicate.captures[0]!, sourceIndex: 9, duplicateOf: 999 })
  duplicate.coverage.duplicateSnapshots = 1
  expect(() => parsePostgameReport(duplicate)).toThrow('not a supported')
  const event = {
    id: 'synthetic',
    type: 'cityFirstObserved' as const,
    turn: 3,
    previousTurn: 2,
    slot: 0,
    sourceIndex: 1,
    evidence: 'snapshot-difference' as const,
    parserType: 'cityFounded',
    details: {},
  }
  expect(() => parsePostgameReport({ ...report, events: [event] })).toThrow('not a supported')
  const consecutive = project([snapshot(1, [player()]), snapshot(2, [player({ gold: 20 })])])
  expect(() => parsePostgameReport({ ...consecutive, events: [{ ...event, turn: 2, previousTurn: 1 }] })).toThrow(
    'not a supported',
  )
  consecutive.teams[0]!.turns[1]!.values.treasury = 999
  expect(() => parsePostgameReport(consecutive)).toThrow('not a supported')
})

test('does not turn map-only, excluded or absent players into zero-valued performances', () => {
  const mapOnly = snapshot(1, [])
  mapOnly.observedPlayers = snapshot(1, [player()]).observedPlayers
  mapOnly.players.internalPlayerCount = 2
  const report = project([mapOnly, snapshot(3, [player({ id: 62 })])])
  expect(report.coverage.state).toBe('unavailable')
  expect(report.coverage.excludedSlots).toEqual([62])
  expect(report.players[0]!.turns.every(turn => Object.values(turn.values).every(value => value === null))).toBe(true)
  expect(report.players[1]!.turns[0]!.coverage).toBe('excluded')
  const unknown = snapshot(1, [player()])
  unknown.observedPlayers = []
  expect(project([unknown]).players[0]!.classification).toBe('unknown')
  expect(compareAnalysisPlayersAtTurn(project([unknown]), 'cities', 1).sampleSlots).toEqual([])
})

test('deduplicates identical captures without summing events and rejects ambiguous reloads or game setups', () => {
  const first = snapshot(1, [player()])
  const second = snapshot(2, [player({ gold: 10, cities: [city(), city({ id: 2, x: 5 })] })])
  const duplicate = structuredClone(second)
  duplicate.index = 9
  duplicate.saveName = 'AutoSave_0002_reload-9.Civ6Save'
  const report = project([first, second, duplicate])
  expect(report.coverage.turns).toEqual([1, 2])
  expect(report.coverage.duplicateSnapshots).toBe(1)
  expect(report.captures[2]!.duplicateOf).toBe(2)
  expect(parsePostgameReport(report)).toEqual(report)
  expect(report.events.filter(event => event.type === 'cityFirstObserved')).toHaveLength(1)
  duplicate.players.players[0]!.gold = 11
  expect(() => project([first, second, duplicate])).toThrow('different recordings')
  const otherSetup = snapshot(3, [player()])
  first.gameRandomSeed = 1
  otherSetup.gameRandomSeed = 2
  expect(() => project([first, otherSetup])).toThrow('different game setups')
  expect(() => project([second, first])).toThrow('earlier turn')
})

test('regenerates conservative milestones, does not infer conquest or combat from ownership or HP changes, and preserves gaps', () => {
  const first = snapshot(1, [player({ id: 0, units: [unit(50)] }), player({ id: 1, cities: [] })])
  const second = snapshot(2, [player({ id: 0, cities: [], units: [unit(0)] }), player({ id: 1, cities: [city()] })])
  second.events = [
    { type: 'cityFounded', turn: 2, playerId: 1, cityId: 9, name: 'Not observed', x: 1, y: 1, population: 1 },
  ]
  const fourth = snapshot(4, [player({ id: 0, units: [] }), player({ id: 1 })])
  const report = project([first, second, fourth])
  expect(report.events.map(event => event.type)).toEqual(['cityOwnerChanged'])
  expect(report.events[0]!.details).toMatchObject({ previousOwner: 0, currentOwner: 1 })
  expect(
    report.players[0]!.turns.every(
      point => point.values.damageDealt === null && point.values.damageTaken === null && point.values.kills === null,
    ),
  ).toBe(true)
  expect(report.coverage.gaps).toEqual([{ fromTurn: 3, toTurn: 3 }])
  expect(analysisSeries(report, 'cities', { slot: 0 })).toEqual([
    { turn: 1, value: 1 },
    { turn: 2, value: 0 },
    { turn: 3, value: null },
    { turn: 4, value: 1 },
  ])
  expect(analysisSeries(report, 'cities', { slot: 999 }).every(point => point.value == null)).toBe(true)
})

test('uses actual save turns over names, preserves identity observations without account verification, and excludes unnumbered snapshots', () => {
  const one = snapshot(99, [player()])
  one.gameTurn = 7
  one.observedPlayers![0]!.observedSteamId = 'synthetic-account'
  const two = snapshot(100, [player({ gold: 1 })])
  two.gameTurn = 8
  two.observedPlayers![0]!.playerName = 'Replacement player'
  const unknown = snapshot(101, [player()])
  unknown.turnFromName = null
  const report = project([one, two, unknown])
  expect(report.coverage.turns).toEqual([7, 8])
  expect(report.captures[0]!.turnBasis).toBe('save-metadata')
  expect(report.players[0]!.identities).toHaveLength(3)
  expect(report.players[0]!.identities[0]).toMatchObject({
    verification: 'unverified',
    observedSteamId: 'synthetic-account',
  })
  expect(report.coverage.unnumberedSourceIndexes).toEqual([101])
  expect(project([unknown]).players[0]!.identities[0]!.slot).toBe(0)
})

test('ends a confirmed eliminated player curve without treating an absent player as eliminated', () => {
  const first = snapshot(1, [player()])
  const eliminated = snapshot(2, [player({ gold: 0, cities: [] })])
  eliminated.observedPlayers![0]!.alive = false
  const report = project([first, eliminated])
  expect(report.players[0]!.turns[1]).toMatchObject({
    coverage: 'eliminated',
    values: { cities: null, treasury: null, units: null },
  })
  expect(parsePostgameReport(report)).toEqual(report)
})

test('keeps development hashes and normalizes unit observations without inventing production or kills', () => {
  const first = snapshot(1, [
    player({
      government: 1,
      units: [unit(0), { ...unit(0), id: 3 }],
      techs: { found: [], boost: [], research: [], current: [], turnTo: [] },
      cities: [city({ builtItems: [{ hash: 900, value: 0xffff }] })],
    }),
  ])
  const second = snapshot(2, [
    player({
      government: 2,
      units: [
        { ...unit(0), type: 2 },
        { ...unit(0), id: 2 },
      ],
      techs: { found: [{ hash: 800, value: true }], boost: [], research: [], current: [], turnTo: [] },
      cities: [city({ builtItems: [{ hash: 900, value: 1200 }] })],
    }),
  ])
  const report = project([first, second])
  expect(report.events.find(event => event.type === 'techCompleted')?.details.hash).toBe(800)
  expect(report.events.find(event => event.type === 'cityBuiltItemCompleted')?.details.itemHash).toBe(900)
  expect(report.events.map(event => event.type)).toEqual(
    expect.arrayContaining(['governmentChanged', 'unitFirstObserved', 'unitNoLongerObserved', 'unitTypeChanged']),
  )
  expect(report.events.find(event => event.type === 'unitFirstObserved')!.details).not.toHaveProperty('creationMethod')
  expect(parsePostgameReport(report)).toEqual(report)
})

test('validates compact report imports and rejects unsupported versions, nonfinite values and broken references', () => {
  const report = project([snapshot(1, [player()])])
  expect(parsePostgameReport(JSON.parse(JSON.stringify(report)))).toEqual(report)
  expect(() => parsePostgameReport({ ...report, schemaVersion: 2 })).toThrow('not a supported')
  expect(() => parsePostgameReport({ ...report, snapshots: [] })).toThrow('not a supported')
  const invalid = structuredClone(report)
  invalid.players[0]!.turns[0]!.values.treasury = Number.NaN
  expect(() => parsePostgameReport(invalid)).toThrow('not a supported')
  invalid.players[0]!.turns[0]!.values.treasury = 0
  invalid.players[0]!.turns[0]!.identity = 99
  expect(() => parsePostgameReport(invalid)).toThrow('not a supported')
  const rawDamage = structuredClone(report)
  rawDamage.players[0]!.turns[0]!.values.damageDealt = 0
  expect(() => parsePostgameReport(rawDamage)).toThrow('not a supported')
})

test('reads ZIP saves lazily, bounds individual saves, and records parse failures without exposing exception text', () => {
  const zip = storedZip(['first.Civ6Save', 'second.Civ6Save'])
  const firstLength = 30 + 'first.Civ6Save'.length + 4
  const corrupt = Uint8Array.from(zip)
  corrupt[firstLength] = 0
  const reader = iterateSaveFilesFromSourceBytes('synthetic.zip', corrupt)
  expect(reader.next().value?.bytes).toEqual(new Uint8Array([67, 73, 86, 54]))
  expect(() => reader.next()).toThrow()
  const oversized = Uint8Array.from(zip)
  const centralOffset = oversized.length - 22 - (46 + 'first.Civ6Save'.length) - (46 + 'second.Civ6Save'.length)
  new DataView(oversized.buffer).setUint32(centralOffset + 24, 65 * 1024 * 1024, true)
  expect(() => iterateSaveFilesFromSourceBytes('synthetic.zip', oversized).next()).toThrow('size limit')
  const report = analyzePostgameReportBytes('synthetic.zip', zip, { attemptId: 'synthetic-attempt' })
  expect(report.coverage.failed).toHaveLength(2)
  expect(report.coverage.state).toBe('unavailable')
  expect(JSON.stringify(report)).not.toContain('error')
})

test('orders shuffled ZIP captures by their save headers and picks the actual latest turn', () => {
  const zip = storedZip(
    [captureName('01'), captureName('99'), captureName('40')],
    [syntheticReplaySave(3), syntheticReplaySave(1), syntheticReplaySave(2)],
  )
  const report = analyzePostgameReportBytes('synthetic.zip', zip, { attemptId: 'synthetic-attempt' })
  expect(report.coverage.turns).toEqual([1, 2, 3])
  expect(report.captures.map(capture => capture.turnBasis)).toEqual(Array(3).fill('save-metadata'))
  const saves = extractSaveFilesFromSourceBytes('synthetic.zip', zip)
  expect(pickSaveFile(saves, null)?.saveName).toBe(captureName('01'))
  expect(pickSaveFile(saves, 2)?.saveName).toBe(captureName('40'))
})

test('keeps the later capture when a ZIP contains a reload on the same turn', () => {
  const laterSave = syntheticReplaySave(2, 8)
  const zip = storedZip(
    [captureName('99'), captureName('40'), captureName('01')],
    [syntheticReplaySave(2), syntheticReplaySave(1), laterSave],
  )
  const report = analyzePostgameReportBytes('synthetic.zip', zip, { attemptId: 'synthetic-attempt' })
  expect(report.coverage.turns).toEqual([1, 2])
  expect(report.captures).toHaveLength(2)
  expect(report.captures[1]?.sha256).toBe(new Bun.CryptoHasher('sha256').update(laterSave).digest('hex'))
})

test('exports a snapshot timeline to local compact JSON through the CLI', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'civup-analysis-'))
  try {
    const input = join(dir, 'snapshots.json')
    const output = join(dir, 'report.json')
    await Bun.write(input, JSON.stringify(timeline([snapshot(1, [player({ gold: 25 })])])))
    const cli = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        new URL('./cli.ts', import.meta.url).pathname.replace(/^\/(?=[A-Z]:)/, ''),
        'analysis',
        input,
        '--attempt-id',
        'synthetic-attempt',
        '--out',
        output,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    )
    expect(await cli.exited).toBe(0)
    expect(await new Response(cli.stderr).text()).toBe('')
    const report = parsePostgameReport(await Bun.file(output).json())
    expect(report.source.kind).toBe('snapshot-timeline')
    expect(report.source.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(report.players[0]!.turns[0]!.values.treasury).toBe(25)
    expect(
      analyzePostgameReportBytes('timeline.json', new Uint8Array(await Bun.file(input).arrayBuffer()), {
        attemptId: 'synthetic-attempt',
      }).coverage.turns,
    ).toEqual([1])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

const COMBAT_HEADER =
  'Game Turn, Attacking Civ, DefendingCiv, AttackerObjType, DefenderObjType, Attacker Type, Defender Type, AttackerID, DefenderID, AttackerStr, DefenderStr, AttackerStrMod, DefenderStrMod, AttackerDmg, DefenderDmg'

function combatSnapshots() {
  const warrior = (damage: number) => ({ ...unit(damage), id: 2, type: civHash('UNIT_WARRIOR') })
  const archer = { ...unit(0), id: 5, type: civHash('UNIT_ARCHER') }
  const snapshots = [1, 2].map(turn =>
    snapshot(turn, [player({ id: 0, units: [warrior(turn === 2 ? 30 : 0)] }), player({ id: 1, units: [archer] })]),
  )
  for (const item of snapshots) item.observedPlayers![1]!.team = 1
  return snapshots
}

const combatRows = [
  COMBAT_HEADER,
  '1, 0, 1, 1:1, 65538:65541, UNIT_WARRIOR, UNIT_ARCHER, 20, 25, 0, 0, 10, 25',
  // The warrior starts turn 2 with 30 damage, so only 70 of the logged 90 is health removed.
  '2, 1, 0, 1:1, 65541:65538, UNIT_ARCHER, UNIT_WARRIOR, 25, 20, 0, 0, 0, 90',
  '2, 0, 1, 1:3, 3:0, UNIT_SLINGER, UNKNOWN, 15, 30, 0, 0, 0, 40',
  '2, 9, 0, 3:1, 4:3, DISTRICT_CITY_CENTER, DISTRICT_CITY_CENTER, 20, 15, 0, 0, 0, 15',
  '3, 0, 1, 1:1, 65538:65541, UNIT_WARRIOR, UNIT_ARCHER, 20, 25, 0, 0, 10, 25',
].join('\n')

test('a local save ZIP supplies stats, damage, kills and trades together', () => {
  const zip = storedZip(
    [
      '1.Civ6Save',
      '2.Civ6Save',
      'logs/Player_Stats.csv',
      'logs/CombatLog.csv',
      'logs/AI_MayhemTracker.csv',
      'logs/DiplomacyDeals.log',
    ],
    [
      syntheticReplaySave(1),
      syntheticReplaySave(2),
      Buffer.from('1, CIVILIZATION_SYNTHETIC, 1, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5, 6, 7, 8, 9, 10\n'),
      Buffer.from(combatRows),
      Buffer.from(SYNTHETIC_MAYHEM),
      Buffer.from(SYNTHETIC_DEALS),
    ],
  )
  const decoder = spyOn(replay, 'analyzeCivReplaySnapshotsBytes')
  try {
    for (const save of combatSnapshots()) {
      save.observedPlayers![1]!.civilization = 'CIVILIZATION_OTHER'
      save.gameTurn = save.turnFromName
      decoder.mockReturnValueOnce(timeline([save]))
    }
    const report = parsePostgameReport(analyzeLocalRecording('game.zip', zip).report)
    expect(report.pace!.players[0]!.log).toMatchObject([{ turn: 1, metrics: { science: 5, production: 9 } }])
    expect(report.players[0]!.turns[1]!.values).toMatchObject({ damageDealt: 65, damageTaken: 80, kills: 1 })
    expect(report.goldTransfers).toHaveLength(2)
  } finally {
    decoder.mockRestore()
  }
})
test('military totals follow surviving combat, deaths and builds after a reload', () => {
  const turns = combatSnapshots()
  for (const turn of turns) {
    turn.players.players[0]!.cities = [
      city({ name: 'LOC_CITY_ONE', yields: [{ hash: civHash('YIELD_PRODUCTION'), value: 10 }] }),
    ]
    turn.players.players[1]!.cities = [city({ name: 'LOC_CITY_TWO' })]
  }
  turns[1]!.players.players[0]!.units[0]!.damage = 15
  turns[1]!.players.players[0]!.units.push({ ...unit(0), id: 8, type: civHash('UNIT_SLINGER') })
  turns[1]!.players.players[0]!.units.push({ ...unit(0), id: 9, type: civHash('UNIT_BUILDER') })
  const combat = [
    '1, 0, 1, 1:1, 65538:65541, UNIT_WARRIOR, UNIT_ARCHER, 20, 25, 0, 0, 10, 25',
    '1, 9, 0, 1:1, 65539:65538, UNIT_SCOUT, UNIT_WARRIOR, 10, 20, 0, 0, 0, 20',
    '2, 1, 0, 1:1, 65541:65538, UNIT_ARCHER, UNIT_WARRIOR, 25, 20, 0, 0, 0, 99',
  ].join('\n')
  const report = projectPostgameTimeline(timeline(turns), {
    attemptId: 'synthetic-attempt',
    source: project(turns).source,
    gameLogs: {
      'CombatLog.csv': [combatRows, combat],
      'AI_MayhemTracker.csv': [SYNTHETIC_MAYHEM, '2, Death, 1, UNIT_ARCHER, 0, UNIT_WARRIOR, 1.0, 6.0'],
      'City_BuildQueue.csv': [
        '2, LOC_CITY_ONE, 88, UNIT_ARCHER, 88, 90, 0',
        [
          '2, LOC_CITY_ONE, 15, UNIT_SLINGER, 15, 20, 0',
          '2, LOC_CITY_TWO, 3, UNIT_WARRIOR, 3, 20, 0',
          '2, LOC_CITY_TWO, 5, UNIT_ARCHER, 5, 30, 0',
          '2, LOC_CITY_ONE, 20, UNIT_BUILDER, 20, 30, 0',
        ].join('\n'),
      ],
    },
  })
  const compact = compactPostgameReport(report)
  const restored = parsePostgameReport(JSON.stringify(compact))
  expect(restored.military).toEqual(report.military)
  const [one, two] = restored.military!.players
  expect(one).toMatchObject({
    slot: 0,
    healed: [{ turn: 1, hp: 15 }],
    bestUnit: { type: 'UNIT_WARRIOR', dealt: 25, kills: null },
    opponents: [{ slot: 1, dealt: 25, taken: 95, killed: 1, lost: 1 }],
    army: { made: 1, production: 10, killedWorth: 30, lostWorth: 20 },
  })
  expect(two?.opponents).toEqual([{ slot: 0, dealt: 95, taken: 25, killed: 1, lost: 1 }])
  expect(one?.units).toContainEqual({
    type: 'UNIT_SLINGER',
    made: 1,
    production: 10,
    dealt: 0,
    taken: 0,
    killed: 0,
    lost: 0,
  })
  expect(one?.units.some(u => u.type === 'UNIT_BUILDER')).toBe(false)
  const invalid = structuredClone(compact)
  invalid.military!.players[0]!.opponents[0]!.dealt++
  expect(() => parsePostgameReport(invalid)).toThrow('not a supported')
  expect(project(turns).military).toBeUndefined()
})

test('district strikes use the firing district and a known target unit', () => {
  const turns = combatSnapshots()
  const report = projectPostgameTimeline(timeline(turns), {
    attemptId: 'synthetic-attempt',
    source: project(turns).source,
    gameLogs: {
      'CombatLog.csv': ['1, 0, 1, 3:1, 42:65541, DISTRICT_ENCAMPMENT, DISTRICT_ENCAMPMENT, 20, 15, 0, 0, 0, 15'],
    },
  })
  const [one, two] = report.military!.players
  expect(one?.units).toMatchObject([{ type: 'DISTRICT_ENCAMPMENT', dealt: 15 }])
  expect(two?.units).toMatchObject([{ type: 'UNIT_ARCHER', taken: 15 }])
  expect(one?.bestUnit).toBeNull()
  expect(two?.army).toBeNull()
  expect(two?.pillaged).toBeNull()
  const defender = turns[1]!.players.players[1]!
  defender.units[0] = { ...defender.units[0]!, damage: 40 }
  const unexplained = projectPostgameTimeline(timeline(turns), {
    attemptId: 'synthetic-attempt',
    source: project(turns).source,
    gameLogs: { 'CombatLog.csv': [combatRows] },
  })
  expect(unexplained.military!.players[1]!.healed).toBeNull()
})

test('partial save coverage and missing combat leave healing unknown', () => {
  const turns = combatSnapshots()
  turns[1]!.turnFromName = 3
  const report = projectPostgameTimeline(timeline(turns), {
    attemptId: 'synthetic-attempt',
    source: project(turns).source,
    gameLogs: { 'CombatLog.csv': [combatRows] },
  })
  expect(report.military!.players[0]!.healed).toBeNull()
  const deaths = projectPostgameTimeline(timeline(combatSnapshots()), {
    attemptId: 'synthetic-attempt',
    source: project(turns).source,
    gameLogs: { 'AI_MayhemTracker.csv': [SYNTHETIC_MAYHEM] },
  })
  expect(deaths.military!.players[0]!.healed).toBeNull()
  expect(deaths.military!.players[0]!.opponents).toMatchObject([{ slot: 1, dealt: 0, killed: 1 }])
})

test('only an unambiguous enemy on the pillaged tile gets credit', () => {
  const turns = combatSnapshots()
  const mine = civHash('IMPROVEMENT_MINE')
  for (const [i, turn] of turns.entries()) {
    turn.players.players[1]!.improvements.push({ type: mine, x: 0, y: 0, district: 0 })
    turn.map.width = 3
    turn.map.tiles = [{ x: 0, y: 0, index: 0, pillage: i, improvement: mine } as (typeof turn.map.tiles)[number]]
  }
  const go = () =>
    projectPostgameTimeline(timeline(turns), {
      attemptId: 'synthetic-attempt',
      source: project(turns).source,
      gameLogs: {
        'AI_MayhemTracker.csv': [
          [
            '1, Declare war, 0, , 1, , 4.0, 4.0',
            '1, Declare war, 2, , 1, , 4.0, 4.0',
            '1, Improvement Pillaged, -1, , 1, IMPROVEMENT_MINE, 1.0, 12.0',
          ].join('\n'),
        ],
      },
    })
  expect(go().military!.players[0]!.pillaged).toEqual({ improvements: 1, districts: 0, buildings: 0 })
  turns[1]!.players.players.push(player({ id: 2, units: [{ ...unit(0), type: civHash('UNIT_WARRIOR') }] }))
  expect(go().military!.players[0]!.pillaged).toBeNull()
})

test('a relocated upgrade and a levy do not count as purchases, and an ambiguous city has no owner', () => {
  const turns = combatSnapshots()
  const old = turns[0]!.players.players
  const next = turns[1]!.players.players
  old[0]!.units = [{ ...unit(0), id: 10, type: civHash('UNIT_WARRIOR') }]
  old[1]!.units = [{ ...unit(0), id: 18, type: civHash('UNIT_HORSEMAN') }]
  next[0]!.units = [
    { ...unit(0), id: 11, x: 1, type: civHash('UNIT_SWORDSMAN') },
    { ...unit(0), id: 12, type: civHash('UNIT_HORSEMAN') },
    { ...unit(0), id: 13, type: civHash('UNIT_ARCHER') },
  ]
  next[1]!.units = []
  for (const turn of turns) {
    for (const owner of turn.players.players) owner.cities[0]!.name = 'DUPLICATE'
    turn.players.players[0]!.cities.push(
      city({ id: 2, name: 'UNIQUE', yields: [{ hash: civHash('YIELD_PRODUCTION'), value: 8 }] }),
    )
  }
  const gameLogs = {
    'City_BuildQueue.csv': [
      '1, DUPLICATE, 100, UNIT_KNIGHT, 100, 100, 0\n1, UNIQUE, 12, UNIT_ARCHER, 33, 30, 2\n2, UNIQUE, 6, UNIT_ARCHER, 6, 30, 0',
    ],
  }
  const report = projectPostgameTimeline(timeline(turns), {
    attemptId: 'synthetic-attempt',
    source: project(turns).source,
    gameLogs,
  })
  expect(report.military!.players[0]!.army).toEqual({ production: 12, made: 1, killedWorth: null, lostWorth: null })
  expect(report.military!.players[0]!.units).toMatchObject([{ type: 'UNIT_ARCHER', made: 1, production: 12 }])
})

test('reads damage dealt and taken from the combat log as running totals with team sums', () => {
  const report = projectPostgameTimeline(timeline(combatSnapshots()), {
    attemptId: 'synthetic-attempt',
    gameLogs: { 'CombatLog.csv': [combatRows] },
    source: {
      kind: 'snapshot-timeline',
      sha256: 'a'.repeat(64),
      byteLength: 0,
      parserVersion: 'synthetic-v1',
      inputSchemaVersion: 1,
    },
  })
  expect(report.logs.combat).toMatchObject({
    status: 'recorded',
    rows: 5,
    excessRemoved: 20,
    firstTurn: 1,
    lastTurn: 3,
  })
  const values = (slot: number, turn: number) =>
    report.players.find(item => item.slot === slot)!.turns.find(item => item.turn === turn)!.values
  expect(values(0, 1)).toMatchObject({ damageDealt: 25, damageTaken: 10, damageDealtOther: 0 })
  expect(values(0, 2)).toMatchObject({
    damageDealt: 65,
    damageDealtUnits: 25,
    damageDealtCities: 40,
    damageTaken: 80,
    damageTakenUnits: 80,
    damageTakenCities: 0,
    damageTakenOther: 15,
  })
  expect(values(1, 2)).toMatchObject({ damageDealt: 80, damageTaken: 65, damageTakenCities: 40 })
  expect(report.teams.map(team => team.turns.at(-1)!.values.damageDealt)).toEqual([65, 80])
  expect(parsePostgameReport(JSON.parse(JSON.stringify(report))).logs.combat.status).toBe('recorded')

  const tampered = structuredClone(report)
  tampered.players[0]!.turns[1]!.values.damageDealt = -1
  expect(() => parsePostgameReport(tampered)).toThrow('not a supported')
})

test('shows damage as unavailable without a combat log or with a log from another game', () => {
  const without = project(combatSnapshots())
  expect(without.logs.combat.status).toBe('unavailable')
  expect(without.players[0]!.turns.at(-1)!.values.damageDealt).toBeNull()

  const otherGame = [
    COMBAT_HEADER,
    ...Array.from({ length: 12 }, () => '2, 0, 1, 1:1, 65547:65548, UNIT_KNIGHT, UNIT_PIKEMAN, 48, 41, 0, 0, 10, 25'),
  ].join('\n')
  const mismatched = projectPostgameTimeline(timeline(combatSnapshots()), {
    attemptId: 'synthetic-attempt',
    gameLogs: { 'CombatLog.csv': [otherGame] },
    source: {
      kind: 'snapshot-timeline',
      sha256: 'a'.repeat(64),
      byteLength: 0,
      parserVersion: 'synthetic-v1',
      inputSchemaVersion: 1,
    },
  })
  expect(mismatched.logs.combat.status).toBe('mismatched')
  expect(mismatched.military).toBeUndefined()
  expect(mismatched.players[0]!.turns.at(-1)!.values.damageDealt).toBeNull()
  expect(parsePostgameReport(JSON.parse(JSON.stringify(mismatched))).logs.combat.status).toBe('mismatched')
})

test('reads a CombatLog.csv entry from a recording ZIP', () => {
  const zip = storedZip([captureName('01'), 'logs/CombatLog.csv'], [syntheticReplaySave(1), Buffer.from(combatRows)])
  const report = analyzePostgameReportBytes('recording.zip', zip, { attemptId: 'synthetic-attempt' })
  expect(report.logs.combat).toMatchObject({ status: 'recorded', rows: 5 })
  expect(
    analyzePostgameReportBytes('recording.zip', zip, { attemptId: 'synthetic-attempt', gameLogs: null }).logs.combat
      .status,
  ).toBe('unavailable')
})

test('reads reports made before combat logs as damage unavailable', () => {
  const legacy = JSON.parse(JSON.stringify(project(combatSnapshots())))
  delete legacy.logs
  delete legacy.goldTransfers
  for (const owner of [...legacy.players, ...legacy.teams])
    for (const point of owner.turns)
      for (const metric of Object.keys(point.values)) if (metric.startsWith('damage')) delete point.values[metric]
  const report = parsePostgameReport(legacy)
  expect(report.logs.combat.status).toBe('unavailable')
  expect(report.players[0]!.turns[0]!.values.damageDealtUnits).toBeNull()
})
test('reads kills, captures, pillaging and gold sent from the mayhem and deal logs', () => {
  const report = projectPostgameTimeline(timeline(combatSnapshots()), {
    attemptId: 'synthetic-attempt',
    gameLogs: { 'AI_MayhemTracker.csv': [SYNTHETIC_MAYHEM], 'DiplomacyDeals.log': [SYNTHETIC_DEALS] },
    source: {
      kind: 'snapshot-timeline',
      sha256: 'a'.repeat(64),
      byteLength: 0,
      parserVersion: 'synthetic-v1',
      inputSchemaVersion: 1,
    },
  })
  expect(report.logs).toMatchObject({
    combat: { status: 'unavailable' },
    mayhem: { status: 'recorded', rows: 10 },
    deals: { status: 'recorded', rows: 2 },
  })
  const values = (slot: number, turn: number) =>
    report.players.find(item => item.slot === slot)!.turns.find(item => item.turn === turn)!.values
  expect(values(0, 1)).toMatchObject({
    kills: 1,
    unitsLost: 0,
    goldGiven: 50,
    goldReceived: 0,
    goldPerTurnReceived: 0,
    damageDealt: null,
  })
  expect(values(0, 2)).toMatchObject({
    kills: 1,
    unitsLostOther: 1,
    citiesConquered: 1,
    pillagedBuildings: 1,
    goldPerTurnReceived: 7,
  })
  expect(values(1, 2)).toMatchObject({
    unitsLost: 1,
    unitsCaptured: 1,
    citiesLost: 1,
    pillagedImprovements: 1,
    pillagedDistricts: 1,
    goldReceived: 50,
    goldPerTurnGiven: 7,
  })
  expect(report.goldTransfers).toEqual([
    { turn: 1, from: 0, to: 1, amount: 50, duration: 0 },
    { turn: 2, from: 1, to: 0, amount: 7, duration: 30 },
  ])
  expect(report.teams.map(team => team.turns.at(-1)!.values.goldReceived)).toEqual([0, 50])
  const parsed = parsePostgameReport(JSON.parse(JSON.stringify(report)))
  expect(parsed.goldTransfers).toHaveLength(2)

  const withoutDeals = structuredClone(report)
  withoutDeals.logs.deals = { ...withoutDeals.logs.combat, excessRemoved: undefined } as never
  expect(() => parsePostgameReport(withoutDeals)).toThrow('not a supported')
})

test('shows kills and gold as unavailable without their logs, and rejects a mayhem log from another game', () => {
  const report = project(combatSnapshots())
  expect(report.goldTransfers).toBeNull()
  expect(report.players[0]!.turns.at(-1)!.values).toMatchObject({
    kills: null,
    goldGiven: null,
    goldPerTurnGiven: null,
  })
  const otherGame = [
    SYNTHETIC_MAYHEM,
    ...Array.from({ length: 12 }, () => '1, Death, 0, UNIT_KNIGHT, 1, UNIT_PIKEMAN, 1.0, 1.0'),
  ].join('\n')
  const mismatched = projectPostgameTimeline(timeline(combatSnapshots()), {
    attemptId: 'synthetic-attempt',
    gameLogs: { 'AI_MayhemTracker.csv': [otherGame] },
    source: {
      kind: 'snapshot-timeline',
      sha256: 'a'.repeat(64),
      byteLength: 0,
      parserVersion: 'synthetic-v1',
      inputSchemaVersion: 1,
    },
  })
  expect(mismatched.logs.mayhem.status).toBe('mismatched')
  expect(mismatched.players[0]!.turns.at(-1)!.values.kills).toBeNull()
})

test('reads every log from a recording ZIP, earlier file versions first', () => {
  const zip = storedZip(
    [
      captureName('01'),
      'logs/1/DiplomacyDeals.log',
      'logs/DiplomacyDeals.log',
      'logs/AI_MayhemTracker.csv',
      'logs/Player_Stats.csv',
    ],
    [
      syntheticReplaySave(1),
      Buffer.from(SYNTHETIC_DEALS.replace('amount 50', 'amount 99')),
      Buffer.from(SYNTHETIC_DEALS.replace('Turn 2,', 'Turn 3,').replaceAll('Turn 1,', 'Turn 2,')),
      Buffer.from(SYNTHETIC_MAYHEM),
      Buffer.from('Game Turn, Player\n2, 0\n'),
    ],
  )
  const report = analyzePostgameReportBytes('recording.zip', zip, { attemptId: 'synthetic-attempt' })
  expect(report.logs.mayhem.status).toBe('recorded')
  // The later file starts at turn 2, so only the earlier file's turn 1 deal is kept from it.
  expect(report.logs.deals).toMatchObject({ status: 'recorded', supersededRows: 2 })
  // This save has no players, so no transfer is between two known players.
  expect(report.goldTransfers).toEqual([])
})

test('front contacts use the next save, stop at elimination and survive compact storage', () => {
  const turns = combatSnapshots()
  expect(project(turns).frontContacts).toBeUndefined()
  const at = (turn: number) => {
    const save = combatSnapshots()[1]!
    save.index = save.turnFromName = turn
    save.map.width = 2
    save.map.tiles = [0, 1].map(owner => ({ owner }) as (typeof save.map.tiles)[number])
    const [visitor, defender] = save.players.players
    visitor!.unitDefinitions = [{ type: 1, attack: 20, hp: 100 }]
    visitor!.units = [1, 2, 3].map(id => Object.assign(unit(0), { id, x: 1 }))
    defender!.unitDefinitions = []
    return save
  }
  const gone = at(3)
  gone.observedPlayers![1]!.alive = false
  const report = project([turns[0]!, at(2), gone, at(4)])
  const expected = [
    { turn: 1, slot: 0, enemy: 1, outgoing: true, incoming: false, units: 3 },
    { turn: 1, slot: 1, enemy: 0, outgoing: false, incoming: true, units: 0 },
  ]
  expect(report.frontContacts).toEqual(expected)
  const compact = compactPostgameReport(report)
  expect(compact.frontContacts?.[0]).toEqual([1, 0, 1, true, false, 3])
  expect(parsePostgameReport(compact).frontContacts).toEqual(expected)
  expect(parsePostgameReport(report).frontContacts).toEqual(expected)
  const bad = (change: object) => () =>
    parsePostgameReport({ ...report, frontContacts: [{ ...expected[0], ...change }] })
  for (const change of [
    { units: -1 },
    { units: 1 },
    { turn: 0 },
    { turn: 2 },
    { turn: 3 },
    { turn: 4 },
    { enemy: 0 },
    { enemy: 9 },
    { incoming: 1 },
    { outgoing: 'yes' },
  ])
    expect(bad(change)).toThrow()
  expect(() => parsePostgameReport({ ...report, frontContacts: [...expected, ...expected] })).toThrow()
  expect(() => parsePostgameReport({ ...compact, frontContacts: [[1, 0, 1, true, false, 3, 7]] })).toThrow()
  const allied = at(2)
  allied.observedPlayers![1]!.team = 0
  expect(project([turns[0]!, allied]).frontContacts).toBeUndefined()
})

test('save map reads horizontal wrap and validates river edge masks against their counts', () => {
  const header = Buffer.alloc(32)
  for (const [i, n] of [10, 11, 12, 13, 14, 15, 6, 1].entries()) header.writeUInt32LE(n, i * 4)
  const tile = Buffer.alloc(55)
  tile[45] = 2
  tile[46] = 0b100010
  const footer = Buffer.alloc(20)
  for (const [i, n] of [1, 1, 1, 1, 0].entries()) footer.writeUInt32LE(n, i * 4)
  const parse = () => parseCivReplayMap(Buffer.concat([header, tile, footer]))
  expect(parse()).toMatchObject({ width: 1, height: 1, wrapX: true, tiles: [{ riverEdges: 0b100010 }] })
  footer[12] = 0
  tile[45] = 1
  expect(parse().wrapX).toBe(false)
  expect(parse().tiles[0]!.riverEdges).toBeUndefined()
  expect(parse().tiles[0]!.owner).toBeNull()
  tile[49] = 0x40
  const extra = Buffer.alloc(17)
  const owned = () => parseCivReplayMap(Buffer.concat([header, tile, extra, footer])).tiles[0]!.owner
  expect(owned()).toBe(0)
  extra[12] = 3
  expect(owned()).toBe(3)
  extra[12] = 255
  expect(owned()).toBeNull()
})

function opening(turn = 1) {
  const first = snapshot(turn, [
    player({ startingPosition: { x: 0, y: 4 }, cities: [city({ x: 2, y: 5 })] }),
    player({
      id: 1,
      startingPosition: { x: 0xffffffff, y: 0xffffffff },
      cities: [],
      units: [{ ...unit(0), type: civHash('UNIT_SETTLER'), x: 8, y: 4 }],
    }),
    player({ id: 2, cities: [city({ x: 4, y: 4 })] }),
  ])
  first.gameTurn = turn
  first.observedPlayers![2]!.team = 1
  const map = first.map
  Object.assign(map, { width: 11, height: 9, tileCount: 99, wrapX: true })
  map.tiles = Array.from({ length: 99 }, (_, index) => ({
    index,
    x: index % 11,
    y: Math.floor(index / 11),
    terrain: civHash('TERRAIN_GRASS'),
    feature: 0xffffffff,
    resource: 0xffffffff,
    resourceCount: 0,
    improvement: 0xffffffff,
    riverEdges: 0,
    road: 0,
    roadLevel: 0,
    appeal: 0,
    pillage: 0,
    found: 0,
    cityId: null,
    cityToken: null,
    ownershipToken: null,
    districtId: null,
    districtToken: null,
    wonder: null,
  }))
  Object.assign(map.tiles[44]!, {
    terrain: civHash('TERRAIN_GRASS_HILLS'),
    resource: civHash('RESOURCE_DIAMONDS'),
    riverEdges: 1,
  })
  Object.assign(map.tiles[54]!, {
    terrain: civHash('TERRAIN_PLAINS_HILLS'),
    feature: civHash('FEATURE_FOREST'),
    resource: civHash('RESOURCE_DEER'),
  })
  Object.assign(map.tiles[45]!, { feature: civHash('FEATURE_JUNGLE'), resource: civHash('RESOURCE_BANANAS') })
  map.tiles[46]!.terrain = civHash('TERRAIN_GRASS_MOUNTAIN')
  map.tiles[47]!.feature = civHash('FEATURE_EVEREST')
  map.tiles[53]!.resource = civHash('RESOURCE_HORSES')
  return first
}

test('opening facts use the original plot, then a settler, then the only city and wrap across the map seam', () => {
  const first = opening()
  const later = opening(2)
  later.map.tiles[44]!.riverEdges = 0
  const report = project([first, later], true)
  expect(report.starts?.[0]).toEqual({
    seat: 0,
    from: 'start',
    water: 'river',
    hills: true,
    food: 69,
    production: 4,
    goodTiles: 2,
    chops: 2,
    resources: [
      { type: 'RESOURCE_DIAMONDS', kind: 'luxury', distance: 0 },
      { type: 'RESOURCE_BANANAS', kind: 'bonus', distance: 1 },
      { type: 'RESOURCE_DEER', kind: 'bonus', distance: 1 },
      { type: 'RESOURCE_HORSES', kind: 'strategic', distance: 2 },
    ],
    nearestAlly: 3,
    nearestEnemy: 4,
    naturalWonder: 'FEATURE_EVEREST',
  })
  expect(report.starts?.[1]).toMatchObject({ seat: 1, from: 'settler', nearestAlly: 3, nearestEnemy: 4 })
  expect(report.starts?.[2]).toMatchObject({ seat: 2, from: 'capital', nearestAlly: null, nearestEnemy: 4 })
  first.map.wrapX = false
  expect(project([first], true).starts?.[0]).toMatchObject({ nearestAlly: 8, nearestEnemy: 4, chops: 1 })
})

test('fresh water takes priority over coast, including lakes connected across the seam', () => {
  const first = opening(2)
  const tiles = first.map.tiles
  const water = () => project([first], true).starts?.[0]?.water
  tiles[44]!.riverEdges = 0
  expect(water()).toBe('none')
  tiles[33]!.terrain = civHash('TERRAIN_COAST')
  expect(water()).toBe('lake')
  for (let i = 1; i <= 9; i++) tiles[44 - i]!.terrain = civHash('TERRAIN_COAST')
  expect(water()).toBe('coast')
  tiles[55]!.feature = civHash('FEATURE_OASIS')
  expect(water()).toBe('oasis')
  tiles[44]!.riverEdges = 2
  expect(water()).toBe('river')
})

test('a late, unnumbered, failed or unreadable first save never substitutes a later map', () => {
  expect(project([opening(3)], true)).not.toHaveProperty('starts')
  const first = opening()
  first.gameTurn = null
  expect(project([first], true)).not.toHaveProperty('starts')
  first.gameTurn = 1
  first.map.tiles.pop()
  expect(project([first, opening(2)], true)).not.toHaveProperty('starts')
  const data = timeline([opening(2)])
  data.failures.push({ index: 1, saveName: 'broken', turnFromName: 1, error: 'unreadable' })
  expect(
    analyzePostgameReportBytes('game.json', Buffer.from(JSON.stringify(data)), {
      attemptId: 'test',
      includeStarts: true,
    }),
  ).not.toHaveProperty('starts')
})

test('private ranked analysis retains starts before reporting, live pace and ordinary analysis omit them', () => {
  const bytes = Buffer.from(JSON.stringify(timeline([opening()])))
  const options = { attemptId: 'test', includeStarts: true }
  const source = 'game.json'
  expect(analyzePostgameReportWithPace(source, bytes, options).starts).toHaveLength(3)
  expect(analyzePostgameReportWithPace(source, bytes, { attemptId: 'test' })).not.toHaveProperty('starts')
  expect(analyzeLocalRecording(source, bytes).report).not.toHaveProperty('starts')
  expect(collectPaceInputs(source, bytes, options).report).not.toHaveProperty('starts')
  expect(analyzePaceReportBytes(source, bytes, options).report).not.toHaveProperty('starts')
})

test('the first ranked upload includes opening starts and keeps the newest save time local', () => {
  const zip = storedZip(['a.Civ6Save', 'b.Civ6Save'], [syntheticReplaySave(1), syntheticReplaySave(2)])
  const turns = [opening(), opening(2)]
  turns[0]!.timestamp = '1800000020'
  turns[1]!.timestamp = '1800000010'
  const ranked = analyzeRankedReport('game.json', Buffer.from(JSON.stringify(timeline(turns))))
  expect(ranked.newestSaveAt).toBe(1800000020000)
  expect(ranked.report.starts).toHaveLength(3)
  const body = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(rankedPayload(zip, ranked))))
  expect(body.report.starts).toEqual(ranked.report.starts)
  expect(body).not.toHaveProperty('newestSaveAt')
  expect(body.report).not.toHaveProperty('newestSaveAt')
  expect(
    analyzeRankedReport('game.json', Buffer.from(JSON.stringify(timeline([opening(3)])))).report,
  ).not.toHaveProperty('starts')
})

const syntheticWeights: SpawnWeights = {
  scale: { capital: [22, 6], cities: [65, 20], total: [0, 3] },
  capital: 2,
  cities: 3,
  points: 12,
  gold: 4,
  faith: 4,
  production: 1,
  secondRing: 1,
  thirdRing: 1,
  housing: 1,
  hill: 1,
  chop: 1,
  strategic: 1,
  luxury: 1,
}

test('only a real T1 capture supplies private land scores, using the observed capital or lone settler', () => {
  const first = opening()
  first.observedPlayers!.splice(2)
  first.players.players.splice(2)
  first.players.parsedPlayerCount = first.players.internalPlayerCount = 2
  first.observedPlayers![1]!.team = 1
  const zip = storedZip(['first.Civ6Save'], [syntheticReplaySave(1)])
  const decoder = spyOn(replay, 'analyzeCivReplaySnapshotsBytes')
  try {
    decoder.mockImplementation(() => timeline([structuredClone(first)]))
    const local = analyzeLocalRecording('game.zip', zip, undefined, {
      civRunning: false,
      spawnWeights: syntheticWeights,
    })
    const ranked = analyzeRankedReport('game.zip', zip, null, syntheticWeights)
    const rows = parsePostgameReport(local.report).spawns!
    expect(rows).toEqual(ranked.report.spawns!)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      slot: 0,
      enemyTiles: 6,
      wonders: [civHash('FEATURE_EVEREST')],
      score: 38,
      parts: { capital: -7, cities: -5 },
    })
    expect(rows[0]!.spots).toHaveLength(3)
    for (const { score, parts } of rows) expect(50 + parts!.capital + parts!.cities).toBe(score!)
    const payload = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(rankedPayload(zip, ranked))))
    expect(payload.report).not.toHaveProperty('spawns')
    expect(ranked.report.spawns).toEqual(rows)
    const invalid = (spawns: unknown) => expect(() => parsePostgameReport({ ...local.report, spawns })).toThrow()
    invalid([rows[0], rows[0]])
    invalid([{ ...rows[0], parts: { capital: 63, cities: 0 } }])
    invalid([{ ...rows[0], spots: [{ ...rows[0]!.spots[0], luxuries: [civHash('RESOURCE_STONE')] }] }])
    expect(analyzeRankedReport('game.zip', zip).report.spawns?.[0]).toMatchObject({ score: null, parts: null })
    expect(
      analyzeLocalRecording('game.zip', zip, undefined, { civRunning: true, spawnWeights: syntheticWeights }).report
        .spawns,
    ).toBeUndefined()
    const json = Buffer.from(JSON.stringify(timeline([first])))
    expect(analyzeRankedReport('game.json', json, null, syntheticWeights).report.spawns).toBeUndefined()
    first.gameTurn = 2
    expect(analyzeRankedReport('game.zip', zip, null, syntheticWeights).report.spawns).toBeUndefined()
    first.gameTurn = 1
    first.players.players[0]!.cities = []
    expect(analyzeRankedReport('game.zip', zip, null, syntheticWeights).report.spawns).toBeUndefined()
  } finally {
    decoder.mockRestore()
  }
})

test('local reports discard only scores that disagree with the saved game', () => {
  const first = opening()
  first.observedPlayers!.splice(2)
  first.observedPlayers![1]!.team = 1
  const report = compactPostgameReport(project([first], true))
  report.source.kind = 'save'
  report.captures[0]!.hashBasis = 'save-bytes'
  report.spawns = playerSpawns(first, syntheticWeights)
  report.ratings = [{ slot: 0, score: null, parts: null }]
  expect(parsePostgameReport(report).spawns?.[0]?.score).toBe(38)

  const merged = structuredClone(report)
  merged.captures[0]!.hashBasis = 'snapshot-state'
  expect(() => parsePostgameReport(merged, { ignoreUnknownFields: true })).toThrow()
  const local = parseLocalPostgameReport(merged)
  expect(local.spawns).toBeUndefined()
  expect(local.ratings).toEqual(report.ratings)
  expect(local.starts).toEqual(report.starts)
  expect(parsePostgameReport(JSON.parse(localGameJson({ report: merged })).report)).toEqual(local)

  report.ratings[0]!.slot = 99
  expect(() => parsePostgameReport(report)).toThrow()
  const saved = parsePostgameReport(JSON.parse(localGameJson({ report })).report)
  expect(saved.ratings).toBeUndefined()
  expect(saved.spawns).toEqual(report.spawns)
  const both = parseLocalPostgameReport({ ...merged, ratings: 'x'.repeat(5000) })
  expect(both.ratings).toBeUndefined()
  expect(both.spawns).toBeUndefined()
  expect(both.starts).toEqual(report.starts)
  expect(() => localGameJson({ report: { ...merged, players: [] } })).toThrow()
})

test('enemy moves and luxuries under ice change the facts but leave the land score alone', () => {
  const first = opening()
  first.observedPlayers!.splice(2)
  first.observedPlayers![1]!.team = 1
  const coast = [56, 58].map(i => first.map.tiles[i]!)
  for (const t of coast) Object.assign(t, { terrain: civHash('TERRAIN_COAST'), feature: civHash('FEATURE_ICE') })
  const before = playerSpawns(first, syntheticWeights)![0]!
  const whales = civHash('RESOURCE_WHALES')
  for (const t of coast) t.resource = whales
  first.players.players[1]!.units[0]!.x = 5
  const after = playerSpawns(first, syntheticWeights)![0]!
  expect(after.enemyTiles).not.toBe(before.enemyTiles)
  expect(after.luxuries).toEqual([whales, whales])
  expect(after.score).toBe(before.score)
  expect(after.parts).toEqual(before.parts)
  expect(after.spots.map(s => s.plot)).toEqual(before.spots.map(s => s.plot))
})

test('capped land scores split the available points proportionally and keep opposing contributions', () => {
  expect(landScore(syntheticWeights, 82, 45)).toEqual({ score: 100, parts: { capital: 59, cities: -9 } })
  expect(landScore(syntheticWeights, -38, 85)).toEqual({ score: 0, parts: { capital: -59, cities: 9 } })
})

test('the same land scores the same in even, uneven and free-for-all games', () => {
  const first = opening()
  const even = playerSpawns(first, syntheticWeights)![1]!
  expect(even.score).not.toBeNull()
  for (const team of [0, 2]) {
    first.observedPlayers![1]!.team = team
    const rows = playerSpawns(first, syntheticWeights)!
    expect(rows[1]).toMatchObject({ score: even.score, parts: even.parts, enemyTiles: 4, water: 'dry' })
  }
})

test('local starts require a stopped game or a newest save strictly older than 24 hours', () => {
  const now = 1_800_000_000_000
  for (const time of [undefined, null, 0, now + 1, now, now - 86_400_000]) {
    expect(localStartsAllowed(true, time, now)).toBe(false)
    expect(localStartsAllowed(false, time, now)).toBe(true)
  }
  expect(localStartsAllowed(true, now - 86_400_001, now)).toBe(true)

  const recent = String(Math.floor(Date.now() / 1000))
  const old = String(Number(recent) - 90_000)
  const bytes = (...times: (string | null)[]) =>
    Buffer.from(JSON.stringify(timeline(times.map((timestamp, i) => Object.assign(opening(i + 1), { timestamp })))))
  const local = (running: boolean, ...times: (string | null)[]) =>
    analyzeLocalRecording('game.json', bytes(...times), undefined, { civRunning: running })
  const eligible = local(true, old, old)
  expect(eligible.newestSaveAt).toBe(Number(old) * 1000)
  expect(parsePostgameReport(eligible.report).starts).toEqual(project([opening()], true).starts)
  expect(analyzeLocalRecording('game.json', bytes(old)).report).not.toHaveProperty('starts')
  expect(
    analyzeLocalRecording('game.json', bytes(old), undefined, { civRunning: true, unassigned: true }).report,
  ).not.toHaveProperty('starts')
  for (const time of [recent, null, '0', 'invalid', String(Number(recent) + 60)]) {
    expect(local(true, old, time).report).not.toHaveProperty('starts')
    expect(local(true, time, old).report).not.toHaveProperty('starts')
    expect(local(false, old, time).report.starts).toHaveLength(3)
  }
  const late = Buffer.from(JSON.stringify(timeline([opening(3)])))
  expect(analyzeLocalRecording('game.json', late, undefined, { civRunning: false }).report).not.toHaveProperty('starts')
})

test('save timestamps take precedence over file and ZIP times, including repeated turns', () => {
  const old = 1_700_000_000
  const recent = Math.floor(Date.now() / 1000)
  const desktop = { civRunning: true, modifiedAt: old * 1000 }
  const single = (save: Buffer) => analyzeLocalRecording('turn.Civ6Save', save, undefined, desktop).newestSaveAt
  expect(single(syntheticReplaySave(1))).toBe(old * 1000)
  expect(single(syntheticReplaySave(1, 0, recent))).toBe(recent * 1000)
  expect(single(syntheticReplaySave(1, 0, 0))).toBeNull()
  const zip = storedZip(['a.Civ6Save'], [syntheticReplaySave(1)])
  const newest = (data: Uint8Array) => analyzeLocalRecording('game.zip', data, undefined, desktop).newestSaveAt
  expect(newest(zip)).toBeNull()
  const header = new DataView(zip.buffer, zip.byteOffset)
  header.setUint16(12, ((2024 - 1980) << 9) | (3 << 5) | 1, true)
  expect(newest(zip)).toBe(new Date(2024, 2, 1).getTime())
  header.setUint16(12, ((2024 - 1980) << 9) | (2 << 5) | 31, true)
  expect(newest(zip)).toBeNull()
  const extra = Buffer.from([0x55, 0x54, 5, 0, 1, 0, 0, 0, 0])
  extra.writeUInt32LE(old, 5)
  expect(newest(storedZip(['a.Civ6Save'], [syntheticReplaySave(1)], extra))).toBe(old * 1000)
  expect(newest(storedZip(['a.Civ6Save'], [syntheticReplaySave(1, 0, recent)], extra))).toBe(recent * 1000)
  const copies = storedZip(
    ['a.Civ6Save', 'b.Civ6Save'],
    [syntheticReplaySave(1, 0, recent), syntheticReplaySave(1, 0, old)],
  )
  expect(newest(copies)).toBe(recent * 1000)
  expect(analyzeRankedRecording(copies, '--active', 'attempt-a')).toMatchObject({
    ranked: 'active',
    rankedAttempt: 'attempt-a',
    newestSaveAt: recent * 1000,
    builds: expect.any(Object),
  })
})

test('practice groups keep their own opening, save times and deferred import source', async () => {
  const old = 1_700_000_000
  const recent = Math.floor(Date.now() / 1000)
  const secondGame = syntheticReplaySave(1, 0, old, 22)
  const zip = storedZip(
    ['a.Civ6Save', 'b.Civ6Save', 'c.Civ6Save', 'd.Civ6Save', 'CombatLog.csv'],
    [
      syntheticReplaySave(1, 0, old, 11),
      secondGame,
      syntheticReplaySave(2, 0, old + 10, 11),
      syntheticReplaySave(2, 0, recent, 22),
      Buffer.from(combatRows),
    ],
  )
  const dir = await mkdtemp(join(tmpdir(), 'practice-'))
  try {
    const path = join(dir, 'recording.zip')
    const out = join(dir, 'game.json')
    await Bun.write(path, zip)
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, '../scripts/desktop.ts'),
        path,
        out,
        'local',
        '--civ-running',
        '--keep-opening',
      ],
      { windowsHide: true },
    )
    expect(await child.exited).toBe(0)
    const a = await Bun.file(out).json()
    const b = await Bun.file(`${out}.1`).json()
    expect(a.report.coverage.turns).toEqual([1, 2])
    expect(b.report.coverage.turns).toEqual([1, 2])
    expect(a.report.logs.combat.status).toBe('unavailable')
    expect(b.report.logs.combat.status).toBe('unavailable')
    expect(a.newestSaveAt).toBe((old + 10) * 1000)
    expect(b.newestSaveAt).toBe(recent * 1000)
    expect(await Bun.file(`${out}.opening`).exists()).toBe(false)
    expect(Buffer.from(await Bun.file(`${out}.1.opening`).bytes()).equals(secondGame)).toBe(true)
    expect(b.report).not.toHaveProperty('starts')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('compact reports round-trip bounded starts and still accept older reports', () => {
  const report = project([opening()], true)
  const compact = compactPostgameReport(report)
  expect(parsePostgameReport(JSON.stringify(compact)).starts).toEqual(report.starts)
  const { starts, ...legacy } = compact
  expect(parsePostgameReport(legacy)).not.toHaveProperty('starts')
  const row = starts![0]!
  for (const invalid of [
    [row, row],
    [{ ...row, seat: 55 }],
    [{ ...row, goodTiles: 37 }],
    [{ ...row, arbitrary: 'text' }],
    [{ ...row, naturalWonder: 'unknown' }],
    [{ ...row, resources: Array(38).fill(row.resources[0]) }],
    [{ ...row, resources: [{ ...row.resources[0], distance: 4 }] }],
    [{ ...row, resources: [{ ...row.resources[0], kind: 'bonus' }] }],
  ])
    expect(() => parsePostgameReport({ ...compact, starts: invalid })).toThrow()
})

function project(snapshots: CivReplayTurnSnapshot[], includeStarts = false) {
  return projectPostgameTimeline(timeline(snapshots), {
    includeStarts,
    attemptId: 'synthetic-attempt',
    source: {
      kind: 'snapshot-timeline',
      sha256: 'a'.repeat(64),
      byteLength: 0,
      parserVersion: 'synthetic-v1',
      inputSchemaVersion: 1,
    },
  })
}

function timeline(snapshots: CivReplayTurnSnapshot[]): CivReplaySnapshotTimeline {
  return {
    tool: 'civup-analyzer',
    schemaVersion: 1,
    source: 'synthetic.json',
    sourceKind: 'save',
    generatedAt: '2026-01-01T00:00:00Z',
    snapshots,
    failures: [],
    summary: {} as CivReplaySnapshotTimeline['summary'],
  }
}

function snapshot(turn: number, players: CivReplayPlayerSnapshot[]): CivReplayTurnSnapshot {
  return {
    index: turn,
    saveName: `AutoSave_${turn}.Civ6Save`,
    turnFromName: turn,
    observedPlayers: players
      .filter(candidate => candidate.id < 62)
      .map(candidate => ({
        slot: candidate.id,
        team: 0,
        playerName: `Player ${candidate.id}`,
        leader: 'LEADER_SYNTHETIC',
        civilization: 'CIVILIZATION_SYNTHETIC',
        isHuman: true,
        alive: true,
      })),
    compressedSizeBytes: null,
    uncompressedSizeBytes: 0,
    packetArrayCount: 0,
    compressedBlobCount: 0,
    stateBlobOffset: 0,
    stateBlobSourceLengthBytes: 0,
    stateBlobDeflatedSizeBytes: 0,
    stateBlobInflatedSizeBytes: 0,
    gameRandomSeed: null,
    mapRandomSeed: null,
    map: {
      startOffset: 0,
      endOffset: 0,
      width: 0,
      height: null,
      tileCount: 0,
      tiles: [],
      ownedTileCount: 0,
      cityTileCount: 0,
      districtTileCount: 0,
      wonderTileCount: 0,
      overlayTileCount: 0,
      pillagedTileCount: 0,
      roadTileCount: 0,
      terrainCounts: {},
      featureCounts: {},
      resourceCounts: {},
      improvementCounts: {},
    },
    players: {
      startOffset: 0,
      internalPlayerCount: players.length,
      religionCount: 0,
      parsedPlayerCount: players.length,
      cityCount: players.reduce((sum, candidate) => sum + candidate.cityCount, 0),
      players,
    },
    cityStates: {
      count: 0,
      aliveCount: 0,
      capturedCount: 0,
      scientificCount: 0,
      scientificAliveCount: 0,
      sources: [],
      cityStates: [],
    },
    events: [],
    timestamp: null,
  }
}

function player(overrides: Partial<CivReplayPlayerSnapshot> = {}): CivReplayPlayerSnapshot {
  const result: CivReplayPlayerSnapshot = {
    id: 0,
    diploFavor: 0,
    goodyHuts: [],
    dedication: null,
    era: null,
    government: null,
    lastTurnChangeGovernment: null,
    policies: [[], [], [], []],
    civics: null,
    techs: null,
    faith: null,
    pantheon: null,
    diploPoint: null,
    gold: null,
    maintenance: null,
    strategicResourceCount: 0,
    unitsCount: [],
    districts: [],
    units: [],
    governors: [],
    improvements: [],
    tradeRouteCount: 0,
    tradeRoutes: [],
    districtCount: 0,
    cityCount: 1,
    cities: [city()],
    ...overrides,
  }
  result.cityCount = result.cities.length
  return result
}

function city(overrides: Partial<CivReplayCitySnapshot> = {}): CivReplayCitySnapshot {
  return {
    id: 1,
    x: 0,
    y: 0,
    population: 1,
    name: 'Synthetic capital',
    religion: 0,
    currentProductionType: null,
    currentProductionItems: [],
    productionProgressCount: 0,
    productionProgress: [],
    builtCount: 0,
    builtItems: [],
    yields: [],
    yields2: [],
    ...overrides,
  }
}

function unit(damage: number) {
  return {
    id: 1,
    type: 1,
    x: 0,
    y: 0,
    army: 0,
    damage,
    fortified: 0,
    xp: 0,
    level: 0,
    name: 'Synthetic unit',
    operationTypes: [],
    tradeRouteOperations: [],
  }
}

function captureName(suffix: string): string {
  return `captures/${'a'.repeat(62)}${suffix}.Civ6Save`
}

test('desktop sidecar keeps local analysis separate from the first ranked save and selected game logs', async () => {
  const zip = storedZip(
    [
      'a.Civ6Save',
      'b.Civ6Save',
      'c.Civ6Save',
      'logs/Player_Stats.csv',
      'logs/DiplomacyDeals.log',
      'logs/1/CombatLog.csv',
      'logs/City_BuildQueue.csv',
      'logs/AI_MayhemTracker.csv',
      'net_connection_debug.log',
      'other.csv',
    ],
    [
      syntheticReplaySave(1),
      syntheticReplaySave(2),
      syntheticReplaySave(3),
      Buffer.from('ExamplePlayer,123456789'),
      Buffer.from('deal'),
      Buffer.from('combat'),
      Buffer.from('queue'),
      Buffer.from('mayhem'),
      Buffer.from('private address'),
      Buffer.from('private text'),
    ],
  )
  const dir = await mkdtemp(join(tmpdir(), 'analysis-'))
  try {
    const path = join(dir, 'recording.zip')
    const out = join(dir, 'local.json')
    await Bun.write(path, zip)
    const child = Bun.spawn([process.execPath, join(import.meta.dir, '../scripts/desktop.ts'), path, out, 'local'], {
      windowsHide: true,
    })
    expect(await child.exited).toBe(0)
    expect(await Bun.file(`${out}.gz`).exists()).toBe(false)
    const local = await Bun.file(out).json()
    expect(local.localLogVersion).toBe(2)
    expect(local).not.toHaveProperty('newestSaveAt')
    expect(local.report).not.toHaveProperty('starts')
    for (const state of [undefined, '--active', '--civ-stopped', 'unknown']) {
      const ranked = analyzeRankedRecording(zip, state)
      expect(ranked.ranked).toBe('active')
      expect(ranked.newestSaveAt).toBeNull()
    }
    expect(analyzeRankedRecording(zip, '--reported').ranked).toBe('reported')
    expect(local.report.coverage.turns).toEqual([1, 2, 3])
    expect(local.report.pace).toMatchObject({ players: [] })
    expect(local).not.toHaveProperty('pace')
    local.report.players.push({ identities: [{ playerName: 'ExamplePlayer', observedSteamId: '123456789' }] })
    local.report.military = { players: [] }
    local.report.frontContacts = []
    local.report.ratings = [{ slot: 0, score: null, parts: null }]
    const bytes = rankedPayload(zip, local)
    expect(bytes.length).toBeLessThan(4096)
    const text = new TextDecoder().decode(Bun.gunzipSync(bytes))
    const result = JSON.parse(text)
    expect(Object.keys(result).sort()).toEqual(['first', 'logs', 'report', 'samples', 'version'])
    expect(result.report).not.toHaveProperty('ratings')
    expect(local.report.ratings).toHaveLength(1)
    expect(result.report.military).toEqual({ players: [] })
    expect(result.report.frontContacts).toEqual([])
    expect(result.logs.map((log: { name: string }) => log.name)).toEqual([
      'DiplomacyDeals.log',
      'CombatLog.csv',
      'City_BuildQueue.csv',
      'AI_MayhemTracker.csv',
    ])
    expect(result.first).toBe(syntheticReplaySave(1).toString('base64'))
    expect(text).not.toContain(syntheticReplaySave(3).toString('base64'))
    local.report.coverage.turns = [2, 3]
    const late = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(rankedPayload(zip, local))))
    expect(late.first).toBe(syntheticReplaySave(2).toString('base64'))
    expect(text).not.toContain(syntheticReplaySave(2).toString('base64'))
    expect(text).not.toMatch(/ExamplePlayer|123456789|net_connection_debug|private address|private text/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
function syntheticReplaySave(turn: number, mapWidth = 0, timestamp?: number, seed?: number): Buffer {
  const words = (...values: number[]) => {
    const bytes = Buffer.alloc(values.length * 4)
    for (const [index, value] of values.entries()) bytes.writeUInt32LE(value, index * 4)
    return bytes
  }
  const header = Buffer.concat([
    Buffer.from('CIV6'),
    words(0, 2 + Number(timestamp != null) + Number(seed != null)),
    words(0x05d9b099, 2, 0, 0, 1), // Game speed, the start of the metadata block.
    words(0xbde62c9d, 2, 0, 0, turn),
    ...(seed == null ? [] : [words(0x04ee548c, 2, 0, 0, seed)]),
    ...(timestamp == null ? [] : [words(0x0efe6d64, 20, 0, 0, timestamp, 0)]),
    words(0x00010000),
    Buffer.alloc(36),
  ])
  const state = Buffer.concat([
    words(10, 11, 12, 13, 14, 15, 6, 0, 0, mapWidth), // Map with no tiles.
    Buffer.from('TerritoryBuilder'),
    words(0, 0, 0, 0, 0, 1, 0), // No religions or players.
  ])
  const compressed = deflateSync(state, { finishFlush: constants.Z_SYNC_FLUSH })
  return Buffer.concat([header, compressed, words(2)])
}

function storedZip(
  names: string[],
  saves: readonly Buffer[] = names.map(() => Buffer.from('CIV6')),
  extra: Buffer = Buffer.alloc(0),
): Uint8Array {
  const local: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const [index, name] of names.entries()) {
    const filename = Buffer.from(name)
    const data = saves[index]!
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50, 0)
    header.writeUInt32LE(crc32(data), 14)
    header.writeUInt32LE(data.length, 18)
    header.writeUInt32LE(data.length, 22)
    header.writeUInt16LE(filename.length, 26)
    header.writeUInt16LE(extra.length, 28)
    local.push(header, filename, extra, data)
    const directory = Buffer.alloc(46)
    directory.writeUInt32LE(0x02014b50, 0)
    directory.writeUInt32LE(crc32(data), 16)
    directory.writeUInt32LE(data.length, 20)
    directory.writeUInt32LE(data.length, 24)
    directory.writeUInt16LE(filename.length, 28)
    directory.writeUInt32LE(offset, 42)
    central.push(directory, filename)
    offset += header.length + filename.length + extra.length + data.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(names.length, 8)
  end.writeUInt16LE(names.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, directory, end])
}

test('scores completed turns from the next save, rounding combined city yields and retaining completed districts', () => {
  const game = createScoreInputs('1v1', 3, [
    { slot: 0, team: 0, leader: 'A' },
    { slot: 1, team: 1, leader: 'B' },
  ])
  const first = opening(2)
  const district = {
    globalId: 10,
    id: 1,
    cityId: 1,
    x: 3,
    y: 4,
    type: civHash('DISTRICT_NEIGHBORHOOD'),
    damage: 0,
    wallDamage: 0,
    wall: 0,
    cost: 10,
    built: 1,
    pillage: 0,
  }
  const cities = ['Alpha', 'Beta'].map((name, id) =>
    city({ id, name, yields: [{ hash: civHash('YIELD_GOLD'), value: 1.0625 }] }),
  )
  const districts = [
    district,
    { ...district, id: 2, type: civHash('DISTRICT_CITY_CENTER') },
    { ...district, id: 3, type: civHash('DISTRICT_WONDER') },
    { ...district, id: 4, built: 0 },
  ]
  for (const tile of first.map.tiles) tile.owner = null
  Object.assign(first.map.tiles[0]!, { owner: 0, improvement: 1 })
  first.players.players = [
    player({
      cities,
      districts,
      districtCount: 4,
      units: [unit(1), { ...unit(0), type: 2 }],
      unitDefinitions: [{ type: 1, attack: 25, hp: 100 }],
    }),
    player({ id: 1, cities: [], unitDefinitions: [{ type: 2, attack: 40, hp: 100 }] }),
  ]
  game.add(first)
  game.add(
    snapshot(4, [
      player({ cities: cities.slice(1), districts: [{ ...district, x: 7 }], districtCount: 1 }),
      player({ id: 1, cities: cities.slice(0, 1) }),
    ]),
  )
  const [a, b] = game.finish().seats
  expect(a!.col.gold[1]).toBeCloseTo(2.1)
  expect(a!.col.gold[2]).toBeNaN()
  expect(a!.col.militaryStrength[1]).toBe(24)
  expect(a!.col.improvedTiles[1]).toBe(1)
  expect(a!.col.districts[1]).toBe(1)
  expect(a!.col.districts[3]).toBe(1)
  expect(a!.col.lost[3]).toBe(1)
  expect(b!.col.captured[3]).toBe(1)
})

test('ratings survive compact import and labels follow the confirmed winning team', () => {
  const turn = snapshot(
    1,
    Array.from({ length: 6 }, (_, id) => player({ id })),
  )
  for (const p of turn.observedPlayers!) p.team = p.slot % 2
  const report = project([turn])
  report.ratings = [49, 50, 48, 50, 49, 15].map((score, slot) => ({
    slot,
    score,
    parts: { economy: score - 50, timing: 0, expansion: 0, fighting: 0, front: 0 },
  }))
  const compact = compactPostgameReport(report)
  expect(parsePostgameReport(compact).ratings).toEqual(report.ratings)
  expect(playerRatingLabels(report, null).size).toBe(0)
  expect([...playerRatingLabels(report, 0)]).toEqual([
    [0, 'MVP'],
    [4, 'MVP'],
    [1, 'ACE'],
    [3, 'ACE'],
  ])
  expect([...playerRatingLabels(report, 1)]).toEqual([
    [1, 'MVP'],
    [3, 'MVP'],
  ])
  report.ratings[2]!.score = 49
  expect(playerRatingLabels(report, 0).has(0)).toBe(false)
  expect(() => parsePostgameReport(report)).toThrow()
  expect(playerRatingLabels({ ...report, players: report.players.slice(0, 2) }, 0).size).toBe(0)
  for (const p of report.players) p.identities[0]!.team = p.slot
  expect(playerRatingLabels(report, 0).size).toBe(0)
})
