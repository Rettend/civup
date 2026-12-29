import type { Database } from '@civup/db'
import type { LeaderboardMode } from '@civup/game'
import type { PlacementForecast, PlacementState, RatingSkill } from '@civup/rating'
import { sql } from 'drizzle-orm'
import { sharedSkill } from '@civup/rating'
import { isCombinedRatingMode, readGlobalEngineState } from './combined-state.ts'

export interface LobbySkills {
  skillsByPlayerId: Map<string, RatingSkill>
  placement?: PlacementForecast
}

export function isForecastState(value: unknown): value is PlacementState {
  if (!value || typeof value !== 'object') return false
  const { m, v, k, e, last } = value as PlacementState
  return [m, v, k, e, last].every(Number.isFinite) && v >= 0 && Number.isSafeInteger(k) && k >= 0 && e >= 0
}

/** Read the global policy even if none of the requested players have played yet. */
export async function loadSharedSkills(
  db: Database,
  mode: LeaderboardMode,
  playerIds?: readonly string[],
): Promise<LobbySkills> {
  const skillsByPlayerId = new Map<string, RatingSkill>()
  if (!isCombinedRatingMode(mode)) return { skillsByPlayerId }
  // Selecting state.* also works on databases predating engine_state.
  const rows = await db.all<{
    starts_at: number
    rating_policy: string | null
    player_id: string | null
    engine_state?: string | null
  }>(sql`
    select season.starts_at, config.rating_policy, state.*
    from (select id, starts_at from seasons order by active desc, starts_at desc limit 1) season
    left join season_rating_configurations config on config.season_id = season.id and config.mode = 'global'
    left join season_rating_states state on state.season_id = season.id and state.mode = 'global'
      ${playerIds ? sql`and state.player_id in (select value from json_each(${JSON.stringify(playerIds)}))` : sql``}
  `)

  const placement: PlacementForecast | undefined =
    rows[0]?.rating_policy === 'placement-v1'
      ? { policy: 'placement-v1', startsAt: rows[0].starts_at, statesByPlayerId: {} }
      : undefined
  for (const row of rows) {
    if (!row.player_id || !row.engine_state) continue
    try {
      if (placement) {
        const state: unknown = JSON.parse(row.engine_state)
        if (!isForecastState(state)) throw new Error('Invalid Placement state')
        placement.statesByPlayerId[row.player_id] = state
      } else {
        skillsByPlayerId.set(row.player_id, sharedSkill(readGlobalEngineState(row.engine_state)))
      }
    } catch (error) {
      console.error('[rating-skill] Ignoring a malformed saved rating state', { playerId: row.player_id, error })
    }
  }
  return { skillsByPlayerId, placement }
}
