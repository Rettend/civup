import type { RankProofGame } from '@civup/rating'
import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { summarizeRankProof } from '@civup/rating'
import { applyMigrationFiles, migrationsBefore } from '../helpers/migrations.ts'

interface Seat {
  id: string
  team: number | null
  before: number
  placement: number
}
interface Game {
  matchId: string
  sequence: number
  mode: string
  seats: Seat[]
}

describe('recent rank wins migration', () => {
  test('backfills game facts and recent strong wins from recorded games, in either migration order', async () => {
    for (const [, before] of await migrationsBefore('0038_recent_rank_wins.sql')) {
      const sqlite = new Database(':memory:')
      try {
        await applyMigrationFiles(sqlite, before)
        const games = fixtureGames()
        seedFixture(sqlite, games)

        await applyMigrationFiles(sqlite, ['0038_recent_rank_wins.sql'])

        for (const game of games) {
          const rows = sqlite
            .prepare(
              'select player_id as playerId, team_size as teamSize, opponent_rating as opponentRating from player_rating_events where match_id = ? and mode = ?',
            )
            .all(game.matchId, game.mode) as Array<{
            playerId: string
            teamSize: number | null
            opponentRating: number | null
          }>
          expect(rows).toHaveLength(game.seats.length)
          for (const row of rows)
            expect({ teamSize: row.teamSize, opponentRating: row.opponentRating }).toEqual(
              expectedFacts(game, row.playerId),
            )
        }

        const global = sqlite
          .prepare(
            "select count(*) as n from player_rating_events where mode = 'global' and (team_size is not null or opponent_rating is not null)",
          )
          .get() as { n: number }
        expect(global.n).toBe(0)
        const legacy = sqlite
          .prepare(
            'select count(*) as n from player_rating_events where public_sequence is null and (team_size is not null or opponent_rating is not null)',
          )
          .get() as { n: number }
        expect(legacy.n).toBe(0)

        const states = sqlite
          .prepare(
            `select s.player_id as playerId, s.mode, p.player_id as proofPlayer,
              p.recent_tier1_wins as tier1, p.recent_tier2_wins as tier2, p.recent_tier3_wins as tier3
            from season_rating_states s
            left join season_rank_proofs p on p.season_id = s.season_id and p.player_id = s.player_id and p.mode = s.mode`,
          )
          .all() as Array<{
          playerId: string
          mode: string
          proofPlayer: string | null
          tier1: number
          tier2: number
          tier3: number
        }>
        expect(states.length).toBeGreaterThan(3)
        for (const state of states) {
          // Every mode state has a proof row and the global scope has none.
          expect(state.proofPlayer == null).toBe(state.mode === 'global')
          if (state.mode === 'global') continue
          const expected = summarizeRankProof(expectedHistory(games, state.playerId, state.mode))
          expect(state.tier1).toBeCloseTo(expected.tier1, 9)
          expect(state.tier2).toBeCloseTo(expected.tier2, 9)
          expect(state.tier3).toBeCloseTo(expected.tier3, 9)
        }
        const proofRows = sqlite.prepare('select count(*) as n from season_rank_proofs').get() as { n: number }
        expect(proofRows.n).toBe(states.filter(state => state.mode !== 'global').length)

        // A mode state without recorded games gets a row of zeros.
        const empty = states.find(state => state.playerId === 'a' && state.mode === 'duo')!
        expect([empty.tier1, empty.tier2, empty.tier3]).toEqual([0, 0, 0])

        // Only the latest 30 duel games count: the early wins against strong players have left the window.
        const duel = states.find(state => state.playerId === 'a' && state.mode === 'duel')!
        expect(expectedHistory(games, 'a', 'duel').length).toBeGreaterThan(30)
        expect(duel.tier1).toBeLessThan(
          expectedHistory(games, 'a', 'duel').reduce(
            (sum, game) => sum + (game.won && (game.opponentRating ?? 0) >= 1500 ? 1 / game.teamSize : 0),
            0,
          ),
        )

        // A team win counts for a share of the team, and the later loss adds nothing.
        const squad = states.find(state => state.playerId === 'a' && state.mode === 'squad')!
        expect(squad.tier1).toBeCloseTo(0.5, 9)
        // d beat a's team (strongest 1900) in the second game and lost the first.
        const other = states.find(state => state.playerId === 'd' && state.mode === 'squad')!
        expect(other.tier1).toBeCloseTo(0.5, 9)
      } finally {
        sqlite.close()
      }
    }
  })
})

function fixtureGames(): Game[] {
  const games: Game[] = []
  let sequence = 0
  // 36 duels: the first four are wins over a 1700 opponent that fall out of the latest 30.
  for (let k = 0; k < 36; k++) {
    const opponentBefore = k < 4 ? 1700 : 800 + ((k * 97) % 900)
    const aWins = k < 4 || k % 3 !== 0
    games.push({
      matchId: `duel-${k}`,
      sequence: ++sequence,
      mode: 'duel',
      seats: [
        { id: 'a', team: null, before: 1000 + k, placement: aWins ? 1 : 2 },
        { id: `o${k}`, team: null, before: opponentBefore, placement: aWins ? 2 : 1 },
      ],
    })
  }
  // A 2v2 where a and b beat c and d.
  games.push({
    matchId: 'squad-win',
    sequence: ++sequence,
    mode: 'squad',
    seats: [
      { id: 'a', team: 1, before: 1000, placement: 1 },
      { id: 'b', team: 1, before: 1900, placement: 1 },
      { id: 'c', team: 2, before: 1600, placement: 2 },
      { id: 'd', team: 2, before: 1100, placement: 2 },
    ],
  })
  // A 3-player free-for-all.
  games.push({
    matchId: 'ffa-1',
    sequence: ++sequence,
    mode: 'ffa',
    seats: [
      { id: 'a', team: null, before: 1000, placement: 1 },
      { id: 'c', team: null, before: 1250, placement: 2 },
      { id: 'd', team: null, before: 950, placement: 3 },
    ],
  })
  // A 2v2 that a's team loses.
  games.push({
    matchId: 'squad-loss',
    sequence: ++sequence,
    mode: 'squad',
    seats: [
      { id: 'a', team: 1, before: 1020, placement: 2 },
      { id: 'b', team: 1, before: 1900, placement: 2 },
      { id: 'c', team: 2, before: 1620, placement: 1 },
      { id: 'd', team: 2, before: 1100, placement: 1 },
    ],
  })
  return games
}

function opponentsOf(game: Game, playerId: string): Seat[] {
  const me = game.seats.find(seat => seat.id === playerId)!
  return game.seats.filter(seat => seat.id !== playerId && (me.team == null || seat.team !== me.team))
}

function expectedFacts(game: Game, playerId: string) {
  const me = game.seats.find(seat => seat.id === playerId)!
  return {
    teamSize: me.team == null ? 1 : game.seats.filter(seat => seat.team === me.team).length,
    opponentRating: Math.max(...opponentsOf(game, playerId).map(seat => seat.before)),
  }
}

function expectedHistory(games: Game[], playerId: string, mode: string): RankProofGame[] {
  return games
    .filter(game => game.mode === mode && game.seats.some(seat => seat.id === playerId))
    .sort((a, b) => a.sequence - b.sequence)
    .map(game => {
      const facts = expectedFacts(game, playerId)
      return {
        won: game.seats.find(seat => seat.id === playerId)!.placement === 1,
        teamSize: facts.teamSize,
        opponentRating: facts.opponentRating,
      }
    })
}

function seedFixture(sqlite: Database, games: Game[]) {
  sqlite.run("insert into seasons(id, name, starts_at, season_number) values ('s1', 'Test season', 0, 1)")
  const players = new Set(games.flatMap(game => game.seats.map(seat => seat.id)))
  for (const id of players) sqlite.run('insert into players(id, display_name, created_at) values (?, ?, 0)', [id, id])
  for (const game of games) {
    sqlite.run('insert into matches(id, game_mode, created_at) values (?, ?, 1)', [game.matchId, game.mode])
    for (const seat of game.seats) {
      sqlite.run('insert into match_participants(match_id, player_id, team, placement) values (?, ?, ?, ?)', [
        game.matchId,
        seat.id,
        seat.team,
        seat.placement,
      ])
      for (const scope of [game.mode, 'global'])
        sqlite.run(
          `insert into player_rating_events(match_id, player_id, mode, game_mode, rating_before_mu, rating_before_sigma,
            rating_after_mu, rating_after_sigma, wins_delta, match_created_at, season_id, public_sequence, public_rating_before)
          values (?, ?, ?, ?, 25, 8, 25, 8, ?, 1, 's1', ?, ?)`,
          [game.matchId, seat.id, scope, game.mode, seat.placement === 1 ? 1 : 0, game.sequence, seat.before],
        )
    }
  }
  // A legacy event without a public sequence is left alone.
  sqlite.run("insert into matches(id, game_mode, created_at) values ('legacy', 'duel', 1)")
  for (const id of ['a', 'c'])
    sqlite.run("insert into match_participants(match_id, player_id) values ('legacy', ?)", [id])
  for (const id of ['a', 'c'])
    sqlite.run(
      `insert into player_rating_events(match_id, player_id, mode, game_mode, rating_before_mu, rating_before_sigma,
        rating_after_mu, rating_after_sigma, wins_delta, match_created_at, season_id)
      values ('legacy', ?, 'duel', 'duel', 25, 8, 25, 8, 1, 1, 's1')`,
      [id],
    )
  sqlite.run(
    "insert into season_rating_states(season_id, player_id, mode, mu, sigma, evidence, updated_at) values ('s1', 'a', 'duo', 25, 8, '{}', 0)",
  )
  const modes = new Set(games.flatMap(game => game.seats.map(seat => `${seat.id}:${game.mode}`)))
  for (const key of modes) {
    const [playerId, mode] = key.split(':')
    for (const scope of [mode!, 'global'])
      sqlite.run(
        "insert or ignore into season_rating_states(season_id, player_id, mode, mu, sigma, evidence, updated_at) values ('s1', ?, ?, 25, 8, '{}', 0)",
        [playerId!, scope],
      )
  }
}

