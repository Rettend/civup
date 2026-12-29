import type { SessionStateSnapshot } from '@civup/session'
// When the results screen opens by itself, what it remembers, and the rank comparison behind the rank-up.
import type { PublicLeaderboardMode, PublicModeRank } from '@civup/session/public-statistics'
import { PUBLIC_RATING_BANDS } from '@civup/rating'
import { rankOrder } from '../components/stats/rank-map'
import { isMatchPage } from './match-bar'
import { readPreference, writePreference } from './preferences'

/** A result reported while the app was closed still opens on the next start within this time. */
export const RESULTS_FRESH_MS = 10 * 60_000
const MAX_SEEN = 100
const MAX_RANKS = 20

export const resultsPath = (matchId: string) => `/results/${encodeURIComponent(matchId)}`

/** Pages where the viewer is busy with a lobby, draft or game other than this one, or a practice draft. */
export function busyElsewhere(pathname: string, session: { sessionId: string; matchId: string | null }) {
  const section = pathname.split('/').filter(Boolean)[0]
  if (section === 'practice' || section === 'lobby' || section === 'draft') return true
  return (section === 'match' || section === 'web') && !isMatchPage(pathname, session)
}

/** The phase the results screen compares; a result whose saving isn't finished doesn't count as reported yet. */
export type ResultsPhase = SessionStateSnapshot['session']['phase'] | 'saving'
export const resultsPhase = (value: SessionStateSnapshot): ResultsPhase =>
  value.terminalPending ? 'saving' : value.session.phase

export interface ResultsTrigger {
  selected: SessionStateSnapshot | null
  playerId: string | null
  /** The phase last seen for the same session before this snapshot, or null when it was not seen. */
  previousPhase: ResultsPhase | null
  pathname: string
  now: number
  /** Results already handled on this device, as `matchId:version`. */
  shown: readonly string[]
}

/**
 * The viewer's own result, once per match and result revision. It opens when the result arrives while the app
 * watches the match. A result reported shortly before the app started opens once, unless that match was already
 * shown. On another lobby, draft or game page it is only marked as handled: the match view's Results button
 * stays the way in.
 */
export function resultsToOpen(input: ResultsTrigger): { matchId: string; key: string; open: boolean } | null {
  const value = input.selected
  if (!value || !input.playerId || resultsPhase(value) !== 'reported') return null
  const session = value.session
  if (!session.matchId) return null
  if (!value.roster.some(player => player.playerId === input.playerId)) return null
  const key = `${session.matchId}:${session.version}`
  if (input.shown.includes(key)) return null
  const watched =
    input.previousPhase !== null && input.previousPhase !== 'reported' && input.previousPhase !== 'cancelled'
  if (!watched) {
    if (input.now - session.updatedAt > RESULTS_FRESH_MS) return null
    if (input.shown.some(entry => entry.startsWith(`${session.matchId}:`))) return null
  }
  return { matchId: session.matchId, key, open: !busyElsewhere(input.pathname, session) }
}

function readList(name: string): string[] {
  try {
    const value: unknown = JSON.parse(readPreference(name) ?? '[]')
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
  } catch {
    return []
  }
}

/** Results and rank-ups already shown to this account on this device. */
export function shownList(accountId: string) {
  return readList(`results-seen.${accountId}`)
}
export function shown(accountId: string, key: string) {
  return shownList(accountId).includes(key)
}
export function markShown(accountId: string, key: string) {
  const list = readList(`results-seen.${accountId}`).filter(entry => entry !== key)
  writePreference(`results-seen.${accountId}`, JSON.stringify([...list, key].slice(-MAX_SEEN)))
}

/** The rank on the match's ladder as the client saw it before the result; tier null is unranked. */
export interface RankBefore {
  ladder: PublicLeaderboardMode
  tier: string | null
  label: string | null
}

function readRanks(accountId: string): Record<string, RankBefore> {
  try {
    const value: unknown = JSON.parse(readPreference(`rank-before.${accountId}`) ?? '{}')
    return value && typeof value === 'object' ? (value as Record<string, RankBefore>) : {}
  } catch {
    return {}
  }
}

export function rankBefore(accountId: string, matchId: string): RankBefore | null {
  const value = readRanks(accountId)[matchId]
  return value && typeof value.ladder === 'string' ? value : null
}

/** Keeps the first rank seen for a match; a later read could already include its result. */
export function rememberRankBefore(accountId: string, matchId: string, rank: RankBefore) {
  const ranks = readRanks(accountId)
  if (ranks[matchId]) return
  const entries = [...Object.entries(ranks), [matchId, rank] as const].slice(-MAX_RANKS)
  writePreference(`rank-before.${accountId}`, JSON.stringify(Object.fromEntries(entries)))
}

/** A higher rank on the same ladder. Divisions inside a rank don't count. */
export function isRankUp(before: RankBefore | null | undefined, after: Pick<PublicModeRank, 'mode' | 'tier'> | null) {
  if (!before || !after || before.ladder !== after.mode) return false
  return rankOrder(after.tier) > rankOrder(before.tier)
}

export interface DivisionProgress {
  /** RP where the division starts, and where the next one starts; null in the top division. */
  min: number
  max: number | null
  /** Bar fill before and after the match, from 0 to 1. */
  from: number
  to: number
}

/** How far the RP before and after the match fill the division the player holds now. */
export function divisionProgress(
  divisionMinimum: number | null,
  before: number,
  after: number,
): DivisionProgress | null {
  const index = PUBLIC_RATING_BANDS.findIndex(band => band.minimum === divisionMinimum)
  if (index < 0) return null
  const min = PUBLIC_RATING_BANDS[index]!.minimum
  const max = PUBLIC_RATING_BANDS[index + 1]?.minimum ?? null
  if (max === null) return { min, max, from: 1, to: 1 }
  const fill = (value: number) => Math.min(1, Math.max(0, (value - min) / (max - min)))
  return { min, max, from: fill(before), to: fill(after) }
}
