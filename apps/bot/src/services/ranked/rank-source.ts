import type { Database } from '@civup/db'
import { desc, eq } from 'drizzle-orm'
import { divisionRankPolicies } from '@civup/db'

const RANK_SOURCE_CACHE_TTL_MS = 60_000
const cacheByNamespace = new WeakMap<KVNamespace, { guildId: string | null; expiresAt: number }>()

/**
 * The server whose rank setup gives a lobby's ranks. A lobby made from Discord keeps its own server. Any other lobby
 * uses the shared ladder: the server with the deployment's active division policy. Null means each player's rank is
 * the one their RP holds.
 */
export async function resolveRankGuildId(
  db: Database | null | undefined,
  kv: KVNamespace,
  lobbyGuildId: string | null | undefined,
  now = Date.now(),
): Promise<string | null> {
  if (lobbyGuildId) return lobbyGuildId
  if (!db) return null
  const cached = cacheByNamespace.get(kv)
  if (cached && cached.expiresAt > now) return cached.guildId
  const [policy] = await db
    .select({ guildId: divisionRankPolicies.guildId })
    .from(divisionRankPolicies)
    .where(eq(divisionRankPolicies.phase, 'active'))
    .orderBy(desc(divisionRankPolicies.updatedAt))
    .limit(1)
  const guildId = policy?.guildId ?? null
  cacheByNamespace.set(kv, { guildId, expiresAt: now + RANK_SOURCE_CACHE_TTL_MS })
  return guildId
}

export function clearRankSourceCache(kv: KVNamespace): void {
  cacheByNamespace.delete(kv)
}
