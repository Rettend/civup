import type { SelectedSeason } from '../season/ratings.ts'
import type { GameMode } from '@civup/game'
import type { PublicSeason, PublicPlayTypeFilter } from '@civup/session/public-statistics'
import type { AnyColumn, SQL } from 'drizzle-orm'
import { sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { matchParticipants } from '@civup/db'
import { parseGameMode } from '@civup/game'
import { parseSeasonSelection } from '../season/selection.ts'

export class PublicStatisticsError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 503 = 400,
  ) {
    super(message)
  }
}

export interface StatisticsFilter {
  season: ReturnType<typeof parseSeasonSelection>
  mode: 'all' | GameMode
  playType?: PublicPlayTypeFilter
}

export interface MatchQuery extends StatisticsFilter {
  playerId?: string
  leaderId?: string
  withIds: string[]
  againstIds: string[]
  from?: number
  to?: number
  limit: number
  cursor?: string
}

const MAX_LINEUP_PLAYERS = 5
const lineup = alias(matchParticipants, 'lineup')

/** With needs the same team; Against needs another team, or any team in FFA. */
export function participantLineupConditions(
  matchId: SQL | AnyColumn,
  team: SQL | AnyColumn,
  withIds: readonly string[],
  againstIds: readonly string[],
): SQL[] {
  const against = againstIds.map(
    id =>
      sql`exists (select 1 from ${matchParticipants} as ${sql.identifier('lineup')} where ${lineup.matchId} = ${matchId} and ${lineup.playerId} = ${id} and (${team} is null or ${lineup.team} is null or ${lineup.team} <> ${team}))`,
  )
  if (withIds.length === 0) return against
  return [
    sql`${team} is not null`,
    ...withIds.map(
      id =>
        sql`exists (select 1 from ${matchParticipants} as ${sql.identifier('lineup')} where ${lineup.matchId} = ${matchId} and ${lineup.playerId} = ${id} and ${lineup.team} = ${team})`,
    ),
    ...against,
  ]
}

export function validateQuery(query: Record<string, string[]>, allowed: readonly string[]) {
  if (Object.entries(query).some(([key, values]) => !allowed.includes(key) || values.length !== 1))
    throw new PublicStatisticsError('Choose supported filters once each.')
}

export function statisticsFilter(query: Record<string, string>): StatisticsFilter {
  let season: StatisticsFilter['season']
  try {
    season = parseSeasonSelection(query.season)
  } catch {
    throw new PublicStatisticsError('Choose Current, All time, or a season number.')
  }
  const mode = query.mode === undefined || query.mode === 'all' ? 'all' : parseGameMode(query.mode)
  if (!mode) throw new PublicStatisticsError('Choose a supported match mode.')
  const playType = query.playType ?? 'all'
  if (playType !== 'all' && playType !== 'normal' && playType !== 'ranked')
    throw new PublicStatisticsError('Choose All, Normal, or Ranked matches.')
  return { season, mode, playType }
}

export function boundedInteger(value: string | undefined, fallback: number, min: number, max: number) {
  if (value === undefined) return fallback
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < min || Number(value) > max)
    throw new PublicStatisticsError(`Choose a number from ${min} to ${max}.`)
  return Number(value)
}

export function publicId(value: string, kind: 'player' | 'match' | 'leader') {
  const valid = kind === 'player' ? /^\d{1,20}$/.test(value) : /^[a-z0-9_-]{1,128}$/i.test(value)
  if (!valid) throw new PublicStatisticsError(`Choose a valid ${kind}.`)
  return value
}

export function publicSeason(selected: SelectedSeason, selection: StatisticsFilter['season']): PublicSeason {
  return {
    selection,
    id: selected.season?.id ?? null,
    number: selected.season?.seasonNumber ?? null,
    label: selected.label,
  }
}

export function matchQuery(query: Record<string, string>): MatchQuery {
  const from = query.from === undefined ? undefined : boundedInteger(query.from, 0, 0, 8_640_000_000_000_000)
  const to = query.to === undefined ? undefined : boundedInteger(query.to, 0, 0, 8_640_000_000_000_000)
  if (from != null && to != null && from > to)
    throw new PublicStatisticsError('Choose an end date after the start date.')
  if (query.cursor != null && query.cursor.length > 2048) throw new PublicStatisticsError('Choose a valid match page.')
  const playerId = query.playerId === undefined ? undefined : publicId(query.playerId, 'player')
  const withIds = lineupIds(query.with)
  const againstIds = lineupIds(query.against)
  if ((withIds.length > 0 || againstIds.length > 0) && playerId === undefined)
    throw new PublicStatisticsError('Choose a player before filtering by teammates or opponents.')
  if (withIds.length > MAX_LINEUP_PLAYERS || againstIds.length > MAX_LINEUP_PLAYERS)
    throw new PublicStatisticsError('Choose up to 5 teammates and 5 opponents.')
  if (
    (playerId !== undefined && (withIds.includes(playerId) || againstIds.includes(playerId))) ||
    new Set([...withIds, ...againstIds]).size !== withIds.length + againstIds.length
  )
    throw new PublicStatisticsError('Choose different players for teammates and opponents.')
  return {
    ...statisticsFilter(query),
    playerId,
    leaderId: query.leaderId === undefined ? undefined : publicId(query.leaderId, 'leader'),
    withIds,
    againstIds,
    from,
    to,
    limit: boundedInteger(query.limit, 20, 1, 50),
    cursor: query.cursor,
  }
}

function lineupIds(value: string | undefined): string[] {
  return value === undefined || value === '' ? [] : value.split(',').map(id => publicId(id, 'player'))
}
