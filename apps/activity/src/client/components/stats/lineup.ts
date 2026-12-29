import type { LineupKey, PlayerIdentity, PublicMatch, StatisticsSearch } from '../../client/public-data'
import type { PublicPlayerSummaryPage } from '@civup/session/public-statistics'
import { createSignal } from 'solid-js'
import { addLineupPlayer, readPublic, searchValue } from '../../client/public-data'
import { profileHref } from './Identity'

/** The filters a match list keeps when it opens the head-to-head view of the same player. */
const KEPT_FILTERS = ['mode', 'season', 'playType', 'leaderId', 'from', 'to', 'with', 'against'] as const

/**
 * Whether `playerId` was the owner's teammate or opponent in this match, as the match filters count it: the same team
 * is With, another team or no team (FFA) is Against. Null for the owner and for players who aren't in the match.
 */
export function lineupRelation(
  match: Pick<PublicMatch, 'participants'>,
  ownerId: string | null | undefined,
  playerId: string,
): LineupKey | null {
  if (!ownerId || playerId === ownerId) return null
  const owner = match.participants.find(player => player.playerId === ownerId)
  const other = match.participants.find(player => player.playerId === playerId)
  if (!owner || !other) return null
  if (owner.team == null || other.team == null) return 'against'
  return owner.team === other.team ? 'with' : 'against'
}

/** The owner's Matches tab with `playerId` added as a teammate or opponent, keeping the other match filters. */
export function lineupHref(ownerId: string, search: StatisticsSearch, key: LineupKey, playerId: string) {
  const query = new URLSearchParams()
  for (const name of KEPT_FILTERS) {
    const value = searchValue(search, name)
    if (value) query.set(name, value)
  }
  const lineup = addLineupPlayer(search, key, playerId, ownerId)
  for (const name of ['with', 'against'] as const) {
    if (lineup[name]) query.set(name, lineup[name])
    else query.delete(name)
  }
  const value = query.toString().replaceAll('%2C', ',')
  return profileHref(ownerId, 'matches', value ? `?${value}` : '')
}

const [known, setKnown] = createSignal<Readonly<Record<string, PlayerIdentity>>>({})

/** Names and avatars for the chosen teammates and opponents, so their chips don't wait for a read. */
export function rememberPlayers(players: readonly PlayerIdentity[]) {
  const current = known()
  const fresh = players.filter(player => {
    const saved = current[player.playerId]
    return !saved || saved.displayName !== player.displayName || saved.avatarUrl !== player.avatarUrl
  })
  if (!fresh.length) return
  setKnown(previous => ({
    ...previous,
    ...Object.fromEntries(
      fresh.map(({ playerId, displayName, avatarUrl }) => [playerId, { playerId, displayName, avatarUrl }]),
    ),
  }))
}

export const knownPlayer = (playerId: string) => known()[playerId] ?? null

/** Names and avatars for up to ten players. The batched player read is the smallest one that returns them by ID. */
export async function readPlayerIdentities(ids: readonly string[], signal: AbortSignal): Promise<PlayerIdentity[]> {
  if (!ids.length) return []
  const result = await readPublic<PublicPlayerSummaryPage>(
    `/players?ids=${ids.map(encodeURIComponent).join(',')}&mode=duel&season=current`,
    signal,
  )
  return result.status === 'ready' ? result.data.items.map(item => item.player) : []
}
