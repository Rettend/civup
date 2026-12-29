import type { PublicRatingHistory as PublicRatingHistoryData } from '../player/rating-history.ts'
import type { SeasonSelection } from '../season/selection.ts'
import type { Database } from '@civup/db'
import type { PublicLeaderboardMode, PublicRatingHistory } from '@civup/session/public-statistics'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { matches, matchParticipants, playerRatingEvents } from '@civup/db'
import { displayRating, PUBLIC_RATING_BANDS } from '@civup/rating'
import { loadRatingHistoryEvents, RatingHistoryError, readPublicRatingHistory } from '../player/rating-history.ts'
import { getConfiguredDivisionLabel, getRankedRoleConfig } from '../ranked/roles.ts'
import { resolveSeasonSelection } from '../season/selection.ts'
import { publicPlayerIdentity } from './players.ts'
import { PublicStatisticsError, publicSeason } from './query.ts'

export const RATING_HISTORY_MAX_GAMES = 500

export async function getPublicRatingHistory(
  db: Database,
  kv: KVNamespace,
  guildId: string | undefined,
  playerId: string,
  options: { season: SeasonSelection; mode: PublicLeaderboardMode; games: number },
): Promise<PublicRatingHistory> {
  if (options.season === 'all') throw new PublicStatisticsError('Choose one season for rating history.')
  const [player, selected] = await Promise.all([
    publicPlayerIdentity(db, playerId),
    resolveSeasonSelection(db, options.season),
  ])
  const season = selected.season
  const publicEra = season?.ratingSystem === 'rp'
  const base = {
    player,
    season: publicSeason(selected, options.season),
    mode: options.mode,
    system: publicEra ? ('rp' as const) : ('legacy' as const),
  }
  const notReady: PublicRatingHistory = {
    ...base,
    ready: false,
    start: null,
    current: null,
    totalGames: 0,
    points: [],
    bands: [],
  }
  if (publicEra && !season.publicReadsEnabled) return notReady

  const [events, [total], config] = await Promise.all([
    loadRatingHistoryEvents(db, playerId, options.mode, options.games, season?.id, publicEra),
    db
      .select({ games: sql<number>`count(*)` })
      .from(playerRatingEvents)
      .innerJoin(matches, eq(matches.id, playerRatingEvents.matchId))
      .where(
        and(
          eq(playerRatingEvents.playerId, playerId),
          eq(playerRatingEvents.mode, options.mode),
          eq(matches.status, 'completed'),
          season ? eq(matches.seasonId, season.id) : undefined,
        ),
      ),
    publicEra && guildId ? getRankedRoleConfig(kv, guildId) : null,
  ])

  let history: Pick<PublicRatingHistoryData, 'start' | 'current'> & {
    entries: Array<
      Pick<PublicRatingHistoryData['entries'][number], 'matchId' | 'at' | 'rating' | 'change' | 'decay' | 'otherModes'>
    >
  }
  if (publicEra) {
    try {
      history = await readPublicRatingHistory(db, season, playerId, options.mode, events)
    } catch (error) {
      if (error instanceof RatingHistoryError) return notReady
      throw error
    }
  } else {
    const rating = (mu: number, sigma: number) => Math.round(displayRating(mu, sigma))
    const entries = events.map(event => {
      const before = rating(event.ratingBeforeMu, event.ratingBeforeSigma)
      const after = rating(event.ratingAfterMu, event.ratingAfterSigma)
      return {
        matchId: event.matchId,
        at: event.matchCompletedAt ?? event.matchCreatedAt,
        rating: after,
        change: after - before,
        decay: 0,
        otherModes: 0,
      }
    })
    const start = events[0] ? rating(events[0].ratingBeforeMu, events[0].ratingBeforeSigma) : null
    history = { start, current: entries.at(-1)?.rating ?? start, entries }
  }

  const participants = []
  // D1 allows at most 100 bound parameters per statement.
  for (let index = 0; index < events.length; index += 90) {
    participants.push(
      ...(await db
        .select({
          matchId: matchParticipants.matchId,
          leaderId: matchParticipants.civId,
          placement: matchParticipants.placement,
        })
        .from(matchParticipants)
        .where(
          and(
            eq(matchParticipants.playerId, playerId),
            inArray(
              matchParticipants.matchId,
              events.slice(index, index + 90).map(event => event.matchId),
            ),
          ),
        )),
    )
  }
  const byMatch = new Map(participants.map(row => [row.matchId, row]))
  return {
    ...base,
    ready: true,
    start: history.start,
    current: history.current ?? history.entries.at(-1)?.rating ?? history.start,
    totalGames: total?.games ?? 0,
    points: history.entries.map(entry => {
      const participant = byMatch.get(entry.matchId)
      return {
        matchId: entry.matchId,
        at: entry.at,
        rating: entry.rating,
        change: entry.change,
        decay: entry.decay,
        ...(entry.otherModes ? { otherModes: entry.otherModes } : {}),
        leaderId: participant?.leaderId || null,
        result: participant?.placement === 1 ? 'win' : 'loss',
        placement: participant?.placement ?? null,
      }
    }),
    bands: publicEra
      ? PUBLIC_RATING_BANDS.map(band => ({
          tier: band.tier,
          divisionMinimum: band.minimum,
          label: config ? getConfiguredDivisionLabel(config, band.minimum) : null,
        }))
      : [],
  }
}
