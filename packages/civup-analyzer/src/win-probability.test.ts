import type { CivggWinReplay } from './win-probability.ts'
import { expect, test } from 'bun:test'
import { winProbability } from './win-probability.ts'

function replay(turns = 41) {
  const values = (value: number): (number | null)[] => Array.from({ length: turns }, () => value)
  return {
    game: {
      bbg_version: '7.5.1',
      game_speed: 'GAMESPEED_ONLINE',
      series_turns: Array.from({ length: turns }, (_, i) => i + 1),
      winner_team: 7 as number | null,
      scrapped: false,
      has_ai: 0,
    },
    players: Array.from({ length: 8 }, (_, slot) => ({
      player_index: slot,
      type: 'PLAYER',
      team: slot % 2 === 0 ? 2 : 7,
      stats: {
        series: {
          production: values(100),
          science: values(50),
          culture: values(45),
          food: values(120),
          gold: values(40),
          cities: values(6),
          militaryStrength: values(0),
        },
        milestones: ['tech', 'civic', 'districtEnd'].map(kind => ({ kind, turn: 20 })),
      },
    })),
  } satisfies CivggWinReplay
}

test('equal teams start even, and reversing the teams complements the estimate without changing calibration', () => {
  const data = replay()
  expect(winProbability(data)?.points[0]?.probability).toBe(0.5)
  for (const player of data.players) if (player.team === 2) player.stats.series.production.fill(150)
  const model = {
    trainingGames: 12,
    calibration: [{ minimum: 0.6, games: 10, winRate: 0.7, lower95: 0.4, upper95: 0.9 }],
  }
  expect(winProbability(data, null)?.points[0]?.favoredCalibration).toBeNull()
  const ahead = winProbability(data, model)!.points[0]!
  expect(ahead.probability).toBeCloseTo(0.6631, 4)
  expect(ahead.favoredCalibration?.lower95).toBeLessThan(ahead.probability!)
  expect(ahead.favoredCalibration?.upper95).toBeGreaterThan(ahead.probability!)
  data.players.reverse()
  for (const player of data.players) player.team = player.team === 2 ? 7 : 2
  const behind = winProbability(data, model)!.points[0]!
  expect(behind.probability).toBeCloseTo(1 - ahead.probability!, 8)
  expect(behind.favoredCalibration).toEqual(ahead.favoredCalibration)
})

test('the result and future research do not leak into earlier turns, and extreme leads are capped', () => {
  const data = replay(90)
  const original = winProbability(data)!
  data.game.winner_team = 2
  expect(winProbability(data)).toEqual(original)
  data.players[0]!.stats.milestones.push({ kind: 'civic', turn: 41 })
  data.players[0]!.stats.series.militaryStrength[41] = 900
  const { points } = winProbability(data)!
  expect(points[0]).toEqual(original.points[0])
  expect(points[1]!.probability).toBeGreaterThan(0.5)
  expect(points[2]!.probability).toBe(0.9)
  expect(points.map(point => point.turn)).toEqual(Array.from({ length: 36 }, (_, i) => 40 + i))
})

test('a missing seat value or an elimination leaves a gap instead of recording a team collapse', () => {
  const data = replay(43)
  data.players[4]!.stats.series.gold[39] = null
  data.players[1]!.stats.series.cities[41] = 0
  data.players[7]!.stats.series.food[42] = Number.NaN
  expect(winProbability(data)?.points.map(p => p.probability)).toEqual([null, 0.5, null, null])
  data.players[0]!.stats.milestones = []
  expect(winProbability(data)?.points.every(p => p.probability === null && p.favoredCalibration === null)).toBe(true)
})

test('a missing turn keeps later observations aligned to the recorded turn numbers', () => {
  const data = replay()
  data.game.series_turns[40] = 42
  data.players[0]!.stats.series.science[40] = 100
  const { points } = winProbability(data)!
  expect(points[1]).toEqual({ turn: 41, probability: null, favoredCalibration: null })
  expect(points[2]!.probability).toBeGreaterThan(0.5)
  data.game.series_turns[40] = 40
  expect(winProbability(data)).toBeNull()
})

test('unresolved games, incompatible rules and ambiguous rosters have no model', () => {
  const data = replay()
  expect(winProbability({ ...data, game: { ...data.game, winner_team: null } })).toBeNull()
  expect(winProbability({ ...data, game: { ...data.game, bbg_version: null } })).toBeNull()
  expect(winProbability({ ...data, players: data.players.slice(0, 6) })).toBeNull()
  data.players[7]!.team = 9
  expect(winProbability(data)).toBeNull()
  data.players[7]!.team = 7
  data.players[7]!.player_index = 1
  expect(winProbability(data)).toBeNull()
})

test('the model keeps reading gross gold, not gold after upkeep', () => {
  const data = replay()
  const original = winProbability(data)!.points
  for (const player of data.players) Object.assign(player.stats.series, { goldNet: player.team === 2 ? [900] : [-50] })
  expect(winProbability(data)!.points).toEqual(original)
  for (const player of data.players) if (player.team === 2) player.stats.series.gold.fill(80)
  expect(winProbability(data)!.points[0]!.probability).toBeGreaterThan(0.5)
})
