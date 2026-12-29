import type { Database } from '@civup/db'
import type { LeaderboardMode } from '@civup/game'
import { and, desc, eq, getTableColumns } from 'drizzle-orm'
import {
  matches,
  playerRatingEvents,
  publicRatingSeeds,
  seasonRatingConfigurations,
  seasonRatingStates,
} from '@civup/db'
import { visiblePublicRating } from '@civup/rating'
import { ladderBand } from '../leaderboard/rank.ts'
import { projectPublicRatingDecay } from '../season/decay.ts'
import { isProvisional, seasonEffectiveGames } from './provisional.ts'

/** Player-facing problems with a rating history; both `/rank` and the public API show the message. */
export class RatingHistoryError extends Error {}

export type RatingHistoryScope = LeaderboardMode | 'global'

export interface RatingHistoryEvent {
  matchId: string
  ratingBeforeMu: number
  ratingBeforeSigma: number
  ratingAfterMu: number
  ratingAfterSigma: number
  matchCreatedAt: number
  matchCompletedAt: number | null
  publicRatingBefore: number | null
  publicRatingAfter: number | null
  publicDecayDelta: number
  publicSequence: number | null
  publicFormulaVersion: string | null
  publicCalibrationVersion: string | null
  seasonId: string | null
}

export interface PublicRatingHistoryEntry {
  matchId: string
  at: number
  /** Visible RP going into the match, after any inactivity decay. */
  before: number
  /** Visible RP after the match. */
  rating: number
  change: number
  /** Visible RP lost to inactivity since the previous point (0 or negative). */
  decay: number
  /** Visible RP change from games in other modes since the previous point, in combined seasons. */
  otherModes: number
}

export interface PublicRatingHistory {
  /** Visible RP before the first returned entry, or the opening rating when there are no games. */
  start: number | null
  entries: PublicRatingHistoryEntry[]
  /** Visible RP now, including decay since the last match. */
  current: number | null
  provisional?: boolean
  modeRankMinimum?: number | null
}

/** Latest completed rating events for one player and scope, oldest first. */
export async function loadRatingHistoryEvents(
  db: Database,
  playerId: string,
  scope: RatingHistoryScope,
  limit: number,
  seasonId?: string,
  publicEra = false,
): Promise<RatingHistoryEvent[]> {
  const rows = await db
    .select({
      matchId: playerRatingEvents.matchId,
      ratingBeforeMu: playerRatingEvents.ratingBeforeMu,
      ratingBeforeSigma: playerRatingEvents.ratingBeforeSigma,
      ratingAfterMu: playerRatingEvents.ratingAfterMu,
      ratingAfterSigma: playerRatingEvents.ratingAfterSigma,
      matchCreatedAt: playerRatingEvents.matchCreatedAt,
      matchCompletedAt: playerRatingEvents.matchCompletedAt,
      publicRatingBefore: playerRatingEvents.publicRatingBefore,
      publicRatingAfter: playerRatingEvents.publicRatingAfter,
      publicDecayDelta: playerRatingEvents.publicDecayDelta,
      publicSequence: playerRatingEvents.publicSequence,
      publicFormulaVersion: playerRatingEvents.publicFormulaVersion,
      publicCalibrationVersion: playerRatingEvents.publicCalibrationVersion,
      seasonId: playerRatingEvents.seasonId,
    })
    .from(playerRatingEvents)
    .innerJoin(matches, eq(matches.id, playerRatingEvents.matchId))
    .where(
      and(
        eq(playerRatingEvents.playerId, playerId),
        eq(playerRatingEvents.mode, scope),
        eq(matches.status, 'completed'),
        seasonId ? eq(matches.seasonId, seasonId) : undefined,
      ),
    )
    .orderBy(
      desc(publicEra ? playerRatingEvents.publicSequence : playerRatingEvents.matchCreatedAt),
      desc(playerRatingEvents.matchId),
    )
    .limit(limit)

  return rows.reverse()
}

/**
 * Checks that RP events form one unbroken chain in the season and returns visible points.
 * Throws when the chain is broken or the opening rating is missing, rather than guessing.
 */
export async function readPublicRatingHistory(
  db: Database,
  season: { id: string; ratingSystem: string; startsAt: number; endsAt: number | null; active: boolean },
  playerId: string,
  scope: RatingHistoryScope,
  events: readonly RatingHistoryEvent[],
  now = Date.now(),
): Promise<PublicRatingHistory> {
  const [seed] = await db
    .select({ rating: publicRatingSeeds.rating })
    .from(publicRatingSeeds)
    .where(
      and(
        eq(publicRatingSeeds.seasonId, season.id),
        eq(publicRatingSeeds.playerId, playerId),
        eq(publicRatingSeeds.mode, scope),
      ),
    )
    .limit(1)
  // A mode that shared the combined rating moved after games in any mode, so its chain has steps between its own games.
  const policy = await ratingPolicy(db, season.id, scope)
  const otherModeSteps = scope !== 'global' && policy === 'hybrid-v1'
  if (
    events.some(
      (event, index) =>
        event.publicRatingBefore == null ||
        event.publicRatingAfter == null ||
        event.seasonId !== season.id ||
        !event.publicFormulaVersion ||
        !event.publicCalibrationVersion ||
        !Number.isSafeInteger(event.publicSequence) ||
        event.publicSequence! <= 0 ||
        (index > 0 &&
          (event.publicSequence! <= events[index - 1]!.publicSequence! ||
            (!otherModeSteps &&
              Math.abs(event.publicRatingBefore - events[index - 1]!.publicRatingAfter! - event.publicDecayDelta) >
                1e-8))),
    )
  )
    throw new RatingHistoryError('Rating history is incomplete for this season.')
  if (events.length && !seed) throw new RatingHistoryError('The opening rating is missing for this season.')

  const start = events.length
    ? visiblePublicRating(events[0]!.publicRatingBefore! - events[0]!.publicDecayDelta)
    : seed
      ? visiblePublicRating(seed.rating)
      : null
  let previous = start ?? 0
  const entries = events.map(event => {
    const before = visiblePublicRating(event.publicRatingBefore!)
    const rating = visiblePublicRating(event.publicRatingAfter!)
    const decay = otherModeSteps
      ? before - visiblePublicRating(event.publicRatingBefore! - event.publicDecayDelta)
      : before - previous
    const entry = {
      matchId: event.matchId,
      at: event.matchCompletedAt ?? event.matchCreatedAt,
      before,
      rating,
      change: rating - before,
      decay,
      otherModes: before - previous - decay,
    }
    previous = rating
    return entry
  })

  const states = await db
    .select({ ...getTableColumns(seasonRatingStates), seasonEffectiveGames })
    .from(seasonRatingStates)
    .where(
      and(
        eq(seasonRatingStates.seasonId, season.id),
        eq(seasonRatingStates.playerId, playerId),
        eq(seasonRatingStates.mode, scope),
      ),
    )
    .limit(1)
  const [current] = await projectPublicRatingDecay(db, states, now, season)
  const placementMode = policy === 'placement-v1' && scope !== 'global' && scope !== 'red-death'
  if (placementMode && !current?.seasonGames) return { start: null, current: null, entries: [] }
  return {
    start,
    entries,
    ...(placementMode && season.active && current?.publicRating != null
      ? {
          modeRankMinimum:
            ladderBand({
              mode: scope,
              publicRating: current.publicRating,
              placement: true,
              seasonGames: current.seasonGames,
              seasonEffectiveGames: current.seasonEffectiveGames,
              effectiveGames: current.evidence.effectiveGames ?? 0,
            })?.minimum ?? null,
        }
      : {}),
    ...(policy === 'placement-v1' &&
    scope !== 'red-death' &&
    current?.publicRating != null &&
    isProvisional(current.evidence.effectiveGames)
      ? { provisional: true }
      : {}),
    current: current?.publicRating != null ? visiblePublicRating(current.publicRating) : null,
  }
}

async function ratingPolicy(db: Database, seasonId: string, mode: RatingHistoryScope) {
  const [row] = await db
    .select({ ratingPolicy: seasonRatingConfigurations.ratingPolicy })
    .from(seasonRatingConfigurations)
    .where(and(eq(seasonRatingConfigurations.seasonId, seasonId), eq(seasonRatingConfigurations.mode, mode)))
    .limit(1)
  return row?.ratingPolicy
}
