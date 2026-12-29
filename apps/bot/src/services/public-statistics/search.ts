import type { Database } from '@civup/db'
import type { PublicPlayerSearchPage } from '@civup/session/public-statistics'
import { sql } from 'drizzle-orm'
import { players } from '@civup/db'
import { PublicStatisticsError } from './query.ts'

export const PLAYER_SEARCH_MIN_LENGTH = 2
export const PLAYER_SEARCH_MAX_LENGTH = 32
export const PLAYER_SEARCH_LIMIT = 8

/** Players whose display name starts with `query`, through `players_display_name_nocase`. */
export function buildPublicPlayerSearchQuery(db: Database, query: string) {
  return (
    db
      .select({ playerId: players.id, displayName: players.displayName, avatarUrl: players.avatarUrl })
      .from(players)
      // The table also holds synthetic players, and public pages accept only Discord IDs.
      // U+10FFFF is the highest code point, so it sorts after every character that can follow the prefix.
      .where(
        sql`${players.displayName} COLLATE NOCASE >= ${query} AND ${players.displayName} COLLATE NOCASE < ${`${query}\u{10FFFF}`}
          AND length(${players.id}) BETWEEN 1 AND 20 AND ${players.id} NOT GLOB '*[^0-9]*'`,
      )
      .orderBy(sql`${players.displayName} COLLATE NOCASE`, players.id)
      .limit(PLAYER_SEARCH_LIMIT)
  )
}

export async function searchPublicPlayers(db: Database, raw: string): Promise<PublicPlayerSearchPage> {
  const query = raw.trim()
  const length = [...query].length
  if (length < PLAYER_SEARCH_MIN_LENGTH)
    throw new PublicStatisticsError('Enter at least two characters of a player name.')
  if (length > PLAYER_SEARCH_MAX_LENGTH) throw new PublicStatisticsError('Enter 32 characters or fewer.')
  return { query, items: await buildPublicPlayerSearchQuery(db, query) }
}
