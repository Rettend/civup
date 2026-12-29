import { COMBINED_RANK_POLICY_VERSION, resolveModeRank } from './overall-rank.ts'
import { PUBLIC_RATING_BANDS } from './public-rating.ts'

export const COMBINED_RATING_POLICY = 'shared-v1'
export const HYBRID_RATING_POLICY = 'hybrid-v1'

export const COMBINED_RATING_MODES = ['duel', 'duo', 'squad', 'ffa'] as const
export type CombinedRatingMode = (typeof COMBINED_RATING_MODES)[number]

/** One rating model. Both models run the same update; only the mode share differs. */
export interface CombinedModelParams {
  /** Starting and maximum variance, split between the base (1 - modeShare) and the played mode (modeShare). */
  maxVariance: number
  /** Variance restored per idle day, once a player has at least one game. */
  restorePerDay: number
  /** Experience adjustment: drift * log1p(1 / (games + driftOffset)) added after every game. */
  drift: number
  driftOffset: number
  /** Team weight is teamSize ** -teamExponent. */
  teamExponent: number
  /** After the experience adjustment, a net loss still keeps at least lossFloor of its raw size. */
  lossFloor: number
  /** Weight of imported games, which also count this much toward effective games. */
  importWeight: number
  /** Share of variance held by the per-mode deviation. 0 disables mode deviations. */
  modeShare: number
}

export const SHARED_V1_PARAMS: Readonly<CombinedModelParams> = Object.freeze({
  maxVariance: 2.25,
  restorePerDay: 0.001,
  drift: 0.7,
  driftOffset: 10,
  teamExponent: 0.75,
  lossFloor: 0.1,
  importWeight: 0.5,
  modeShare: 0,
})

export const HYBRID_V1_PARAMS: Readonly<CombinedModelParams> = Object.freeze({ ...SHARED_V1_PARAMS, modeShare: 0.05 })

export const COMBINED_RATING_DAY_MS = 86_400_000

/**
 * Global engine state. m and v are the combined rating, bm and bv the hybrid base.
 * k counts games, e counts effective games (imports count half), last is the day of the latest game.
 * Variances are stored as variances so a saved state round-trips exactly.
 */
export interface CombinedGlobalState {
  m: number
  v: number
  k: number
  e: number
  last: number
  bm: number
  bv: number
}

/** Per-mode hybrid deviation (d, w) and effective games in that mode. */
export interface CombinedModeState {
  d: number
  w: number
  e: number
}

export function modelBaseVarianceCap(params: CombinedModelParams): number {
  return params.maxVariance * (1 - params.modeShare)
}

export function modelModeVarianceCap(params: CombinedModelParams): number {
  return params.maxVariance * params.modeShare
}

export function combinedGlobalPrior(): CombinedGlobalState {
  return {
    m: 0,
    v: modelBaseVarianceCap(SHARED_V1_PARAMS),
    k: 0,
    e: 0,
    last: 0,
    bm: 0,
    bv: modelBaseVarianceCap(HYBRID_V1_PARAMS),
  }
}

export function combinedModePrior(): CombinedModeState {
  return { d: 0, w: modelModeVarianceCap(HYBRID_V1_PARAMS), e: 0 }
}

/** Day of a report relative to the season start. Earlier seasons give negative days. */
export function combinedRatingDay(at: number, seasonStartsAt: number): number {
  return (at - seasonStartsAt) / COMBINED_RATING_DAY_MS
}

export function teamWeight(teamSize: number, params: CombinedModelParams = SHARED_V1_PARAMS): number {
  return teamSize ** -params.teamExponent
}

/** Experience adjustment added to the base rating after a player's (games + 1)th game. */
export function experienceAdjustment(games: number, params: CombinedModelParams = SHARED_V1_PARAMS): number {
  return params.drift * Math.log1p(1 / (games + params.driftOffset))
}

/** Variance restored for idle time. Nothing is restored before a player's first game. */
export function restoredVariance(games: number, lastDay: number, day: number, params: CombinedModelParams): number {
  return games ? params.restorePerDay * Math.max(0, day - lastDay) : 0
}

/** One player in one model: base (m, v), played-mode deviation (d, w), games so far and last day. */
export interface ModelPlayer {
  m: number
  v: number
  d: number
  w: number
  k: number
  last: number
}

export interface ModelReport {
  day: number
  imported: boolean
  /** Sides in placement order, every side the same size. */
  sides: readonly (readonly ModelPlayer[])[]
}

export type ModelResult = Array<Array<{ m: number; v: number; d: number; w: number }>>

/**
 * The Gaussian logistic update shared by both models. Every pair of sides is compared, the better
 * placement winning, with weight 1 / (sides - 1); a two-side report is a single comparison.
 */
export function updateModel(params: CombinedModelParams, report: ModelReport): ModelResult {
  const f = params.modeShare
  const sideCount = report.sides.length
  if (sideCount < 2) throw new Error('A rated report needs at least two sides.')
  const n = report.sides[0]!.length
  if (n < 1 || report.sides.some(side => side.length !== n))
    throw new Error('Every side needs the same number of players.')
  if (!Number.isFinite(report.day)) throw new Error('Report day must be finite.')
  const baseCap = modelBaseVarianceCap(params)
  const modeCap = modelModeVarianceCap(params)
  const u = teamWeight(n, params)
  const players = report.sides.map(side =>
    side.map(player => {
      const extra = restoredVariance(player.k, player.last, report.day, params)
      return {
        m: player.m,
        v: Math.min(baseCap, player.v + (1 - f) * extra),
        d: player.d,
        w: Math.min(modeCap, player.w + f * extra),
        k: player.k,
        D: 0,
        S: 0,
        Dd: 0,
        Sd: 0,
      }
    }),
  )
  const weight = (report.imported ? params.importWeight : 1) * (1 / (sideCount - 1))
  for (let a = 0; a < sideCount; a++) {
    for (let b = a + 1; b < sideCount; b++) {
      const pair = players[a]!.concat(players[b]!)
      let gap = 0
      let unc = 0
      for (let p = 0; p < pair.length; p++) {
        const x = pair[p]!
        gap += (p < n ? 1 : -1) * (x.m + x.d)
        unc += x.v + x.w
      }
      const c = u / Math.sqrt(1 + (Math.PI / 8) * u * u * unc)
      const x = gap * c
      const err = 1 / (1 + Math.exp(x))
      const score = weight * c * err
      const info = score * c * (1 - err)
      for (let p = 0; p < pair.length; p++) {
        const y = pair[p]!
        const sign = p < n ? 1 : -1
        y.D += sign * score * y.v
        y.S += y.v * y.v * info
        if (f) {
          y.Dd += sign * score * y.w
          y.Sd += y.w * y.w * info
        }
      }
    }
  }
  return players.map(side =>
    side.map(y => {
      let update = y.D + experienceAdjustment(y.k, params)
      if (y.D < 0) update = Math.min(update, y.D * params.lossFloor)
      return f
        ? { m: y.m + update, v: y.v - y.S, d: y.d + y.Dd, w: y.w - y.Sd }
        : { m: y.m + update, v: y.v - y.S, d: y.d, w: y.w }
    }),
  )
}

export interface CombinedReportPlayer {
  playerId: string
  placement: number
  global: CombinedGlobalState
  /** The player's state in the report's mode. */
  mode: CombinedModeState
}

export interface CombinedReportInput {
  mode: CombinedRatingMode
  /** combinedRatingDay(report time, season start). */
  day: number
  imported: boolean
  players: readonly CombinedReportPlayer[]
}

export interface CombinedReportOutcome {
  playerId: string
  placement: number
  global: CombinedGlobalState
  mode: CombinedModeState
}

function byPlacementThenId(a: { placement: number; playerId: string }, b: { placement: number; playerId: string }) {
  return a.placement - b.placement || (a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0)
}

/** Groups players into placement sides, ordered by placement then player ID. That order fixes the float sums. */
export function combinedReportSides<T extends { playerId: string; placement: number }>(players: readonly T[]): T[][] {
  const sorted = [...players].sort(byPlacementThenId)
  if (new Set(sorted.map(p => p.playerId)).size !== sorted.length)
    throw new Error('A player appears twice in the report.')
  const sides: T[][] = []
  for (const player of sorted) {
    if (!Number.isSafeInteger(player.placement)) throw new Error('Placements must be whole numbers.')
    const last = sides.at(-1)
    if (last && last[0]!.placement === player.placement) last.push(player)
    else sides.push([player])
  }
  if (sides.some((side, index) => side[0]!.placement !== index + 1))
    throw new Error('Placements must run from 1 without gaps.')
  if (sides.length < 2) throw new Error('A rated report needs at least two sides.')
  if (sides.some(side => side.length !== sides[0]!.length))
    throw new Error('Every side needs the same number of players.')
  return sides
}

/**
 * Applies one report to the combined rating (shared-v1), the hybrid base and the played mode (hybrid-v1).
 * Returns every player's new global and played-mode state, ordered by placement then player ID.
 */
export function applyCombinedReport(input: CombinedReportInput): CombinedReportOutcome[] {
  if (!COMBINED_RATING_MODES.includes(input.mode)) throw new Error(`Mode ${input.mode} has no combined rating.`)
  const sides = combinedReportSides(input.players)
  const model = (params: CombinedModelParams, hybrid: boolean) =>
    updateModel(params, {
      day: input.day,
      imported: input.imported,
      sides: sides.map(side =>
        side.map(({ global, mode }) =>
          hybrid
            ? { m: global.bm, v: global.bv, d: mode.d, w: mode.w, k: global.k, last: global.last }
            : { m: global.m, v: global.v, d: 0, w: 0, k: global.k, last: global.last },
        ),
      ),
    })
  const shared = model(SHARED_V1_PARAMS, false)
  const hybrid = model(HYBRID_V1_PARAMS, true)
  const credit = input.imported ? SHARED_V1_PARAMS.importWeight : 1
  return sides.flatMap((side, s) =>
    side.map((player, p) => {
      const a = shared[s]![p]!
      const h = hybrid[s]![p]!
      return {
        playerId: player.playerId,
        placement: player.placement,
        global: {
          m: a.m,
          v: a.v,
          k: player.global.k + 1,
          e: player.global.e + credit,
          last: input.day,
          bm: h.m,
          bv: h.v,
        },
        mode: { d: h.d, w: h.w, e: player.mode.e + credit },
      }
    }),
  )
}

/** RP shown for a rating: max(0, round(750 + 210 * rating)). */
export function combinedRatingPoints(rating: number): number {
  return Math.max(0, Math.round(750 + 210 * rating))
}

/** Combined RP from the shared-v1 rating. */
export function combinedRP(state: Pick<CombinedGlobalState, 'm'>): number {
  return combinedRatingPoints(state.m)
}

/** Mode RP from the hybrid base plus the mode's deviation. */
export function hybridModeRP(global: Pick<CombinedGlobalState, 'bm'>, mode: Pick<CombinedModeState, 'd'>): number {
  return combinedRatingPoints(global.bm + mode.d)
}

/** Effective games needed for each division index of PUBLIC_RATING_BANDS under the combined rank. */
export const COMBINED_RANK_MINIMUM_GAMES = { ranked: 4, tier3: 16, tier2: 30, tier1: 50 } as const

/** Highest division index the effective games allow, or -1 when unranked. */
export function combinedRankGameCap(effectiveGames: number): number {
  if (!Number.isFinite(effectiveGames) || effectiveGames < 0) throw new Error('Invalid effective games.')
  const g = COMBINED_RANK_MINIMUM_GAMES
  return effectiveGames < g.ranked
    ? -1
    : effectiveGames < g.tier3
      ? 3
      : effectiveGames < g.tier2
        ? 6
        : effectiveGames < g.tier1
          ? 9
          : 10
}

/** Division index into PUBLIC_RATING_BANDS for combined RP and effective games, or -1 when unranked. */
export function combinedRankIndex(rp: number, effectiveGames: number): number {
  const cap = combinedRankGameCap(effectiveGames)
  if (cap < 0) return -1
  const top = PUBLIC_RATING_BANDS.length - 1
  return Math.min(Math.max(0, Math.min(top, Math.floor((rp - 500) / 100))), cap)
}

export function combinedRank(rp: number, effectiveGames: number): (typeof PUBLIC_RATING_BANDS)[number] | null {
  const index = combinedRankIndex(rp, effectiveGames)
  return index < 0 ? null : PUBLIC_RATING_BANDS[index]!
}

/** Division result for the overall role. Players with no games this season keep their saved result instead. */
export function resolveCombinedRank(state: Pick<CombinedGlobalState, 'm' | 'e'>) {
  const rating = combinedRP(state)
  return {
    policyVersion: COMBINED_RANK_POLICY_VERSION,
    band: combinedRank(rating, state.e),
    sourceMode: null,
    overallRating: rating,
  } as const
}

/** Mode rank from hybrid mode RP with the per-mode game minimums and no recent-wins check. */
export function hybridModeRank(global: Pick<CombinedGlobalState, 'bm'>, mode: CombinedModeState) {
  return resolveModeRank({ rating: hybridModeRP(global, mode), effectiveGames: mode.e, proof: null }).band
}

/** A player's hybrid skill in one mode: base plus deviation, with summed variance. */
export interface HybridSkill {
  mean: number
  variance: number
}

export function hybridSkill(
  global: Pick<CombinedGlobalState, 'bm' | 'bv'> = combinedGlobalPrior(),
  mode: Pick<CombinedModeState, 'd' | 'w'> = combinedModePrior(),
): HybridSkill {
  return { mean: global.bm + mode.d, variance: global.bv + mode.w }
}

/** Chance that team A beats team B in the hybrid model. Unrated players should use hybridSkill() with no arguments. */
export function hybridWinChance(teamA: readonly HybridSkill[], teamB: readonly HybridSkill[]): number {
  if (!teamA.length || !teamB.length) throw new Error('Both teams need players.')
  const u = teamWeight(Math.max(teamA.length, teamB.length), HYBRID_V1_PARAMS)
  let gap = 0
  let unc = 0
  for (const x of teamA) {
    gap += x.mean
    unc += x.variance
  }
  for (const x of teamB) {
    gap -= x.mean
    unc += x.variance
  }
  const c = u / Math.sqrt(1 + (Math.PI / 8) * u * u * unc)
  return 1 / (1 + Math.exp(-gap * c))
}

/** Each team's chance of winning. Three or more teams share it by their pairwise chances. */
export function hybridTeamWinChances(teams: readonly (readonly HybridSkill[])[]): number[] {
  const pairs = (teams.length * (teams.length - 1)) / 2
  return teams.map(
    (team, i) => teams.reduce((sum, other, j) => (i === j ? sum : sum + hybridWinChance(team, other)), 0) / pairs,
  )
}
