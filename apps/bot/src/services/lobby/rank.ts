import type { RankedRoleAssignments } from '../ranked/role-sync.ts'
import type { Database } from '@civup/db'
import type { CompetitiveTier, GameMode, LeaderDataVersion } from '@civup/game'
import { DEFAULT_LEADER_POOL_RANK_TIER, getDefaultLeaderPoolSize, resolveAverageLeaderPoolRankTier } from '@civup/game'
import { loadPlayerRankAssignments } from '../ranked/player-ranks.ts'

export interface LobbyRankSnapshot {
  tier: CompetitiveTier
  leaderPoolSize: number | null
}

export async function buildLobbyRankSnapshot(
  db: Database | null | undefined,
  kv: KVNamespace,
  guildId: string | null | undefined,
  playerIds: readonly string[],
  options: {
    mode: GameMode
    playerCount: number
    banCount?: number
    leaderDataVersion: LeaderDataVersion
    redDeath: boolean
    civBlitz?: boolean
    assignments?: RankedRoleAssignments | null
  },
): Promise<LobbyRankSnapshot | null> {
  if (options.redDeath || options.civBlitz) return null

  const tier = await resolveLobbyRankTier(db, kv, guildId, playerIds, options.assignments)
  return {
    tier,
    leaderPoolSize: getDefaultLeaderPoolSize(
      options.mode,
      options.playerCount,
      options.leaderDataVersion,
      tier,
      options.banCount,
    ),
  }
}

export async function resolveLobbyRankTier(
  db: Database | null | undefined,
  kv: KVNamespace,
  guildId: string | null | undefined,
  playerIds: readonly string[],
  assignments?: RankedRoleAssignments | null,
): Promise<CompetitiveTier> {
  const resolvedAssignments =
    assignments === undefined ? await loadPlayerRankAssignments(db, kv, guildId, playerIds) : assignments
  const tiers = playerIds.map(playerId => resolvedAssignments?.byPlayerId[playerId]?.tier ?? null)
  if (tiers.every(tier => tier == null)) return DEFAULT_LEADER_POOL_RANK_TIER
  return resolveAverageLeaderPoolRankTier(tiers)
}
