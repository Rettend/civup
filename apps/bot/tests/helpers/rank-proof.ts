import type { Database } from '@civup/db'
import { seasonRankProofs, seasonRatingStates } from '@civup/db'

/** Stores a mode's season games and rank proof for a player, the way loadRankProofs reads them. */
export async function setRankProof(
  db: Database,
  proof: {
    seasonId: string
    playerId: string
    mode: string
    seasonGames: number
    tier1?: number
    tier2?: number
    tier3?: number
  },
): Promise<void> {
  const proofColumns = {
    recentTier1Wins: proof.tier1 ?? 0,
    recentTier2Wins: proof.tier2 ?? 0,
    recentTier3Wins: proof.tier3 ?? 0,
  }
  await db
    .insert(seasonRatingStates)
    .values({
      seasonId: proof.seasonId,
      playerId: proof.playerId,
      mode: proof.mode,
      mu: 25,
      sigma: 8,
      seasonGames: proof.seasonGames,
      evidence: {},
      updatedAt: 0,
    })
    .onConflictDoUpdate({
      target: [seasonRatingStates.seasonId, seasonRatingStates.playerId, seasonRatingStates.mode],
      set: { seasonGames: proof.seasonGames },
    })
  await db
    .insert(seasonRankProofs)
    .values({ seasonId: proof.seasonId, playerId: proof.playerId, mode: proof.mode, ...proofColumns })
    .onConflictDoUpdate({
      target: [seasonRankProofs.seasonId, seasonRankProofs.playerId, seasonRankProofs.mode],
      set: proofColumns,
    })
}
