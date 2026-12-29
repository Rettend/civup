// Scouting: the season facts for everyone in a lobby, draft or match, from one batched read per roster.
import type { PlayerSummary } from '../components/stats/context'
import type { PublicRead } from './public-data'
import type {
  PublicLeaderboardMode,
  PublicPlayerSummary,
  PublicPlayerSummaryPage,
  PublicSeason,
} from '@civup/session/public-statistics'
import { createContext, createEffect, createMemo, createSignal, useContext } from 'solid-js'
import { parseGameMode, toLeaderboardMode } from '@civup/game'
import { readPublic } from './public-data'

/** The read accepts at most this many players; larger rosters are split. */
export const SCOUTING_BATCH = 10
/** A roster read is reused this long, so moving from the lobby to the draft doesn't read it again. */
const SCOUTING_FRESH_MS = 2 * 60_000

export type ScoutingStatus = 'idle' | 'loading' | 'ready' | 'error'

export interface Scouting {
  ladder: () => PublicLeaderboardMode | null
  status: () => ScoutingStatus
  season: () => PublicSeason | null
  /** The player's card, or null until it is loaded. */
  card: (playerId: string) => PublicPlayerSummary | null
  /** Whether the player's batch was read, so a missing card means no games rather than a failed read. */
  checked: (playerId: string) => boolean
}

export const ScoutingContext = createContext<Scouting | null>(null)
export const useScouting = () => useContext(ScoutingContext)

/** The ladder a lobby or match counts towards, or null for modes without one. */
export function scoutingLadder(
  mode: string | null | undefined,
  options: { redDeath?: boolean; civBlitz?: boolean } = {},
): PublicLeaderboardMode | null {
  const parsed = parseGameMode(mode)
  return parsed ? toLeaderboardMode(parsed, options) : null
}

/** The cards from a roster read, and the players whose batch was read, so a missing card means no games. */
export interface ScoutingPage extends PublicPlayerSummaryPage {
  checked: string[]
}

/** Reads the cards in batches of ten. Batches that fail are left out; the read fails only if every batch does. */
export async function readScouting(
  ids: readonly string[],
  ladder: PublicLeaderboardMode,
  signal: AbortSignal,
): Promise<PublicRead<ScoutingPage>> {
  const batches: string[][] = []
  for (let index = 0; index < ids.length; index += SCOUTING_BATCH)
    batches.push(ids.slice(index, index + SCOUTING_BATCH))
  const pages = await Promise.all(
    batches.map(batch =>
      readPublic<PublicPlayerSummaryPage>(
        `/players?ids=${batch.map(encodeURIComponent).join(',')}&mode=${ladder}&season=current`,
        signal,
      ),
    ),
  )
  const ready = pages.flatMap((page, index) => (page.status === 'ready' ? [{ page: page.data, index }] : []))
  if (!ready.length) return (pages[0] as PublicRead<ScoutingPage> | undefined) ?? { status: 'idle' }
  return {
    status: 'ready',
    data: {
      season: ready[0]!.page.season,
      items: ready.flatMap(({ page }) => page.items),
      checked: ready.flatMap(({ index }) => batches[index]!),
    },
  }
}

interface CachedRead {
  at: number
  read: Promise<PublicRead<ScoutingPage>>
}
const sharedCache = new Map<string, CachedRead>()

/** The cache key for one roster on one ladder, the same for any seat order. */
export function scoutingKey(ids: readonly string[], ladder: PublicLeaderboardMode | null) {
  if (!ladder) return null
  const unique = [...new Set(ids.filter(Boolean))].sort()
  return unique.length ? `${ladder}|${unique.join(',')}` : null
}

/** The roster read for a key, reused while fresh, so every view of one roster shares it. */
export function readScoutingCached(
  key: string,
  options: { now?: () => number; cache?: Map<string, CachedRead> } = {},
): Promise<PublicRead<ScoutingPage>> {
  const now = options.now ?? Date.now
  const cache = options.cache ?? sharedCache
  let entry = cache.get(key)
  if (!entry || now() - entry.at >= SCOUTING_FRESH_MS) {
    const [ladder, list] = key.split('|') as [PublicLeaderboardMode, string]
    entry = { at: now(), read: readScouting(list.split(','), ladder, new AbortController().signal) }
    cache.set(key, entry)
    const started = entry
    void started.read.then(result => {
      if (result.status !== 'ready' && cache.get(key) === started) cache.delete(key)
    })
  }
  return entry.read
}

/**
 * Loads the cards for a roster. It reads again only when the set of players or the ladder changes, never
 * when seats move or other lobby state updates. Cards from the previous roster stay while the next read runs, as long
 * as they are for the same ladder.
 */
export function createScouting(
  roster: () => { ids: readonly string[]; ladder: PublicLeaderboardMode | null } | null,
  options: { now?: () => number; cache?: Map<string, CachedRead> } = {},
): Scouting {
  const key = createMemo(() => {
    const value = roster()
    return value ? scoutingKey(value.ids, value.ladder) : null
  })
  const [status, setStatus] = createSignal<ScoutingStatus>('idle')
  const ladder = () => (key() ? (key()!.split('|')[0] as PublicLeaderboardMode) : null)
  const [loaded, setLoaded] = createSignal<{
    ladder: PublicLeaderboardMode
    season: PublicSeason | null
    /** The card of every player read, or null for one without games. */
    cards: ReadonlyMap<string, PublicPlayerSummary | null>
  } | null>(null)
  const current = () => (loaded()?.ladder === ladder() ? loaded() : null)
  createEffect(key, value => {
    if (!value) {
      setStatus('idle')
      return
    }
    let latest = true
    const read = value.split('|')[0] as PublicLeaderboardMode
    setStatus('loading')
    void readScoutingCached(value, options).then(result => {
      if (!latest) return
      if (result.status !== 'ready') {
        setStatus('error')
        return
      }
      const { season, items, checked } = result.data
      setLoaded(previous => ({
        ladder: read,
        season,
        cards: new Map([
          ...(previous?.ladder === read ? previous.cards : []),
          ...checked.map(id => [id, null] as const),
          ...items.map(item => [item.player.playerId, item] as const),
        ]),
      }))
      setStatus('ready')
    })
    return () => {
      latest = false
    }
  })
  return {
    ladder,
    status: () => (key() ? status() : 'idle'),
    season: () => current()?.season ?? null,
    card: playerId => current()?.cards.get(playerId) ?? null,
    checked: playerId => !!current()?.cards.has(playerId),
  }
}

export type ScoutingView =
  | { kind: 'card'; card: PublicPlayerSummary }
  | { kind: 'empty' }
  | { kind: 'loading' }
  | { kind: 'none' }

/** What to show for one player: the card, no games this season, a placeholder while loading, or nothing. */
export function scoutingView(scouting: Scouting | null, playerId: string | null): ScoutingView {
  if (!scouting || !playerId) return { kind: 'none' }
  const card = scouting.card(playerId)
  if (card) return scoutingEmpty(card) ? { kind: 'empty' } : { kind: 'card', card }
  if (scouting.status() === 'loading') return { kind: 'loading' }
  // Unknown players are left out of a read, so a read batch without their card means they have no games either.
  return scouting.checked(playerId) ? { kind: 'empty' } : { kind: 'none' }
}

/** Whether a card has nothing to show for this ladder and season. */
export function scoutingEmpty(card: PublicPlayerSummary | null): boolean {
  return !card || (card.record.games === 0 && !card.rank && card.recent.length === 0)
}

/** The hover-card facts from a scouting card, or null when it has none for this ladder. */
export function scoutingSummary(card: PublicPlayerSummary, ladder: PublicLeaderboardMode): PlayerSummary | null {
  if (scoutingEmpty(card)) return null
  return {
    ranks: card.rank
      ? [
          {
            mode: ladder,
            tier: card.rank.tier,
            label: card.rank.label,
            ...(card.rank.needsModeRank ? { needsModeRank: true } : {}),
            ...(card.rank.provisional ? { provisional: true } : {}),
            rating: card.rank.system === 'rp' ? card.rank.rating : null,
          },
        ]
      : [],
    recent: card.recent.map(result => result.result),
    leaders: card.leaders.map(({ leaderId, games, wins }) => ({ leaderId, games, wins })),
    tags: card.tags,
  }
}
