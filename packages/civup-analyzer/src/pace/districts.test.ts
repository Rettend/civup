import type { CivReplayPlayerSnapshot, CivReplayProgressionSnapshot } from '../civreplay/players.ts'
import type { CivReplayTurnSnapshot } from '../civreplay/snapshot.ts'
import type { BenchmarkCohort } from './types.ts'
import { expect, test } from 'bun:test'
import { civHash } from '../civ-hash.ts'
import {
  benchmarkChoices,
  createDistrictTracker,
  districtDiscounted,
  packPace,
  playerSeries,
  savePaceTurn,
  unpackPace,
} from './index.ts'

const speed = 'GAMESPEED_ONLINE'
const type = (name: string) => civHash(`DISTRICT_${name}`)
const found = (count: number, extra: string[] = []) =>
  ({
    found: [
      ...Array.from({ length: count }, (_, hash) => ({ hash, value: true })),
      ...extra.map(name => ({ hash: civHash(name), value: true })),
    ],
  }) as unknown as CivReplayProgressionSnapshot
const progress = (techs: number, civics = 0) => ({ techs: found(techs), civics: found(civics) })

type District = Pick<CivReplayPlayerSnapshot['districts'][number], 'type' | 'x' | 'y' | 'cost'> & { built: number }
const district = (name: string, x: number, built: number, cost = 27): District => ({
  type: type(name),
  x,
  y: 0,
  built,
  cost,
})
function snapshot(turn: number, players: Record<number, District[]>, extra: object = {}) {
  return {
    turnFromName: turn,
    events: [],
    observedPlayers: Object.keys(players).map(slot => ({ slot: Number(slot) })),
    observedSettings: { gameSpeed: speed },
    map: { tiles: [] },
    players: {
      players: Object.entries(players).map(([slot, districts]) => ({
        id: Number(slot),
        cityCount: 1,
        units: [],
        goodyHuts: [],
        cities: [],
        unitsCount: [],
        government: null,
        era: null,
        districts,
        ...progress(0),
        ...extra,
      })),
    },
  } as unknown as CivReplayTurnSnapshot
}

test('tells a discounted district from a full price one by the locked cost', () => {
  const now = progress(0)
  const price = (cost: number, name = 'CAMPUS', before = now, after = now) =>
    districtDiscounted({ type: type(name), cost }, before, after, speed)
  expect(price(27)).toBeFalse()
  expect(price(16)).toBeTrue()
  expect(price(18)).toBeTrue()
  expect(price(49, 'CAMPUS', progress(7), progress(7))).toBeFalse()
  expect(price(30, 'CAMPUS', progress(7), progress(7))).toBeTrue()
})

test('gives no label when the cost fits neither price, both prices or an unknown speed', () => {
  const now = progress(0)
  const campus = { type: type('CAMPUS'), cost: 22 }
  expect(districtDiscounted(campus, now, now, speed)).toBeNull()
  expect(districtDiscounted({ ...campus, cost: 27 }, now, progress(40), speed)).toBeNull()
  expect(districtDiscounted({ ...campus, cost: 27 }, now, now, 'GAMESPEED_CUSTOM')).toBeNull()
  expect(districtDiscounted({ ...campus, cost: 27 }, { techs: null, civics: null }, now, speed)).toBeNull()
  expect(districtDiscounted({ type: type('AQUEDUCT'), cost: 27 }, now, now, speed)).toBeNull()
})

test('follows each district from placement and keeps captured ones with the player who placed them', () => {
  const tracker = createDistrictTracker()
  const turns = [
    snapshot(1, { 0: [], 1: [] }),
    snapshot(2, { 0: [district('CAMPUS', 1, 0)], 1: [] }),
    snapshot(3, { 0: [district('CAMPUS', 1, 1)], 1: [district('SEOWON', 5, 0)] }),
    snapshot(4, { 0: [], 1: [district('SEOWON', 5, 1), district('CAMPUS', 1, 1)] }),
  ]
  turns.forEach((turn, index) => tracker.add(turn, turns[index - 1] ?? null, index + 1))
  expect(tracker.get(0)).toEqual([{ type: type('CAMPUS'), placed: 2, built: 3, discounted: false }])
  expect(tracker.get(1)).toMatchObject([{ type: type('SEOWON'), placed: 3, built: 4 }])
  expect(tracker.captured(1, district('CAMPUS', 1, 1))).toBeTrue()
  const row = savePaceTurn(snapshot(4, { 1: [district('CAMPUS', 1, 1)] }), null, 4, tracker).get(1)!
  expect(row.milestones).not.toContain('firstDistrict')
})

test('a district first seen after a missing save gets no price label', () => {
  const tracker = createDistrictTracker()
  tracker.add(snapshot(1, { 0: [] }), null, 1)
  tracker.add(snapshot(5, { 0: [district('CAMPUS', 1, 0)] }), snapshot(1, { 0: [] }), 5)
  expect(tracker.get(0)[0]?.discounted).toBeNull()
})

test('times districts under the one they replace, Feudalism and the fourth city', () => {
  const saves = [1, 2, 3].map(turn =>
    savePaceTurn(
      snapshot(
        turn,
        { 0: turn > 1 ? [district('HANSA', 1, 1), district('LAVRA', 2, turn - 2)] : [] },
        { cityCount: turn + 1, civics: found(0, turn > 2 ? ['CIVIC_FEUDALISM'] : []) },
      ),
      null,
      turn,
    ).get(0)!,
  )
  const { timings } = playerSeries(
    saves.map((save, index) => ({ ...save, citiesFounded: index ? 1 : 2 })),
    [],
    [],
  )
  expect(timings).toMatchObject({ firstDistrict: 2, industrialZone: 2, holySite: 3, feudalism: 3, fourthCity: 3 })
  expect(timings).not.toHaveProperty('campus')
})

test('stores districts, and older analyses without them still open', () => {
  const player = { slot: 0, leader: 'LEADER_ALPHA', isHuman: true, log: [], turns: [], timings: {} }
  const districts = [{ type: type('CAMPUS'), placed: 2, built: null, discounted: true }]
  const section = { speed, mode: 'duel' as const, players: [{ ...player, districts }] }
  const copy = (value: unknown) => unpackPace(JSON.parse(JSON.stringify(value)))
  expect(copy(packPace(section))).toEqual(section)
  expect(copy(section)).toEqual(section)
  expect(copy(packPace({ ...section, players: [player] }))?.players[0]).not.toHaveProperty('districts')
  expect(copy({ ...section, players: [{ ...player, districts: [{ type: 'CAMPUS' }] }] })).toBeNull()
})

test('team games are only compared with the same leader, duels also with everyone', () => {
  const target: BenchmarkCohort = { leader: 'LEADER_ALPHA', mode: 'duo', rankBand: 'elite', speed, source: 'civgg' }
  for (const mode of ['duo', 'squad'] as const) {
    const choices = benchmarkChoices({ ...target, mode })
    expect(choices.length).toBeGreaterThan(0)
    expect(choices.every(choice => choice.leader === 'LEADER_ALPHA' && choice.mode)).toBeTrue()
  }
  expect(benchmarkChoices({ ...target, mode: 'duel' }).some(choice => choice.leader === '*')).toBeTrue()
  expect(benchmarkChoices({ ...target, leader: '*' }).some(choice => choice.leader === '*')).toBeTrue()
})
