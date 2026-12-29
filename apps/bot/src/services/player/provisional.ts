import type { Database } from '@civup/db'
import { and, eq, inArray, ne, sql } from 'drizzle-orm'
import { seasonRatingConfigurations as config, seasonRatingStates as states } from '@civup/db'
import { idList } from '../player-summary/read.ts'

export const MODE_RANK_REQUIREMENT = 'Not enough games this season.'

// A missing opening seed means no known carry. Never credit more games than were played this season.
export function seasonEffectiveGamesSql(row: 'r' | 'season_rating_states') {
  return `max(0, min(coalesce(${row}.season_games, 0),
    coalesce(json_extract(${row}.evidence, '$.effectiveGames'), json_extract(${row}.engine_state, '$.e'), ${row}.season_games, 0) -
    coalesce((select coalesce(json_extract(seed.engine_state, '$.e'), json_extract(seed.evidence, '$.effectiveGames'))
      from public_rating_seeds seed where seed.season_id = ${row}.season_id
        and seed.player_id = ${row}.player_id and seed.mode = ${row}.mode), 0)))`
}

export const seasonEffectiveGames = sql<number>`${sql.raw(seasonEffectiveGamesSql('season_rating_states'))}`

export function isProvisional(effectiveGames: number | null | undefined): boolean {
  return effectiveGames != null && effectiveGames >= 0 && effectiveGames < 10
}

export interface PlacementRating {
  seasonGames: number
  seasonEffectiveGames: number
  seasonWins: number
  publicRating: number | null
  effectiveGames: number | undefined
}

export type PlacementRatings = (playerId: string, mode: string) => PlacementRating | null

export async function loadPlacementRatings(
  db: Database,
  seasonId: string,
  playerIds: readonly string[],
): Promise<PlacementRatings> {
  const rows = await db
    .select({
      mode: config.mode,
      playerId: states.playerId,
      publicRating: states.publicRating,
      seasonGames: states.seasonGames,
      seasonEffectiveGames,
      seasonWins: states.seasonWins,
      evidence: states.evidence,
    })
    .from(config)
    .leftJoin(
      states,
      and(
        eq(states.seasonId, config.seasonId),
        eq(states.mode, config.mode),
        inArray(states.playerId, idList(playerIds)),
      ),
    )
    .where(and(eq(config.seasonId, seasonId), eq(config.ratingPolicy, 'placement-v1'), ne(config.mode, 'red-death')))
  const modes = new Set(rows.map(row => row.mode))
  const ratings = new Map(rows.map(row => [`${row.playerId}:${row.mode}`, row]))
  return (playerId: string, mode: string) => {
    if (!modes.has(mode)) return null
    const row = ratings.get(`${playerId}:${mode}`)
    return {
      seasonGames: row?.seasonGames ?? 0,
      seasonEffectiveGames: row?.seasonEffectiveGames ?? 0,
      seasonWins: row?.seasonWins ?? 0,
      publicRating: row?.publicRating ?? null,
      effectiveGames: row?.evidence?.effectiveGames,
    }
  }
}
