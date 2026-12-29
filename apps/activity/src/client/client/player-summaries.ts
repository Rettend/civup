import type { PlayerSummary, StatsData } from '../components/stats/context'
import type { PlayerProfile } from './public-data'
import { createSignal } from 'solid-js'
import { readPublic } from './public-data'

/** A loaded profile is reused this long before a hover loads it again. */
const SUMMARY_FRESH_MS = 5 * 60_000
/** After a failed read, names wait this long before asking again. */
const SUMMARY_RETRY_MS = 30_000
const RECENT_RESULTS = 10
const TOP_LEADERS = 3

/** The hover-card facts from a profile read. The read has no username, so the card shows none. */
export function playerSummaryFromProfile(profile: PlayerProfile): PlayerSummary {
  return {
    // Ranks and RP stay hidden until the server says they are final, as on the profile page.
    ranks: profile.ratings
      .filter(row => row.games > 0 || row.unplayed)
      .sort((a, b) => b.games - a.games)
      .map(row => ({
        mode: row.mode,
        tier: profile.rankingsReady ? row.tier : null,
        label: profile.rankingsReady ? row.label : null,
        ...(profile.rankingsReady && row.champion ? { champion: true } : {}),
        ...(row.needsModeRank && profile.ratingsReady ? { needsModeRank: true } : {}),
        ...(row.provisional ? { provisional: true } : {}),
        rating: row.system === 'rp' && profile.ratingsReady ? row.rating : null,
      })),
    recent: profile.recent.results.slice(0, RECENT_RESULTS).map(row => row.result),
    leaders: [...profile.leaders]
      .sort((a, b) => b.games - a.games)
      .slice(0, TOP_LEADERS)
      .map(({ leaderId, games, wins }) => ({ leaderId, games, wins })),
    tags: profile.tags,
  }
}

/**
 * Hover-card facts that load on demand. `requestSummary` reads a player's profile the first time a name asks
 * for it, shares a read that is already running, and reuses the result for a few minutes. `summary` returns
 * null until the facts are there, and keeps the last facts while a newer read is running.
 */
export function createPlayerSummaries(
  options: { now?: () => number } = {},
): Required<Pick<StatsData, 'summary' | 'requestSummary'>> {
  const now = options.now ?? Date.now
  const [loaded, setLoaded] = createSignal<Record<string, PlayerSummary>>({})
  const inFlight = new Set<string>()
  const freshUntil = new Map<string, number>()
  return {
    summary: playerId => loaded()[playerId] ?? null,
    requestSummary: playerId => {
      if (inFlight.has(playerId) || now() < (freshUntil.get(playerId) ?? 0)) return
      inFlight.add(playerId)
      void readPublic<PlayerProfile>(`/players/${encodeURIComponent(playerId)}`, new AbortController().signal)
        .then(result => {
          freshUntil.set(playerId, now() + (result.status === 'ready' ? SUMMARY_FRESH_MS : SUMMARY_RETRY_MS))
          if (result.status !== 'ready') return
          const summary = playerSummaryFromProfile(result.data)
          // A card with only a name has nothing to show, so it never opens.
          if (summary.ranks.length || summary.recent.length || summary.leaders.length || summary.tags?.length)
            setLoaded(previous => ({ ...previous, [playerId]: summary }))
        })
        .finally(() => inFlight.delete(playerId))
    },
  }
}
