import type { CurrentRankAssignment, RankedRoleAssignments } from './role-sync.ts'
import type { Database } from '@civup/db'
import { getDisplaySeason } from '../season/index.ts'
import { divisionPlayerProjectionKey } from './division-projection.ts'
import { previewOverallDivisionRanks } from './overall-preview.ts'
import { resolveRankGuildId } from './rank-source.ts'
import { normalizeCurrentRankAssignment } from './role-sync.ts'
import { getRankedRoleConfig } from './roles.ts'

const HELD_RANK_CACHE_TTL_MS = 60_000
const PREVIEW_BATCH_SIZE = 80

interface CachedHeldRank {
  assignment: CurrentRankAssignment | null
  expiresAt: number
}
const heldRankCacheByNamespace = new WeakMap<KVNamespace, Map<string, CachedHeldRank>>()

/**
 * Each player's current rank: the saved division rank where the rank server has a division policy, otherwise the
 * rank RP holds. A lobby without a Discord server reads the shared ladder (see resolveRankGuildId).
 */
export async function loadPlayerRankAssignments(
  db: Database | null | undefined,
  kv: KVNamespace,
  lobbyGuildId: string | null | undefined,
  playerIds: readonly string[],
  now = Date.now(),
): Promise<RankedRoleAssignments> {
  const ids = [...new Set(playerIds)]
  if (!ids.length) return { byPlayerId: {} }
  const guildId = await resolveRankGuildId(db, kv, lobbyGuildId, now)
  if (guildId && (await getRankedRoleConfig(kv, guildId)).divisionPolicy) {
    const entries = await Promise.all(
      ids.map(
        async id =>
          [id, normalizeCurrentRankAssignment(await kv.get(divisionPlayerProjectionKey(guildId, id), 'json'))] as const,
      ),
    )
    return { byPlayerId: Object.fromEntries(entries.flatMap(([id, entry]) => (entry ? [[id, entry]] : []))) }
  }
  if (!db) return { byPlayerId: {} }
  const held = await loadHeldRanks(db, kv, ids, now)
  return { byPlayerId: Object.fromEntries([...held].flatMap(([id, entry]) => (entry ? [[id, entry]] : []))) }
}

/** The overall rank each player's RP, games, and recent wins hold, as division calculation resolves it. */
export async function loadHeldRanks(
  db: Database,
  kv: KVNamespace,
  playerIds: readonly string[],
  now = Date.now(),
): Promise<Map<string, CurrentRankAssignment | null>> {
  const cache = heldRankCache(kv)
  const ranks = new Map<string, CurrentRankAssignment | null>()
  const missing: string[] = []
  for (const id of new Set(playerIds)) {
    const cached = cache.get(id)
    if (cached && cached.expiresAt > now) ranks.set(id, cached.assignment)
    else missing.push(id)
  }
  if (!missing.length) return ranks
  const season = await getDisplaySeason(db)
  const resolved = new Map<string, CurrentRankAssignment | null>()
  if (season?.publicReadsEnabled)
    for (let offset = 0; offset < missing.length; offset += PREVIEW_BATCH_SIZE)
      for (const rank of await previewOverallDivisionRanks(db, missing.slice(offset, offset + PREVIEW_BATCH_SIZE), now))
        resolved.set(rank.playerId, heldRankAssignment(rank))
  for (const id of missing) {
    const assignment = resolved.get(id) ?? null
    cache.set(id, { assignment, expiresAt: now + HELD_RANK_CACHE_TTL_MS })
    ranks.set(id, assignment)
  }
  return ranks
}

export function clearHeldRankCache(kv: KVNamespace): void {
  heldRankCacheByNamespace.delete(kv)
}

function heldRankAssignment(
  rank: Awaited<ReturnType<typeof previewOverallDivisionRanks>>[number],
): CurrentRankAssignment {
  return {
    tier: rank.band?.tier ?? 'tier5',
    sourceMode: rank.sourceMode,
    divisionMinimum: rank.band?.minimum ?? null,
    policyVersion: rank.policyVersion,
    ...(rank.band ? {} : { unranked: true }),
    ...(rank.overallRating != null ? { overallRating: rank.overallRating } : {}),
  }
}

function heldRankCache(kv: KVNamespace): Map<string, CachedHeldRank> {
  let cache = heldRankCacheByNamespace.get(kv)
  if (!cache) heldRankCacheByNamespace.set(kv, (cache = new Map()))
  return cache
}
