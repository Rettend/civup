import { winCalibration } from '../../../config/replay-stats.ts'

export const WIN_PROBABILITY_VERSION = 'civgg-4v4-v1' as const

export interface CivggWinReplay {
  game: {
    bbg_version: string | null
    game_speed: string
    series_turns: readonly number[]
    winner_team: number | null
    has_ai: number
    scrapped: boolean
  }
  players: readonly CivggWinPlayer[]
}

interface CivggWinPlayer {
  player_index: number
  type: string
  team: number
  stats?: {
    series?: Partial<Record<string, readonly (number | null)[]>>
    milestones?: readonly { kind: string; turn: number }[]
  }
}

const coefficients = {
  production: 3.38573231,
  science: 2.85041227,
  culture: 4.4228472,
  food: 1.68022835,
  gold: 3.41929376,
  cities: 0.41508708,
  militaryStrength: 2.82817971,
  tech: 0.20719597,
  civic: 1.08520178,
  districtEnd: 2.16737804,
}

interface Calibration {
  trainingGames: number
  calibration: { minimum: number; games: number; winRate: number; lower95: number; upper95: number }[]
}
const fitted = winCalibration() as Calibration | null

function total(players: readonly CivggWinPlayer[], metric: string, turn: number, index: number) {
  let sum = 0
  for (const { stats } of players) {
    if (metric === 'tech' || metric === 'civic' || metric === 'districtEnd') {
      const count = stats?.milestones?.filter(
        event => event.kind === metric && event.turn >= 1 && event.turn <= turn,
      ).length
      if (!count) return null
      sum += count
    } else {
      const value = stats?.series?.[metric]?.[index]
      if (value == null || !Number.isFinite(value) || value < 0) return null
      if (metric === 'cities' && (!Number.isInteger(value) || value === 0)) return null
      sum += value
    }
  }
  return sum
}

function estimate(left: readonly CivggWinPlayer[], right: readonly CivggWinPlayer[], turn: number, index: number) {
  let logOdds = 0
  for (const [metric, weight] of Object.entries(coefficients)) {
    const a = total(left, metric, turn, index)
    const b = total(right, metric, turn, index)
    if (a === null || b === null || !Number.isFinite(a + b)) return null
    logOdds += (weight * (a - b)) / Math.max(1, a + b)
  }
  return Math.min(0.9, Math.max(0.1, 1 / (1 + Math.exp(-logOdds))))
}

/** Experimental post-game estimates for the lower team ID. A null probability marks a gap in the replay. */
export function winProbability({ game, players }: CivggWinReplay, model = fitted) {
  if (
    game.bbg_version !== '7.5.1' ||
    game.game_speed !== 'GAMESPEED_ONLINE' ||
    game.has_ai !== 0 ||
    game.scrapped !== false ||
    game.series_turns[0] !== 1 ||
    game.series_turns.some((t, i, turns) => !Number.isInteger(t) || (i > 0 && t <= turns[i - 1]!)) ||
    players.length !== 8 ||
    players.some(p => p.type !== 'PLAYER' || !Number.isInteger(p.player_index) || !Number.isInteger(p.team)) ||
    new Set(players.map(p => p.player_index)).size !== 8
  )
    return null

  const team = Math.min(...players.map(p => p.team))
  const opponent = Math.max(...players.map(p => p.team))
  const left = players.filter(p => p.team === team)
  const right = players.filter(p => p.team === opponent)
  if (left.length !== 4 || right.length !== 4 || (game.winner_team !== team && game.winner_team !== opponent))
    return null

  const points = []
  for (let turn = 40; turn <= Math.min(75, game.series_turns.at(-1)!); turn++) {
    const index = game.series_turns.indexOf(turn)
    const probability = index < 0 ? null : estimate(left, right, turn, index)
    const band =
      probability == null || probability === 0.5
        ? null
        : model?.calibration.find(row => Math.max(probability, 1 - probability) >= row.minimum)
    points.push({ turn, probability, favoredCalibration: band ? { ...band } : null })
  }
  return { version: WIN_PROBABILITY_VERSION, trainingGames: model?.trainingGames ?? null, team, opponent, points }
}
