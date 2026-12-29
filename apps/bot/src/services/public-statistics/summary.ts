import type { MatchQuery } from './query.ts'
import type { Database } from '@civup/db'
import type { PublicMatchSummary, PublicMatchSummaryMode } from '@civup/session/public-statistics'
import type { SQL } from 'drizzle-orm'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { matches, matchParticipants } from '@civup/db'
import { getStoredGameModeContext } from '../match/draft-data.ts'
import { resolveSeasonSelection } from '../season/selection.ts'
import { participantLineupConditions, publicSeason, PublicStatisticsError } from './query.ts'
import { playTypeCondition } from './rating-mode.ts'

const SUMMARY_MATCH_LIMIT = 2000
const SUMMARY_LEADER_LIMIT = 5
const opponent = alias(matchParticipants, 'opponent')
const finishedAt = sql<number>`coalesce(${matches.completedAt}, ${matches.createdAt})`

export async function summarizePlayerMatches(db: Database, query: MatchQuery): Promise<PublicMatchSummary> {
  if (!query.playerId) throw new PublicStatisticsError('Choose a player.')
  const selected = await resolveSeasonSelection(db, query.season)
  const seasonId = selected.season?.id ?? null
  const bestOpponentPlacement: SQL<number | null> = query.againstIds.length
    ? sql`(select min(${opponent.placement}) from ${matchParticipants} as ${sql.identifier('opponent')} where ${opponent.matchId} = ${matchParticipants.matchId} and ${inArray(opponent.playerId, query.againstIds)})`
    : sql<number | null>`null`
  const rows = await db
    .select({
      gameMode: matches.gameMode,
      draftData: matches.draftData,
      team: matchParticipants.team,
      placement: matchParticipants.placement,
      civId: matchParticipants.civId,
      finishedAt,
      bestOpponentPlacement,
    })
    .from(matchParticipants)
    .innerJoin(matches, eq(matches.id, matchParticipants.matchId))
    .where(
      and(
        eq(matchParticipants.playerId, query.playerId),
        eq(matches.status, 'completed'),
        seasonId ? eq(matches.seasonId, seasonId) : undefined,
        query.mode === 'all' ? undefined : eq(matches.gameMode, query.mode),
        query.leaderId ? eq(matchParticipants.civId, query.leaderId) : undefined,
        playTypeCondition(query.playType),
        query.from == null ? undefined : sql`${finishedAt} >= ${query.from}`,
        query.to == null ? undefined : sql`${finishedAt} <= ${query.to}`,
        ...participantLineupConditions(
          matchParticipants.matchId,
          matchParticipants.team,
          query.withIds,
          query.againstIds,
        ),
      ),
    )
    .orderBy(desc(finishedAt), desc(matches.id))
    .limit(SUMMARY_MATCH_LIMIT + 1)

  const captured = rows.slice(0, SUMMARY_MATCH_LIMIT)
  const modes = new Map<string, PublicMatchSummaryMode>()
  const leaders = new Map<string, { games: number; wins: number }>()
  let wins = 0
  let losses = 0
  for (const row of captured) {
    const win =
      row.placement == null
        ? null
        : row.team == null && query.againstIds.length > 0
          ? row.bestOpponentPlacement == null
            ? null
            : row.placement < row.bestOpponentPlacement
          : row.placement === 1
    if (win === true) wins += 1
    else if (win === false) losses += 1
    const modeLabel = getStoredGameModeContext(row.gameMode, row.draftData)?.label ?? row.gameMode
    const mode = modes.get(row.gameMode) ?? { mode: row.gameMode, modeLabel, games: 0, wins: 0, losses: 0 }
    mode.games += 1
    if (win === true) mode.wins += 1
    else if (win === false) mode.losses += 1
    modes.set(row.gameMode, mode)
    if (row.civId) {
      const leader = leaders.get(row.civId) ?? { games: 0, wins: 0 }
      leader.games += 1
      if (win === true) leader.wins += 1
      leaders.set(row.civId, leader)
    }
  }
  const decided = wins + losses
  return {
    season: publicSeason(selected, query.season),
    games: captured.length,
    wins,
    losses,
    winRate: decided > 0 ? (wins / decided) * 100 : null,
    byMode: [...modes.values()].sort((a, b) => b.games - a.games || a.mode.localeCompare(b.mode)),
    leaders: [...leaders.entries()]
      .sort(([aId, a], [bId, b]) => b.games - a.games || b.wins - a.wins || aId.localeCompare(bId))
      .slice(0, SUMMARY_LEADER_LIMIT)
      .map(([leaderId, leader]) => ({ leaderId, games: leader.games, wins: leader.wins })),
    firstAt: captured.at(-1)?.finishedAt ?? null,
    lastAt: captured[0]?.finishedAt ?? null,
    truncated: rows.length > SUMMARY_MATCH_LIMIT,
  }
}
