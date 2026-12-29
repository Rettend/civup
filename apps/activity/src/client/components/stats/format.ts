import type { MatchRating, PublicMatch } from '../../client/public-data'
import { formatMapVoteResultTitle, redDeathLeaderMap } from '@civup/game'
import { t } from '../../client/i18n'
import { locale } from '../../client/preferences'
import { formatStatistic } from '../../client/StatisticsChart'
import { publicLeader } from '../../client/StatisticsIdentity'

export type MatchPlayer = PublicMatch['participants'][number]
export type ResultKind = 'win' | 'loss' | 'place' | 'none'

export function signed(value: number) {
  return `${value > 0 ? '+' : ''}${formatStatistic(value)}`
}

export function matchTime(match: PublicMatch) {
  return match.completedAt ?? match.createdAt
}

export function exactDate(value: number) {
  return new Intl.DateTimeFormat(locale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))
}

export function shortDate(value: number) {
  return new Intl.DateTimeFormat(locale(), { day: 'numeric', month: 'short' }).format(new Date(value))
}

const units: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 31_536_000_000],
  ['month', 2_592_000_000],
  ['week', 604_800_000],
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
]
export function timeAgo(value: number, now = Date.now()) {
  const elapsed = value - now
  const format = new Intl.RelativeTimeFormat(locale(), { numeric: 'auto' })
  for (const [unit, size] of units)
    if (Math.abs(elapsed) >= size) return format.format(Math.round(elapsed / size), unit)
  return format.format(0, 'minute')
}

const englishOrdinals: Record<string, string> = { one: 'st', two: 'nd', few: 'rd', other: 'th' }
export function ordinal(value: number) {
  if (!locale().startsWith('en')) return `#${formatStatistic(value)}`
  return `${value}${englishOrdinals[new Intl.PluralRules('en', { type: 'ordinal' }).select(value)]}`
}

export function winRate(wins: number, games: number) {
  return games > 0 ? (wins / games) * 100 : null
}

export function isFfa(match: PublicMatch) {
  return match.gameMode === 'ffa'
}

export function matchMapName(match: PublicMatch) {
  return match.resolvedMap ? formatMapVoteResultTitle(match.resolvedMap.mapType, match.resolvedMap.mapScript) : null
}

export function playTypeName(value: PublicMatch['playType']) {
  return value === 'ranked' ? t('stats_ranked') : value === 'normal' ? t('stats_normal') : null
}

/** "2v2 Ranked", without guessing an unknown play type. */
export function modeLine(match: PublicMatch) {
  return [match.modeLabel, playTypeName(match.playType)].filter(Boolean).join(' ')
}

/** Teams in team order, or one group per FFA player ordered by placement. */
export function matchTeams(match: PublicMatch): MatchPlayer[][] {
  if (isFfa(match)) {
    return [...match.participants]
      .sort((a, b) => (a.placement ?? Number.MAX_SAFE_INTEGER) - (b.placement ?? Number.MAX_SAFE_INTEGER))
      .map(player => [player])
  }
  const groups = new Map<number | string, MatchPlayer[]>()
  for (const player of match.participants) {
    const key = player.team ?? player.playerId
    groups.set(key, [...(groups.get(key) ?? []), player])
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (typeof a === 'number' && typeof b === 'number' ? a - b : 0))
    .map(([, players]) => players)
}

export function teamName(team: number) {
  return `${t('stats_team')} ${formatStatistic(team + 1)}`
}

/** Result from one player's point of view, or the winner for spectators. */
export function matchResult(match: PublicMatch, playerId?: string | null): { kind: ResultKind; label: string } {
  const player = playerId ? match.participants.find(value => value.playerId === playerId) : undefined
  if (player?.placement != null) {
    if (isFfa(match)) {
      return {
        kind: player.placement === 1 ? 'win' : 'place',
        label: `${ordinal(player.placement)} ${t('stats_of')} ${formatStatistic(match.participants.length)}`,
      }
    }
    return player.placement === 1
      ? { kind: 'win', label: t('stats_victory') }
      : { kind: 'loss', label: t('stats_defeat') }
  }
  const winner = match.participants.find(value => value.placement === 1)
  if (!winner) return { kind: 'none', label: '' }
  return {
    kind: 'none',
    label: `${!isFfa(match) && winner.team != null ? teamName(winner.team) : winner.displayName} ${t('stats_won')}`,
  }
}

/** Leader or Red Death faction, or null when the ID is unknown. */
export function leaderInfo(id: string | null | undefined, version?: string | null) {
  if (!id) return null
  return publicLeader(id, version === 'beta' ? 'beta' : 'live') ?? redDeathLeaderMap.get(id) ?? null
}

/** True when the match has a recording. Match rows will say so in `analysis.status`; builds imply it too. */
export function matchRecorded(match: PublicMatch) {
  return (
    (match.analysis.status as string) === 'available' ||
    match.participants.some(player => (player as { build?: unknown }).build)
  )
}

export function ratingReady(rating: MatchRating): rating is MatchRating & { delta: number } {
  return rating.ready && rating.delta != null && rating.system != null
}
