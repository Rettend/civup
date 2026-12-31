import type { ScoreSeat, ScoreWeights } from './performance-score.ts'
import { expect, test } from 'bun:test'
import { contactColumns } from './front-contact.ts'
import { performanceScores } from './performance-score.ts'
import { playerRatings } from './player-ratings.ts'

test('no weights means no score; final scores include elimination and share one size curve', () => {
  const values = (n: number) => Array<number>(45).fill(n)
  const seat: ScoreSeat = {
    slot: 0,
    team: 0,
    leader: 'sample',
    lastAlive: 39,
    col: {
      production: values(0),
      food: values(0),
      science: values(0),
      culture: values(0),
      gold: values(0),
      faith: values(0),
      cities: values(1),
      population: values(1),
      improvedTiles: values(1),
      techs: values(1),
      civics: values(1),
      districts: values(1),
      militaryStrength: values(NaN),
      captured: values(1),
      lost: values(0),
      contactIn: values(0),
      contactOut: values(0),
    },
  }
  const game = { mode: '1v1', turns: 40, seats: [seat] }
  expect(performanceScores(null, game)).toBeNull()
  const base = Object.fromEntries(
    Object.keys(seat.col).map(k => [
      k,
      [
        values(
          ['science', 'culture'].includes(k)
            ? Math.log(3)
            : ['production', 'food', 'gold', 'faith'].includes(k)
              ? Math.log(5)
              : 1,
        ),
        values(1),
      ],
    ]),
  )
  const weights = {
    size: Object.fromEntries(
      ['economy', 'timing', 'expansion', 'fighting'].map(key => [
        key,
        [values(0), values(key === 'economy' ? 3 : 0), values(0)],
      ]),
    ),
    last: 40,
    base,
    leaders: {},
    partSd: { economy: values(1), timing: values(1), expansion: values(1), fighting: values(1) },
  } as unknown as ScoreWeights
  const result = performanceScores(weights, game)![0]!
  expect(playerRatings(weights, game)).toEqual([
    { slot: 0, score: 49, parts: { economy: 0, expansion: 0, timing: 0, fighting: -1, front: 0 } },
  ])
  expect(playerRatings(weights, { ...game, turns: 39 })[0]?.score).toBeNull()
  expect(result.turns[0]).toMatchObject({ turn: 20, rating: 52 })
  expect(result.missing).toEqual(['fighting'])
  expect(result.final).toBeCloseTo(540 / 11)
  expect(result.finalParts?.eliminated).toBeCloseTo(-30 / 11)
  expect(playerRatings(weights, { ...game, mode: '2v2' })[0]!.score).toBe(51)
  expect(playerRatings(weights, { ...game, mode: '4v4' })[0]!.score).toBe(53)
})

test('contact totals spread intermittent visits and flag missing snapshots', () => {
  const rows = [true, false, true, null].map((outgoing, i) => ({
    slot: 0,
    enemy: 2,
    turn: i + 1,
    outgoing,
    units: null,
    incoming: outgoing === null ? null : false,
  }))
  const { contactOut, contactIn } = contactColumns(rows, 0, 4)
  expect(contactOut[1]).toBeCloseTo(2 / 3)
  expect(contactOut[2]).toBeCloseTo(4 / 3)
  expect(contactOut[3]).toBe(2)
  expect(contactIn[3]).toBe(0)
  expect(contactOut[4]).toBeNaN()
})
