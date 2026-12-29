import type { Database, SharedModeEngineState } from '@civup/db'
import type { PlacementState, CombinedGlobalState, CombinedModeState, CombinedRatingMode } from '@civup/rating'
import { sql } from 'drizzle-orm'
import {
  combinedReportSides,
  placementOpening,
  placementPrior,
  placementS8ToS9Overall,
  placementRP,
  updatePlacement,
  COMBINED_RATING_MODES,
  combinedGlobalPrior,
  combinedModePrior,
  combinedRatingDay,
} from '@civup/rating'
import { applySeasonModels, sharedModePrior, globalStateColumns } from './combined-state.ts'
import {
  PLACEMENT_POLICY,
  PLACEMENT_OPENING_SEED_VERSION,
  COMBINED_OPENING_SEED_VERSION,
  COMBINED_RATING_POLICY,
  newPlayerSeedVersion,
} from './rating-rules.ts'

/** One finished game of the previous season, as the combined rating replays it. */
export interface OpeningRound {
  matchId: string
  mode: CombinedRatingMode
  at: number
  imported: boolean
  players: Array<{ playerId: string; placement: number }>
}

export interface OpeningState {
  global: Map<string, CombinedGlobalState>
  /** Keyed by "playerId:mode". */
  modes: Map<string, CombinedModeState | SharedModeEngineState>
  /** Last game that was not imported, keyed like `modes`. */
  lastPlayedAt: Map<string, number>
  rounds: number
}

const PAGE = 20_000

/**
 * The previous season's completed games before this season started, from their mode rating events.
 * Global and Red Death events are left out. Rows are in replay order: completion time, match, placement, player.
 */
export async function loadOpeningRounds(
  db: Database,
  sourceSeasonId: string,
  seasonStartsAt: number,
): Promise<OpeningRound[]> {
  const rows: Array<{ id: string; p: string; mode: string; imp: number; r: number | null; t: number }> = []
  for (let offset = 0; ; offset += PAGE) {
    const page = await db.all<{ id: string; p: string; mode: string; imp: number; r: number | null; t: number }>(
      sql`select e.match_id as id, e.player_id as p, e.mode as mode, m.is_old as imp, p.placement as r, m.completed_at as t
        from player_rating_events e join matches m on m.id = e.match_id
        join match_participants p on p.match_id = m.id and p.player_id = e.player_id
        where m.season_id = ${sourceSeasonId} and m.status = 'completed' and m.completed_at < ${seasonStartsAt}
          and e.mode not in ('global', 'red-death')
        order by m.completed_at, m.id, p.placement, e.player_id limit ${PAGE} offset ${offset}`,
    )
    rows.push(...page)
    if (page.length < PAGE) break
  }
  const rounds: OpeningRound[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    if (!(COMBINED_RATING_MODES as readonly string[]).includes(row.mode))
      throw new Error('A previous-season game has an unknown mode.')
    if (!Number.isSafeInteger(row.r) || row.r! < 1 || !Number.isSafeInteger(row.t))
      throw new Error('A previous-season game has incomplete placements.')
    let round = rounds.at(-1)
    if (round?.matchId !== row.id) {
      if (seen.has(row.id)) throw new Error('A previous-season game is out of order.')
      seen.add(row.id)
      round = { matchId: row.id, mode: row.mode as CombinedRatingMode, at: row.t, imported: !!row.imp, players: [] }
      rounds.push(round)
    }
    if (round.mode !== row.mode || round.at !== row.t || round.imported !== !!row.imp)
      throw new Error('A previous-season game has inconsistent events.')
    round.players.push({ playerId: row.p, placement: row.r! })
  }
  return rounds
}

/** Replays the previous season's games from the priors, in order. */
export function replayOpeningRounds(
  rounds: readonly OpeningRound[],
  seasonStartsAt: number,
  sharedModes = true,
): OpeningState {
  const global = new Map<string, CombinedGlobalState>()
  const modes = new Map<string, CombinedModeState>()
  const lastPlayedAt = new Map<string, number>()
  for (const round of rounds) {
    const outcomes = applySeasonModels(
      {
        mode: round.mode,
        day: combinedRatingDay(round.at, seasonStartsAt),
        imported: round.imported,
        players: round.players.map(player => ({
          playerId: player.playerId,
          placement: player.placement,
          global: global.get(player.playerId) ?? combinedGlobalPrior(),
          mode:
            modes.get(`${player.playerId}:${round.mode}`) ?? (sharedModes ? sharedModePrior() : combinedModePrior()),
        })),
      },
      sharedModes,
    )
    for (const outcome of outcomes) {
      global.set(outcome.playerId, outcome.global)
      modes.set(`${outcome.playerId}:${round.mode}`, outcome.mode)
      if (!round.imported) lastPlayedAt.set(`${outcome.playerId}:${round.mode}`, round.at)
    }
  }
  return { global, modes, lastPlayedAt, rounds: rounds.length }
}

/** Replay first appearances separately: a player's first game in a mode can be much later than their first overall. */
export function placementReplay(rounds: readonly OpeningRound[], seasonStartsAt: number) {
  const global = new Map<string, PlacementState>()
  const modes = new Map<string, PlacementState>()
  const lastPlayedAt = new Map<string, number>()
  const firstDay = new Map<string, number>()
  for (const round of rounds) {
    const day = combinedRatingDay(round.at, seasonStartsAt)
    const sides = combinedReportSides(round.players)
    for (const scope of ['global', round.mode]) {
      const states = scope === 'global' ? global : modes
      const keys = sides.map(side =>
        side.map(({ playerId }) => (scope === 'global' ? playerId : `${playerId}:${scope}`)),
      )
      const before = keys.map(side =>
        side.map(key => {
          const saved = states.get(key)
          if (saved) return saved
          firstDay.set(key, day)
          return placementPrior(day)
        }),
      )
      const after = updatePlacement(before, day, round.imported)
      keys.forEach((side, i) =>
        side.forEach((key, j) => {
          states.set(key, after[i]![j]!)
          if (scope !== 'global' && !round.imported) lastPlayedAt.set(key, round.at)
        }),
      )
    }
  }
  for (const states of [global, modes])
    for (const [key, state] of states) states.set(key, placementOpening(state, firstDay.get(key)!))
  return { global, modes, lastPlayedAt, rounds: rounds.length }
}

/** The historical switch to Placement: its replay, with the Overall gain over the same shared-v1 replay capped. */
export function placementHistory(rounds: readonly OpeningRound[], seasonStartsAt: number) {
  const opening = placementReplay(rounds, seasonStartsAt)
  const shared = replayOpeningRounds(rounds, seasonStartsAt).global
  for (const [playerId, state] of opening.global) {
    const closing = shared.get(playerId)
    if (!closing) throw new Error('A previous-season player has no shared overall rating.')
    opening.global.set(playerId, placementS8ToS9Overall(state, closing.m))
  }
  return opening
}

export function placementOpeningFields(opening: ReturnType<typeof placementHistory>, playerId: string, scope: string) {
  const previous = scope === 'global' ? opening.global.get(playerId) : opening.modes.get(`${playerId}:${scope}`)
  const engineState = previous ?? placementPrior()
  return {
    rating: placementRP(engineState),
    hiddenMu: engineState.m,
    hiddenSigma: Math.sqrt(engineState.v),
    seedVersion: previous ? PLACEMENT_OPENING_SEED_VERSION : newPlayerSeedVersion(PLACEMENT_POLICY),
    engineState,
  }
}

/** Each shared-v1 scope opens from just the previous season, or its prior if the player did not play. */
export function sharedOpeningFields(
  opening: OpeningState,
  playerId: string,
  scope: string,
  version = COMBINED_OPENING_SEED_VERSION,
) {
  const previous = scope === 'global' ? opening.global.get(playerId) : opening.modes.get(`${playerId}:${scope}`)
  const engineState = previous ?? (scope === 'global' ? combinedGlobalPrior() : sharedModePrior())
  if (!('m' in engineState)) throw new Error('The previous season was not replayed with shared mode ratings.')
  const fields = globalStateColumns(engineState)
  return {
    rating: fields.publicRating,
    hiddenMu: fields.mu,
    hiddenSigma: fields.sigma,
    seedVersion: previous ? version : newPlayerSeedVersion(COMBINED_RATING_POLICY),
    engineState,
  }
}
