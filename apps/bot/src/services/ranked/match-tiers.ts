import type { Database } from '@civup/db'
import { and, eq, inArray } from 'drizzle-orm'
import { divisionRankStates } from '@civup/db'
import { divisionAssignment } from './division-projection.ts'
import { loadHeldRanks } from './player-ranks.ts'
import { resolveRankGuildId } from './rank-source.ts'
import { getRankedRoleConfig } from './roles.ts'

/** Reports record the participants' assigned ranks even while KV delivery is pending. */
export async function loadMatchOpponentTiers(
  db: Database,
  kv: KVNamespace,
  lobbyGuildId: string | null | undefined,
  playerIds: readonly string[],
): Promise<Map<string, string>> {
  if (!playerIds.length) return new Map()
  const ids = [...new Set(playerIds)]
  const guildId = await resolveRankGuildId(db, kv, lobbyGuildId)
  if (guildId && (await getRankedRoleConfig(kv, guildId)).divisionPolicy) {
    const rows = await db
      .select()
      .from(divisionRankStates)
      .where(and(eq(divisionRankStates.guildId, guildId), inArray(divisionRankStates.playerId, ids)))
    return new Map(
      rows.flatMap(row => {
        const assignment = divisionAssignment(row)
        return assignment && !assignment.unranked ? [[row.playerId, assignment.tier]] : []
      }),
    )
  }
  const held = await loadHeldRanks(db, kv, ids)
  return new Map(
    ids.flatMap(id => {
      const assignment = held.get(id)
      return assignment && !assignment.unranked ? [[id, assignment.tier]] : []
    }),
  )
}
