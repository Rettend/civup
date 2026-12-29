import type { LobbySnapshot } from '../src/client/stores'
import { describe, expect, test, vi } from 'vitest'
import { createDefaultGameSettingsAgreement } from '@civup/game'
import {
  hybridSkill,
  hybridWinChance,
  placementPrior,
  placementWinChances,
  PUBLIC_RATING_FORMULA_VERSION,
} from '@civup/rating'
import {
  buildLobbyBalanceSummary,
  formatLeaderPoolValue,
  formatTimerValue,
  leaderPoolSizePlaceholder,
  parseTimerMinutesInput,
  supportsBlindBansControl,
  timerSecondsToMinutesInput,
  timerSecondsToMinutesPlaceholder,
} from '../src/client/pages/draft-setup/helpers'

describe('leader pool helper defaults', () => {
  test('uses full FFA target size for open-lobby placeholder defaults', () => {
    expect(leaderPoolSizePlaceholder('ffa', 6, 12)).toBe('76')
  })

  test('uses full FFA target size for open-lobby formatted defaults', () => {
    expect(formatLeaderPoolValue(null, 'ffa', 6, 12)).toBe('76')
  })

  test('preserves explicit leader pool overrides', () => {
    expect(formatLeaderPoolValue(20, 'ffa', 6, 8)).toBe('20')
  })
})

describe('timer helper formatting', () => {
  test('preserves fractional minute inputs for non-round second values', () => {
    expect(timerSecondsToMinutesInput(45)).toBe('0.75')
    expect(timerSecondsToMinutesPlaceholder(75)).toBe('1.25')
  })

  test('accepts decimal minute values', () => {
    expect(parseTimerMinutesInput('0.1')).toBe(0.1)
    expect(parseTimerMinutesInput('0.75')).toBe(0.75)
    expect(parseTimerMinutesInput('30.1')).toBeUndefined()
  })

  test('formats sub-minute and fractional-minute timers clearly', () => {
    expect(formatTimerValue(45)).toBe('45 seconds')
    expect(formatTimerValue(90)).toBe('1.5 minutes')
    expect(formatTimerValue(null, 45)).toBe('45 seconds')
  })
})

describe('Blind Bans control visibility', () => {
  test('shows the control for supported lobby setups', () => {
    expect(supportsBlindBansControl('ffa')).toBe(true)
    expect(supportsBlindBansControl('1v1', { targetSize: 2 })).toBe(true)
    expect(supportsBlindBansControl('2v2', { targetSize: 4 })).toBe(true)
  })

  test('hides the control for unsupported lobby setups', () => {
    expect(supportsBlindBansControl('ffa', { redDeath: true, targetSize: 10 })).toBe(false)
    expect(supportsBlindBansControl('2v2', { targetSize: 6 })).toBe(false)
  })
})

describe('lobby balance summary', () => {
  test('RP changes neither hidden win probabilities nor uncertainty', () => {
    const lobby = createLobbySnapshot([
      { playerId: 'a1', displayName: 'A1', balanceRating: rated(36, 2, 20) },
      { playerId: 'b1', displayName: 'B1', balanceRating: rated(22, 2, 20) },
      { playerId: 'a2', displayName: 'A2', balanceRating: rated(34, 2, 20) },
      { playerId: 'b2', displayName: 'B2', balanceRating: rated(21, 2, 20) },
    ])
    const before = buildLobbyBalanceSummary(lobby)!
    const publicLobby = {
      ...lobby,
      entries: lobby.entries.map((entry, index) =>
        entry
          ? {
              ...entry,
              balanceRating: {
                ...entry.balanceRating!,
                ratingSystem: 'rp' as const,
                publicRating: index % 2 === 0 ? 750 : 1600,
              },
            }
          : null,
      ),
    }
    const after = buildLobbyBalanceSummary(publicLobby)!
    expect(after.teams.map(team => [team.probability, team.uncertainty])).toEqual(
      before.teams.map(team => [team.probability, team.uncertainty]),
    )
  })
  test('calculates expected team winrates and uncertainty from balance ratings', () => {
    const summary = buildLobbyBalanceSummary(
      createLobbySnapshot([
        { playerId: 'a1', displayName: 'A1', avatarUrl: null, balanceRating: rated(36, 2, 20) },
        { playerId: 'b1', displayName: 'B1', avatarUrl: null, balanceRating: rated(22, 2, 18) },
        { playerId: 'a2', displayName: 'A2', avatarUrl: null, balanceRating: rated(34, 2, 16) },
        { playerId: 'b2', displayName: 'B2', avatarUrl: null, balanceRating: rated(21, 2, 14) },
      ]),
    )

    expect(summary).not.toBeNull()
    expect(summary?.teams).toHaveLength(2)
    expect(summary?.teams[0]?.probability ?? 0).toBeGreaterThan(summary?.teams[1]?.probability ?? 1)
    expect(summary?.teams[0]?.uncertainty ?? 0).toBeGreaterThan(0)
    expect(summary?.teams[0]?.uncertainty ?? 1).toBeLessThan(0.1)
  })

  test.each([
    { rating: 1000.1, expected: [24, -22] },
    { rating: 1000.5, expected: [23, -23] },
  ])('rounds before and after the RP change for a win and a loss at $rating RP', ({ rating, expected }) => {
    const lobby = createRpLobby(20, rating)
    expect(buildLobbyBalanceSummary(lobby, 'a1')?.teams.map(team => team.projectedWinDelta)).toEqual(expected)
  })

  test('keeps win chances but hides RP in Normal, tournament, and unrated games', () => {
    const lobby = createRpLobby()
    const ranked = buildLobbyBalanceSummary(lobby, 'a1')!
    const { gameSettings } = lobby.draftConfig

    const unrated: LobbySnapshot[] = [
      { ...lobby, draftConfig: { ...lobby.draftConfig, gameSettings: { ...gameSettings!, playType: 'normal' } } },
      {
        ...lobby,
        tournament: {
          id: 'event-1',
          name: 'Test Cup',
          rematchPolicy: 'allow',
          rematchWarning: null,
          configLocked: true,
        },
      },
      { ...lobby, draftConfig: { ...lobby.draftConfig, civBlitz: true } },
    ]
    for (const snapshot of unrated) {
      expect(buildLobbyBalanceSummary(snapshot, 'a1')?.teams).toEqual(
        ranked.teams.map(team => ({ ...team, projectedWinDelta: null })),
      )
    }
  })

  test('defaults to Ranked when a legacy lobby has no settings agreement', () => {
    const lobby = createRpLobby()
    const legacy = { ...lobby, draftConfig: { ...lobby.draftConfig, gameSettings: undefined } }
    expect(buildLobbyBalanceSummary(legacy, 'a1')).toEqual(buildLobbyBalanceSummary(lobby, 'a1'))
  })

  test('shows no RP change to spectators, while RP is hidden, or when ranked play is unavailable', () => {
    const lobby = createRpLobby()
    const noChange = (snapshot: LobbySnapshot, viewer: string | null) =>
      buildLobbyBalanceSummary(snapshot, viewer)!.teams.map(team => team.projectedWinDelta)

    expect(noChange(lobby, 'spectator')).toEqual([null, null])
    expect(noChange(lobby, null)).toEqual([null, null])
    expect(noChange({ ...lobby, ratingRules: { ratingPolicy: 'rp-v4' } }, 'a1')).toEqual([null, null])
    expect(noChange({ ...lobby, rankedAvailable: false }, 'a1')).toEqual([null, null])
    expect(
      noChange(
        {
          ...lobby,
          entries: lobby.entries.map(entry =>
            entry ? { ...entry, balanceRating: { ...entry.balanceRating!, publicRating: null } } : null,
          ),
        },
        'a1',
      ),
    ).toEqual([null, null])
  })

  test('starts unrated players at the newcomer rating of the scope policy', () => {
    const lobby = createRpLobby(0)
    const v3 = buildLobbyBalanceSummary(
      { ...lobby, ratingRules: { ...lobby.ratingRules!, ratingPolicy: 'rp-v3' } },
      'a1',
    )!
    const v4 = buildLobbyBalanceSummary(lobby, 'a1')!

    expect(v3.teams[0]?.projectedWinDelta).not.toBeNull()
    expect(v4.teams[0]?.projectedWinDelta).not.toBeNull()
    expect(v3.teams[0]?.projectedWinDelta).not.toBe(v4.teams[0]?.projectedWinDelta)
    // The win chance keeps using the rp-v4 rules either way.
    expect(v3.teams.map(team => team.probability)).toEqual(v4.teams.map(team => team.probability))
  })

  test('keeps existing season seeds before the players have played a match', () => {
    const lobby = createRpLobby()
    const seeded = {
      ...lobby,
      entries: lobby.entries.map(entry =>
        entry ? { ...entry, balanceRating: { ...entry.balanceRating!, gamesPlayed: 0, seasonGames: 0 } } : null,
      ),
    }
    const deltas = (snapshot: LobbySnapshot) =>
      buildLobbyBalanceSummary(snapshot, 'a1')?.teams.map(team => team.projectedWinDelta)

    expect(deltas(seeded)).toEqual(deltas(lobby))
  })

  test('widens uncertainty when players have little rating history', () => {
    const veteranSummary = buildLobbyBalanceSummary(
      createLobbySnapshot([
        { playerId: 'a1', displayName: 'A1', avatarUrl: null, balanceRating: rated(30, 3, 20) },
        { playerId: 'b1', displayName: 'B1', avatarUrl: null, balanceRating: rated(29, 3, 20) },
        { playerId: 'a2', displayName: 'A2', avatarUrl: null, balanceRating: rated(28, 3, 20) },
        { playerId: 'b2', displayName: 'B2', avatarUrl: null, balanceRating: rated(27, 3, 20) },
      ]),
    )
    const newPlayerSummary = buildLobbyBalanceSummary(
      createLobbySnapshot([
        { playerId: 'a1', displayName: 'A1', avatarUrl: null, balanceRating: rated(30, 3, 0) },
        { playerId: 'b1', displayName: 'B1', avatarUrl: null, balanceRating: rated(29, 3, 0) },
        { playerId: 'a2', displayName: 'A2', avatarUrl: null, balanceRating: rated(28, 3, 0) },
        { playerId: 'b2', displayName: 'B2', avatarUrl: null, balanceRating: rated(27, 3, 0) },
      ]),
    )

    expect(veteranSummary).not.toBeNull()
    expect(newPlayerSummary).not.toBeNull()
    expect(veteranSummary?.teams[0]?.uncertainty ?? 1).toBeLessThan(0.1)
    expect(newPlayerSummary?.teams[0]?.uncertainty ?? 0).toBeGreaterThan(
      (veteranSummary?.teams[0]?.uncertainty ?? 0) * 2,
    )
  })

  test('falls back to default ratings when balance data is missing', () => {
    const summary = buildLobbyBalanceSummary(
      createLobbySnapshot(
        [
          { playerId: 'a1', displayName: 'A1', avatarUrl: null },
          { playerId: 'b1', displayName: 'B1', avatarUrl: null, balanceRating: rated(30, 4, 12) },
        ],
        {
          mode: '1v1',
          targetSize: 2,
        },
      ),
    )

    expect(summary).not.toBeNull()
    expect(summary?.teams).toHaveLength(2)
    expect(summary?.teams.some(team => team.uncertainty >= 0.1)).toBe(true)
  })

  test('treats a player without saved skill as a new player', () => {
    const summary = buildLobbyBalanceSummary(
      createLobbySnapshot(
        [
          { playerId: 'a1', displayName: 'A1', avatarUrl: null },
          { playerId: 'b1', displayName: 'B1', avatarUrl: null, balanceRating: rated(33, 2, 20) },
        ],
        { mode: '1v1', targetSize: 2 },
      ),
    )

    expect(summary?.teams[0]?.probability).toBeCloseTo(
      hybridWinChance([hybridSkill()], [{ mean: 0.8, variance: 0.2 }]),
      12,
    )
  })

  test('uses Placement for newcomers and returning players without estimating RP from mode ratings', () => {
    const lobby = createRpLobby()
    const startsAt = 1000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startsAt + 12.5 * 86_400_000)
    try {
      const veteran = { m: 1.5, v: 0.3, k: 20, e: 18, last: 2.5 }
      const placement = { policy: 'placement-v1' as const, startsAt, statesByPlayerId: {} }
      const empty = buildLobbyBalanceSummary({ ...lobby, placement }, 'a1')
      expect(empty?.teams.map(team => team.probability)).toEqual([0.5, 0.5])
      expect(empty?.teams.map(team => team.projectedWinDelta)).toEqual([null, null])
      const mixed = buildLobbyBalanceSummary(
        {
          ...lobby,
          placement: { ...placement, statesByPlayerId: { a1: veteran } },
        },
        'a1',
      )
      const prior = placementPrior()
      expect(mixed?.teams.map(team => team.probability)).toEqual(
        placementWinChances(
          [
            [veteran, prior],
            [prior, prior],
          ],
          12.5,
        ),
      )
      expect(mixed?.teams.map(team => team.uncertainty)).toEqual([0, 0])
      expect(mixed?.teams[0]?.projectedWinDelta).toBeNull()
      const other = { ...veteran, m: -1 }
      const established = buildLobbyBalanceSummary({
        ...lobby,
        placement: { ...placement, statesByPlayerId: { a1: veteran, a2: veteran, b1: other, b2: other } },
      })
      expect(established?.teams.map(team => team.probability)).toEqual(
        placementWinChances(
          [
            [veteran, veteran],
            [other, other],
          ],
          12.5,
        ),
      )
    } finally {
      clock.mockRestore()
    }
  })

  test('fills only to the largest seated side and previews a join or move without changing the lobby', () => {
    const lobby = createRpLobby()
    const [a, b, c] = lobby.entries
    lobby.mode = '3v3'
    lobby.targetSize = 6
    lobby.entries = [a!, b!, null, c!, null, null]
    const state = { m: 0, v: 0.5, k: 20, e: 20, last: 0 }
    const strong = { ...state, m: 3 }
    lobby.placement = {
      policy: 'placement-v1',
      startsAt: Date.now(),
      statesByPlayerId: { a1: strong, a2: state, b1: state, viewer: strong },
      modeStatesByPlayerId: {},
    }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(lobby.placement.startsAt)
    try {
      const normal = buildLobbyBalanceSummary(lobby, 'viewer')!
      expect(normal.teams.map(t => t.probability)).toEqual(
        placementWinChances(
          [
            [strong, state],
            [state, { ...state, m: 1 }],
          ],
          0,
        ),
      )
      expect(normal.teams.map(t => t.projectedWinDelta)).toEqual([null, null])
      const unknown = buildLobbyBalanceSummary(lobby, 'unknown', 4)!
      expect(unknown.teams.map(team => team.projectedWinDelta)).toEqual([null, null])
      const joined = buildLobbyBalanceSummary(lobby, 'viewer', 4)!
      expect(joined.teams[0]!.probability).toBeCloseTo(0.5)
      expect(joined.teams[0]!.projectedWinDelta).toBeLessThan(0)
      expect(joined.teams[1]!.projectedWinDelta).toBeGreaterThan(0)
      const moved = buildLobbyBalanceSummary(lobby, 'a1', 4)!
      expect(moved.teams.map(t => t.playerCount)).toEqual([1, 2])
      expect(moved.teams[0]!.projectedWinDelta).toBeLessThan(0)
      expect(buildLobbyBalanceSummary(lobby, 'viewer')).toEqual(normal)
      lobby.entries[3] = null
      expect(buildLobbyBalanceSummary(lobby, 'viewer')).toBeNull()
      expect(buildLobbyBalanceSummary(lobby, 'viewer', 3)).not.toBeNull()
    } finally {
      clock.mockRestore()
    }
  })

  test('keeps Placement chances without RP outside ranked two-team games', () => {
    const lobby = createRpLobby()
    lobby.placement = { policy: 'placement-v1', startsAt: 0, statesByPlayerId: {}, modeStatesByPlayerId: {} }
    const rp = (input: LobbySnapshot) => buildLobbyBalanceSummary(input, 'a1')?.teams.map(t => t.projectedWinDelta)
    expect(rp(lobby)?.[0]).toBeGreaterThan(0)
    expect(rp({ ...lobby, rankedAvailable: false })).toEqual([null, null])
    expect(
      rp({
        ...lobby,
        tournament: { id: 'event', name: 'Cup', rematchPolicy: 'allow', rematchWarning: null, configLocked: true },
      }),
    ).toEqual([null, null])
    expect(
      rp({
        ...lobby,
        draftConfig: { ...lobby.draftConfig, gameSettings: createDefaultGameSettingsAgreement({ playType: 'normal' }) },
      }),
    ).toEqual([null, null])
    expect(rp({ ...lobby, targetSize: 6, entries: [...lobby.entries, null, null] })).toEqual([null, null, null])
  })

  test('uses the saved overall skill, not the old rating', () => {
    const player = (playerId: string, mean: number) => ({
      playerId,
      displayName: playerId,
      avatarUrl: null,
      balanceRating: { mu: 25, sigma: 5, gamesPlayed: 10, skill: { mean, variance: 0.2 } },
    })
    const summary = buildLobbyBalanceSummary(
      createLobbySnapshot([player('a1', 1), player('b1', -1)], { mode: '1v1', targetSize: 2 }),
    )

    expect(summary?.teams[0]?.probability).toBeGreaterThan(0.7)
  })

  test('uses the Red Death rating in Red Death lobbies', () => {
    const lobby = createLobbySnapshot(
      [
        { playerId: 'a1', displayName: 'A1', avatarUrl: null, balanceRating: { mu: 36, sigma: 2, gamesPlayed: 20 } },
        { playerId: 'b1', displayName: 'B1', avatarUrl: null, balanceRating: { mu: 22, sigma: 2, gamesPlayed: 20 } },
      ],
      { mode: '1v1', targetSize: 2 },
    )
    const summary = buildLobbyBalanceSummary({ ...lobby, draftConfig: { ...lobby.draftConfig, redDeath: true } })

    expect(summary?.teams[0]?.probability).toBeGreaterThan(0.7)
  })
})

function createRpLobby(gamesPlayed = 20, viewerRating = 1000): LobbySnapshot {
  const calibration = {
    version: 'test-duo',
    scope: 'duo',
    sourceDigest: 'synthetic',
    population: 101,
    anchors: [
      { hiddenScore: 0, target: 0 },
      { hiddenScore: 15, target: 750 },
      { hiddenScore: 40, target: 2000 },
    ],
  }
  const rating = (playerId: string, mu: number, publicRating: number) => ({
    playerId,
    displayName: playerId.toUpperCase(),
    avatarUrl: null,
    balanceRating: {
      mu,
      sigma: gamesPlayed > 0 ? 4 : 25 / 3,
      gamesPlayed,
      ratingSystem: 'rp' as const,
      publicRating,
    },
  })
  const lobby = createLobbySnapshot([
    rating('a1', 30, viewerRating),
    rating('a2', 29, 950),
    rating('b1', 27, 900),
    rating('b2', 26, 850),
  ])
  return {
    ...lobby,
    rankedAvailable: true,
    draftConfig: { ...lobby.draftConfig, gameSettings: createDefaultGameSettingsAgreement({ playType: 'ranked' }) },
    ratingRules: {
      ratingPolicy: 'rp-v4',
      publicRating: { formulaVersion: PUBLIC_RATING_FORMULA_VERSION, offset: 0, calibration },
    },
  }
}

function createLobbySnapshot(
  entries: LobbySnapshot['entries'],
  overrides: Partial<Pick<LobbySnapshot, 'mode' | 'targetSize'>> = {},
): LobbySnapshot {
  return {
    id: 'lobby-1',
    revision: 1,
    mode: overrides.mode ?? '2v2',
    hostId: 'a1',
    status: 'open',
    steamLobbyLink: null,
    minRole: null,
    maxRole: null,
    lastArrange: null,
    entries,
    minPlayers: 2,
    targetSize: overrides.targetSize ?? entries.length,
    draftConfig: {
      banTimerSeconds: null,
      pickTimerSeconds: null,
      leaderPoolSize: null,
      leaderDataVersion: 'live',
      mapVoteEnabled: true,
      blindBans: true,
      blindPicks: false,
      simultaneousPick: false,
      redDeath: false,
      permanentAlly: false,
      dealOptionsSize: null,
      civBlitz: false,
      civBlitzOptionCount: 4,
      civBlitzExcludeBbgExpanded: true,
      randomDraft: false,
      hiddenDraft: false,
      duplicateFactions: false,
    },
    serverDefaults: {
      banTimerSeconds: null,
      pickTimerSeconds: null,
    },
  }
}

/** A rated player whose saved skill follows the old rating, so both chances agree on who leads. */
function rated(mu: number, sigma: number, gamesPlayed: number) {
  return { mu, sigma, gamesPlayed, skill: { mean: (mu - 25) / 10, variance: 0.2 } }
}
