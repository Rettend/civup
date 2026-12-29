import type { Env } from '../../src/env.ts'
import type { PublicLeaderDetail, PublicLeaderPage, PublicPlayerMatchups } from '@civup/session/public-statistics'
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { playerCivStats, playerMatchResults, players, seasons } from '@civup/db'
import { getLeaders } from '@civup/game'
import { registerPublicStatisticsRoutes } from '../../src/routes/public-statistics.ts'
import { civLeaderboardSnapshotKey } from '../../src/services/leaderboard/civ-snapshot.ts'
import { twoTeamGames } from '../../src/services/public-statistics/expected-record.ts'
import { getPublicPlayerLeader } from '../../src/services/public-statistics/leaders.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'
import { trackSqlite } from '../helpers/tracked-sqlite.ts'

const LEADERS = getLeaders('live').map(leader => leader.id)
const [ROME, GREECE, EGYPT, KOREA] = LEADERS as [string, string, string, string]

type Row = typeof playerMatchResults.$inferInsert
type Seat = [playerId: string, leaderId: string | null, rating: number | null]

async function setup() {
  const { db, sqlite } = await createTestDatabase()
  const kv = createTestKv()
  const env = { DB: createSqliteD1Database(sqlite), KV: kv, CIVUP_SECRET: 'test-secret' } as Env['Bindings']
  const app = new Hono<Env>()
  registerPublicStatisticsRoutes(app)
  await db.insert(seasons).values({
    id: 'season-one',
    seasonNumber: 1,
    name: 'Season One',
    startsAt: 0,
    active: true,
    ratingSystem: 'rp',
    publicReadsEnabled: true,
  })
  await db
    .insert(players)
    .values(['1', '2', '3', '4', '5'].map(id => ({ id, displayName: `Player ${id}`, createdAt: 0 })))
  const get = (path: string) => app.request(`https://stats.example/api/public/statistics${path}`, {}, env)
  return { db, sqlite, kv, get }
}

/** A two-team game; the first side won. */
function game(id: string, winners: Seat[], losers: Seat[], extra: Partial<Row> = {}): Row[] {
  const size = winners.length
  const mode = size === 1 ? 'duel' : size === 2 ? 'duo' : 'squad'
  return [...winners.map(seat => [seat, true] as const), ...losers.map(seat => [seat, false] as const)].map(
    ([[playerId, leaderId, ratingBefore], won]) => ({
      matchId: id,
      playerId,
      seasonId: 'season-one',
      gameMode: `${size}v${size}`,
      variant: 'standard',
      playType: 'ranked',
      mode,
      ratingMode: mode,
      rated: true,
      tournament: false,
      ordinaryLeader: !!leaderId,
      finishedAt: 1000,
      leaderId,
      team: won ? 0 : 1,
      placement: won ? 1 : 2,
      won,
      ratingBefore,
      ...extra,
    }),
  )
}

test('player matchups compare teammates, opponents and leaders with the rate their RP predicted', async () => {
  const { db, sqlite, get } = await setup()
  try {
    const rows = [
      ...Array.from({ length: 8 }, (_, index) =>
        game(
          `won-${index}`,
          [
            ['1', ROME, 1200],
            ['2', GREECE, 1200],
          ],
          [
            ['3', EGYPT, 1000],
            ['4', KOREA, 1000],
          ],
        ),
      ),
      ...Array.from({ length: 4 }, (_, index) =>
        game(
          `lost-${index}`,
          [
            ['3', EGYPT, 1000],
            ['4', KOREA, 1000],
          ],
          [
            ['1', ROME, 1200],
            ['2', GREECE, 1200],
          ],
        ),
      ),
      // Too few games with player 5 to be listed.
      game(
        'rare',
        [
          ['1', EGYPT, 1200],
          ['5', KOREA, 1200],
        ],
        [
          ['3', ROME, 1200],
          ['4', GREECE, 1200],
        ],
      ),
      game('tournament', [['1', ROME, 1200]], [['2', GREECE, 1200]], { tournament: true }),
      game('red-death', [['1', ROME, 1200]], [['2', GREECE, 1200]], { variant: 'red-death' }),
    ].flat()
    await db.insert(playerMatchResults).values(rows)
    const read = async (path = '') => (await (await get(`/players/1/matchups${path}`)).json()) as PublicPlayerMatchups
    const all = await read()
    const expected = 100 / (1 + Math.exp((-2.348 * 400) / (1000 * Math.SQRT2)))
    expect(all.games).toBe(13)
    const teammate = all.players.find(row => row.player.playerId === '2')!
    expect(teammate.player.displayName).toBe('Player 2')
    expect(teammate.against).toBeNull()
    expect(teammate.with).toMatchObject({ games: 12, wins: 8 })
    expect(teammate.with!.expectedRate).toBeCloseTo(expected, 0)
    expect(teammate.with!.delta).toBeCloseTo(((8 - (12 * expected) / 100) / 32) * 100, 0)
    expect(all.players.map(row => row.player.playerId)).not.toContain('5')
    expect(all.pairs).toEqual([expect.objectContaining({ leaderId: ROME, partnerId: GREECE, games: 12, wins: 8 })])
    expect(all.opponents.map(row => row.leaderId).sort()).toEqual([EGYPT, KOREA].sort())
    expect((await read('?mode=1v1')).games).toBe(0)
    expect((await read('?mode=ffa')).games).toBe(0)
    expect((await read('?playType=normal')).games).toBe(0)

    // Unpublished RP must not show through the prediction.
    await db.update(seasons).set({ publicReadsEnabled: false }).where(eq(seasons.id, 'season-one'))
    const hidden = await read()
    expect(hidden.players.find(row => row.player.playerId === '2')!.with).toEqual({
      games: 12,
      wins: 8,
      expectedRate: null,
      delta: 6.3,
    })
    expect((await get('/players/999/matchups')).status).toBe(404)
    expect((await get('/players/1/matchups?with=2')).status).toBe(400)
  } finally {
    sqlite.close()
  }
})

test('only games between two equal teams with one winner are predicted', () => {
  const seats = (rows: Row[]) => rows as Parameters<typeof twoTeamGames>[0] & Row[]
  const seasonIds = new Set(['season-one'])
  const duel = game('duel', [['1', ROME, 1000]], [['2', ROME, 1000]])
  expect(twoTeamGames(seats(duel), seasonIds)[0]?.winnerChance).toBe(0.5)
  expect(twoTeamGames(seats(duel), new Set())[0]?.winnerChance).toBeNull()
  const missing = game('missing', [['1', ROME, 1000]], [['2', ROME, null]])
  expect(twoTeamGames(seats(missing), seasonIds)[0]?.winnerChance).toBeNull()
  expect(twoTeamGames(seats(duel.map(row => ({ ...row, won: false }))), seasonIds)).toEqual([])
  expect(twoTeamGames(seats(duel.map(row => ({ ...row, team: null }))), seasonIds)).toEqual([])
})

test('leader details rank players by the adjusted score and add wins above expected only with complete RP', async () => {
  const { db, sqlite, get } = await setup()
  try {
    const rows = Array.from({ length: 12 }, (_, index) => {
      const own: Seat[] = [
        [index < 6 ? '1' : '2', ROME, index === 11 ? null : 1100],
        ['3', GREECE, 1000],
      ]
      const other: Seat[] = [
        ['4', EGYPT, 1000],
        ['5', KOREA, 1000],
      ]
      return index % 3 === 2 ? game(`game-${index}`, other, own) : game(`game-${index}`, own, other)
    }).flat()
    await db.insert(playerMatchResults).values(rows)
    await db.insert(playerCivStats).values(
      ['1', '2'].map(playerId => ({
        seasonId: 'season-one',
        gameMode: '2v2',
        playerId,
        civId: ROME,
        picks: 6,
        wins: 4,
        updatedAt: 1,
      })),
    )
    const read = async (query: string) => (await (await get(`/leaders/${ROME}${query}`)).json()) as PublicLeaderDetail
    const duo = await read('?scope=duo')
    expect(duo.players.map(row => [row.player.playerId, row.games, row.wins, row.ratedGames])).toEqual([
      ['1', 6, 4, 6],
      ['2', 6, 4, 5],
    ])
    const chance = 1 / (1 + Math.exp((-2.348 * 100) / (1000 * Math.SQRT2)))
    expect(duo.players[0]!.aboveExpected).toBeCloseTo(((4 - 6 * chance) / 26) * 100, 1)
    expect(duo.players[1]!.aboveExpected).toBeNull()
    expect(duo.partners).toEqual([
      expect.objectContaining({ leaderId: GREECE, games: 12, wins: 8, expectedRate: null }),
    ])
    expect(duo.opponents).toHaveLength(2)
    const own = await getPublicPlayerLeader(db, '1', ROME, { season: 'current', mode: '2v2' })
    expect(own.aboveExpected).toBe(duo.players[0]!.aboveExpected)
    expect((await getPublicPlayerLeader(db, '1', ROME, { season: 'current', mode: 'all' })).aboveExpected).toBeNull()

    const all = await read('')
    expect(all.players.map(row => row.aboveExpected)).toEqual([null, null])
    expect((await read('?scope=duo&season=all')).players[0]!.aboveExpected).toBeNull()
    expect(await read('?scope=ffa')).toMatchObject({ players: [], games: 0, partners: [], opponents: [] })
    await db.update(seasons).set({ publicReadsEnabled: false }).where(eq(seasons.id, 'season-one'))
    expect((await read('?scope=duo')).players.map(row => row.aboveExpected)).toEqual([null, null])
    expect((await get('/leaders/nobody')).status).toBe(404)
    expect((await get(`/leaders/${ROME}?scope=red-death`)).status).toBe(400)
  } finally {
    sqlite.close()
  }
})

test('the tier list ranks leaders with enough picks against the average and keeps the rest unranked', async () => {
  const { kv, sqlite, get } = await setup()
  try {
    const row = (civId: string, picks: number, wins: number) => ({
      civId,
      leaderName: civId,
      picks,
      wins,
      bans: 0,
      poolGames: 400,
      pickRatePct: 10,
      winRatePct: (wins / picks) * 100,
      banRatePct: 0,
    })
    await kv.put(
      civLeaderboardSnapshotKey(),
      JSON.stringify({
        periodId: 'one',
        updatedAt: 1,
        historyInitialized: true,
        label: 'One',
        modeScope: 'all',
        completedMatchCount: 400,
        rows: [row('weak', 100, 35), row('few', 20, 20), row('strong', 100, 65), row('even', 180, 80)],
      }),
    )
    const page = (await (await get('/leaders?sort=tier')).json()) as PublicLeaderPage
    expect(page.items.map(item => [item.leaderId, item.tier])).toEqual([
      ['strong', 'S'],
      ['even', 'C'],
      ['weak', 'D'],
      ['few', null],
    ])
    expect(page.items[0]!.delta).toBeCloseTo(12.5, 1)
    expect(page.items[3]!.delta).toBeNull()
  } finally {
    sqlite.close()
  }
})

test('matchup reads stay bounded by one player or one leader on a full season', async () => {
  const { db, sqlite, get } = await setup()
  try {
    const ids = Array.from({ length: 80 }, (_, index) => String(index + 100))
    await db.insert(players).values(ids.map(id => ({ id, displayName: `Player ${id}`, createdAt: 0 })))
    let seed = 7
    const random = (max: number) => (seed = (seed * 48271) % 2147483647) % max
    const rows: Row[] = []
    for (let index = 0; index < 4000; index++) {
      const size = [1, 2, 3, 4][index % 4]!
      const taken = new Set<string>()
      while (taken.size < size * 2) taken.add(ids[Math.min(random(80), random(80))]!)
      const seats = [...taken].map((id): Seat => [id, LEADERS[random(LEADERS.length)]!, 900 + random(500)])
      rows.push(...game(`bulk-${index}`, seats.slice(0, size), seats.slice(size), { finishedAt: index }))
    }
    for (let at = 0; at < rows.length; at += 500) await db.insert(playerMatchResults).values(rows.slice(at, at + 500))
    const count = (filter: (row: Row) => boolean) => rows.filter(filter).length
    const busiest = [...ids].sort((a, b) => count(row => row.playerId === b) - count(row => row.playerId === a))[0]!
    const tracker = trackSqlite(sqlite)
    const measure = async (path: string) => {
      tracker.reset()
      expect((await get(path)).status).toBe(200)
      return tracker.counts.rowsRead
    }
    const player = await measure(`/players/${busiest}/matchups`)
    const leader = await measure(`/leaders/${ROME}`)
    const duel = await measure(`/leaders/${ROME}?scope=duel`)
    tracker.restore()
    if (process.env.CIVUP_STATS_REPORT)
      console.log({ stored: rows.length, games: count(row => row.playerId === busiest), player, leader, duel })
    expect(player).toBeLessThan(8 * count(row => row.playerId === busiest) + 120)
    expect(leader).toBeLessThan(8 * count(row => row.leaderId === ROME) + 120)
    expect(duel).toBeLessThan(leader / 4)
    const plan = (own: string, value: string) =>
      (
        sqlite
          .query(
            `explain query plan select * from player_match_results where match_id in (select match_id from player_match_results where ${own} = ? and season_id = 'season-one' order by finished_at desc limit 1000)`,
          )
          .all(value) as Array<{ detail: string }>
      ).map(step => step.detail)
    for (const steps of [plan('leader_id', ROME), plan('player_id', busiest)])
      expect(steps.some(step => step.startsWith('SCAN'))).toBe(false)
    expect(plan('leader_id', ROME).join(' ')).toContain('player_match_results_leader_idx')
  } finally {
    sqlite.close()
  }
})
