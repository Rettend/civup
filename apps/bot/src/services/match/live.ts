import { and, desc, eq, inArray, or, sql } from 'drizzle-orm'
import { createDb, matches, matchParticipants } from '@civup/db'

function canQueryLiveMatches(db: D1Database | null | undefined): boolean {
  return db != null && typeof (db as { prepare?: unknown }).prepare === 'function'
}

export async function findBlockingDraftMatchIdsForPlayers(
  db: ReturnType<typeof createDb>,
  playerIds: string[],
): Promise<Map<string, string>> {
  const uniquePlayerIds = [...new Set(playerIds)]
  if (uniquePlayerIds.length === 0) return new Map()

  // CROSS JOIN makes SQLite start from the few live matches, not from each player's whole history.
  const rows = await db
    .select({ playerId: matchParticipants.playerId, matchId: matchParticipants.matchId })
    .from(matches)
    .crossJoin(matchParticipants)
    .where(
      and(
        eq(matchParticipants.matchId, matches.id),
        inArray(matches.status, ['drafting', 'active']),
        inArray(matchParticipants.playerId, uniquePlayerIds),
        or(eq(matches.status, 'drafting'), sql`json_extract(${matches.draftData}, '$.completedAt') is null`),
      ),
    )
    .orderBy(desc(matches.createdAt))

  const blockingMatchIdByPlayerId = new Map<string, string>()
  for (const row of rows) {
    if (!blockingMatchIdByPlayerId.has(row.playerId)) blockingMatchIdByPlayerId.set(row.playerId, row.matchId)
  }
  return blockingMatchIdByPlayerId
}

/** Returns null when the lookup is unavailable. */
export async function findPersistedBlockingDraftMatchIdsForPlayers(
  db: D1Database | null | undefined,
  playerIds: string[],
): Promise<Map<string, string> | null> {
  if (playerIds.length === 0) return new Map()
  if (!db || !canQueryLiveMatches(db)) return null

  try {
    return await findBlockingDraftMatchIdsForPlayers(createDb(db), playerIds)
  } catch (error) {
    console.error('Failed to verify blocking draft matches from D1:', error)
    return null
  }
}

export async function findPersistedLiveMatchIds(
  db: D1Database | null | undefined,
  matchIds: string[],
): Promise<Set<string> | null> {
  const uniqueMatchIds = [...new Set(matchIds.filter(matchId => matchId.length > 0))]
  if (uniqueMatchIds.length === 0) return new Set()
  if (!db || !canQueryLiveMatches(db)) return null

  const placeholders = uniqueMatchIds.map(() => '?').join(', ')

  try {
    const response = await db
      .prepare(`
      SELECT id
      FROM matches
      WHERE id IN (${placeholders})
        AND status IN ('drafting', 'active')
    `)
      .bind(...uniqueMatchIds)
      .all<{ id?: unknown }>()

    const liveMatchIds = new Set<string>()
    for (const row of response.results ?? []) {
      if (typeof row.id !== 'string') continue
      liveMatchIds.add(row.id)
    }

    return liveMatchIds
  } catch (error) {
    console.error('Failed to verify live match ids from D1:', error)
    return null
  }
}
