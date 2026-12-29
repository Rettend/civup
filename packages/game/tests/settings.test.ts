import type { GameMode, GameSettingsAgreement, GameSettingsValues } from '../src/index.ts'
import { describe, expect, test } from 'bun:test'
import {
  applyGameSettingsPreset,
  applyRankedRequiredSettings,
  buildGameSettingsRecipe,
  compareGameSettingsObservation,
  createDefaultGameSettingsAgreement,
  createDefaultGameSettingsValues,
  GAME_SETTINGS_PRESETS,
  getAgreementPreset,
  getChangedPresetFields,
  getRankedCityStateCount,
  HUT_FREQUENCY_OPTIONS,
  getRankedMapSize,
  getSettingsAfterPreset,
  MAP_VOTE_MAPS,
  parseGameSettingsAgreement,
  resolveMapVoteWinner,
  sameGameSettingsAgreement,
  validateRankedSettings,
  HUT_TYPE_OPTIONS,
} from '../src/index.ts'

function agreement(count = 8, changes: GameSettingsValues = {}): GameSettingsAgreement {
  return {
    schemaVersion: 1,
    policyVersion: 1,
    revision: 1,
    playType: 'ranked',
    ruleset: 'standard',
    values: {
      hutFrequencyMultiplier: 1,
      cityStateCount: getRankedCityStateCount(count),
      mapSize: getRankedMapSize(count),
      mapType: 'standard',
      mapScript: 'pangaea-ultima',
      speed: 'online',
      startingEra: 'ancient',
      barbarians: false,
      scoreVictory: true,
      scienceVictory: true,
      dominationVictory: true,
      ...changes,
    },
  }
}

function roster(count: number) {
  return Array.from({ length: count }, (_, index) => ({ playerId: `player-${index}` }))
}

describe('Ranked resolved settings', () => {
  test.each([
    [2, '1v1', 'duel', 3],
    [4, '2v2', 'tiny', 6],
    [6, '2v2', 'small', 9],
    [7, 'ffa', 'standard', 11],
    [8, 'ffa', 'standard', 12],
    [9, 'ffa', 'large', 14],
    [10, 'ffa', 'large', 15],
    [11, 'ffa', 'huge', 17],
    [12, 'ffa', 'huge', 18],
  ] as const)('uses actual starting players for %i players', (count, mode, size, cityStates) => {
    const input = {
      agreement: agreement(count, { mapSize: size, cityStateCount: cityStates }),
      mode,
      targetSize: mode === '2v2' && count === 6 ? 8 : mode === 'ffa' ? 12 : count,
      roster: [
        ...roster(count),
        { playerId: 'spectator', role: 'observer' as const },
        { playerId: null },
        { playerId: 'cs', role: 'city-state' as const },
      ],
    }
    expect(validateRankedSettings(input)).toMatchObject({ status: 'valid', playerCount: count })
    if (count === 6) {
      expect(validateRankedSettings({ ...input, agreement: agreement(8) }).reasons.map(issue => issue.code)).toEqual([
        'city-state-count',
        'map-size',
      ])
    }
  })

  test('mode rules still reject unsupported counts and permanent-ally odd counts', () => {
    expect(
      validateRankedSettings({ agreement: agreement(7), mode: 'ffa', roster: roster(7), permanentAlly: true }).status,
    ).toBe('invalid')
    expect(
      validateRankedSettings({ agreement: agreement(3), mode: '1v1', roster: roster(3) }).reasons.map(
        issue => issue.code,
      ),
    ).toContain('player-count')
  })

  test.each([0, 0.5, 2])('accepts resolved hut multiplier %i', multiplier => {
    expect(
      validateRankedSettings({
        agreement: agreement(8, { hutFrequencyMultiplier: multiplier }),
        mode: 'ffa',
        roster: roster(8),
      }).status,
    ).toBe('valid')
  })

  test.each([
    ['hutFrequencyMultiplier', 2.01, 'hut-frequency'],
    ['hutFrequencyMultiplier', -0.01, 'hut-frequency'],
    ['scoreVictory', false, 'score-victory'],
    ['scienceVictory', false, 'science-victory'],
    ['dominationVictory', false, 'domination-victory'],
    ['barbarians', true, 'barbarians'],
    ['startingEra', 'classical', 'starting-era'],
    ['speed', 'standard', 'speed'],
  ])('rejects the known invalid setting %s=%s', (field, value, code) => {
    const result = validateRankedSettings({
      agreement: agreement(8, { [field as string]: value }),
      mode: 'ffa',
      roster: roster(8),
    })
    expect(result.status).toBe('invalid')
    expect(result.reasons.map(issue => issue.code)).toEqual([code as string])
  })

  test('does not restrict optional victories, selections, timer or recorded map options', () => {
    expect(
      validateRankedSettings({
        agreement: agreement(8, {
          cultureVictory: false,
          diplomaticVictory: true,
          religiousVictory: false,
          cityStates: [],
          bannedWonders: ['WONDER_EXAMPLE'],
          turnTimer: 'custom',
          seaLevel: 'high',
          teamSpawns: 'custom',
          ridges: 'classic',
          wraparound: 'map-default',
          resolvedWraparound: false,
        }),
        mode: 'ffa',
        roster: roster(8),
      }).status,
    ).toBe('valid')
  })

  test('accepts only supported concrete script/spawn combinations, not the Cartesian product', () => {
    for (const map of MAP_VOTE_MAPS.filter(option => option.id !== 'random')) {
      expect(
        validateRankedSettings({
          agreement: agreement(8, { mapType: map.mapType, mapScript: map.mapScript }),
          mode: '4v4',
          roster: roster(8),
        }).status,
      ).toBe('valid')
    }
    expect(
      validateRankedSettings({
        agreement: agreement(8, { mapType: 'east-vs-west', mapScript: 'lakes' }),
        mode: '4v4',
        roster: roster(8),
      }).reasons[0]?.code,
    ).toBe('map-pool')
    expect(
      validateRankedSettings({
        agreement: agreement(8, { mapType: 'east-vs-west', mapScript: 'pangaea' }),
        mode: 'ffa',
        roster: roster(8),
      }).reasons[0]?.code,
    ).toBe('map-pool')
    const pending = agreement(8, { mapType: 'random', mapScript: 'random' })
    expect(validateRankedSettings({ agreement: pending, mode: 'ffa', roster: roster(8) }).status).toBe('unknown')
    const result = resolveMapVoteWinner([{ maps: ['random'] }], () => 0.75)
    expect(
      validateRankedSettings({ agreement: pending, mode: 'ffa', roster: roster(8), mapVoteResult: result }).status,
    ).toBe('valid')
    expect(
      validateRankedSettings({
        agreement: pending,
        mode: 'ffa',
        roster: roster(8),
        mapVoteResult: { mapType: 'random', mapScript: 'random' } as never,
      }).status,
    ).toBe('invalid')
    expect(
      validateRankedSettings({
        agreement: agreement(8, { speed: 'marathon' }),
        mode: 'ffa',
        roster: roster(8),
        mapVoteResult: { ...result, speed: 'online' } as typeof result,
      }).reasons.map(issue => issue.code),
    ).toEqual(['speed'])
  })

  test('keeps unrecorded settings and missing observations distinct from known invalid values', () => {
    const partial = agreement(8, { hutFrequencyMultiplier: null, speed: null })
    const result = validateRankedSettings({ agreement: partial, mode: 'ffa', roster: roster(8) })
    expect(result.status).toBe('unknown')
    expect(result.reasons).toEqual([])
    expect(result.unknown.map(issue => issue.field)).toEqual(['hutFrequencyMultiplier', 'speed'])
    expect(validateRankedSettings({ mode: 'ffa', roster: roster(8) }).status).toBe('unknown')
    expect(compareGameSettingsObservation(partial, null).status).toBe('unknown')
  })

  test('rejects malformed/unversioned input rather than trusting client eligibility', () => {
    for (const value of [
      null,
      {},
      { ...agreement(), policyVersion: 2 },
      { ...agreement(), revision: 0 },
      agreement(8, { speed: 'Online' as never }),
      agreement(8, { scoreVictory: 1 as never }),
      agreement(8, { hutFrequencyMultiplier: Number.NaN }),
      agreement(8, { rawHutEnum: 1 } as never),
    ]) {
      expect(parseGameSettingsAgreement(value).ok).toBe(false)
      if (value != null)
        expect(validateRankedSettings({ agreement: value, mode: 'ffa', roster: roster(8) }).status).toBe('invalid')
    }
  })

  test.each([
    ['hutTypes', ['gold', 'unknown-type']],
    ['hutTypes', ['gold', 'gold']],
    ['hutTypes', 'gold'],
    ['bcy', 'extreme'],
    ['settlerCapture', 'destroy'],
    ['disasterLevel', 5],
    ['disasterLevel', -1],
    ['disasterLevel', 1.5],
    ['disasterLevel', '2'],
  ])('rejects the invalid new setting %s=%p', (field, value) => {
    expect(parseGameSettingsAgreement(agreement(8, { [field]: value } as never)).ok).toBe(false)
  })

  test('a new lobby starts with the defaults and passes the fixed Ranked checks', () => {
    const created = createDefaultGameSettingsAgreement({ playType: 'ranked' })
    expect(created.values).toMatchObject({ speed: 'online', startingEra: 'ancient', barbarians: false })
    expect(parseGameSettingsAgreement(created).ok).toBe(true)
    const codes = validateRankedSettings({ agreement: created, mode: 'ffa', roster: roster(8) }).reasons.map(
      issue => issue.code,
    )
    expect(codes).not.toContain('speed')
    expect(codes).not.toContain('starting-era')
    expect(codes).not.toContain('barbarians')
    expect(createDefaultGameSettingsAgreement({ redDeath: true }).values).toEqual({})
  })

  test('choosing a preset sets every modelled value and records the preset', () => {
    const fields = [
      'hutFrequencyMultiplier',
      'hutTypes',
      'ridges',
      'bcy',
      'turnTimer',
      'disasterLevel',
      'wraparound',
      'settlerCapture',
    ] as const
    for (const preset of GAME_SETTINGS_PRESETS) {
      const applied = applyGameSettingsPreset(createDefaultGameSettingsAgreement({ presetId: 'ppl' }), preset.id)
      for (const field of fields) expect(applied.values[field]).toEqual(preset.values[field])
      expect(applied.preset?.id).toBe(preset.id)
      expect(getChangedPresetFields(applied)).toEqual([])
      expect(parseGameSettingsAgreement(applied).ok).toBe(true)
    }
    const royalRumble = createDefaultGameSettingsAgreement({ presetId: 'royal-rumble' }).values
    expect(royalRumble).toMatchObject({ turnTimer: '2vi2-hot', disasterLevel: 1, settlerCapture: 'capture' })
    expect(royalRumble.hutTypes).not.toContain('settlers')
    expect(royalRumble.hutTypes).not.toContain('civics')
  })

  test('an override keeps the preset and is reported as changed', () => {
    const base = applyGameSettingsPreset(createDefaultGameSettingsAgreement(), 'cpl-goat')
    const edited = { ...base, values: { ...base.values, disasterLevel: 4 as const, hutTypes: ['gold' as const] } }
    const parsed = parseGameSettingsAgreement(edited)
    expect(parsed.ok && parsed.value.preset?.id).toBe('cpl-goat')
    expect(getAgreementPreset(edited).id).toBe('cpl-goat')
    expect(getChangedPresetFields(edited)).toEqual(['hutTypes', 'disasterLevel'])
    expect(getChangedPresetFields({ ...base, values: { ...base.values, wraparound: null } })).toEqual([])
  })

  test('an agreement without a preset is PPL, and a new lobby records PPL', () => {
    const old = agreement(8, { ...createDefaultGameSettingsValues() })
    expect(parseGameSettingsAgreement(old).ok).toBe(true)
    expect(getAgreementPreset(old).id).toBe('ppl')
    expect(getChangedPresetFields(old)).toEqual([])
    expect(createDefaultGameSettingsAgreement().preset?.id).toBe('ppl')
    expect(createDefaultGameSettingsAgreement({ redDeath: true }).preset).toBeUndefined()
  })

  test('stored agreements with a hut multiplier outside the mod choices still parse', () => {
    expect(HUT_FREQUENCY_OPTIONS).not.toContain(1.1)
    expect(parseGameSettingsAgreement(agreement(8, { hutFrequencyMultiplier: 1.1 })).ok).toBe(true)
    expect(parseGameSettingsAgreement(agreement(8, { hutFrequencyMultiplier: 0 })).ok).toBe(true)
  })

  test('agreements saved before the new settings still parse, and hut types compare in any order', () => {
    expect(parseGameSettingsAgreement(agreement(8, { ridges: 'Classic', turnTimer: 'MPH Competitive' })).ok).toBe(true)
    const agreed = agreement(8, { hutTypes: ['gold', 'faith'] })
    const observation = {
      schemaVersion: 1,
      agreementRevision: 1,
      observedAt: 123,
      source: { id: 'test-bridge', version: '1' },
      values: { ...agreed.values, hutTypes: ['faith' as const, 'gold' as const] },
    }
    expect(compareGameSettingsObservation(agreed, observation).status).toBe('matching')
  })

  test('Red Death bypasses ordinary Civ gates, but a client cannot pretend an ordinary match is Red Death', () => {
    const redDeath = {
      ...agreement(4, { speed: 'marathon', scoreVictory: false, cityStateCount: 0 }),
      ruleset: 'red-death' as const,
    }
    expect(validateRankedSettings({ agreement: redDeath, mode: 'ffa', redDeath: true, roster: roster(4) }).status).toBe(
      'valid',
    )
    expect(
      validateRankedSettings({ agreement: redDeath, mode: '2v2', roster: roster(4) }).reasons.map(issue => issue.code),
    ).toContain('ruleset-mismatch')
    expect(validateRankedSettings({ mode: 'ffa', redDeath: true, roster: roster(4) }).reasons).toEqual([])
  })

  test('Normal preserves arbitrary supported settings without claiming Ranked eligibility', () => {
    expect(
      validateRankedSettings({
        agreement: { ...agreement(8, { speed: 'marathon', barbarians: true }), playType: 'normal' },
        mode: 'ffa',
        roster: roster(8),
      }).status,
    ).toBe('normal')
  })

  test('read-back rejects stale revisions and preserves partial versus conflicting observations', () => {
    const agreed = agreement()
    const observation = {
      schemaVersion: 1,
      agreementRevision: 1,
      observedAt: 123,
      source: { id: 'test-bridge', version: '1' },
      values: agreed.values,
    }
    expect(compareGameSettingsObservation(agreed, observation).status).toBe('matching')
    expect(compareGameSettingsObservation(agreed, { ...observation, agreementRevision: 2 }).status).toBe('stale')
    expect(compareGameSettingsObservation(agreed, { ...observation, values: { speed: 'online' } }).status).toBe(
      'unknown',
    )
    expect(compareGameSettingsObservation(agreed, { ...observation, values: { speed: 'marathon' } })).toEqual({
      status: 'conflicting',
      fields: ['speed'],
    })
    expect(agreed.values.speed).toBe('online')
  })

  test('recipe resolves the accepted vote and rechecks the roster instead of exporting stale capacity-based settings', () => {
    const input = {
      agreement: agreement(6),
      mode: '2v2' as GameMode,
      targetSize: 8,
      roster: [...roster(6), { playerId: 'watcher', role: 'observer' as const }, { playerId: null }],
      sessionId: 'synthetic-match',
      sessionRevision: 12,
      mapVoteResult: { mapType: 'standard' as const, mapScript: 'lakes' as const },
    }
    const recipe = buildGameSettingsRecipe(input)
    expect(recipe.roster).toHaveLength(6)
    expect(recipe.agreement.values.mapScript).toBe('lakes')
    expect(recipe.sessionRevision).toBe(12)
    expect(() => buildGameSettingsRecipe({ ...input, roster: roster(8) })).toThrow('city-states')
  })
})

describe('Ranked required values', () => {
  test('set the values for the players who start and move the revision only when something changes', () => {
    const savedForEight = agreement(8, { speed: 'marathon' })
    const fixed = applyRankedRequiredSettings(savedForEight, 6)
    expect(fixed.revision).toBe(2)
    expect(fixed.values).toMatchObject({
      mapSize: 'small',
      cityStateCount: 9,
      speed: 'online',
      mapScript: 'pangaea-ultima',
    })
    expect(validateRankedSettings({ agreement: fixed, mode: 'ffa', roster: roster(6) }).status).toBe('valid')
    expect(applyRankedRequiredSettings(fixed, 6)).toBe(fixed)
    const normal = { ...savedForEight, playType: 'normal' as const }
    expect(applyRankedRequiredSettings(normal, 6)).toBe(normal)
    expect(applyRankedRequiredSettings(undefined, 6)).toBeUndefined()
  })

  test('save the fixed values in the same order a later save sends them', () => {
    const fixed = applyRankedRequiredSettings(agreement(8, { speed: 'marathon' }), 6)
    const reparsed = parseGameSettingsAgreement(fixed)
    expect(reparsed.ok && JSON.stringify(reparsed.value)).toBe(JSON.stringify(fixed))
  })

  test('agreements with the same values in another order count as the same', () => {
    const saved = agreement(4)
    const reordered = { ...saved, values: Object.fromEntries(Object.entries(saved.values).reverse()) }
    expect(sameGameSettingsAgreement(saved, reordered)).toBe(true)
    expect(sameGameSettingsAgreement(saved, { ...saved, values: { ...saved.values, speed: 'marathon' } })).toBe(false)
  })
})

test('ranked agreements accept low sea level and older agreements without it', () => {
  for (const values of [{}, { seaLevel: 'low' }]) {
    const saved = agreement(8, values)
    expect(parseGameSettingsAgreement(saved).ok).toBe(true)
    expect(validateRankedSettings({ mode: '4v4', roster: roster(8), agreement: saved }).status).toBe('valid')
  }
})

test('the settings after a preset leave out what that preset sets in Civ', () => {
  const agreement = createDefaultGameSettingsAgreement({ playType: 'ranked' })
  const options = { mode: '4v4' as const, playerCount: 8 }
  const left = getSettingsAfterPreset(agreement, options)
  expect(left).toEqual({
    seaLevel: 'low',
    mapScript: 'pangaea-ultima',
    mapSize: 'standard',
    hutFrequencyMultiplier: 1.75,
    hutTypes: agreement.values.hutTypes!,
    ridges: 'classic',
  })

  const vote = { mapScript: 'seven-seas', mapType: 'standard' } as const
  expect(getSettingsAfterPreset(agreement, { ...options, mapVoteResult: vote })).toMatchObject({
    mapScript: 'seven-seas',
    teamSpawns: 'standard',
  })
  expect(
    getSettingsAfterPreset({ ...agreement, values: { ...agreement.values, cityStateCount: 12 } }, options),
  ).not.toHaveProperty('cityStateCount')
  expect(
    getSettingsAfterPreset(agreement, { ...options, mapVoteResult: { ...vote, mapType: 'east-vs-west' } }).teamSpawns,
  ).toBeUndefined()

  const duel = { ...agreement, values: { ...agreement.values, mapSize: 'duel' as const, seaLevel: 'low' } }
  expect(getSettingsAfterPreset(duel, { mode: '1v1', playerCount: 2 })).not.toContainAnyKeys(['mapSize', 'seaLevel'])
  expect(getSettingsAfterPreset(duel, { mode: '2v2', playerCount: 4 }).seaLevel).toBe('low')
})

test("settings that already match Civ's defaults are left out", () => {
  const { preset: _preset, ...saved } = createDefaultGameSettingsAgreement()
  const left = (values: GameSettingsValues) =>
    getSettingsAfterPreset({ ...saved, values }, { mode: 'ffa', playerCount: 8 })
  const defaults: GameSettingsValues = {
    speed: 'online',
    startingEra: 'ancient',
    barbarians: true,
    mapSize: 'small',
    cityStateCount: 9,
    disasterLevel: 2,
    cultureVictory: true,
    wraparound: 'map-default',
    hutFrequencyMultiplier: 1,
  }
  expect(left(defaults)).toEqual({})
  const huts = HUT_TYPE_OPTIONS.map(option => option.id).filter(id => id !== 'settlers' && id !== 'civics')
  expect(left({ hutTypes: huts.toReversed() })).toEqual({})
  expect(left({ hutTypes: huts.slice(1) }).hutTypes).toEqual(huts.slice(1))
  expect(left({ ...defaults, mapSize: 'standard' })).toEqual({ mapSize: 'standard', cityStateCount: 9 })
  expect(left({ mapSize: 'standard', cityStateCount: 12 })).toEqual({ mapSize: 'standard' })
  expect(left({ bcy: 'balanced', cultureVictory: false })).toEqual({ bcy: 'balanced', cultureVictory: false })
  expect(left({ mapScript: 'seven-seas', wraparound: 'enabled' })).toEqual({ mapScript: 'seven-seas' })
  expect(left({ mapScript: 'pangaea', wraparound: 'enabled' }).wraparound).toBe('enabled')
  expect(left({ mapScript: 'seven-seas', wraparound: 'disabled' }).wraparound).toBe('disabled')
})

test('without a preset the changes it would make are left, and no huts is one setting', () => {
  const { preset: _preset, ...agreement } = createDefaultGameSettingsAgreement()
  agreement.values = { ...agreement.values, hutFrequencyMultiplier: 0, autoBannedLeaders: ['rome-trajan'] }
  const left = getSettingsAfterPreset(agreement, { mode: 'ffa', playerCount: 8 })
  expect(left).toMatchObject({ barbarians: false, bcy: 'max', hutFrequencyMultiplier: 0 })
  expect(left).not.toContainAnyKeys(['hutTypes', 'autoBannedLeaders', 'mapSize', 'startingEra', 'speed'])
  for (const { id } of GAME_SETTINGS_PRESETS)
    expect(
      getSettingsAfterPreset(createDefaultGameSettingsAgreement({ presetId: id }), { mode: 'ffa', playerCount: 8 })
        .startingEra,
    ).toBeUndefined()
})
