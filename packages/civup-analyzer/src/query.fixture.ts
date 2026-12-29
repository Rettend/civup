import type { CivupCompactPostgameReport } from './postgame-compact.ts'
import { civHash } from './civ-hash.ts'
import { packRows } from './postgame-compact.ts'

export function queryFixture(count = 6, end = 60, extraEvents = 0): CivupCompactPostgameReport {
  const turns = Array.from({ length: end }, (_, i) => i + 1)
  const slots = Array.from({ length: count }, (_, i) => i)
  const speed = 'GAMESPEED_ONLINE'
  const hash = 'b'.repeat(64)
  const hidden = '76561198000000000'
  const log = {
    status: 'unavailable' as const,
    sha256: null,
    rows: 0,
    skippedRows: 0,
    reloads: 0,
    supersededRows: 0,
    firstTurn: null,
    lastTurn: null,
  }
  const leader = (slot: number) => (slot === 0 ? 'LEADER_TRAJAN' : `LEADER_EXAMPLE_${slot}`)
  const cityCounts = turns.map(t => 1 + Math.floor(t / 12))
  const science = turns.map(t => t / 2)
  const production = turns.map(t => t + 1)
  return {
    tool: 'civup-analyzer',
    kind: 'postgame-analysis',
    schemaVersion: 2,
    analysisVersion: 1,
    generatedAt: '2026-01-01T00:00:00Z',
    attempt: { id: hidden, authority: 'local-unverified' },
    source: { kind: 'autosave-zip', sha256: hash, byteLength: 1, parserVersion: 'test', inputSchemaVersion: null },
    contexts: [
      {
        sourceIndexes: turns.map(t => t - 1),
        gameRandomSeed: 123456789,
        mapRandomSeed: 987654321,
        gameMode: null,
        gameSpeed: speed,
        mapFile: 'C:\\private\\Seven_Seas.lua',
        mapSize: 'MAPSIZE_STANDARD',
        mods: [{ id: hidden, title: 'private mod' }],
        bbgVersion: null,
      },
    ],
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
    captures: turns.map(turn => ({
      sourceIndex: turn - 1,
      sha256: hash,
      hashBasis: 'save-bytes',
      turn,
      turnBasis: 'save-metadata',
      duplicateOf: null,
    })),
    players: slots.map(slot => ({
      slot,
      classification: 'major',
      identities: [
        {
          slot,
          team: slot % 2,
          playerName: hidden,
          leader: leader(slot),
          civilization: null,
          isHuman: true,
          alive: true,
          observedSteamId: hidden,
          verification: 'unverified',
        },
      ],
      identity: 0,
      coverage: 'observed',
      values: {
        cities: cityCounts,
        science,
        production,
        food: production,
        population: turns,
        treasury: 0,
        goldIncome: 10,
        maintenance: 4,
      },
    })),
    events: packRows([
      {
        head: ['cityBuiltItemCompleted', 'built'],
        fixed: [25, 0],
        details: { itemHash: civHash('BUILDING_PYRAMIDS'), name: hidden },
      },
      {
        head: ['cityOwnerChanged', 'change'],
        fixed: [12, 1],
        details: { previousOwner: 0, name: 'C:\\private\\save' },
      },
      { head: ['techCompleted', 'tech'], fixed: [6, 0], details: { hash: civHash('TECH_POTTERY'), boosted: true } },
      ...Array.from({ length: extraEvents }, (_, i) => ({
        head: ['unitFirstObserved', 'unitCreated'],
        fixed: [2 + (i % (end - 1)), i % count],
        details: { unitId: i, unitType: civHash('UNIT_WARRIOR'), x: i % 80, y: i % 50, name: hidden },
      })),
    ]),
    logs: {
      combat: { ...log, excessRemoved: 0 },
      mayhem: log,
      deals: { ...log, status: 'recorded', rows: 1, sha256: hash, firstTurn: 10, lastTurn: 10 },
    },
    goldTransfers: [{ turn: 10, from: 1, to: 0, amount: 20, duration: 0 }],
    pace: {
      speed,
      mode: 'squad',
      players: slots.map(slot => ({
        slot,
        leader: leader(slot),
        isHuman: true,
        turns,
        logTurns: turns,
        log: { science, production, cities: cityCounts, food: production, population: turns },
        timings: { secondCity: 13 },
        mines: 1,
        buildersBuilt: 2,
        builderChargesUsed: 0,
      })),
    },
    performance: { status: 'unavailable', reason: 'not-calibrated' },
  }
}
