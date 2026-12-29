import type { Database } from '@civup/db'
import type { PublicRatingSnapshot } from '@civup/rating'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { matches, playerRatingEvents, seasons } from '@civup/db'
import { LEADERBOARD_MODES } from '@civup/game'
import { isProvisional } from '../player/provisional.ts'
import { getStoredGameModeContext } from './draft-data.ts'

const RATING_EVENT_MATCH_ID_BATCH_SIZE = 40

type ModeRatingSnapshot = PublicRatingSnapshot & { provisional?: boolean }

interface ModeRatingSnapshotTarget {
  matchId: string
  playerId: string
  gameMode: string
  draftData: string | null
  ratingBeforeMu: number | null
  ratingBeforeSigma: number | null
  ratingAfterMu: number | null
  ratingAfterSigma: number | null
}

export async function hydrateModeRatingSnapshotsFromEvents<T extends ModeRatingSnapshotTarget>(
  db: Database,
  rows: readonly T[],
): Promise<Array<T & ModeRatingSnapshot>> {
  if (rows.length === 0) return [...rows]

  const matchIds = [...new Set(rows.map(row => row.matchId))]
  const eras = new Map<string, { publicEra: boolean; enabled: boolean }>()
  const events = new Map<
    string,
    Pick<ModeRatingSnapshotTarget, 'ratingBeforeMu' | 'ratingBeforeSigma' | 'ratingAfterMu' | 'ratingAfterSigma'> &
      ModeRatingSnapshot
  >()

  for (const matchIdBatch of chunk(matchIds, RATING_EVENT_MATCH_ID_BATCH_SIZE)) {
    const eventRows = await db
      .select({
        matchId: matches.id,
        playerId: playerRatingEvents.playerId,
        mode: playerRatingEvents.mode,
        ratingBeforeMu: playerRatingEvents.ratingBeforeMu,
        ratingBeforeSigma: playerRatingEvents.ratingBeforeSigma,
        ratingAfterMu: playerRatingEvents.ratingAfterMu,
        ratingAfterSigma: playerRatingEvents.ratingAfterSigma,
        publicRatingBefore: playerRatingEvents.publicRatingBefore,
        publicRatingAfter: playerRatingEvents.publicRatingAfter,
        ratingSystem: seasons.ratingSystem,
        publicReadsEnabled: seasons.publicReadsEnabled,
        // A reissued result needs the count at that match, including games carried into the season.
        placementGames: sql<number | null>`(
          select json_extract(cp.summary, '$.effectiveGames')
          from season_rating_checkpoints cp join season_rating_configurations c
            on c.season_id=cp.season_id and c.mode=cp.mode
          where cp.season_id=${matches.seasonId} and cp.sequence=${playerRatingEvents.publicSequence}
            and cp.player_id=${playerRatingEvents.playerId} and cp.mode=${playerRatingEvents.mode}
            and cp.match_id=${matches.id} and c.rating_policy='placement-v1'
        )`,
      })
      .from(matches)
      .leftJoin(seasons, eq(seasons.id, matches.seasonId))
      .leftJoin(
        playerRatingEvents,
        and(eq(playerRatingEvents.matchId, matches.id), inArray(playerRatingEvents.mode, [...LEADERBOARD_MODES])),
      )
      .where(inArray(matches.id, matchIdBatch))

    for (const event of eventRows) {
      eras.set(event.matchId, { publicEra: event.ratingSystem === 'rp', enabled: event.publicReadsEnabled === true })
      if (!event.playerId || !event.mode) continue
      events.set(eventKey(event.matchId, event.playerId, event.mode), {
        ratingBeforeMu: event.ratingBeforeMu,
        ratingBeforeSigma: event.ratingBeforeSigma,
        ratingAfterMu: event.ratingAfterMu,
        ratingAfterSigma: event.ratingAfterSigma,
        ...(event.ratingSystem === 'rp'
          ? ({
              ratingSystem: 'rp',
              ...(event.publicReadsEnabled && event.placementGames != null
                ? { provisional: isProvisional(event.placementGames) }
                : {}),
              publicRatingBefore: event.publicReadsEnabled ? event.publicRatingBefore : null,
              publicRatingAfter: event.publicReadsEnabled ? event.publicRatingAfter : null,
              publicRatingReady:
                event.publicReadsEnabled === true &&
                event.publicRatingBefore != null &&
                event.publicRatingAfter != null,
            } as const)
          : {}),
      })
    }
  }

  return rows.map(row => {
    const leaderboardMode = getStoredGameModeContext(row.gameMode, row.draftData)?.leaderboardMode ?? null
    const event = leaderboardMode ? events.get(eventKey(row.matchId, row.playerId, leaderboardMode)) : null
    if (event) return { ...row, ...event }
    return leaderboardMode && eras.get(row.matchId)?.publicEra
      ? { ...row, ratingSystem: 'rp', publicRatingBefore: null, publicRatingAfter: null, publicRatingReady: false }
      : row
  })
}

function eventKey(matchId: string, playerId: string, mode: string): string {
  return `${matchId}:${playerId}:${mode}`
}

function chunk<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let index = 0; index < values.length; index += size) chunks.push(values.slice(index, index + size))
  return chunks
}
