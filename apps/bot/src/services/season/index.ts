import type { Database } from '@civup/db'
import { desc, eq } from 'drizzle-orm'
import { seasons } from '@civup/db'

export async function getActiveSeason(db: Database) {
  const [season] = await db
    .select()
    .from(seasons)
    .where(eq(seasons.active, true))
    .orderBy(desc(seasons.startsAt))
    .limit(1)

  return season ?? null
}

export const RANKED_OFF_SEASON_MESSAGE =
  'Ranked games are off until the next season starts. You can still play unranked games.'

type RankedSeasonCandidate = Pick<
  typeof seasons.$inferSelect,
  'active' | 'ratingSystem' | 'isolatedRatingsEnabled' | 'publicReadsEnabled' | 'startsAt' | 'endsAt'
>

/** True when ranked games can be created, started and rated in this season right now. */
export function isRankedSeason(season: RankedSeasonCandidate | null | undefined, now = Date.now()): boolean {
  return (
    !!season &&
    season.active &&
    season.ratingSystem === 'rp' &&
    season.isolatedRatingsEnabled &&
    season.publicReadsEnabled &&
    season.startsAt <= now &&
    (season.endsAt == null || season.endsAt > now)
  )
}

/** The season ranked games belong to, or null during the off-season. */
export async function getRankedSeason(db: Database, now = Date.now()) {
  const season = await getActiveSeason(db)
  return isRankedSeason(season, now) ? season : null
}

export async function getLatestSeason(db: Database) {
  const [season] = await db.select().from(seasons).orderBy(desc(seasons.seasonNumber)).limit(1)

  return season ?? null
}

export async function getDisplaySeason(db: Database) {
  const activeSeason = await getActiveSeason(db)
  if (activeSeason) return activeSeason
  return getLatestSeason(db)
}

export function formatSeasonName(seasonNumber: number): string {
  return `Season ${Math.max(1, Math.round(seasonNumber))}`
}

export function formatSeasonShortName(seasonNumber: number): string {
  return `S${Math.max(1, Math.round(seasonNumber))}`
}
