import type { Database } from '@civup/db'
import { eq } from 'drizzle-orm'
import { seasonMatchReports, seasons } from '@civup/db'
import { getStoredGameModeContext } from '../match/draft-data.ts'

export const SEASON_REPORTING_WINDOW_MS = 48 * 60 * 60 * 1000
export const MATCH_CORRECTION_WINDOW_MS = 30 * 24 * 60 * 60 * 1000
export const PAST_SEASON_MATCH_MESSAGE = 'This match is from a past season. Its result can no longer be changed.'

export function matchCorrectionAgeError(match: SeasonMatchIdentity, now: number): string | null {
  return now - match.createdAt > MATCH_CORRECTION_WINDOW_MS
    ? 'This match is older than 30 days and cannot be changed with mod commands anymore.'
    : null
}

type SeasonMutationAction = 'first-report' | 'unreported-cancellation' | 'correction'

export interface SeasonMutationState {
  id: string
  name: string
  startsAt: number
  endsAt: number | null
  active: boolean
  reportingDeadline: number | null
  finalizedAt: number | null
}

export interface SeasonMatchIdentity {
  id?: string
  seasonId: string | null
  createdAt: number
  status: string
  /** When both are given, a match without a season can tell a normal game from a ranked one. */
  gameMode?: string
  draftData?: string | null
}

/** Games without stored settings count as ranked, like `getStoredGameModeContext` does. */
export function isRankedAgreement(gameSettings: { playType?: string } | null | undefined): boolean {
  return gameSettings == null || gameSettings.playType !== 'normal'
}

function isNormalGame(match: SeasonMatchIdentity): boolean {
  if (match.gameMode === undefined) return false
  const context = getStoredGameModeContext(match.gameMode, match.draftData ?? null)
  return context != null && context.leaderboardMode == null
}

export function seasonMutationError(
  season: SeasonMutationState,
  match: SeasonMatchIdentity,
  action: SeasonMutationAction,
  now: number,
  acceptedAt?: number | null,
): string | null {
  if (!Number.isSafeInteger(now) || now < 0) return 'Could not check when this match was played.'
  if (
    season.id !== match.seasonId ||
    match.createdAt < season.startsAt ||
    (season.endsAt != null && match.createdAt >= season.endsAt)
  ) {
    return 'This match is linked to the wrong season. Ask a server admin to check it.'
  }
  if (season.active && season.endsAt == null && season.finalizedAt == null)
    return action === 'correction' ? matchCorrectionAgeError(match, now) : null
  if (
    season.finalizedAt == null &&
    action !== 'correction' &&
    match.status === 'active' &&
    season.reportingDeadline != null
  ) {
    const claimTime = action === 'first-report' ? (acceptedAt ?? now) : now
    if (
      Number.isSafeInteger(claimTime) &&
      claimTime >= match.createdAt &&
      claimTime <= now &&
      claimTime < season.reportingDeadline
    )
      return null
  }
  return 'This match belongs to an older season and cannot be changed with mod commands anymore.'
}

export async function getSeasonMutationError(
  db: Database,
  match: SeasonMatchIdentity,
  action: SeasonMutationAction,
  now = Date.now(),
  acceptedAt?: number | null,
  seededCorrection = false,
): Promise<string | null> {
  if (!match.seasonId) {
    const ageError = action === 'correction' || seededCorrection ? matchCorrectionAgeError(match, now) : null
    if (ageError) return ageError
    // Normal games never join a season, so they do not need one to be reported or changed.
    if (isNormalGame(match)) return null
    return 'This match has no season. Ask a server admin to check it.'
  }
  const [season] = await db.select().from(seasons).where(eq(seasons.id, match.seasonId)).limit(1)
  if (!season) return 'The season for this match could not be found. Ask a server admin to check it.'
  if (seededCorrection) {
    if (!season.active || season.endsAt != null || season.finalizedAt != null)
      return 'This match belongs to an older season and cannot be changed with mod commands anymore.'
    const ageError = matchCorrectionAgeError(match, now)
    if (ageError) return ageError
  }
  if (season.isolatedRatingsEnabled && action === 'first-report') {
    const [report] = await db
      .select()
      .from(seasonMatchReports)
      .where(eq(seasonMatchReports.matchId, match.id ?? ''))
      .limit(1)
    if (report?.seasonId === season.id) return null
  }
  const error = seasonMutationError(season, match, action, now, acceptedAt)
  if (error) return error
  if (!season.isolatedRatingsEnabled || season.ratingSystem !== 'rp') return PAST_SEASON_MATCH_MESSAGE
  // Season results can only be changed through the moderator correction path, which replays the season.
  if (action === 'correction' && !seededCorrection) return 'A moderator must change this result.'
  return null
}
