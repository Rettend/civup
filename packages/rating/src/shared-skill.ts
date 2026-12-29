import type { CombinedGlobalState, HybridSkill } from './combined.ts'
import type { PlacementState } from './placement.ts'
import { combinedGlobalPrior, combinedRatingDay } from './combined.ts'
import { placementPrior, placementRP, placementWinChances, updatePlacement } from './placement.ts'

/** Skill for win chance and lobby balancing: the overall rating's m and v, unrounded. */
export type RatingSkill = HybridSkill

/** The overall rating of a player as a skill. With no state, the skill of a new player. */
export function sharedSkill(global: Pick<CombinedGlobalState, 'm' | 'v'> = combinedGlobalPrior()): RatingSkill {
  return { mean: global.m, variance: global.v }
}

export interface PlacementForecast {
  policy: 'placement-v1'
  startsAt: number
  statesByPlayerId: Record<string, PlacementState>
  modeStatesByPlayerId?: Record<string, PlacementState>
  /** A missing viewer state in a personalized snapshot means the viewer is new. */
  viewerIncluded?: boolean
}

export function forecastState(forecast: PlacementForecast, playerId: string): PlacementState {
  return forecast.statesByPlayerId[playerId] ?? placementPrior()
}

export function forecastDay(forecast: PlacementForecast, now = Date.now()): number {
  return Math.max(0, combinedRatingDay(now, forecast.startsAt))
}

function equalizePlacementTeams(teams: PlacementState[][]) {
  const size = Math.max(...teams.map(team => team.length))
  if (teams.every(team => team.length === size)) return teams
  const players = teams.flat()
  const mean = (key: keyof PlacementState) => players.reduce((sum, player) => sum + player[key], 0) / players.length
  const average = { m: mean('m'), v: mean('v'), k: mean('k'), e: mean('e'), last: mean('last') }
  return teams.map(team => [...team, ...Array<PlacementState>(size - team.length).fill(average)])
}

export function forecastPlacementTeams(
  forecast: PlacementForecast,
  teams: string[][],
  ratedViewerId: string | null,
  now = Date.now(),
) {
  const day = forecastDay(forecast, now)
  const global = equalizePlacementTeams(teams.map(team => team.map(id => forecastState(forecast, id))))
  const chances = placementWinChances(global, day)
  const modes = forecast.modeStatesByPlayerId
  if (!modes || teams.length !== 2 || !ratedViewerId) return { chances, deltas: null }
  const viewerTeam = teams.findIndex(team => team.includes(ratedViewerId))
  if (viewerTeam < 0) return { chances, deltas: null }

  const slot = teams[viewerTeam]!.indexOf(ratedViewerId)
  const sides = equalizePlacementTeams(teams.map(team => team.map(id => modes[id] ?? placementPrior())))
  const before = placementRP(sides[viewerTeam]![slot]!)
  const deltas = sides.map((winner, index) => {
    const after = updatePlacement([winner, sides[1 - index]!], day, false)
    return placementRP(after[index === viewerTeam ? 0 : 1]![slot]!) - before
  })
  return { chances, deltas }
}
