import type { StoredMatchAnalysis } from '../player-summary/projection.ts'
import type { MatchQuery } from './query.ts'
import type { Database } from '@civup/db'
import type { PublicRatingSnapshot } from '@civup/rating'
import type {
  PublicBuildSummary,
  PublicMatch,
  PublicMatchPage,
  PublicMatchRating,
} from '@civup/session/public-statistics'
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import { PARTICIPANT_SUMMARY_VERSION } from '@civup/analyzer/postgame'
import { matches, matchParticipants, playerMatchResults, players, sessionDirectory, tournamentMatches } from '@civup/db'
import { displayRating, visiblePublicRating } from '@civup/rating'
import { getStoredGameModeContext } from '../match/draft-data.ts'
import { hydrateModeRatingSnapshotsFromEvents } from '../match/rating-events.ts'
import { resolveSeasonSelection } from '../season/selection.ts'
import { publicMatchContext } from './context.ts'
import { participantLineupConditions, PublicStatisticsError, publicSeason } from './query.ts'
import { playTypeCondition } from './rating-mode.ts'

const matchColumns = {
  id: sql<string>`${matches.id}`,
  gameMode: sql<string>`${matches.gameMode}`,
  seasonId: sql<string | null>`${matches.seasonId}`,
  createdAt: sql<number>`${matches.createdAt}`,
  completedAt: sql<number | null>`${matches.completedAt}`,
  legacy: sql<boolean>`${matches.isOld}`.mapWith(matches.isOld),
  draftData: sql<string | null>`${matches.draftData}`,
  tournament: sql<boolean>`exists(select 1 from ${tournamentMatches} where ${tournamentMatches.matchId} = ${matches.id} or ${tournamentMatches.sessionId} = ${matches.id})`,
}
type MatchRow = Awaited<ReturnType<typeof loadMatchRows>>[number]
const finishedAt = sql<number>`coalesce(${matches.completedAt}, ${matches.createdAt})`

export async function listPublicMatches(db: Database, query: MatchQuery): Promise<PublicMatchPage> {
  const selected = await resolveSeasonSelection(db, query.season)
  const scope = JSON.stringify([
    selected.season?.id ?? null,
    query.season,
    query.mode,
    query.playerId ?? null,
    query.leaderId ?? null,
    query.from ?? null,
    query.to ?? null,
    query.playType ?? 'all',
    query.withIds.join(','),
    query.againstIds.join(','),
  ])
  const cursor = query.cursor ? decodeCursor(query.cursor, scope) : null
  const rows = await buildPublicMatchListQuery(db, query, selected.season?.id ?? null, cursor)
  const page = rows.slice(0, query.limit)
  const last = page.at(-1)
  return {
    items: await enrichMatches(db, page),
    nextCursor:
      rows.length > query.limit && last ? encodeCursor(scope, last.completedAt ?? last.createdAt, last.id) : null,
    season: publicSeason(selected, query.season),
  }
}

export function buildPublicMatchListQuery(
  db: Database,
  query: MatchQuery,
  seasonId: string | null,
  cursor: { at: number; id: string } | null = null,
) {
  const candidates =
    query.playerId || query.leaderId
      ? db
          .selectDistinct({
            matchId: sql<string>`${matchParticipants.matchId}`.as('match_id'),
            team: query.playerId
              ? sql<number | null>`${matchParticipants.team}`.as('team')
              : sql<null>`null`.as('team'),
          })
          .from(
            sql`${matchParticipants} indexed by ${sql.identifier(query.playerId ? 'match_participants_player_id_idx' : 'match_participants_leader_match_idx')}`,
          )
          .where(
            and(
              query.playerId ? eq(matchParticipants.playerId, query.playerId) : undefined,
              query.leaderId ? eq(matchParticipants.civId, query.leaderId) : undefined,
            ),
          )
          .as('candidates')
      : null
  // CROSS JOIN pins the indexed participant selection before match lookups, even for empty/rare histories.
  return db
    .select(matchColumns)
    .from(candidates ? sql`${candidates} cross join ${matches}` : matches)
    .where(
      and(
        eq(matches.status, 'completed'),
        seasonId ? eq(matches.seasonId, seasonId) : undefined,
        query.mode === 'all' ? undefined : eq(matches.gameMode, query.mode),
        candidates ? eq(matches.id, candidates.matchId) : undefined,
        playTypeCondition(query.playType),
        query.from == null ? undefined : sql`${finishedAt} >= ${query.from}`,
        query.to == null ? undefined : sql`${finishedAt} <= ${query.to}`,
        cursor
          ? sql`(${finishedAt} < ${cursor.at} or (${finishedAt} = ${cursor.at} and ${matches.id} < ${cursor.id}))`
          : undefined,
        candidates
          ? and(
              ...participantLineupConditions(
                matches.id,
                sql`${sql.identifier('candidates')}.${sql.identifier('team')}`,
                query.withIds,
                query.againstIds,
              ),
            )
          : undefined,
      ),
    )
    .orderBy(desc(finishedAt), desc(matches.id))
    .limit(query.limit + 1)
}

async function loadMatchRows(db: Database, matchId: string) {
  return db
    .select(matchColumns)
    .from(matches)
    .where(and(eq(matches.id, matchId), eq(matches.status, 'completed')))
    .limit(1)
}

export async function getPublicMatch(db: Database, matchId: string): Promise<PublicMatch> {
  let rows = await loadMatchRows(db, matchId)
  if (!rows.length) {
    const [alias] = await db
      .select({ matchId: sessionDirectory.matchId })
      .from(sessionDirectory)
      .where(eq(sessionDirectory.sessionId, matchId))
      .limit(1)
    if (alias?.matchId && alias.matchId !== matchId) rows = await loadMatchRows(db, alias.matchId)
  }
  if (!rows.length) throw new PublicStatisticsError('Match not found.', 404)
  return (await enrichMatches(db, rows))[0]!
}

async function enrichMatches(db: Database, rows: MatchRow[]): Promise<PublicMatch[]> {
  if (!rows.length) return []
  const byId = new Map(rows.map(row => [row.id, row]))
  const contexts = new Map(rows.map(row => [row.id, getStoredGameModeContext(row.gameMode, row.draftData)]))
  const participants = await db
    .select({
      matchId: matchParticipants.matchId,
      playerId: matchParticipants.playerId,
      displayName: players.displayName,
      avatarUrl: players.avatarUrl,
      leaderId: matchParticipants.civId,
      team: matchParticipants.team,
      placement: matchParticipants.placement,
      ratingBeforeMu: matchParticipants.ratingBeforeMu,
      ratingBeforeSigma: matchParticipants.ratingBeforeSigma,
      ratingAfterMu: matchParticipants.ratingAfterMu,
      ratingAfterSigma: matchParticipants.ratingAfterSigma,
      analysisJson: playerMatchResults.analysisJson,
    })
    .from(matchParticipants)
    .leftJoin(players, eq(players.id, matchParticipants.playerId))
    .leftJoin(
      playerMatchResults,
      and(
        eq(playerMatchResults.matchId, matchParticipants.matchId),
        eq(playerMatchResults.playerId, matchParticipants.playerId),
      ),
    )
    .where(
      inArray(
        matchParticipants.matchId,
        rows.map(row => row.id),
      ),
    )
    .orderBy(asc(matchParticipants.placement), asc(matchParticipants.team), asc(matchParticipants.playerId))
    .limit(1201)
  if (participants.length > 1200) throw new PublicStatisticsError('These matches are not ready to display.', 503)
  const hydrated = await hydrateModeRatingSnapshotsFromEvents(
    db,
    participants.map(row => {
      const match = byId.get(row.matchId)!
      return Object.assign(row, { gameMode: match.gameMode, draftData: match.draftData })
    }),
  )
  const byMatch = new Map<string, PublicMatch['participants']>()
  for (const row of hydrated) {
    const match = byId.get(row.matchId)!
    const list = byMatch.get(row.matchId) ?? []
    list.push({
      playerId: row.playerId,
      displayName: row.displayName ?? row.playerId,
      avatarUrl: row.avatarUrl,
      leaderId: row.leaderId,
      team: row.team,
      placement: row.placement,
      rating: publicMatchRating(row, !!match.tournament || !contexts.get(match.id)?.leaderboardMode),
      build: storedBuild(row.analysisJson),
    })
    byMatch.set(row.matchId, list)
  }
  return rows.map(row => ({
    id: row.id,
    gameMode: row.gameMode,
    modeLabel: contexts.get(row.id)?.label ?? row.gameMode,
    seasonId: row.seasonId,
    createdAt: row.createdAt,
    completedAt: row.completedAt,
    legacy: row.legacy,
    tournament: !!row.tournament,
    ...publicMatchContext(
      row.draftData,
      (byMatch.get(row.id) ?? []).map(player => player.playerId),
      (byMatch.get(row.id) ?? []).filter(player => player.placement === 1).map(player => player.playerId),
    ),
    participants: byMatch.get(row.id) ?? [],
    analysis: {
      status: (byMatch.get(row.id) ?? []).some(player => player.build)
        ? ('available' as const)
        : ('unavailable' as const),
    },
  }))
}

/** The build from a player's match row; null without a recorded analysis or for an older summary format. */
function storedBuild(analysisJson: string | null): PublicBuildSummary | null {
  if (!analysisJson) return null
  const analysis = JSON.parse(analysisJson) as StoredMatchAnalysis
  return analysis.v === PARTICIPANT_SUMMARY_VERSION ? analysis.build : null
}

export function publicMatchRating(
  row: PublicRatingSnapshot & {
    provisional?: boolean
    ratingBeforeMu: number | null
    ratingBeforeSigma: number | null
    ratingAfterMu: number | null
    ratingAfterSigma: number | null
  },
  unranked: boolean,
): PublicMatchRating {
  const empty: PublicMatchRating = { system: null, before: null, after: null, delta: null, ready: false }
  if (unranked) return empty
  if (row.ratingSystem === 'rp') {
    if (!row.publicRatingReady || row.publicRatingBefore == null || row.publicRatingAfter == null)
      return { ...empty, system: 'rp' }
    const before = visiblePublicRating(row.publicRatingBefore)
    const after = visiblePublicRating(row.publicRatingAfter)
    return {
      system: 'rp',
      before,
      after,
      delta: after - before,
      ready: true,
      ...(row.provisional != null ? { provisional: row.provisional } : {}),
    }
  }
  if (
    row.ratingBeforeMu == null ||
    row.ratingBeforeSigma == null ||
    row.ratingAfterMu == null ||
    row.ratingAfterSigma == null
  )
    return empty
  const before = Math.round(displayRating(row.ratingBeforeMu, row.ratingBeforeSigma))
  const after = Math.round(displayRating(row.ratingAfterMu, row.ratingAfterSigma))
  return { system: 'legacy', before, after, delta: after - before, ready: true }
}

function encodeCursor(scope: string, at: number, id: string) {
  return btoa(JSON.stringify({ v: 1, scope, at, id }))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}

function decodeCursor(value: string, scope: string): { at: number; id: string } {
  try {
    if (!/^[a-z0-9_-]+$/i.test(value)) throw new Error()
    const cursor = JSON.parse(atob(value.replaceAll('-', '+').replaceAll('_', '/')))
    if (
      cursor.v !== 1 ||
      cursor.scope !== scope ||
      !Number.isSafeInteger(cursor.at) ||
      cursor.at < 0 ||
      typeof cursor.id !== 'string' ||
      !/^[a-z0-9_-]{1,128}$/i.test(cursor.id)
    )
      throw new Error()
    return { at: cursor.at, id: cursor.id }
  } catch {
    throw new PublicStatisticsError('Choose a valid match page.')
  }
}
