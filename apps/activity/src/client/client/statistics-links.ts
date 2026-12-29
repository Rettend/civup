import { redDeathLeaderMap } from '@civup/game'
import { locale } from './preferences'

export function statisticDate(value: number) {
  return new Intl.DateTimeFormat(locale(), { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(value))
}

/** Red Death factions have no player-on-leader page, so they open the player's filtered matches. */
export function playerLeaderHref(playerId: string, leaderId: string | null, query: string) {
  if (leaderId && redDeathLeaderMap.has(leaderId)) {
    const filters = new URLSearchParams(query)
    filters.set('leaderId', leaderId)
    filters.delete('playerId')
    return `/p/${encodeURIComponent(playerId)}/matches?${filters}`
  }
  return `/p/${encodeURIComponent(playerId)}/leaders/${encodeURIComponent(leaderId ?? '')}${query}`
}
