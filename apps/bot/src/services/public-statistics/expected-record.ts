import type { PublicExpectedRecord } from '@civup/session/public-statistics'

/** Weight of the RP difference per mode, fitted on two balanced teams. There is no model for FFA or Red Death. */
const RATING_WEIGHT: Partial<Record<string, number>> = { duel: 3.257, duo: 2.348, squad: 1.394 }
export const EXPECTED_PRIOR_GAMES = 20

export interface ResultSeat {
  matchId: string
  playerId: string
  leaderId: string | null
  team: number | null
  won: boolean
  /** The ladder whose RP applies; null for games that don't count toward one. */
  ratingMode: string | null
  ratingBefore: number | null
  seasonId: string
  finishedAt: number
}

export interface TwoTeamGame {
  seats: ResultSeat[]
  /** The winning team's chance before the match; null when any player's RP is missing or not public. */
  winnerChance: number | null
}

/** Games between two equal teams with one winner. Anything else is left out. */
export function twoTeamGames(seats: readonly ResultSeat[], publicSeasons: ReadonlySet<string>): TwoTeamGame[] {
  const byMatch = new Map<string, ResultSeat[]>()
  for (const seat of seats) {
    const match = byMatch.get(seat.matchId)
    if (match) match.push(seat)
    else byMatch.set(seat.matchId, [seat])
  }
  return [...byMatch.values()].flatMap(match => {
    const winners = match.filter(seat => seat.won)
    const losers = match.filter(seat => !seat.won)
    const oneTeam = (side: ResultSeat[]) => side[0]?.team != null && side.every(seat => seat.team === side[0]!.team)
    if (winners.length !== losers.length || !oneTeam(winners) || !oneTeam(losers)) return []
    if (winners[0]!.team === losers[0]!.team) return []
    const weight = RATING_WEIGHT[match[0]!.ratingMode ?? '']
    const usable =
      weight != null && publicSeasons.has(match[0]!.seasonId) && match.every(seat => seat.ratingBefore != null)
    const total = (side: ResultSeat[]) => side.reduce((sum, seat) => sum + seat.ratingBefore!, 0)
    return [
      {
        seats: match,
        winnerChance: usable
          ? 1 / (1 + Math.exp((-weight * (total(winners) - total(losers))) / (1000 * Math.sqrt(winners.length))))
          : null,
      },
    ]
  })
}

export class ExpectedTally {
  games = 0
  wins = 0
  ratedGames = 0
  private expected = 0

  add(game: TwoTeamGame, won: boolean) {
    this.games++
    if (won) this.wins++
    if (game.winnerChance == null) return
    this.ratedGames++
    this.expected += won ? game.winnerChance : 1 - game.winnerChance
  }

  /** Wins above expected per game, or null unless all of the player's `games` were counted with usable RP. */
  aboveExpected(games: number) {
    return games > 0 && this.games === games && this.ratedGames === games
      ? shrunkDelta(this.wins, this.expected, games)
      : null
  }

  record(): PublicExpectedRecord {
    const complete = this.games > 0 && this.ratedGames === this.games
    return {
      games: this.games,
      wins: this.wins,
      expectedRate: complete ? round((this.expected / this.games) * 100) : null,
      delta: shrunkDelta(this.wins, complete ? this.expected : this.games / 2, this.games),
    }
  }
}

/** Wins above expected per game in percentage points, as if 20 more games had gone as expected. */
export function shrunkDelta(wins: number, expectedWins: number, games: number) {
  return round(((wins - expectedWins) / (games + EXPECTED_PRIOR_GAMES)) * 100)
}

/** The tally for a key, created on first use. */
export function tallyFor(tallies: Map<string, ExpectedTally>, key: string) {
  let tally = tallies.get(key)
  if (!tally) tallies.set(key, (tally = new ExpectedTally()))
  return tally
}

/** Records with enough games, best first; the larger sample wins ties. */
export function bestFirst<T extends PublicExpectedRecord>(rows: T[], minimumGames: number): T[] {
  return rows.filter(row => row.games >= minimumGames).sort((a, b) => b.delta - a.delta || b.games - a.games)
}

const round = (value: number) => Math.round(value * 10) / 10
