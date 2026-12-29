import type { Database } from '@civup/db'
import { and, eq, gt, sql } from 'drizzle-orm'
import { seasonRatingConfigurations, seasonRatingStates } from '@civup/db'
import { COMBINED_RANK_POLICY_VERSION, OVERALL_RANK_POLICY_VERSION } from '@civup/rating'

const usesCombinedRule = and(
  eq(seasonRatingConfigurations.mode, 'global'),
  sql`${seasonRatingConfigurations.ratingPolicy} IN ('shared-v1','placement-v1')`,
)

/** Whether a season gives the Discord rank from all modes combined. */
export async function seasonUsesCombinedRating(db: Database, seasonId: string): Promise<boolean> {
  const [row] = await db
    .select({ seasonId: seasonRatingConfigurations.seasonId })
    .from(seasonRatingConfigurations)
    .where(and(usesCombinedRule, eq(seasonRatingConfigurations.seasonId, seasonId)))
    .limit(1)
  return !!row
}

/** SQL for a season scope whose mode keeps its own RP under the combined rank. `seasonId` and `mode` are columns. */
export function modeKeepsOwnRatingSql(seasonId: string, mode: string) {
  return `(EXISTS (SELECT 1 FROM season_rating_configurations g WHERE g.season_id = ${seasonId} AND g.mode = 'global' AND g.rating_policy IN ('shared-v1','placement-v1'))
    AND NOT EXISTS (SELECT 1 FROM season_rating_configurations c WHERE c.season_id = ${seasonId} AND c.mode = ${mode} AND c.rating_policy = 'hybrid-v1'))`
}

/** Whether a mode of a combined-rank season has its own RP, so its ladder needs the games of the top rank. */
export async function seasonModeKeepsOwnRating(db: Database, seasonId: string, mode: string): Promise<boolean> {
  const rows = await db
    .select({ mode: seasonRatingConfigurations.mode, ratingPolicy: seasonRatingConfigurations.ratingPolicy })
    .from(seasonRatingConfigurations)
    .where(eq(seasonRatingConfigurations.seasonId, seasonId))
  return (
    rows.some(
      row => row.mode === 'global' && (row.ratingPolicy === 'shared-v1' || row.ratingPolicy === 'placement-v1'),
    ) && !rows.some(row => row.mode === mode && row.ratingPolicy === 'hybrid-v1')
  )
}

/** The division rule a season's overall ranks are calculated with. */
export async function seasonDivisionPolicyVersion(db: Database, seasonId: string) {
  return (await seasonUsesCombinedRating(db, seasonId)) ? COMBINED_RANK_POLICY_VERSION : OVERALL_RANK_POLICY_VERSION
}

/** Whether the latest season gives the Discord rank from all modes combined. */
export async function latestSeasonUsesCombinedRating(db: Database): Promise<boolean> {
  const [row] = await db
    .select({ seasonId: seasonRatingConfigurations.seasonId })
    .from(seasonRatingConfigurations)
    .where(
      and(
        usesCombinedRule,
        sql`${seasonRatingConfigurations.seasonId} = (select id from seasons order by active desc, starts_at desc limit 1)`,
      ),
    )
    .limit(1)
  return !!row
}

/** The player's combined RP, once they have a game in the season. */
export async function loadCombinedRating(db: Database, seasonId: string, playerId: string): Promise<number | null> {
  const [row] = await db
    .select({ publicRating: seasonRatingStates.publicRating })
    .from(seasonRatingStates)
    .innerJoin(
      seasonRatingConfigurations,
      and(eq(seasonRatingConfigurations.seasonId, seasonRatingStates.seasonId), usesCombinedRule),
    )
    .where(
      and(
        eq(seasonRatingStates.seasonId, seasonId),
        eq(seasonRatingStates.playerId, playerId),
        eq(seasonRatingStates.mode, 'global'),
        gt(seasonRatingStates.seasonGames, 0),
      ),
    )
    .limit(1)
  return row?.publicRating ?? null
}
