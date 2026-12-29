import type { Database } from '@civup/db'
import type { LeaderboardMode } from '@civup/game'
import type { OverallModeStanding, OverallRankPolicyVersion, PUBLIC_RATING_BANDS, RankProof } from '@civup/rating'
import { and, eq, inArray } from 'drizzle-orm'
import { playerRatings, seasonRatingStates } from '@civup/db'
import { COMBINED_RANK_POLICY_VERSION, nextPublicRatingDisplayChangeAt, resolveOverallRank } from '@civup/rating'
import { readGlobalEngineState, readPlacementState, seasonRank } from '../season/combined-state.ts'
import { seasonUsesCombinedRating } from '../season/combined.ts'
import { projectPublicRatingDecay } from '../season/decay.ts'
import { getDisplaySeason } from '../season/index.ts'
import { loadRankProofs, rankProofKey } from './rank-proof.ts'

export interface OverallDivisionPreview {
  playerId: string
  currentGlobalRating: number | null
  nextCheckAt: number | null
  policyVersion: OverallRankPolicyVersion
  band: (typeof PUBLIC_RATING_BANDS)[number] | null
  sourceMode: LeaderboardMode | null
  overallRating?: number | null
  ratingChangeAt?: number | null
  /** Combined rank only: the player has no games this season and keeps their saved division. */
  keep?: true
}

/** Read-only calculation shared by role maintenance and rank previews. */
export async function previewOverallDivisionRanks(
  db: Database,
  playerIds: readonly string[],
  now = Date.now(),
): Promise<OverallDivisionPreview[]> {
  const ids = [...new Set(playerIds)]
  if (ids.length > 80) throw new Error('Preview at most 80 players per batch.')
  if (ids.length === 0) return []
  const season = await getDisplaySeason(db)
  if (!season?.publicReadsEnabled) throw new Error('Preview requires an active public rating view.')
  if (await seasonUsesCombinedRating(db, season.id)) return previewCombinedDivisionRanks(db, season.id, ids)
  const ratings = await db.select().from(playerRatings).where(inArray(playerRatings.playerId, ids))
  const projected = await projectPublicRatingDecay(db, ratings, now, season)
  const proofs = await loadRankProofs(db, season.id, ids)
  return ids.map(playerId => {
    const rows = projected.filter(row => row.playerId === playerId)
    const global = rows.find(row => row.mode === 'global')
    const resolved = resolveHeldOverallRank(playerId, rows, proofs)
    if (resolved.overallRating != null) {
      const times = rows
        .filter(row => row.mode !== 'global' && row.publicRating != null)
        .flatMap(row => nextPublicRatingDisplayChangeAt(row.publicRating!, row.publicDecay, now) ?? [])
      resolved.ratingChangeAt = times.length ? Math.min(...times) : null
    }
    return {
      playerId,
      currentGlobalRating: global?.publicRating ?? null,
      nextCheckAt: resolved.ratingChangeAt ?? null,
      ...resolved,
    }
  })
}

/** The combined rank from each player's saved global state. Nothing decays, so no later check is due. */
export async function previewCombinedDivisionRanks(
  db: Database,
  seasonId: string,
  ids: string[],
): Promise<OverallDivisionPreview[]> {
  const rows = await db
    .select({
      playerId: seasonRatingStates.playerId,
      seasonGames: seasonRatingStates.seasonGames,
      publicRating: seasonRatingStates.publicRating,
      engineState: seasonRatingStates.engineState,
    })
    .from(seasonRatingStates)
    .where(
      and(
        eq(seasonRatingStates.seasonId, seasonId),
        eq(seasonRatingStates.mode, 'global'),
        inArray(seasonRatingStates.playerId, ids),
      ),
    )
  return ids.map(playerId => {
    const row = rows.find(state => state.playerId === playerId)
    const base = { playerId, currentGlobalRating: row?.publicRating ?? null, nextCheckAt: null, ratingChangeAt: null }
    if (!row || row.seasonGames <= 0)
      return {
        ...base,
        policyVersion: COMBINED_RANK_POLICY_VERSION,
        band: null,
        sourceMode: null,
        overallRating: null,
        keep: true,
      }
    return {
      ...base,
      ...seasonRank(
        row.engineState && 'bm' in row.engineState
          ? readGlobalEngineState(row.engineState)
          : readPlacementState(row.engineState),
      ),
    }
  })
}

/** The overall rank a player's current RP rows hold, counting games and recent wins. */
export function resolveHeldOverallRank(
  playerId: string,
  rows: ReadonlyArray<{ mode: string; publicRating: number | null; effectiveGames: number }>,
  proofs: ReadonlyMap<string, RankProof>,
): ReturnType<typeof resolveOverallRank> {
  const modes: OverallModeStanding[] = rows.flatMap(row =>
    row.mode === 'duel' || row.mode === 'duo' || row.mode === 'squad' || row.mode === 'ffa'
      ? row.publicRating == null
        ? []
        : [
            {
              mode: row.mode,
              rating: row.publicRating,
              effectiveGames: row.effectiveGames,
              proof: proofs.get(rankProofKey(playerId, row.mode)) ?? null,
            },
          ]
      : [],
  )
  return resolveOverallRank({ modes })
}
