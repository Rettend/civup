import type { GameMode } from '@civup/game'
import { expect, test } from 'bun:test'
import {
  createDefaultGameSettingsAgreement,
  DEFAULT_GAME_SETTINGS_PRESET_ID,
  fixRankedSettings,
  GAME_SETTINGS_PRESETS,
  getMapVotePositions,
  MAP_SCRIPT_IDS,
} from '@civup/game'
import { changeCivLobby, civLobbyState, lobbyRecipe, withCivLobby } from '../../src/services/civ-lobby.ts'

function players(n: number, size: number) {
  return Array.from({ length: n }, (_, i) => ({
    playerId: `p${i}`,
    team: size ? Math.floor(i / size) : null,
    civId: i === 1 ? 'gaul-vercingetorix' : 'rome-trajan',
  }))
}
for (const [mode, count, size, order] of [
  ['1v1', 2, 1, [0, 1]],
  ['2v2', 4, 2, [0, 2, 1, 3]],
  ['2v2', 6, 2, [0, 3, 1, 4, 2, 5]],
  ['3v3', 6, 3, [0, 2, 4, 1, 3, 5]],
  ['4v4', 8, 4, [0, 2, 4, 6, 1, 3, 5, 7]],
  ['ffa', 6, 0, [0, 1, 2, 3, 4, 5]],
] as const satisfies readonly [GameMode, number, number, readonly number[]][]) {
  test(`${mode} with ${count} players keeps final picks by player even when leaders repeat`, () => {
    const roster = players(count, size)
    const slots = roster.map(p => p.playerId)
    const agreement = createDefaultGameSettingsAgreement()
    const result = lobbyRecipe(mode, slots, roster.toReversed(), agreement)!
    expect(result.seats.map(s => s.draftSeat)).toEqual(order)
    expect(result.seats.map(s => s.lobbySlot)).toEqual(slots.map((_, i) => i))
    expect(result.seats.map(s => s.team)).toEqual(roster.map(p => p.team))
    expect(result.seats[0]?.leaderType).toBe('LEADER_TRAJAN')
    expect(result.seats[1]?.leaderType).toBe('LEADER_SUK_VERCINGETORIX')
    expect(result).toEqual(lobbyRecipe(mode, slots, roster, agreement))
  })
}
test('empty seats do not shift picks and changed rosters stop import', () => {
  const roster = players(2, 1),
    agreement = createDefaultGameSettingsAgreement()
  expect(lobbyRecipe('1v1', ['p0', null, 'p1'], roster, agreement)?.seats[1]).toMatchObject({
    draftSeat: 1,
    lobbySlot: 2,
    team: 1,
  })
  const seats = lobbyRecipe('1v1', ['p0', null, 'p1'], roster, agreement)!.seats
  const state = civLobbyState(seats, 'match', 'p1')
  expect(withCivLobby(seats, state)[1]).toMatchObject({ lobbySlot: 2, civSlot: 1, draftSeat: 1 })
  expect(lobbyRecipe('1v1', ['p0', 'other'], roster, agreement)).toBeNull()
  expect(lobbyRecipe('1v1', ['p0', 'p0'], roster, agreement)).toBeNull()
})
test('vote takes precedence, maps mod choices and leaves the count last', () => {
  const roster = players(6, 3)
  const agreement = fixRankedSettings(createDefaultGameSettingsAgreement({ playType: 'ranked' }), 6)
  agreement.values.mapScript = 'continents'
  agreement.values.seaLevel = 'low'
  const result = lobbyRecipe(
    '3v3',
    roster.map(p => p.playerId),
    roster,
    agreement,
    { mapType: 'east-vs-west', mapScript: 'pangaea-ultima-no-wrap' },
  )!
  expect(Object.fromEntries(result.settings.map(s => [s.parameter, s.value]))).toMatchObject({
    Ruleset: 'RULESET_EXPANSION_2',
    Map: 'pangaea_ultima.lua',
    MapSize: 'MAPSIZE_SMALL',
    BBMWraparound: 2,
    BBM_Team_Spawn: 1,
    SeaLevel: 1,
    CityStateCount: 9,
    MPH_PRESET: 9,
    CPL_SMARTTIMER: 0,
    BBCC_SETTING_YIELD: 2,
    SettlersConfig: 0,
    BBS_RIDGES: 1,
    Realism: 0,
    NoBarbarians: true,
    GameSpeeds: 'GAMESPEED_ONLINE',
    GameStartEra: 'ERA_ANCIENT',
    NoGoodyHuts: false,
    SailorGC_Frequency: 175,
    SailorGC_SETTLER: false,
    SailorGC_INSPIRATIONS: true,
    SailorGC_BUILDER: true,
  })
  expect(result.settings.at(-1)?.parameter).toBe('CityStateCount')
  expect(agreement.values.mapScript).toBe('continents')
})
test('every voted map and team position is set in Civ', () => {
  const roster = players(4, 2)
  const ids = roster.map(p => p.playerId)
  const values = { 'standard': 0, 'east-vs-west': 1, 'close-teammates': 2 }
  for (const mapScript of MAP_SCRIPT_IDS) {
    if (mapScript === 'random') continue
    for (const { id: mapType } of getMapVotePositions(mapScript, '2v2')) {
      const vote = { mapType, mapScript }
      const result = lobbyRecipe('2v2', ids, roster, createDefaultGameSettingsAgreement(), vote)!
      expect(result.settings).toContainEqual(
        expect.objectContaining({ parameter: 'Map', value: expect.stringMatching(/\.lua$/) }),
      )
      expect(result.settings).toContainEqual({
        field: 'teamSpawns',
        parameter: 'BBM_Team_Spawn',
        value: values[mapType],
        display: mapType,
      })
    }
  }
})
test('disabled huts and timers are distinct from unsupported choices', () => {
  const agreement = createDefaultGameSettingsAgreement()
  Object.assign(agreement.values, {
    turnTimer: 'off',
    hutFrequencyMultiplier: 0,
    ridges: 'legacy',
    mapScript: 'random',
    wraparound: null,
    resolvedWraparound: true,
    settlerCapture: 'capture',
  })
  const result = lobbyRecipe('1v1', ['p0', 'p1'], players(2, 1), agreement)!
  const values = Object.fromEntries(result.settings.map(s => [s.parameter, s.value]))
  expect(values).toMatchObject({
    NoGoodyHuts: true,
    CPL_SMARTTIMER: 1,
    TurnTimerType: 'TURNTIMER_NONE',
    BBS_RIDGES: null,
    BBMWraparound: 1,
    SettlersConfig: -1,
  })
  expect(values.SailorGC_Frequency).toBeUndefined()
  expect(result.settings).toContainEqual({ field: 'mapScript', parameter: null, value: null, display: 'random' })
})

test('the agreed preset comes before the values it would reset', () => {
  const numbers = { 'cwc': 1, 'cpl-ffa': 2, 'civfr-squadron': 3, 'cpl-premier': 4, 'royal-rumble': 5 }
  const more = { 'civfr-ffa': 6, 'clc': 7, [DEFAULT_GAME_SETTINGS_PRESET_ID]: 8, 'cpl-goat': 10 }
  const expected: Record<string, number> = { ...numbers, ...more }
  for (const preset of GAME_SETTINGS_PRESETS) {
    const agreement = createDefaultGameSettingsAgreement({ presetId: preset.id })
    const result = lobbyRecipe('1v1', ['p0', 'p1'], players(2, 1), agreement)!
    const parameters = result.settings.map(s => s.parameter)
    expect(parameters.slice(0, 2)).toEqual(['Ruleset', 'MPH_PRESET'])
    expect(result.settings[1]).toMatchObject({ value: expected[preset.id], display: preset.label })
    // MPH sets its own map size, so the size for this many players is always written back.
    expect(result.settings).toContainEqual(expect.objectContaining({ parameter: 'MapSize', value: 'MAPSIZE_DUEL' }))
    for (const parameter of ['GameStartEra', 'NoBarbarians', 'CPL_SMARTTIMER', 'Realism', 'BBS_RIDGES'])
      expect(parameters.indexOf(parameter)).toBeGreaterThan(1)
  }
})
test('the default preset uses Pangaea Ultima without a vote and allows every alliance but Military below 4v4', () => {
  const agreement = createDefaultGameSettingsAgreement()
  const recipe = (mode: GameMode, count: number, size: number, vote?: Parameters<typeof lobbyRecipe>[4]) => {
    const roster = players(count, size)
    const ids = roster.map(p => p.playerId)
    return Object.fromEntries(
      lobbyRecipe(mode, ids, roster, agreement, vote)!.settings.map(s => [s.parameter, s.value]),
    )
  }
  const others = { Alliance_Cultural: true, Alliance_Religious: true, Alliance_Economic: true, Alliance_Research: true }
  expect(recipe('1v1', 2, 1)).toMatchObject({ Map: 'pangaea_ultima.lua', Alliance_Military: false, ...others })
  expect(recipe('2v2', 4, 2)).toMatchObject({ Alliance_Military: false, ...others })
  expect(recipe('4v4', 8, 4)).toMatchObject({ Alliance_Military: true, ...others })
  expect(recipe('6v6', 12, 6).Alliance_Military).toBe(true)
  expect(recipe('1v1', 2, 1, { mapScript: 'seven-seas', mapType: 'standard' }).Map).toBe('Seven_Seas.lua')
})
test('settings without a preset leave the lobby preset, map, alliances and map size alone', () => {
  const agreement = createDefaultGameSettingsAgreement()
  delete agreement.preset
  const result = lobbyRecipe('1v1', ['p0', 'p1'], players(2, 1), agreement)!
  for (const parameter of ['MPH_PRESET', 'MapSize', 'Map', 'Alliance_Military'])
    expect(result.settings.some(s => s.parameter === parameter)).toBe(false)
})

for (const [mode, size, pattern] of [
  ['1v1', 1, '12'],
  ['2v2', 2, '1221'],
  ['3v3', 3, '122112'],
  ['4v4', 4, '12212112'],
  ['5v5', 5, '1221211212'],
  ['6v6', 6, '122121122112'],
  ['2v2', 2, '123321'],
  ['2v2', 2, '12344321'],
] as const) {
  test(`${mode} seats ${pattern} with a host from any team`, () => {
    const roster = players(pattern.length, size)
    const ids = roster.map(p => p.playerId)
    const seats = lobbyRecipe(mode, ids, roster, createDefaultGameSettingsAgreement())!.seats
    for (const host of roster) {
      const state = civLobbyState(seats, 'match', host.playerId)
      const civ = withCivLobby(seats, state).sort((a, b) => a.civSlot - b.civSlot)
      expect(civ.map(p => p.team! + 1).join('')).toBe(pattern)
      expect(civ[1]?.playerId).toBe(host.playerId)
      for (let team = 0; team < roster.length / size; team++) {
        const members = seats.filter(p => p.team === team && p.playerId !== host.playerId)
        const mapped = team === host.team ? 1 : team === 1 ? host.team : team
        const others = civ.filter(p => p.team === mapped && p.playerId !== host.playerId)
        expect(others.map(p => p.playerId)).toEqual(members.map(p => p.playerId))
      }
      for (const p of civ) expect(p.leaderType).toBe(seats[p.lobbySlot]!.leaderType)
      const applied = changeCivLobby(seats, host.playerId, host.playerId, state, { change: 'apply' })
      expect(civLobbyState(seats, 'match', ids[0]!, applied)).toEqual(applied)
    }
    expect(seats.map(p => p.team)).toEqual(roster.map(p => p.team))
  })
}

test('FFA moves only the host and keeps empty places available', () => {
  const roster = players(4, 0)
  const seats = lobbyRecipe('ffa', ['p0', 'p1', null, 'p2', 'p3'], roster, createDefaultGameSettingsAgreement())!.seats
  const state = civLobbyState(seats, 'match', 'p3')
  expect(state.order).toEqual(['p0', 'p3', 'p1', 'p2'])
  expect(withCivLobby(seats, state).map(p => p.civSlot)).toEqual([0, 3, 4, 1])
  expect(civLobbyState(seats, 'match', 'p1').order).toEqual(['p0', 'p1', 'p2', 'p3'])
  expect(civLobbyState(seats, 'match', 'missing').order).toEqual(['p0', 'p1', 'p2', 'p3'])
})

test('old saved places keep their team numbers and order', () => {
  const seats = lobbyRecipe('1v1', ['p0', 'p1'], players(2, 1), createDefaultGameSettingsAgreement())!.seats
  const saved = {
    matchId: 'match',
    order: ['p0', 'p1'],
    people: {},
    version: 1,
    revision: 1,
    applied: true,
    appliedAt: Date.now(),
  }
  const state = civLobbyState(seats, 'match', 'p0', saved)
  expect(state.order).toEqual(saved.order)
  expect(withCivLobby(seats, state).map(p => p.team)).toEqual([0, 1])
})

test('the default preset writes low sea level after MPH for duels and teams only', () => {
  const agreement = createDefaultGameSettingsAgreement()
  const sea = (mode: GameMode, size: number) => {
    const roster = players(size ? size * 2 : 6, size)
    const settings = lobbyRecipe(
      mode,
      roster.map(p => p.playerId),
      roster,
      agreement,
    )!.settings
    return settings.slice(2).find(s => s.parameter === 'SeaLevel')?.value
  }
  expect(sea('1v1', 1)).toBe(1)
  expect(sea('4v4', 4)).toBe(1)
  expect(sea('ffa', 0)).toBeUndefined()
  expect(agreement.values.seaLevel).toBeUndefined()
  agreement.values.seaLevel = 'high'
  expect(sea('2v2', 2)).toBe(3)
})

test('players keep their leader and team when they swap places in Civ', () => {
  const roster = players(4, 2)
  const seats = lobbyRecipe('2v2', ['p0', 'p1', 'p2', 'p3'], roster, createDefaultGameSettingsAgreement())!.seats
  const start = civLobbyState(seats, 'match', 'p0')
  expect(start).toMatchObject({ order: ['p2', 'p0', 'p1', 'p3'], applied: false, version: 0 })
  const change = (state: typeof start, actor: string, input: Record<string, unknown>) =>
    changeCivLobby(seats, 'p0', actor, state, input)
  const swap = (a: string, b: string, version: number) => ({ change: 'swap', a, b, version })

  const swapped = change(start, 'p3', swap('p2', 'p3', 0))
  expect(swapped).toMatchObject({ order: ['p3', 'p0', 'p1', 'p2'], version: 1, revision: 1 })
  expect(() => change(swapped, 'p3', swap('p2', 'p3', 0))).toThrow('The places changed')
  expect(() => change(start, 'p3', swap('p0', 'p3', 0))).toThrow('teammate')
  expect(() => change(start, 'p1', swap('p2', 'p3', 0))).toThrow('teammate')
  expect(change(start, 'p0', swap('p1', 'p2', 0)).order).toEqual(['p1', 'p0', 'p2', 'p3'])
  expect(() => change(start, 'p0', swap('p1', 'p1', 0))).toThrow('Choose two players')

  expect(() => change(start, 'p1', { change: 'apply' })).toThrow('Only the host')
  const applied = change(swapped, 'p0', { change: 'apply' })
  expect(applied).toMatchObject({ applied: true, version: 2, order: swapped.order })
  expect(civLobbyState(seats, 'match', 'p0', applied)).toEqual(applied)
  expect(civLobbyState(seats, 'rematch', 'p0', applied)).toMatchObject({ applied: false, version: 0 })
  expect(civLobbyState(seats.slice(0, 3), 'match', 'p0', applied).order).toEqual(['p0', 'p1', 'p2'])
})

test('an Apply counts for one Civ lobby and only for a while', () => {
  const seats = lobbyRecipe('1v1', ['p0', 'p1'], players(2, 1), createDefaultGameSettingsAgreement())!.seats
  const change = (state: ReturnType<typeof civLobbyState>, actor: string, input: Record<string, unknown>) =>
    changeCivLobby(seats, 'p0', actor, state, input)
  const [first, second] = ['a'.repeat(64), 'b'.repeat(64)]
  const applied = change(civLobbyState(seats, 'match', 'p0'), 'p0', { change: 'apply', lobby: first })
  expect(applied).toMatchObject({ applied: true, lobby: first })
  expect(() => change(applied, 'p1', { change: 'release', lobby: first })).toThrow('Only the host')
  expect(change(applied, 'p0', { change: 'release', lobby: second })).toBe(applied)
  expect(change(applied, 'p0', { change: 'release', lobby: first })).toMatchObject({
    applied: false,
    lobby: null,
    version: 1,
  })
  const old = { ...applied, appliedAt: Date.now() - 31 * 60_000 }
  expect(civLobbyState(seats, 'match', 'p0', old).applied).toBe(false)
  const { appliedAt: _, ...before } = applied
  expect(civLobbyState(seats, 'match', 'p0', before).applied).toBe(false)
})

test('a player app names itself in Civ, and the host fills in only the others', () => {
  const seats = lobbyRecipe('1v1', ['p0', 'p1'], players(2, 1), createDefaultGameSettingsAgreement())!.seats
  const start = civLobbyState(seats, 'match', 'p0')
  const person = (state: typeof start, actor: string, playerId: string, hash: string | null, app = true) =>
    changeCivLobby(seats, 'p0', actor, state, { change: 'person', playerId, hash, app })
  const [a, b] = ['a'.repeat(64), 'b'.repeat(64)]
  expect(() => person(start, 'p1', 'p0', a)).toThrow('Only the host')
  expect(() => person(start, 'p0', 'p1', 'nope')).toThrow('match this player')
  const picked = person(start, 'p0', 'p1', a)
  expect(picked.people).toEqual({ p1: { hash: a, app: false, picked: true } })
  expect(picked.version).toBe(0)
  expect(person(picked, 'p0', 'p1', null).people).toEqual({})
  const own = person(picked, 'p1', 'p1', b)
  expect(own.people).toEqual({ p1: { hash: b, app: true, picked: false } })
  expect(person(own, 'p1', 'p1', b)).toBe(own)
  expect(person(own, 'p0', 'p1', a)).toBe(own)
  expect(person(own, 'p0', 'p1', null)).toBe(own)
  expect(person(own, 'p0', 'p0', b)).toBe(own)
})
