import { describe, expect, test } from 'bun:test'
import { rate } from 'openskill'
import {
  calculateRatings,
  calculateTeamRatings,
  createRating,
  DEFAULT_SIGMA,
  getTwoTeamBeta,
  newcomerRating,
  predictWinProbabilities,
  RATING_OPTIONS,
  RP_V4_NEWCOMER_MU,
  RP_V4_TWO_TEAM_BETA,
} from '../src/index.ts'

function team(prefix: string, size: number, mu: number, sigma: number, gamesPlayed = 100) {
  return {
    players: Array.from({ length: size }, (_, index) => ({
      playerId: `${prefix}${index}`,
      mu: mu + index,
      sigma,
      gamesPlayed,
    })),
  }
}

describe('rp-v4 luck by team size', () => {
  test('lists the beta for each team size', () => {
    expect(RP_V4_TWO_TEAM_BETA).toEqual({ 1: 3, 2: 5, 3: 6, 4: 20, 5: 30 })
    expect([1, 2, 3, 4, 5, 6, 8].map(size => getTwoTeamBeta(size, 'rp-v4'))).toEqual([3, 5, 6, 20, 30, 30, 30])
    expect(getTwoTeamBeta(4, 'rp-v3')).toBe(RATING_OPTIONS.beta)
    expect(getTwoTeamBeta(4)).toBe(RATING_OPTIONS.beta)
  })

  test.each([
    [1, 1, 3],
    [2, 2, 5],
    [3, 3, 6],
    [4, 4, 20],
    [5, 5, 30],
    [6, 6, 30],
    [2, 3, 6],
    [1, 4, 20],
  ])('a %i vs %i game uses beta %i, like calling OpenSkill directly', (winners, losers, beta) => {
    const winner = team('w', winners, 24, 6)
    const loser = team('l', losers, 27, 5)
    const result = calculateTeamRatings([winner, loser], { policy: 'rp-v4' })
    const direct = rate(
      [winner, loser].map(side => side.players.map(player => ({ mu: player.mu, sigma: player.sigma }))),
      { rank: [1, 2], beta, tau: RATING_OPTIONS.tau },
    )
    const expected = direct.flat()
    expect(result).toHaveLength(expected.length)
    // Protection only reduces losses of established players against provisional winners; both sides here are established.
    result.forEach((update, index) => {
      expect(update.after.mu).toBeCloseTo(expected[index]!.mu, 10)
      expect(update.after.sigma).toBeCloseTo(expected[index]!.sigma, 10)
    })
  })

  test('keeps the same placement settings for three or more sides', () => {
    const sides = [team('a', 2, 25, 8), team('b', 2, 25, 8), team('c', 2, 25, 8)]
    expect(calculateTeamRatings(sides, { policy: 'rp-v4' })).toEqual(calculateTeamRatings(sides, { policy: 'rp-v3' }))
    const entries = [1, 2, 3, 4].map(placement => ({ player: createRating(`p${placement}`), placement }))
    expect(calculateRatings({ type: 'ffa', entries }, { policy: 'rp-v3' })).toEqual(
      calculateRatings({ type: 'ffa', entries }, { policy: 'rp-v4' }),
    )
  })

  test('applies the same loss rules as rp-v3', () => {
    const favorite = { players: [{ playerId: 'a', mu: 40, sigma: 3, gamesPlayed: 100 }] }
    const underdog = { players: [{ playerId: 'b', mu: 25, sigma: 3, gamesPlayed: 100 }] }
    const v4 = calculateTeamRatings([favorite, underdog], { policy: 'rp-v4' })
    // Duels use beta 3 under both policies.
    expect(v4).toEqual(calculateTeamRatings([favorite, underdog], { policy: 'rp-v3' }))

    const newcomer = { playerId: 'new', mu: 25, sigma: 8, gamesPlayed: 6 }
    const veteran = { playerId: 'veteran', mu: 30, sigma: 3, gamesPlayed: 100 }
    const protectedLoss = calculateTeamRatings([{ players: [newcomer] }, { players: [veteran] }], { policy: 'rp-v4' })
    const unprotected = calculateTeamRatings(
      [{ players: [{ ...newcomer, gamesPlayed: 100 }] }, { players: [veteran] }],
      {
        policy: 'rp-v4',
      },
    )
    expect(protectedLoss[1]!.displayDelta).toBeGreaterThan(unprotected[1]!.displayDelta)
  })

  test('rp-v3 results do not change', () => {
    const sides = [team('w', 4, 25, 6), team('l', 4, 26, 6)]
    const v3 = calculateTeamRatings(sides, { policy: 'rp-v3' })
    const direct = rate(
      sides.map(side => side.players.map(player => ({ mu: player.mu, sigma: player.sigma }))),
      { rank: [1, 2], ...RATING_OPTIONS },
    ).flat()
    v3.forEach((update, index) => expect(update.after.mu).toBeCloseTo(direct[index]!.mu, 10))
  })
})

describe('newcomerRating', () => {
  test.each(['duel', 'duo', 'squad', 'global'])('starts lower in %s under rp-v4', scope => {
    const fresh = newcomerRating('x', scope, 'rp-v4')
    expect(fresh).toEqual({ playerId: 'x', mu: RP_V4_NEWCOMER_MU, sigma: DEFAULT_SIGMA })
    expect(RP_V4_NEWCOMER_MU).toBe(17)
  })

  test.each(['ffa', 'red-death'])('keeps the default in %s', scope => {
    expect(newcomerRating('x', scope, 'rp-v4')).toEqual(createRating('x'))
  })

  test('keeps the default without rp-v4', () => {
    for (const scope of ['duel', 'duo', 'squad', 'global', 'ffa'])
      for (const policy of [undefined, 'rp-v3'] as const)
        expect(newcomerRating('x', scope, policy)).toEqual(createRating('x'))
  })
})

describe('rp-v4 win chance', () => {
  const sides = (winners: number, losers: number) => [
    team('w', winners, 24, 6).players,
    team('l', losers, 27, 5).players,
  ]

  test('without a policy the prediction does not change', () => {
    const teams = sides(2, 2)
    expect(predictWinProbabilities(teams)).toEqual(predictWinProbabilities(teams, {}))
    expect(predictWinProbabilities(teams)).toEqual(predictWinProbabilities(teams, { policy: 'rp-v3' }))
  })

  test.each([
    [1, 1],
    [2, 2],
    [3, 3],
    [4, 4],
    [5, 5],
    [6, 6],
    [2, 4],
  ])('a %i vs %i prediction equals the chance the OpenSkill update uses', (a, b) => {
    const [first, second] = sides(a, b)
    const [chance, opposite] = predictWinProbabilities([first!, second!], { policy: 'rp-v4' }) as [number, number]
    expect(chance + opposite).toBeCloseTo(1, 12)

    // The update moves team A's mu by sigma_i^2 / c * (1 - p). Without tau that recovers p exactly.
    const beta = getTwoTeamBeta(Math.max(a, b), 'rp-v4')
    const [updatedA] = rate(
      [first!, second!].map(side => side.map(player => ({ mu: player.mu, sigma: player.sigma }))),
      { rank: [1, 2], beta },
    )
    const sigmaSquaredA = first!.reduce((total, player) => total + player.sigma ** 2, 0)
    const cExact = Math.sqrt(
      sigmaSquaredA + second!.reduce((total, player) => total + player.sigma ** 2, 0) + 2 * beta ** 2,
    )
    const shift = updatedA![0]!.mu - first![0]!.mu
    const impliedLoss = (shift * cExact) / first![0]!.sigma ** 2
    expect(1 - impliedLoss).toBeCloseTo(chance, 10)
  })

  test('still predicts three or more sides as before', () => {
    const teams = [team('a', 1, 25, 8).players, team('b', 1, 26, 8).players, team('c', 1, 24, 8).players]
    expect(predictWinProbabilities(teams, { policy: 'rp-v4' })).toEqual(predictWinProbabilities(teams))
  })

  test('is far less certain than the old prediction for big teams', () => {
    const [first, second] = sides(4, 4)
    const old = predictWinProbabilities([first!, second!])[0]!
    const next = predictWinProbabilities([first!, second!], { policy: 'rp-v4' })[0]!
    expect(Math.abs(next - 0.5)).toBeLessThan(Math.abs(old - 0.5))
  })
})
