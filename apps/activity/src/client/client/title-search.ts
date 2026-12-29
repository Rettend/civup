import type { PlayerIdentity, PublicMatch, PublicRead } from './public-data'
import type { SocialPlayer } from '@civup/session'
import type { PublicPlayerSearchPage } from '@civup/session/public-statistics'
import { createContext, useContext } from 'solid-js'
import { getLeaders, redDeathLeaders } from '@civup/game'
import { readPlayerIdentities } from '../components/stats/lineup'
import { nativeMatchPath } from './match-links'
import { readPublic } from './public-data'
import { socialServices } from './social-state'

/** Public player search returns at most this many players; merged results keep the same limit. */
export const PLAYER_RESULTS = 8
const LEADER_RESULTS = 5
const ACTION_RESULTS = 5
/** The signed-in social search only accepts Discord usernames. */
const USERNAME = /^[A-Za-z0-9_.]{2,32}$/

export interface SearchPlayer extends PlayerIdentity {
  username: string | null
}

export interface SearchServices {
  /** Players whose display name starts with the query. */
  players: (query: string, signal: AbortSignal) => Promise<PlayerIdentity[]>
  /** The signed-in username search. */
  socialPlayers: (query: string, signal: AbortSignal) => Promise<SocialPlayer[]>
  match: (id: string, signal: AbortSignal) => Promise<PublicRead<PublicMatch>>
  /** Names and avatars for up to ten player IDs; unknown players are left out. */
  identities?: (ids: readonly string[], signal: AbortSignal) => Promise<PlayerIdentity[]>
}

export const searchServices: SearchServices = {
  async players(query, signal) {
    const result = await readPublic<PublicPlayerSearchPage>(`/search/players?q=${encodeURIComponent(query)}`, signal)
    return result.status === 'ready' ? result.data.items : []
  },
  async socialPlayers(query, signal) {
    try {
      const page = await socialServices.get<{ items: SocialPlayer[] }>(
        `/api/social/players?q=${encodeURIComponent(query)}&limit=${PLAYER_RESULTS}`,
        signal,
      )
      return page.items
    } catch (error) {
      if (!signal.aborted) console.error('Username search failed', error)
      return []
    }
  },
  match: (id, signal) => readPublic<PublicMatch>(`/matches/${encodeURIComponent(id)}`, signal),
  identities: readPlayerIdentities,
}

export const SearchServicesContext = createContext<SearchServices>(searchServices)
export const useSearchServices = () => useContext(SearchServicesContext)

export const isUsernameQuery = (query: string) => USERNAME.test(query)

/** Public results first, then username matches that aren't already listed; one row per player. */
export function mergePlayers(
  found: readonly PlayerIdentity[],
  social: readonly SocialPlayer[],
  limit = PLAYER_RESULTS,
): SearchPlayer[] {
  const usernames = new Map(social.map(player => [player.playerId, player.username]))
  const rows = new Map<string, SearchPlayer>()
  for (const player of found) {
    if (!rows.has(player.playerId))
      rows.set(player.playerId, { ...player, username: usernames.get(player.playerId) ?? null })
  }
  for (const { playerId, displayName, avatarUrl, username } of social)
    if (!rows.has(playerId)) rows.set(playerId, { playerId, displayName, avatarUrl, username })
  return [...rows.values()].slice(0, limit)
}

const fold = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase()

const words = (value: string) =>
  fold(value)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)

/** Every query word starts some word of the text: "gen kh" finds "Genghis Khan". */
function matchesWords(query: string, text: string) {
  const wanted = words(query)
  const have = words(text)
  return wanted.length > 0 && wanted.every(word => have.some(candidate => candidate.startsWith(word)))
}

export interface SearchLeader {
  id: string
  name: string
  civilization: string | null
}

export function matchLeaders(query: string, limit = LEADER_RESULTS): SearchLeader[] {
  const folded = fold(query.trim())
  if (!folded) return []
  const seen = new Set<string>()
  return [...getLeaders(), ...redDeathLeaders]
    .filter(leader => {
      if (seen.has(leader.id)) return false
      seen.add(leader.id)
      return matchesWords(query, `${leader.name} ${leader.civilization ?? ''}`)
    })
    .sort(
      (a, b) =>
        Number(fold(b.name).startsWith(folded)) - Number(fold(a.name).startsWith(folded)) ||
        a.name.localeCompare(b.name),
    )
    .slice(0, limit)
    .map(leader => ({ id: leader.id, name: leader.name, civilization: leader.civilization ?? null }))
}

/**
 * A match ID from a pasted match link or a bare ID. Bare IDs are short random strings, so a single word only
 * counts when it has a digit, a dash or underscore, or capitals after its first letter, unlike a typical name.
 */
export function matchIdFromQuery(query: string): string | null {
  const value = query.trim()
  const native = nativeMatchPath(value)
  if (native) return decodeURIComponent(native.slice('/match/'.length))
  const linked = /\/match\/([A-Za-z0-9_-]{6,64})(?:[/?#]|$)/.exec(value)
  if (linked && /^https?:\/\//i.test(value)) return linked[1]!
  const bare = /^#?([A-Za-z0-9_-]{8,64})$/.exec(value)?.[1]
  if (!bare) return null
  return /\d|[_-]/.test(bare) || (/[a-z]/.test(bare) && /[A-Z]/.test(bare.slice(1))) ? bare : null
}

export interface SearchAction {
  id: string
  label: string
  icon: string
  /** Extra words the action answers to. */
  keywords?: string
  run: () => void
}

/** Actions whose label or keywords contain every query word; all of them for an empty query. */
export function matchActions(actions: readonly SearchAction[], query: string, limit = ACTION_RESULTS) {
  const value = query.trim()
  return (
    value ? actions.filter(action => matchesWords(value, `${action.label} ${action.keywords ?? ''}`)) : actions
  ).slice(0, limit)
}
