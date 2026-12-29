export const PLACEMENT_RATING_POLICY = 'placement-v1'
export const PLACEMENT_V1_PARAMS = Object.freeze({
  base: 1275,
  scale: 210,
  initialGap: 2.5,
  historicalDays: 180,
  creditCap: 100,
  qualification: 4,
  maxVariance: 2.25,
  restorePerDay: 0.001,
  restorePerGame: 0.002,
  teamExponent: 0.75,
  importWeight: 0.5,
  teamTemperature: 0.9,
  entrantGames: 10,
  entrantWeight: 0.5,
  entrantGap: 1.25,
})

const params = PLACEMENT_V1_PARAMS

/** Mean, variance, games, effective games and last report day for one independent rating. */
export interface PlacementState {
  m: number
  v: number
  k: number
  e: number
  last: number
}

type Sides = readonly (readonly PlacementState[])[]

/** Only historical debuts use a negative day relative to the opening. */
export function placementPrior(day = 0): PlacementState {
  const rate = Math.min(1, Math.max(0, 1 + day / params.historicalDays))
  return { m: -params.initialGap * rate, v: params.maxVariance, k: 0, e: 0, last: 0 }
}

/** Apply once at the historical boundary, using this rating's own first appearance. */
export function placementOpening(state: PlacementState, firstDay: number): PlacementState {
  if (state.e >= params.qualification) return { ...state }
  const credit = ((placementPrior(firstDay).m + params.initialGap) * state.v) / params.maxVariance
  return { ...state, m: state.m - Math.max(0, credit - params.creditCap / params.scale) }
}

export function placementRP(state: Pick<PlacementState, 'm'>): number {
  return Math.max(0, Math.round(params.base + params.scale * state.m))
}

function teamSize(sides: Sides, day: number): number {
  if (sides.length < 2) throw new Error('A rated report needs at least two sides.')
  const n = sides[0]!.length
  if (!n || sides.some(side => side.length !== n)) throw new Error('Every side needs the same number of players.')
  if (!Number.isFinite(day)) throw new Error('Report day must be finite.')
  return n
}

function variance(player: PlacementState, day: number): number {
  const extra = player.k ? params.restorePerDay * Math.max(0, day - player.last) + params.restorePerGame : 0
  return Math.min(params.maxVariance, Math.max(0, player.v) + extra)
}

function compare<T extends Pick<PlacementState, 'm' | 'v'>>(
  sides: T[][],
  n: number,
  visit: (a: number, b: number, pair: T[], gap: number, slope: number) => void,
): void {
  const u = n ** -params.teamExponent
  for (let a = 0; a < sides.length - 1; a++) {
    for (let b = a + 1; b < sides.length; b++) {
      const pair = sides[a]!.concat(sides[b]!)
      let gap = 0
      let uncertainty = 0
      for (const [j, player] of pair.entries()) {
        gap += (j < n ? 1 : -1) * player.m
        uncertainty += player.v
      }
      visit(a, b, pair, gap, u / Math.sqrt(1 + (Math.PI / 8) * u * u * uncertainty))
    }
  }
}

/** Sides are in finishing order. Accumulate every comparison before changing any rating. */
export function updatePlacement(sides: Sides, day: number, imported: boolean): PlacementState[][] {
  const n = teamSize(sides, day)
  const evidence = imported ? params.importWeight : 1
  const weight = evidence / (sides.length - 1)
  const players = sides.map(side =>
    side.map(player => ({ ...player, v: variance(player, day), delta: 0, reduction: 0 })),
  )
  compare(players, n, (_, __, pair, gap, slope) => {
    const error = 1 / (1 + Math.exp(gap * slope))
    const score = weight * slope * error
    const info = score * slope * (1 - error)
    for (const [j, player] of pair.entries()) {
      player.delta += (j < n ? 1 : -1) * player.v * score
      player.reduction += player.v * player.v * info
    }
  })
  return players.map(side =>
    side.map(player => ({
      m: player.m + player.delta,
      v: player.v - player.reduction,
      k: player.k + 1,
      e: player.e + evidence,
      last: day,
    })),
  )
}

export function placementWinChances(teams: Sides, day: number): number[] {
  const n = teamSize(teams, day)
  const established = teams.length === 2 ? teams.flat().filter(p => p.k >= params.entrantGames) : []
  const mixed = established.length > 0 && established.length < 2 * n
  const mean = mixed ? established.reduce((sum, p) => sum + p.m, 0) / established.length : 0
  // Only mixed two-side forecasts use saved variance and a temporary entrant estimate.
  const sides = teams.map(team =>
    team.map(p => ({
      m:
        p.m +
        (mixed && p.k < params.entrantGames
          ? params.entrantWeight * (mean - p.m - params.entrantGap) * (1 - p.k / params.entrantGames)
          : 0),
      v: mixed ? p.v : variance(p, day),
    })),
  )
  const temperature = n === 1 ? 1 : params.teamTemperature
  const chances = teams.map(() => 0)
  compare(sides, n, (a, b, _, gap, slope) => {
    chances[a]! += 1 / (1 + Math.exp(-gap * slope * temperature))
    chances[b]! += 1 / (1 + Math.exp(gap * slope * temperature))
  })
  const pairs = (teams.length * (teams.length - 1)) / 2
  return chances.map(chance => chance / pairs)
}
