import type { SharedModeEngineState } from '@civup/db'
import type {
  PlacementState,
  CombinedReportInput,
  CombinedGlobalState,
  CombinedModeState,
  CombinedRatingMode,
} from '@civup/rating'
import {
  combinedRank,
  resolveCombinedRank,
  COMBINED_RANK_POLICY_VERSION,
  placementRP,
  placementPrior,
  updatePlacement,
  applyCombinedReport,
  combinedReportSides,
  SHARED_V1_PARAMS,
  updateModel,
  COMBINED_RATING_MODES,
  combinedGlobalPrior,
  combinedModePrior,
  combinedRP,
  hybridModeRP,
} from '@civup/rating'
import { newPlayerSeedVersion, PLACEMENT_POLICY, COMBINED_RATING_POLICY } from './rating-rules.ts'

export function isCombinedRatingMode(scope: string): scope is CombinedRatingMode {
  return (COMBINED_RATING_MODES as readonly string[]).includes(scope)
}

/** The rating scopes a game in this mode changes. Under the combined rank, Red Death changes only its own rating. */
export function reportRatingScopes<M extends string>(mode: M, combinedSeason: boolean): Array<M | 'global'> {
  return combinedSeason && !isCombinedRatingMode(mode) ? [mode] : [mode, 'global']
}

function readNumbers<K extends string>(value: unknown, keys: readonly K[]): Record<K, number> {
  const source = typeof value === 'string' ? JSON.parse(value) : value
  if (!source || typeof source !== 'object') throw new Error('Season state has no combined rating.')
  const out = {} as Record<K, number>
  for (const key of keys) {
    const number = (source as Record<string, unknown>)[key]
    if (typeof number !== 'number' || !Number.isFinite(number)) throw new Error('Season state has no combined rating.')
    out[key] = number
  }
  return out
}

/** Reads a saved global engine state, keeping every double exactly as stored. */
export function readGlobalEngineState(value: unknown): CombinedGlobalState {
  return readNumbers(value, ['m', 'v', 'k', 'e', 'last', 'bm', 'bv'] as const)
}

export type SeasonGlobalState = CombinedGlobalState | PlacementState
export type SeasonModeState = CombinedModeState | PlacementState
export interface SeasonOutcome {
  playerId: string
  placement: number
  global: SeasonGlobalState
  mode: SeasonModeState
}

export function readPlacementState(value: unknown): PlacementState {
  const state = readNumbers(value, ['m', 'v', 'k', 'e', 'last'] as const)
  const raw = typeof value === 'string' ? JSON.parse(value) : value
  if ('bm' in raw || 'd' in raw || state.v < 0 || !Number.isSafeInteger(state.k) || state.k < 0 || state.e < 0)
    throw new Error('Invalid Placement state.')
  return state
}

export function seasonRank(state: SeasonGlobalState) {
  if ('bm' in state) return resolveCombinedRank(state)
  const overallRating = placementRP(state)
  return {
    policyVersion: COMBINED_RANK_POLICY_VERSION,
    band: combinedRank(overallRating, state.e),
    sourceMode: null,
    overallRating,
  } as const
}

export function applyRatedReport(
  input: Omit<CombinedReportInput, 'players'> & { players: readonly SeasonOutcome[] },
  sharedMode: boolean,
  usePlacement: boolean,
): SeasonOutcome[] {
  if (!usePlacement) {
    const players = input.players.map(player => {
      if (!('bm' in player.global) || !('d' in player.mode)) throw new Error('Expected legacy combined rating state.')
      return { ...player, global: player.global, mode: player.mode }
    })
    return applySeasonModels({ ...input, players }, sharedMode)
  }
  const sides = combinedReportSides(input.players)
  const run = (scope: 'global' | 'mode') =>
    updatePlacement(
      sides.map(side =>
        side.map(p => {
          const state = p[scope]
          if ('d' in state || 'bm' in state) throw new Error('Expected Placement rating state.')
          return state
        }),
      ),
      input.day,
      input.imported,
    )
  const global = run('global'),
    mode = run('mode')
  return sides.flatMap((side, i) =>
    side.map(({ playerId, placement }, j) => ({ playerId, placement, global: global[i]![j]!, mode: mode[i]![j]! })),
  )
}

export function sharedModePrior(): SharedModeEngineState {
  const { m, v, k, last } = combinedGlobalPrior()
  return { ...combinedModePrior(), m, v, k, last }
}

export function readModeEngineState(value: unknown, shared = false): CombinedModeState {
  if (shared) return readNumbers(value, ['d', 'w', 'e', 'm', 'v', 'k', 'last'] as const)
  return readNumbers(value, ['d', 'w', 'e'] as const)
}

/** Keep the hybrid deviation for the global engine, but rate a shared-v1 mode using only its own history. */
export function applySeasonModels(input: CombinedReportInput, sharedMode: boolean) {
  const outcomes = applyCombinedReport(input)
  if (!sharedMode) return outcomes
  const sides = combinedReportSides(input.players).map(side =>
    side.map(player => {
      const { m, v, k, last } = readNumbers(player.mode, ['m', 'v', 'k', 'last'] as const)
      return { m, v, k, last, d: 0, w: 0 }
    }),
  )
  const updated = updateModel(SHARED_V1_PARAMS, { day: input.day, imported: input.imported, sides })
  let index = 0
  for (const [i, side] of updated.entries()) {
    for (const [j, { m, v }] of side.entries()) {
      const outcome = outcomes[index++]!
      const state: SharedModeEngineState = { ...outcome.mode, m, v, k: sides[i]![j]!.k + 1, last: input.day }
      outcome.mode = state
    }
  }
  return outcomes
}

/** Columns of a global row for readers that do not parse engine_state: m, sqrt(v) and combined RP. */
export function globalStateColumns(state: SeasonGlobalState | SharedModeEngineState) {
  return {
    mu: state.m,
    sigma: Math.sqrt(state.v),
    publicRating: 'bm' in state || 'd' in state ? combinedRP(state) : placementRP(state),
  }
}

/** Only hybrid mode RP depends on the global base. */
export function modeStateColumns(global: Pick<CombinedGlobalState, 'bm'> | PlacementState, mode: SeasonModeState) {
  if (!('d' in mode)) return globalStateColumns(mode)
  if ('m' in mode) return globalStateColumns(mode as SharedModeEngineState)
  if (!('bm' in global)) throw new Error('A hybrid rating needs a global base.')
  return { mu: mode.d, sigma: Math.sqrt(mode.w), publicRating: hybridModeRP(global, mode) }
}

/** Opening seed of a player who joins a combined scope after the season opened. */
export function combinedNewPlayerSeedFields(
  scope: string,
  global: SeasonGlobalState,
  sharedMode = false,
  placement = false,
) {
  const engineState = placement
    ? placementPrior()
    : scope === 'global'
      ? combinedGlobalPrior()
      : sharedMode
        ? sharedModePrior()
        : combinedModePrior()
  const columns =
    scope === 'global' ? globalStateColumns(engineState as SeasonGlobalState) : modeStateColumns(global, engineState)
  return {
    rating: columns.publicRating,
    hiddenMu: columns.mu,
    hiddenSigma: columns.sigma,
    sourceMu: columns.mu,
    sourceSigma: columns.sigma,
    sourceHiddenScore: columns.mu,
    seedVersion: newPlayerSeedVersion(placement ? PLACEMENT_POLICY : COMBINED_RATING_POLICY),
    engineState,
  }
}
