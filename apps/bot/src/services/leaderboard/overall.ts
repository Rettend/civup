import type { LadderTierSummary } from './rank.ts'
import type { Database } from '@civup/db'
import { and, desc, eq, gte, sql } from 'drizzle-orm'
import { seasonRatingConfigurations, seasonRatingStates, seasons } from '@civup/db'
import { competitiveTierNumber } from '@civup/game'
import { combinedRank, PUBLIC_RANK_REQUIREMENTS, resolveCombinedRank } from '@civup/rating'
import { readGlobalEngineState } from '../season/combined-state.ts'
import { seasonUsesCombinedRating } from '../season/combined.ts'
import { boardSeasonGames, LEADING_TIER_COUNT } from './rank.ts'

/** Effective games across all modes a position on the combined leaderboard needs: the games of the top rank. */
export const OVERALL_LADDER_GAMES = PUBLIC_RANK_REQUIREMENTS.tier1Games

export interface OverallLeaderboardRow {
  playerId: string
  /** Combined RP. */
  publicRating: number
  seasonGames: number
  seasonWins: number
  effectiveGames: number
  /** The rank the combined RP gives, which is the player's Discord role. */
  tier: string | null
  rankMinimum: number | null
}

/** The combined leaderboard of one season: only players with a position, in position order. */
export interface OverallLeaderboardSnapshot extends LadderTierSummary {
  seasonId: string
  seasonNumber: number
  updatedAt: number
  rows: OverallLeaderboardRow[]
}

export const OVERALL_LEADERBOARD_SNAPSHOT_KEY = 'leaderboard:snapshot:overall'
// Version 1 was saved before positions needed rated games this season.
const OVERALL_LEADERBOARD_SNAPSHOT_VERSION = 2

interface OverallSeason {
  id: string
  seasonNumber: number
  publicReadsEnabled: boolean
}

/** The combined leaderboard of a season from its saved overall ratings, or null when the season has no combined rank. */
export async function buildOverallLeaderboard(
  db: Database,
  season: Pick<OverallSeason, 'id' | 'seasonNumber'> & { combined?: boolean },
  updatedAt = Date.now(),
): Promise<OverallLeaderboardSnapshot | null> {
  if (!(season.combined ?? (await seasonUsesCombinedRating(db, season.id)))) return null
  const [held] = await db
    .select({
      ratingSystem: seasons.ratingSystem,
      isolatedRatingsEnabled: seasons.isolatedRatingsEnabled,
      finalizedAt: seasons.finalizedAt,
    })
    .from(seasons)
    .where(eq(seasons.id, season.id))
    .limit(1)
  const seasonGamesMinimum = boardSeasonGames(held)
  const states = await db
    .select({
      playerId: seasonRatingStates.playerId,
      publicRating: seasonRatingStates.publicRating,
      seasonGames: seasonRatingStates.seasonGames,
      seasonWins: seasonRatingStates.seasonWins,
      engineState: seasonRatingStates.engineState,
      evidence: seasonRatingStates.evidence,
      policy: seasonRatingConfigurations.ratingPolicy,
    })
    .from(seasonRatingStates)
    .innerJoin(
      seasonRatingConfigurations,
      and(
        eq(seasonRatingConfigurations.seasonId, seasonRatingStates.seasonId),
        eq(seasonRatingConfigurations.mode, seasonRatingStates.mode),
      ),
    )
    .where(
      and(
        eq(seasonRatingStates.seasonId, season.id),
        eq(seasonRatingStates.mode, 'global'),
        gte(seasonRatingStates.seasonGames, Math.max(1, seasonGamesMinimum)),
      ),
    )
  const rows = states.flatMap((state): OverallLeaderboardRow[] => {
    if (state.publicRating == null) return []
    let effectiveGames = state.evidence.effectiveGames
    let band
    try {
      if (state.policy === 'placement-v1') {
        if (effectiveGames == null || !Number.isFinite(effectiveGames)) return []
        band = combinedRank(state.publicRating, effectiveGames)
      } else {
        const global = readGlobalEngineState(state.engineState)
        effectiveGames = global.e
        band = resolveCombinedRank(global).band
      }
    } catch (error) {
      console.error('[leaderboard] Leaving a malformed overall rating off the combined leaderboard', {
        playerId: state.playerId,
        error,
      })
      return []
    }
    if (effectiveGames < OVERALL_LADDER_GAMES) return []
    return [
      {
        playerId: state.playerId,
        publicRating: state.publicRating,
        seasonGames: state.seasonGames,
        seasonWins: state.seasonWins,
        effectiveGames,
        tier: band?.tier ?? null,
        rankMinimum: band?.minimum ?? null,
      },
    ]
  })
  rows.sort((left, right) => right.publicRating - left.publicRating || left.playerId.localeCompare(right.playerId))
  return { seasonId: season.id, seasonNumber: season.seasonNumber, updatedAt, rows, ...summarizeTiers(rows) }
}

function summarizeTiers(rows: readonly OverallLeaderboardRow[]): LadderTierSummary {
  const counts = new Map<string, number>()
  for (const row of rows) if (row.tier) counts.set(row.tier, (counts.get(row.tier) ?? 0) + 1)
  return {
    tierCounts: [...counts]
      .map(([tier, players]) => ({ tier, players }))
      .sort((left, right) => (competitiveTierNumber(left.tier) ?? 0) - (competitiveTierNumber(right.tier) ?? 0)),
    leadingTiers: rows.slice(0, LEADING_TIER_COUNT).map(row => row.tier),
  }
}

/** The running season, or else the most recent one, when its ratings are public and it has a combined rank. */
async function loadOverallSeason(db: Database): Promise<(OverallSeason & { combined: true }) | null> {
  const [season] = await db
    .select({
      id: seasons.id,
      seasonNumber: seasons.seasonNumber,
      publicReadsEnabled: seasons.publicReadsEnabled,
      combined: sql<number>`exists(select 1 from ${seasonRatingConfigurations} where ${seasonRatingConfigurations.seasonId} = ${seasons.id} and ${seasonRatingConfigurations.mode} = 'global' and ${seasonRatingConfigurations.ratingPolicy} in ('shared-v1', 'placement-v1'))`,
    })
    .from(seasons)
    .orderBy(desc(seasons.active), desc(seasons.startsAt))
    .limit(1)
  return season?.publicReadsEnabled && season.combined ? { ...season, combined: true } : null
}

/** Rebuilds the stored combined leaderboard of the latest season, or removes it when that season has none. */
export async function rebuildOverallLeaderboardSnapshot(
  db: Database,
  kv: KVNamespace,
  updatedAt = Date.now(),
): Promise<OverallLeaderboardSnapshot | null> {
  const season = await loadOverallSeason(db)
  const snapshot = season ? await buildOverallLeaderboard(db, season, updatedAt) : null
  if (!snapshot) {
    await kv.delete(OVERALL_LEADERBOARD_SNAPSHOT_KEY)
    return null
  }
  await kv.put(
    OVERALL_LEADERBOARD_SNAPSHOT_KEY,
    JSON.stringify({ version: OVERALL_LEADERBOARD_SNAPSHOT_VERSION, ...snapshot }),
  )
  return snapshot
}

export async function getStoredOverallLeaderboardSnapshot(kv: KVNamespace): Promise<OverallLeaderboardSnapshot | null> {
  return normalizeOverallLeaderboardSnapshot(await kv.get(OVERALL_LEADERBOARD_SNAPSHOT_KEY, 'json'))
}

/** The stored combined leaderboard, rebuilt first when it is missing. */
export async function ensureOverallLeaderboardSnapshot(
  db: Database,
  kv: KVNamespace,
): Promise<OverallLeaderboardSnapshot | null> {
  return (await getStoredOverallLeaderboardSnapshot(kv)) ?? rebuildOverallLeaderboardSnapshot(db, kv)
}

/** The combined leaderboard of a season: the stored one for the latest season, otherwise read from its ratings. */
export async function readOverallLeaderboard(
  db: Database,
  kv: KVNamespace,
  season: Pick<OverallSeason, 'id' | 'seasonNumber'>,
): Promise<OverallLeaderboardSnapshot | null> {
  const stored = await getStoredOverallLeaderboardSnapshot(kv)
  if (stored?.seasonId === season.id) return stored
  return buildOverallLeaderboard(db, season)
}

export function normalizeOverallLeaderboardSnapshot(value: unknown): OverallLeaderboardSnapshot | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  if (raw.version !== OVERALL_LEADERBOARD_SNAPSHOT_VERSION) return null
  if (typeof raw.seasonId !== 'string' || typeof raw.seasonNumber !== 'number' || typeof raw.updatedAt !== 'number')
    return null
  if (!Array.isArray(raw.rows) || !Array.isArray(raw.tierCounts) || !Array.isArray(raw.leadingTiers)) return null
  const rows = raw.rows.filter(
    (row): row is OverallLeaderboardRow =>
      !!row &&
      typeof row.playerId === 'string' &&
      Number.isFinite(row.publicRating) &&
      Number.isFinite(row.seasonGames) &&
      Number.isFinite(row.seasonWins) &&
      Number.isFinite(row.effectiveGames),
  )
  if (rows.length !== raw.rows.length) return null
  return {
    seasonId: raw.seasonId,
    seasonNumber: raw.seasonNumber,
    updatedAt: raw.updatedAt,
    rows,
    tierCounts: raw.tierCounts as LadderTierSummary['tierCounts'],
    leadingTiers: raw.leadingTiers as LadderTierSummary['leadingTiers'],
  }
}
