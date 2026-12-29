import type { ServerFeature } from './server-features'
import type { PublicLeaderPage } from '@civup/session/public-statistics'
import { createEffect, createSignal } from 'solid-js'
import { rememberServer, serverHas } from './server-features'
export type {
  PublicPlayerIdentity as PlayerIdentity,
  PublicMatchRating as MatchRating,
  PublicMatch,
  PublicMatchPage as MatchPage,
  PublicLeaderRecord as LeaderRecord,
  PublicPlayerProfile as PlayerProfile,
  PublicPlayerLeader as PlayerLeader,
  PublicLeaderPage as LeaderPage,
  PublicLeaderDetail as LeaderDetail,
} from '@civup/session/public-statistics'

export type PublicRead<T> =
  | { status: 'idle' | 'loading' | 'unconfigured' }
  | { status: 'missing'; unsupported?: true }
  | { status: 'error'; code?: number; message?: string }
  | { status: 'ready'; data: T }

const STATISTICS = '/api/public/statistics'
const NEWER_ROUTES: [RegExp, ServerFeature][] = [
  [/^\/leaders\/[^/?]+(?:\?|$)/, 'leader-detail'],
  [/^\/players\/[^/?]+\/matchups(?:\?|$)/, 'matchups'],
  [/^\/benchmarks\//, 'benchmarks'],
]
const newerFeature = (path: string, prefix: string) =>
  prefix === STATISTICS ? NEWER_ROUTES.find(([route]) => route.test(path))?.[1] : undefined
const UNSUPPORTED = { status: 'missing', unsupported: true } as const
const UNKNOWN_FILTERS = 'Choose supported filters once each.'

/** The server has no such page at all, so there is nothing to show or retry. */
export const isUnsupported = (read: PublicRead<unknown>) => read.status === 'missing' && !!read.unsupported

async function reason(response: Response): Promise<string | undefined> {
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null
  return typeof body?.error === 'string' ? body.error : undefined
}

export function publicServiceOrigin(): string | null {
  if (import.meta.env.VITE_CLIENT_SURFACE !== 'desktop') return ''
  return import.meta.env.VITE_CLIENT_SERVICE_ORIGIN || null
}

export function publicUrl(path: string): string | null {
  const origin = publicServiceOrigin()
  return origin === null ? null : `${origin}${path}`
}

export async function readPublic<T>(path: string, signal: AbortSignal, prefix = STATISTICS): Promise<PublicRead<T>> {
  const url = publicUrl(`${prefix}${path}`)
  if (url === null) return { status: 'unconfigured' }
  const feature = newerFeature(path, prefix)
  if (feature && serverHas(feature) === false) return UNSUPPORTED
  try {
    const response = await fetch(url, { signal, credentials: 'omit', headers: { Accept: 'application/json' } })
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
      const message = await reason(response)
      // An unknown player or leader comes with a reason and a missing route without one.
      // An older website turns a missing route's filters down before looking for it.
      if (
        feature &&
        ((response.status === 404 && message === undefined) || (response.status === 400 && message === UNKNOWN_FILTERS))
      ) {
        rememberServer(feature, false)
        return UNSUPPORTED
      }
      if (response.status === 404) return { status: 'missing' }
      return { status: 'error', code: response.status, message }
    }
    return { status: 'ready', data: (await response.json()) as T }
  } catch (error) {
    if (!signal.aborted) console.error('Public page read failed', path.split('?')[0], error)
    return { status: 'error' }
  }
}

export function createPublicRead<T>(
  path: () => string | null,
  prefix = STATISTICS,
  refresh: () => unknown = () => null,
  read: (path: string, signal: AbortSignal, prefix: string) => Promise<PublicRead<T>> = readPublic,
) {
  const [state, setState] = createSignal<PublicRead<T>>({ status: 'loading' })
  let requested: string | null = null
  createEffect(
    () => ({ path: path(), refresh: refresh() }),
    ({ path: value }) => {
      const again = value === requested
      requested = value
      if (value === null) {
        setState({ status: 'idle' })
        return
      }
      const feature = newerFeature(value, prefix)
      if (feature && serverHas(feature) === false) {
        setState(UNSUPPORTED)
        return
      }
      const controller = new AbortController()
      // A refresh keeps what is shown, so the page is not rebuilt around the same content.
      setState(shown => (again && shown.status === 'ready' ? shown : { status: 'loading' }))
      void read(value, controller.signal, prefix).then(result => {
        if (controller.signal.aborted) return
        // A failed refresh leaves the loaded page.
        setState(shown => (again && shown.status === 'ready' && result.status === 'error' ? shown : result))
      })
      return () => controller.abort()
    },
  )
  return state
}

// An older server ranks no tiers, and sends at most 50 leaders at a time.
const OLDER_LEADERS_ERRORS = new Set(['Sort by picks, bans, or win rate.', 'Choose a number from 1 to 50.'])

async function readRankedLeaders(path: string, signal: AbortSignal): Promise<PublicRead<PublicLeaderPage>> {
  const result = await readPublic<PublicLeaderPage>(path, signal)
  if (result.status === 'ready') rememberServer('leader-tiers', true)
  if (result.status === 'error' && result.code === 400 && OLDER_LEADERS_ERRORS.has(result.message!))
    rememberServer('leader-tiers', false)
  return result
}

/** The `/leaders` read at `path`; from an older server, every leader by picks and without tiers. */
export async function readLeaders(path: string, signal: AbortSignal): Promise<PublicRead<PublicLeaderPage>> {
  if (serverHas('leader-tiers') !== false) {
    const result = await readRankedLeaders(path, signal)
    if (serverHas('leader-tiers') !== false) return result
  }
  const query = new URLSearchParams(path.slice(path.indexOf('?')))
  query.set('sort', 'picks')
  query.set('limit', '50')
  const items: PublicLeaderPage['items'] = []
  for (let offset = 0; ;) {
    query.set('offset', String(offset))
    const result = await readPublic<PublicLeaderPage>(`/leaders?${query}`, signal)
    if (result.status !== 'ready') return result
    items.push(...result.data.items)
    if (result.data.nextOffset == null) return { status: 'ready', data: { ...result.data, items } }
    offset = result.data.nextOffset
  }
}

/** Whether the server has the newer statistics, asked once; undefined when it couldn't say. */
export async function readServerIsNewer(signal: AbortSignal) {
  if (serverHas('leader-tiers') === undefined) await readRankedLeaders('/leaders?scope=all&sort=tier&limit=200', signal)
  return serverHas('leader-tiers')
}

export function statisticsQuery(input: Record<string, string | undefined>) {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(input)) if (value) query.set(key, value)
  return query.size ? `?${query}` : ''
}

export type StatisticsSearch = Record<string, string | string[] | undefined>
export function searchValue(search: StatisticsSearch, key: string, fallback = '') {
  const value = search[key]
  return typeof value === 'string' ? value : fallback
}

export function dateBoundary(value: string, end = false): string | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined
  const at = Date.parse(`${value}T00:00:00.000Z`)
  if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== value || at < 0) return undefined
  return String(at + (end ? 86_399_999 : 0))
}

export function recordFilters(search: StatisticsSearch) {
  return {
    mode: searchValue(search, 'mode', 'all'),
    season: searchValue(search, 'season', 'current'),
    playType: searchValue(search, 'playType', 'all'),
  }
}

/** The match list reads at most this many teammates and this many opponents. */
export const LINEUP_MAX = 5
export type LineupKey = 'with' | 'against'
const LINEUP_ID = /^[A-Za-z0-9_-]{1,128}$/

/**
 * The teammates or opponents in the address: valid IDs once each, never the player whose matches these are, at most
 * five. A player in both lists counts as a teammate.
 */
export function lineupIds(search: StatisticsSearch, key: LineupKey, playerId?: string): string[] {
  const read = (name: LineupKey, skip: readonly string[] = []) =>
    [
      ...new Set(
        searchValue(search, name)
          .split(',')
          .filter(id => LINEUP_ID.test(id) && id !== playerId && !skip.includes(id)),
      ),
    ].slice(0, LINEUP_MAX)
  const teammates = read('with')
  return key === 'with' ? teammates : read('against', teammates)
}

/** `with` and `against` after adding a player to one list; they leave the other list. */
export function addLineupPlayer(search: StatisticsSearch, key: LineupKey, id: string, playerId?: string) {
  const keep = (list: LineupKey) => lineupIds(search, list, playerId).filter(value => value !== id)
  const added = id === playerId || !LINEUP_ID.test(id) ? keep(key) : [...keep(key), id].slice(-LINEUP_MAX)
  const rest = keep(key === 'with' ? 'against' : 'with')
  const [teammates, opponents] = key === 'with' ? [added, rest] : [rest, added]
  return { with: teammates.join(',') || undefined, against: opponents.join(',') || undefined }
}

/** `with` and `against` without one player. */
export function removeLineupPlayer(search: StatisticsSearch, id: string, playerId?: string) {
  const without = (key: LineupKey) =>
    lineupIds(search, key, playerId)
      .filter(value => value !== id)
      .join(',') || undefined
  return { with: without('with'), against: without('against') }
}

export function matchFilters(
  search: StatisticsSearch,
  fixed: { playerId?: string; leaderId?: string; lineup?: boolean } = {},
) {
  const playerId = fixed.playerId ?? (searchValue(search, 'playerId') || undefined)
  const lineup = (key: LineupKey) =>
    fixed.lineup && playerId ? lineupIds(search, key, playerId).join(',') || undefined : undefined
  return {
    ...recordFilters(search),
    from: dateBoundary(searchValue(search, 'from')),
    to: dateBoundary(searchValue(search, 'to'), true),
    playerId,
    leaderId: fixed.leaderId ?? (searchValue(search, 'leaderId') || undefined),
    with: lineup('with'),
    against: lineup('against'),
    cursor: searchValue(search, 'cursor') || undefined,
    limit: '20',
  }
}

/** The filters of a player's match list without paging, for `/matches/summary`. */
export function matchSummaryFilters(search: StatisticsSearch, playerId: string) {
  return { ...matchFilters(search, { playerId, lineup: true }), cursor: undefined, limit: undefined }
}

/** Whether the list shows anything beyond the default filters: any mode, season, play type, leader, date or player. */
export function hasMatchFilters(search: StatisticsSearch, playerId: string) {
  const filters = matchSummaryFilters(search, playerId)
  return (
    filters.mode !== 'all' ||
    filters.season !== 'current' ||
    filters.playType !== 'all' ||
    !!(filters.leaderId || filters.from || filters.to || filters.with || filters.against)
  )
}

export function selectionQuery(search: StatisticsSearch) {
  return statisticsQuery({ ...recordFilters(search), from: searchValue(search, 'from'), to: searchValue(search, 'to') })
}
