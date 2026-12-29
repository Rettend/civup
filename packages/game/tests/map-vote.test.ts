import { describe, expect, test } from 'bun:test'
import {
  createMapVoteRng,
  DEFAULT_MAP_VOTE_SELECTION,
  formatMapVoteResultLabel,
  formatMapVoteResultTitle,
  getMapVoteMapIdForResult,
  getMapVotePositions,
  getMapVoteTiles,
  isMapVoteSelectionConfirmable,
  isMapVoteSupportedForMode,
  MAP_VOTE_MAP_BY_ID,
  MAP_VOTE_MAP_IDS,
  MAP_VOTE_MAPS,
  normalizeMapVoteEnabled,
  normalizeMapVoteSelection,
  resolveMapVoteWinner,
} from '../src/map-vote.ts'

describe('map vote helpers', () => {
  test('appends regular Pangaea variants', () => {
    expect(MAP_VOTE_MAP_IDS.slice(-3)).toEqual(['pangaea', 'pangaea-east-vs-west', 'pangaea-close-teammates'])
    expect(MAP_VOTE_MAPS.slice(-3).map(option => option.id)).toEqual([
      'pangaea',
      'pangaea-east-vs-west',
      'pangaea-close-teammates',
    ])
    for (const id of ['pangaea', 'pangaea-east-vs-west', 'pangaea-close-teammates'] as const)
      expect(MAP_VOTE_MAP_BY_ID[id].name).toBe('Pangaea')
    expect(MAP_VOTE_MAP_BY_ID['pangaea-east-vs-west'].badgeRight).toBe('EvW')
  })

  test('resolves regular Pangaea votes separately from Pangaea Ultima in both variants', () => {
    for (const mapType of ['standard', 'east-vs-west'] as const) {
      const id = mapType === 'standard' ? 'pangaea' : 'pangaea-east-vs-west'
      const selection = normalizeMapVoteSelection({ maps: [id] })
      expect(selection).toEqual({ maps: [{ map: 'pangaea', position: mapType }] })
      const result = resolveMapVoteWinner([selection], () => 0, 'pangaea')
      expect(result.mapType).toBe(mapType)
      expect(result.mapScript).toBe('pangaea')
      expect(getMapVoteMapIdForResult(result.mapType, result.mapScript)).toBe(id)
      expect(normalizeMapVoteSelection({ mapTypes: [mapType], mapScripts: ['pangaea'] })).toEqual(selection)
      expect(formatMapVoteResultTitle(result.mapType, result.mapScript)).toBe(
        mapType === 'standard' ? 'Pangaea Standard' : 'Pangaea East vs West',
      )
      expect(formatMapVoteResultLabel(result.mapType, result.mapScript)).toBe(
        mapType === 'standard' ? 'Pangaea Stnd' : 'Pangaea EvW',
      )
    }
  })

  test('Rich Riverlands resolves as its own map', () => {
    const selection = normalizeMapVoteSelection({ maps: ['rich-riverlands'] })
    expect(selection).toEqual({ maps: [{ map: 'rich-riverlands', position: 'standard' }] })
    const result = resolveMapVoteWinner([selection], () => 0, 'riverlands')
    expect(result.mapScript).toBe('rich-riverlands')
    expect(formatMapVoteResultTitle(result.mapType, result.mapScript)).toContain('Rich Riverlands')
  })

  test('Mesopotamia resolves as its own map', () => {
    const result = resolveMapVoteWinner([{ maps: ['mesopotamia'] }], () => 0, 'mesopotamia')
    expect(result).toMatchObject({ mapType: 'standard', mapScript: 'mesopotamia' })
    expect(getMapVoteMapIdForResult(result.mapType, result.mapScript)).toBe('mesopotamia')
  })

  test('supports non-red-death duel, team, and FFA modes', () => {
    expect(isMapVoteSupportedForMode('2v2')).toBe(true)
    expect(isMapVoteSupportedForMode('6v6')).toBe(true)
    expect(isMapVoteSupportedForMode('1v1')).toBe(true)
    expect(isMapVoteSupportedForMode('ffa')).toBe(true)
    expect(isMapVoteSupportedForMode('1v1', { redDeath: true })).toBe(false)
    expect(isMapVoteSupportedForMode('ffa', { redDeath: true })).toBe(false)
    expect(isMapVoteSupportedForMode('4v4', { redDeath: true })).toBe(false)
  })

  test('normalizes unsupported toggles off', () => {
    expect(normalizeMapVoteEnabled('2v2', true)).toBe(true)
    expect(normalizeMapVoteEnabled('1v1', true)).toBe(true)
    expect(normalizeMapVoteEnabled('ffa', true)).toBe(true)
    expect(normalizeMapVoteEnabled('3v3', true, { redDeath: true })).toBe(false)
  })

  test('normalizes ranked ballots and still accepts legacy stored ballots', () => {
    expect(
      normalizeMapVoteSelection({
        maps: ['lakes', 'random', 'lakes', 'inland-sea', 'tilted-axis'],
      }),
    ).toEqual({
      maps: ['lakes', 'random', 'inland-sea'].map(map => ({ map, position: 'standard' })),
    })

    expect(
      normalizeMapVoteSelection({
        mapTypes: ['east-vs-west'],
        mapScripts: ['pangaea-ultima', 'seven-seas'],
      }),
    ).toEqual({
      maps: [
        { map: 'pangaea-ultima', position: 'east-vs-west' },
        { map: 'seven-seas', position: 'standard' },
      ],
    })
  })

  test('treats empty ballots as no vote and allows confirming partial ranked ballots', () => {
    expect(DEFAULT_MAP_VOTE_SELECTION).toEqual({ maps: [] })
    expect(isMapVoteSelectionConfirmable(DEFAULT_MAP_VOTE_SELECTION)).toBe(false)
    expect(isMapVoteSelectionConfirmable({ maps: ['lakes'] })).toBe(true)
    expect(isMapVoteSelectionConfirmable({ mapTypes: ['standard'], mapScripts: [] })).toBe(true)
  })

  test('resolves ranked-choice map scripts through elimination rounds', () => {
    const result = resolveMapVoteWinner(
      [
        { maps: ['pangaea-ultima'] },
        { maps: ['pangaea-ultima'] },
        { maps: ['pangaea-ultima'] },
        { maps: ['pangaea-ultima'] },
        { maps: ['seven-seas'] },
        { maps: ['seven-seas'] },
        { maps: ['seven-seas'] },
        { maps: ['lakes', 'seven-seas'] },
        { maps: ['lakes', 'seven-seas'] },
        { maps: ['rich-highlands', 'seven-seas'] },
      ],
      () => 0,
      'seed-1',
    )

    expect(result).toEqual({
      mapType: 'standard',
      mapScript: 'seven-seas',
      winningSeatCount: 6,
      positionTally: [{ position: 'standard', votes: 6 }],
      seed: 'seed-1',
      mapTypeWinner: 'standard',
      mapScriptWinner: 'seven-seas',
      mapTypeRounds: [],
      mapScriptRounds: [],
      resolvedRandomMapType: null,
      resolvedRandomMapScript: null,
    })
  })

  test('keeps random as a candidate until it wins and only then resolves it', () => {
    const result = resolveMapVoteWinner(
      [{ maps: ['random'] }, { maps: ['random'] }, { maps: ['lakes'] }],
      () => 0,
      'seed-2',
    )

    expect(result).toEqual({
      mapType: 'standard',
      mapScript: 'pangaea-ultima',
      winningSeatCount: 2,
      positionTally: [{ position: 'standard', votes: 2 }],
      seed: 'seed-2',
      mapTypeWinner: 'random',
      mapScriptWinner: 'random',
      mapTypeRounds: [],
      mapScriptRounds: [],
      resolvedRandomMapType: 'standard',
      resolvedRandomMapScript: 'pangaea-ultima',
    })
  })

  test('breaks final ties deterministically from the provided rng and seed rules', () => {
    const rngA = createMapVoteRng('match-1')
    const rngB = createMapVoteRng('match-1')

    const votes = [
      { maps: ['seven-seas'] },
      { maps: ['seven-seas'] },
      { maps: ['inland-sea-east-vs-west'] },
      { maps: ['inland-sea-east-vs-west'] },
    ] as const

    expect(resolveMapVoteWinner(votes, rngA, 'match-1')).toEqual(resolveMapVoteWinner(votes, rngB, 'match-1'))
  })

  test('offers positions by tile and mode, retaining playable result ids', () => {
    const tiles = getMapVoteTiles('2v2')
    expect(tiles.map(tile => tile.id)).toEqual([
      'random',
      'pangaea-ultima',
      'pangaea-ultima-no-wrap',
      'mesopotamia',
      'seven-seas',
      'rich-highlands',
      'rich-riverlands',
      'lakes',
      'tilted-axis',
      'primordial',
      'inland-sea',
      'continents',
      'pangaea',
    ])
    expect(getMapVoteTiles('ffa', { redDeath: true })).toEqual([])
    for (const tile of tiles) {
      const east = !['random', 'lakes', 'seven-seas', 'tilted-axis', 'primordial'].includes(tile.id)
      const close = !['random', 'seven-seas', 'tilted-axis', 'primordial'].includes(tile.id)
      const duel = east ? ['standard', 'east-vs-west'] : ['standard']
      expect(getMapVotePositions(tile.id, 'ffa').map(p => p.id)).toEqual(['standard'])
      expect(getMapVotePositions(tile.id, '1v1').map(p => p.id)).toEqual(duel)
      expect(getMapVotePositions(tile.id, '3v3').map(p => p.id)).toEqual(close ? [...duel, 'close-teammates'] : duel)
    }
    for (const option of MAP_VOTE_MAPS) {
      expect(getMapVoteMapIdForResult(option.mapType, option.mapScript)).toBe(option.id)
      expect(option.imageUrl).toBe(MAP_VOTE_MAP_BY_ID[option.mapScript].imageUrl)
    }
  })

  test('keeps the first rank per tile and defaults unavailable or missing positions', () => {
    const ballot = {
      maps: [
        'pangaea-east-vs-west',
        'pangaea',
        { map: 'lakes', position: 'close-teammates' },
        { map: 'random', position: 'east-vs-west' },
      ],
    }
    expect(normalizeMapVoteSelection(ballot, '1v1').maps).toEqual([
      { map: 'pangaea', position: 'east-vs-west' },
      { map: 'lakes', position: 'standard' },
      { map: 'random', position: 'standard' },
    ])
    expect(normalizeMapVoteSelection(ballot, 'ffa').maps.every(p => p.position === 'standard')).toBe(true)
    expect(
      normalizeMapVoteSelection({ maps: [{ map: 'lakes' }, { map: 'seven-seas', position: 'close-teammates' }] }, '2v2')
        .maps,
    ).toEqual([
      { map: 'lakes', position: 'standard' },
      { map: 'seven-seas', position: 'standard' },
    ])
  })

  test('counts every mention of the winning tile for position, even on a losing first choice', () => {
    const result = resolveMapVoteWinner(
      [
        { maps: ['pangaea'] },
        { maps: ['pangaea-east-vs-west'] },
        { maps: ['pangaea-close-teammates'] },
        { maps: ['lakes', 'pangaea-close-teammates'] },
        { maps: ['lakes'] },
      ],
      () => 0,
    )
    expect(result).toMatchObject({
      mapScript: 'pangaea',
      winningSeatCount: 3,
      mapType: 'close-teammates',
      mapTypeWinner: 'close-teammates',
      positionTally: [
        { position: 'standard', votes: 1 },
        { position: 'east-vs-west', votes: 1 },
        { position: 'close-teammates', votes: 2 },
      ],
    })
  })

  test('breaks position ties with the supplied RNG and resolves Random to Standard only', () => {
    const ballots = [{ maps: ['lakes'] }, { maps: ['lakes-close-teammates'] }]
    expect(resolveMapVoteWinner(ballots, () => 0).mapType).toBe('standard')
    expect(resolveMapVoteWinner(ballots, () => 0.99).mapType).toBe('close-teammates')
    expect(resolveMapVoteWinner(ballots, createMapVoteRng('seed'))).toEqual(
      resolveMapVoteWinner(ballots, createMapVoteRng('seed')),
    )
    expect(resolveMapVoteWinner([{ maps: ['random', 'pangaea-close-teammates'] }], () => 0.99)).toMatchObject({
      mapType: 'standard',
      mapScript: 'pangaea',
    })
    expect(resolveMapVoteWinner([], () => 0.99)).toMatchObject({ mapType: 'standard', mapScript: 'pangaea-ultima' })
  })

  test('formats map type labels compactly', () => {
    expect(formatMapVoteResultLabel('east-vs-west', 'pangaea-ultima-no-wrap')).toBe('Pangaea Ultima (No Wrap) EvW')
    expect(formatMapVoteResultLabel('close-teammates', 'lakes')).toBe('Lakes Close')
    expect(formatMapVoteResultTitle('close-teammates', 'lakes')).toBe('Lakes Close teammates')
    expect(formatMapVoteResultLabel('standard', 'seven-seas')).toBe('Seven Seas Stnd')
    expect(formatMapVoteResultLabel('east-vs-west', 'seven-seas')).toBe('Seven Seas EvW')
  })

  test('formats map type titles fully', () => {
    expect(formatMapVoteResultTitle('east-vs-west', 'pangaea-ultima-no-wrap')).toBe(
      'Pangaea Ultima (No Wrap) East vs West',
    )
    expect(formatMapVoteResultTitle('standard', 'seven-seas')).toBe('Seven Seas Standard')
  })
})
