import type { ResultSeat } from './expected-record.ts'
import type { StatisticsFilter } from './query.ts'
import type { Database } from '@civup/db'
import type { PublicPlayerMatchups } from '@civup/session/public-statistics'
import type { SQL } from 'drizzle-orm'
import { and, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm'
import { playerMatchResults, players } from '@civup/db'
import { idList, publicRatingSeasons } from '../player-summary/read.ts'
import { resolveSeasonSelection } from '../season/selection.ts'
import { bestFirst, ExpectedTally, tallyFor, twoTeamGames } from './expected-record.ts'
import { publicPlayerIdentity } from './players.ts'
import { publicSeason } from './query.ts'

const MAX_GAMES = 1000
const MIN_GAMES = 5
const MAX_PLAYERS = 50
const MAX_PAIRS = 10

/** Every player of the matches `own` selects; `own` must be bounded and return match IDs. */
export async function loadResultSeats(db: Database, own: SQL): Promise<ResultSeat[]> {
  const rows = await db
    .select({
      matchId: playerMatchResults.matchId,
      playerId: playerMatchResults.playerId,
      leaderId: playerMatchResults.leaderId,
      team: playerMatchResults.team,
      won: playerMatchResults.won,
      ratingMode: playerMatchResults.ratingMode,
      ratingBefore: playerMatchResults.ratingBefore,
      seasonId: playerMatchResults.seasonId,
      finishedAt: playerMatchResults.finishedAt,
    })
    .from(playerMatchResults)
    .where(sql`${playerMatchResults.matchId} in (${own})`)
  return rows
}

/** Teammates, opponents, leader pairs and opposing leaders in a player's two-team games. */
export async function getPublicPlayerMatchups(
  db: Database,
  playerId: string,
  filter: StatisticsFilter,
): Promise<PublicPlayerMatchups> {
  const [selected] = await Promise.all([resolveSeasonSelection(db, filter.season), publicPlayerIdentity(db, playerId)])
  const seats = await loadResultSeats(
    db,
    sql`select ${playerMatchResults.matchId} from ${playerMatchResults} where ${and(
      eq(playerMatchResults.playerId, playerId),
      selected.season ? eq(playerMatchResults.seasonId, selected.season.id) : undefined,
      filter.mode === 'all' ? ne(playerMatchResults.gameMode, 'ffa') : eq(playerMatchResults.gameMode, filter.mode),
      filter.playType && filter.playType !== 'all' ? eq(playerMatchResults.playType, filter.playType) : undefined,
      eq(playerMatchResults.variant, 'standard'),
      eq(playerMatchResults.tournament, false),
      isNotNull(playerMatchResults.team),
    )} order by ${playerMatchResults.finishedAt} desc limit ${MAX_GAMES}`,
  )
  const publicSeasons = await publicRatingSeasons(
    db,
    seats.map(seat => seat.seasonId),
  )
  const games = twoTeamGames(seats, publicSeasons)
  const together = new Map<string, ExpectedTally>()
  const against = new Map<string, ExpectedTally>()
  const pairs = new Map<string, ExpectedTally>()
  const opponents = new Map<string, ExpectedTally>()
  const lastPlayed = new Map<string, number>()
  for (const game of games) {
    const own = game.seats.find(seat => seat.playerId === playerId)!
    for (const seat of game.seats) {
      if (seat === own) continue
      const teammate = seat.team === own.team
      tallyFor(teammate ? together : against, seat.playerId).add(game, own.won)
      lastPlayed.set(seat.playerId, Math.max(lastPlayed.get(seat.playerId) ?? 0, seat.finishedAt))
      if (!seat.leaderId) continue
      if (!teammate) tallyFor(opponents, seat.leaderId).add(game, own.won)
      else if (own.leaderId) tallyFor(pairs, `${own.leaderId}\0${seat.leaderId}`).add(game, own.won)
    }
  }
  const count = (id: string) => (together.get(id)?.games ?? 0) + (against.get(id)?.games ?? 0)
  const listed = [...lastPlayed.keys()]
    .filter(id => (together.get(id)?.games ?? 0) >= MIN_GAMES || (against.get(id)?.games ?? 0) >= MIN_GAMES)
    .sort((a, b) => count(b) - count(a) || a.localeCompare(b))
    .slice(0, MAX_PLAYERS)
  const identities = listed.length
    ? await db
        .select({ playerId: players.id, displayName: players.displayName, avatarUrl: players.avatarUrl })
        .from(players)
        .where(inArray(players.id, idList(listed)))
    : []
  const identity = new Map(identities.map(player => [player.playerId, player]))
  return {
    season: publicSeason(selected, filter.season),
    games: games.length,
    minimumGames: MIN_GAMES,
    players: listed.flatMap(id => {
      const player = identity.get(id)
      if (!player) return []
      return [
        {
          player: { ...player, displayName: player.displayName ?? id },
          with: together.get(id)?.record() ?? null,
          against: against.get(id)?.record() ?? null,
          lastPlayedAt: lastPlayed.get(id)!,
        },
      ]
    }),
    pairs: bestFirst(
      [...pairs].map(([key, tally]) => {
        const [leaderId, partnerId] = key.split('\0') as [string, string]
        return { leaderId, partnerId, ...tally.record() }
      }),
      MIN_GAMES,
    ).slice(0, MAX_PAIRS),
    opponents: bestFirst(
      [...opponents].map(([leaderId, tally]) => ({ leaderId, ...tally.record() })),
      MIN_GAMES,
    ),
  }
}
