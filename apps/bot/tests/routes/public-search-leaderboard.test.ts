import type { Env } from '../../src/env.ts'
import type {
  PublicLeaderboardPage,
  PublicPlayerProfile,
  PublicPlayerSearchPage,
} from '@civup/session/public-statistics'
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import {
  matches,
  matchParticipants,
  playerRatings,
  players,
  seasonRatingStates,
  seasons,
  seasonStandingSnapshots,
  socialProfiles,
} from '@civup/db'
import { createDb } from '@civup/db'
import { getLeaderboardMinGames, OVERALL_RANK_POLICY_VERSION, PUBLIC_RATING_BANDS } from '@civup/rating'
import { registerPublicStatisticsRoutes } from '../../src/routes/public-statistics.ts'
import {
  getStoredLeaderboardModeSnapshot,
  leaderboardModeSnapshotKey,
  rebuildLeaderboardModeSnapshot,
} from '../../src/services/leaderboard/snapshot.ts'
import { drainPlayerSummaryQueue } from '../../src/services/player-summary/projection.ts'
import { buildPublicPlayerSearchQuery } from '../../src/services/public-statistics/search.ts'
import { RANKED_ROLE_CONFIG_KEY_PREFIX } from '../../src/services/ranked/roles.ts'
import { useCombinedRating } from '../helpers/combined-season.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const base = '/api/public/statistics'
const guildId = 'fixture-guild'

async function setup() {
  const { db, sqlite } = await createTestDatabase()
  const kv = createTestKv()
  const env = {
    DB: createSqliteD1Database(sqlite),
    KV: kv,
    CIVUP_SECRET: 'test-secret',
    ALLOWED_DISCORD_GUILD_ID: guildId,
  } as Env['Bindings']
  const app = new Hono<Env>()
  registerPublicStatisticsRoutes(app)
  await db.insert(seasons).values({
    id: 'season-one',
    seasonNumber: 3,
    name: 'Season Three',
    startsAt: 1000,
    active: true,
    ratingSystem: 'rp',
    publicReadsEnabled: true,
    isolatedRatingsEnabled: true,
  })
  const request = async <T>(path: string) => {
    while ((await drainPlayerSummaryQueue(db)).more);
    const response = await app.request(`https://stats.example${base}${path}`, {}, env)
    return { status: response.status, body: (await response.json()) as T }
  }
  return { db, sqlite, kv, env, request }
}

test('player search matches the start of display names, ignoring case, and only Discord players', async () => {
  const { db, sqlite, request } = await setup()
  try {
    await db.insert(players).values([
      { id: '401', displayName: 'Ann Lee', createdAt: 0 },
      { id: '403', displayName: 'Anna', createdAt: 0 },
      { id: '402', displayName: 'ANNA', createdAt: 0 },
      { id: '404', displayName: 'Annabel', createdAt: 0, avatarUrl: 'https://cdn.example/a.png' },
      { id: '405', displayName: 'Joanna', createdAt: 0 },
      { id: 'bot:2v2:2', displayName: 'Anna Bot', createdAt: 0 },
      { id: '406', displayName: '日本語プレイヤー', createdAt: 0 },
      { id: '407', displayName: 'Иван', createdAt: 0 },
      { id: '409', displayName: '100% Wolf', createdAt: 0 },
      { id: '410', displayName: 'Zo🦊', createdAt: 0 },
      ...Array.from({ length: 10 }, (_, index) => ({
        id: String(500 + index),
        displayName: `Mia ${String(index + 1).padStart(2, '0')}`,
        createdAt: 0,
      })),
    ])
    await db.insert(socialProfiles).values({ playerId: '401', username: 'zebra_fan', displayName: 'Ann Lee' })

    const ids = async (query: string) =>
      (await request<PublicPlayerSearchPage>(`/search/players?q=${encodeURIComponent(query)}`)).body.items.map(
        item => item.playerId,
      )
    // Prefix only: Joanna does not match, and the synthetic player is never returned.
    expect(await ids('ann')).toEqual(['401', '402', '403', '404'])
    expect(await ids('ANNA')).toEqual(['402', '403', '404'])
    expect(await ids('日本')).toEqual(['406'])
    expect(await ids('Ив')).toEqual(['407'])
    expect(await ids(' ann ')).toEqual(['401', '402', '403', '404'])
    // Characters from the name are never read as patterns.
    expect(await ids('%%')).toEqual([])
    expect(await ids('_o')).toEqual([])
    expect(await ids('10')).toEqual(['409'])
    // A character outside the Basic Multilingual Plane right after the prefix.
    expect(await ids('zo')).toEqual(['410'])
    expect(await ids('mia')).toEqual(['500', '501', '502', '503', '504', '505', '506', '507'])
    // Discord usernames stay private to the signed-in search.
    expect(await ids('zebra')).toEqual([])

    const found = await request<PublicPlayerSearchPage>('/search/players?q=annab')
    expect(found.body).toEqual({
      query: 'annab',
      items: [{ playerId: '404', displayName: 'Annabel', avatarUrl: 'https://cdn.example/a.png' }],
    })

    for (const [path, error] of [
      ['/search/players?q=a', 'Enter at least two characters of a player name.'],
      ['/search/players?q=%20a%20', 'Enter at least two characters of a player name.'],
      ['/search/players', 'Enter at least two characters of a player name.'],
      [`/search/players?q=${'a'.repeat(33)}`, 'Enter 32 characters or fewer.'],
      ['/search/players?q=ann&q=bob', 'Choose supported filters once each.'],
      ['/search/players?q=ann&season=1', 'Choose supported filters once each.'],
    ] as const) {
      const rejected = await request<{ error: string }>(path)
      expect(rejected.status).toBe(400)
      expect(rejected.body.error).toBe(error)
    }
  } finally {
    sqlite.close()
  }
})

test('player search scans the display name index, not the player table', async () => {
  const { db, sqlite } = await setup()
  try {
    const { sql, params } = buildPublicPlayerSearchQuery(db, 'ann').toSQL()
    const plan = sqlite.prepare(`explain query plan ${sql}`).all(...(params as string[])) as Array<{ detail: string }>
    const details = plan.map(step => step.detail).join('\n')
    expect(details).toContain('USING INDEX players_display_name_nocase')
    expect(details).not.toMatch(/SCAN players/)
    expect(details).not.toContain('USE TEMP B-TREE')
  } finally {
    sqlite.close()
  }
})

async function configureLabels(kv: KVNamespace, championCount?: number) {
  await kv.put(
    `${RANKED_ROLE_CONFIG_KEY_PREFIX}${guildId}`,
    JSON.stringify({
      divisionPolicy: { version: OVERALL_RANK_POLICY_VERSION, roleIdsByMinimum: {} },
      tiers: Array.from({ length: 5 }, (_, index) => ({ label: `Rank ${index + 1}`, roleId: `role-${index}` })),
      championCount,
    }),
  )
}

async function addLadderPlayers(
  db: Awaited<ReturnType<typeof setup>>['db'],
  rows: Array<{ id: string; name: string; rating: number; games: number }>,
) {
  await db.insert(players).values(rows.map(row => ({ id: row.id, displayName: row.name, createdAt: 0 })))
  await db.insert(playerRatings).values(
    rows.map(row => ({
      playerId: row.id,
      mode: 'duel',
      publicRating: row.rating,
      gamesPlayed: row.games,
      wins: Math.floor(row.games / 2),
      effectiveGames: row.games,
    })),
  )
  await db.insert(seasonRatingStates).values(
    rows.map(row => ({
      seasonId: 'season-one',
      playerId: row.id,
      mode: 'duel',
      mu: 25,
      sigma: 8,
      publicRating: row.rating,
      seasonGames: row.games,
      seasonWins: Math.floor(row.games / 2),
      evidence: { effectiveGames: row.games },
      updatedAt: 1,
    })),
  )
}

function publishLadder(
  kv: KVNamespace,
  rows: Array<{ id: string; rating: number; games: number }>,
  seasonNumber = 3,
  publicReadsEnabled = true,
) {
  return kv.put(
    leaderboardModeSnapshotKey('duel'),
    JSON.stringify({
      version: 6,
      ratingSystem: 'rp',
      publicReadsEnabled,
      seasonNumber,
      updatedAt: 1234,
      rows: rows.map(row => ({
        playerId: row.id,
        mu: 25,
        sigma: 8,
        publicRating: row.rating,
        gamesPlayed: row.games,
        seasonGames: row.games,
        wins: Math.floor(row.games / 2),
        lastPlayedAt: 100,
      })),
    }),
  )
}

async function addRankedDuels(
  db: Awaited<ReturnType<typeof setup>>['db'],
  seasonId: string,
  leaders: Array<[string, string]>,
) {
  for (const [index, [first, second]] of leaders.entries()) {
    const id = `${seasonId}-duel-${index}`
    await db.insert(matches).values({
      id,
      gameMode: '1v1',
      status: 'completed',
      seasonId,
      createdAt: 100 + index,
      completedAt: 200 + index,
      draftData: JSON.stringify({
        gameSettings: {
          schemaVersion: 1,
          policyVersion: 1,
          revision: 1,
          playType: 'ranked',
          ruleset: 'standard',
          values: {},
        },
      }),
    })
    await db.insert(matchParticipants).values([
      { matchId: id, playerId: '101', team: 0, civId: first, placement: 1 },
      { matchId: id, playerId: '102', team: 1, civId: second, placement: 2 },
    ])
  }
}

test('current ladder rows equal the profile rank, page by position, and focus on a player', async () => {
  const { db, sqlite, kv, request } = await setup()
  try {
    await configureLabels(kv)
    const ladder = [
      { id: '101', name: 'Player One', rating: 1500, games: 12 },
      { id: '102', name: 'Player Two', rating: 1400, games: 12 },
      { id: '103', name: 'Player Three', rating: 1300, games: 12 },
      // The same rating is ordered by player ID, as the profile does.
      { id: '105', name: 'Player Five', rating: 1000, games: 9 },
      { id: '104', name: 'Player Four', rating: 1000, games: 9 },
      // Fewer than five rated games: no position.
      { id: '106', name: 'Player Six', rating: 1600, games: 4 },
    ]
    await addLadderPlayers(db, ladder)
    await publishLadder(kv, ladder)
    await addRankedDuels(db, 'season-one', [
      ['rome-trajan', 'japan-hojo'],
      ['rome-trajan', 'japan-hojo'],
      ['egypt-cleopatra', 'japan-hojo'],
    ])

    const { body: first } = await request<PublicLeaderboardPage>('/leaderboards/duel')
    expect(first).toMatchObject({
      mode: 'duel',
      season: { selection: 'current', id: 'season-one', number: 3 },
      system: 'rp',
      ready: true,
      total: 5,
      minimumGames: 18,
      minimumIncludesEarlierSeasons: true,
      overallLeaderboard: false,
      distribution: null,
      updatedAt: 1234,
      offset: 0,
      nextOffset: null,
      focus: null,
    })
    expect(first.items.map(row => [row.position, row.player.playerId])).toEqual([
      [1, '101'],
      [2, '102'],
      [3, '103'],
      [4, '104'],
      [5, '105'],
    ])
    expect(first.items[0]!.leaders).toEqual([
      { leaderId: 'rome-trajan', games: 2, wins: 2, firstPlaceRate: 100 },
      { leaderId: 'egypt-cleopatra', games: 1, wins: 1, firstPlaceRate: 100 },
    ])
    expect(first.items[1]!.leaders[0]).toMatchObject({ leaderId: 'japan-hojo', games: 3, wins: 0 })
    expect(first.items[3]).toMatchObject({ player: { displayName: 'Player Four' }, leaders: [] })

    // Every row is the rank the profile shows for the same player, season and ladder.
    for (const row of first.items) {
      const profile = await request<PublicPlayerProfile>(`/players/${row.player.playerId}?mode=1v1`)
      expect(row.rank).toEqual(profile.body.ratings[0]!)
      expect(row.rank.rank).toBe(row.position)
    }
    expect(first.items[0]!.rank).toMatchObject({ rating: 1500, games: 12, wins: 6 })
    expect(first.items[0]!.rank.label).toMatch(/^Rank \d/)

    const middle = (await request<PublicLeaderboardPage>('/leaderboards/duel?offset=2&limit=2')).body
    expect(middle.items.map(row => row.position)).toEqual([3, 4])
    expect([middle.offset, middle.nextOffset]).toEqual([2, 4])
    const last = (await request<PublicLeaderboardPage>('/leaderboards/duel?offset=4&limit=2')).body
    expect(last.items.map(row => row.position)).toEqual([5])
    expect(last.nextOffset).toBeNull()
    const beyond = (await request<PublicLeaderboardPage>('/leaderboards/duel?offset=40')).body
    expect(beyond).toMatchObject({ ready: true, total: 5, items: [], nextOffset: null })

    // A player's page replaces the requested offset.
    const focused = (await request<PublicLeaderboardPage>('/leaderboards/duel?limit=2&offset=0&player=105')).body
    expect(focused.items.map(row => row.position)).toEqual([5])
    expect([focused.offset, focused.focus]).toEqual([4, { playerId: '105', position: 5 }])
    const second = (await request<PublicLeaderboardPage>('/leaderboards/duel?limit=2&player=104')).body
    expect(second.items.map(row => row.position)).toEqual([3, 4])
    expect([second.offset, second.focus]).toEqual([2, { playerId: '104', position: 4 }])
    // Without a position the requested offset stays.
    for (const player of ['106', '999']) {
      const none = (await request<PublicLeaderboardPage>(`/leaderboards/duel?limit=2&offset=2&player=${player}`)).body
      expect([none.offset, none.focus, none.items.map(row => row.position)]).toEqual([2, null, [3, 4]])
    }

    // A ladder published for another season, or with RP hidden, shows no rows.
    await publishLadder(kv, ladder, 2)
    expect((await request<PublicLeaderboardPage>('/leaderboards/duel')).body).toMatchObject({
      ready: false,
      total: 0,
      items: [],
      nextOffset: null,
      focus: null,
    })
    await publishLadder(kv, ladder)
    await db.update(seasons).set({ publicReadsEnabled: false })
    const hidden = (await request<PublicLeaderboardPage>('/leaderboards/duel?player=101')).body
    expect(hidden).toMatchObject({
      ready: false,
      total: 0,
      items: [],
      distribution: null,
      updatedAt: null,
      focus: null,
    })
  } finally {
    sqlite.close()
  }
})

test('a closed season ladder follows its saved standings and counts its tiers', async () => {
  const { db, sqlite, kv, request } = await setup()
  try {
    await configureLabels(kv)
    await kv.put(
      `ranked-roles:season-snapshots:${guildId}`,
      JSON.stringify({
        bySeasonId: {
          closed: {
            seasonNumber: 2,
            seasonName: 'Season Two',
            roles: {},
            labels: { tier1: 'S2 Top', tier2: 'S2 High' },
          },
        },
      }),
    )
    await db.insert(seasons).values({
      id: 'closed',
      seasonNumber: 2,
      name: 'Season Two',
      startsAt: 1,
      endsAt: 999,
      active: false,
      ratingSystem: 'rp',
      publicReadsEnabled: true,
      isolatedRatingsEnabled: true,
      standingsRevision: 2,
    })
    const finished = [
      { id: '101', name: 'Player One', rating: 1700, games: 20, position: 1, tier: 'tier1' },
      { id: '102', name: 'Player Two', rating: 1450, games: 15, position: 2, tier: 'tier2' },
      { id: '103', name: 'Player Three', rating: 1400, games: 11, position: 3, tier: 'tier2' },
      { id: '104', name: 'Player Four', rating: 900, games: 3, position: null, tier: 'tier5' },
    ]
    await db.insert(players).values(finished.map(row => ({ id: row.id, displayName: row.name, createdAt: 0 })))
    await db
      .insert(playerRatings)
      .values(
        finished.map(row => ({ playerId: row.id, mode: 'duel', publicRating: row.rating, gamesPlayed: row.games })),
      )
    await db.insert(seasonRatingStates).values(
      finished.map(row => ({
        seasonId: 'closed',
        playerId: row.id,
        mode: 'duel',
        mu: 25,
        sigma: 8,
        publicRating: row.rating,
        seasonGames: row.games,
        seasonWins: Math.floor(row.games / 2),
        evidence: {},
        updatedAt: 1,
      })),
    )
    await db.insert(seasonStandingSnapshots).values({
      seasonId: 'closed',
      revision: 2,
      version: 2,
      payload: JSON.stringify({
        modes: [
          ...finished.map(row => ({
            playerId: row.id,
            mode: 'duel',
            rating: row.rating,
            position: row.position,
            peakTier: row.tier,
            peakRating: row.rating,
          })),
          // Other ladders of the same season do not count.
          { playerId: '104', mode: 'ffa', rating: 800, position: 1, peakTier: 'tier2', peakRating: 800 },
        ],
        peaks: [],
        graphScores: [],
      }),
    })
    await addRankedDuels(db, 'closed', [['rome-trajan', 'japan-hojo']])
    // Saving rating rows advances the revision; the standings above were saved at revision 2.
    await db.update(seasons).set({ standingsRevision: 2 }).where(eq(seasons.id, 'closed'))

    const { body: page } = await request<PublicLeaderboardPage>('/leaderboards/duel?season=2')
    expect(page).toMatchObject({
      season: { selection: 2, id: 'closed', number: 2 },
      system: 'rp',
      ready: true,
      total: 3,
      updatedAt: null,
      offset: 0,
      nextOffset: null,
      focus: null,
    })
    expect(page.items.map(row => [row.position, row.player.playerId])).toEqual([
      [1, '101'],
      [2, '102'],
      [3, '103'],
    ])
    expect(page.items[0]!.leaders).toEqual([{ leaderId: 'rome-trajan', games: 1, wins: 1, firstPlaceRate: 100 }])
    // Highest tier first, with the labels saved for that season.
    expect(page.distribution).toEqual([
      { tier: 'tier1', divisionMinimum: null, label: 'S2 Top', players: 1 },
      { tier: 'tier2', divisionMinimum: null, label: 'S2 High', players: 2 },
    ])
    for (const row of page.items) {
      const profile = await request<PublicPlayerProfile>(`/players/${row.player.playerId}?mode=1v1&season=2`)
      expect(row.rank).toEqual(profile.body.ratings[0]!)
      expect(row.rank).toMatchObject({ rank: row.position, tier: row.position === 1 ? 'tier1' : 'tier2' })
    }

    const focused = (await request<PublicLeaderboardPage>('/leaderboards/duel?season=2&limit=2&player=103')).body
    expect(focused.items.map(row => row.position)).toEqual([3])
    expect([focused.offset, focused.focus, focused.nextOffset]).toEqual([2, { playerId: '103', position: 3 }, null])
    const paged = (await request<PublicLeaderboardPage>('/leaderboards/duel?season=2&limit=2')).body
    expect([paged.items.length, paged.nextOffset, paged.total]).toEqual([2, 2, 3])
    // Below the minimum games, or on another ladder.
    const unplaced = (await request<PublicLeaderboardPage>('/leaderboards/duel?season=2&player=104&offset=1&limit=1'))
      .body
    expect([unplaced.focus, unplaced.items.map(row => row.position)]).toEqual([null, [2]])
    expect((await request<PublicLeaderboardPage>('/leaderboards/squad?season=2')).body).toMatchObject({
      ready: true,
      total: 0,
      items: [],
      distribution: [],
    })

    // Past ladders show the minimum games of their season: 18 effective games once each mode had its own RP under the
    // combined rank, and FFA keeps its own.
    expect(page).toMatchObject({
      minimumGames: getLeaderboardMinGames('duel'),
      minimumIncludesEarlierSeasons: false,
      overallLeaderboard: false,
    })
    await useCombinedRating(db, 'closed')
    expect((await request<PublicLeaderboardPage>('/leaderboards/duel?season=2')).body).toMatchObject({
      minimumGames: 18,
      minimumIncludesEarlierSeasons: true,
      overallLeaderboard: true,
    })
    expect((await request<PublicLeaderboardPage>('/leaderboards/ffa?season=2')).body).toMatchObject({
      minimumGames: getLeaderboardMinGames('ffa'),
      minimumIncludesEarlierSeasons: false,
      overallLeaderboard: true,
    })

    // Standings saved for an older revision, or RP that is not public, are not shown.
    await db.update(seasons).set({ standingsRevision: 3 }).where(eq(seasons.id, 'closed'))
    expect((await request<PublicLeaderboardPage>('/leaderboards/duel?season=2')).body).toMatchObject({
      ready: false,
      total: 0,
      items: [],
    })
    await db.update(seasons).set({ standingsRevision: 2, publicReadsEnabled: false }).where(eq(seasons.id, 'closed'))
    expect((await request<PublicLeaderboardPage>('/leaderboards/duel?season=2')).body).toMatchObject({
      ready: false,
      total: 0,
      items: [],
      distribution: null,
    })
  } finally {
    sqlite.close()
  }
})

test('a ladder page of 100 uses the same queries as a page of one and binds at most 100 values', async () => {
  const { db, sqlite, kv, env, request } = await setup()
  try {
    const ladder = Array.from({ length: 120 }, (_, index) => ({
      id: String(1000 + index),
      name: `Player ${index}`,
      rating: 2000 - index,
      games: 10,
    }))
    await addLadderPlayers(db, ladder)
    await publishLadder(kv, ladder)
    const prepare = env.DB.prepare.bind(env.DB)
    let statements = 0
    let widest = 0
    env.DB.prepare = (query: string) => {
      statements++
      const statement = prepare(query)
      const bind = statement.bind.bind(statement)
      statement.bind = (...values: unknown[]) => {
        widest = Math.max(widest, values.length)
        return bind(...values)
      }
      return statement
    }
    await request('/leaderboards/duel?limit=1')
    const one = statements
    statements = 0
    const { body } = await request<PublicLeaderboardPage>('/leaderboards/duel?limit=100&offset=10')
    expect(body.items).toHaveLength(100)
    expect(body.items[0]).toMatchObject({ position: 11, rank: { rank: 11, rating: 1990 } })
    expect(body.nextOffset).toBe(110)
    expect(statements).toBe(one)
    expect(widest).toBeLessThanOrEqual(100)
  } finally {
    sqlite.close()
  }
})

test('ladder requests reject choices that have no ladder', async () => {
  const { sqlite, request } = await setup()
  try {
    for (const [path, status, error] of [
      ['/leaderboards/1v1', 400, 'Choose Overall, Duel, Duo, Squad, FFA, or Red Death.'],
      ['/leaderboards/duel?season=all', 400, 'Choose Current or a season number.'],
      ['/leaderboards/duel?season=soon', 400, 'Choose Current, All time, or a season number.'],
      ['/leaderboards/duel?season=9', 404, 'Season not found.'],
      ['/leaderboards/duel?limit=0', 400, 'Choose a number from 1 to 100.'],
      ['/leaderboards/duel?limit=101', 400, 'Choose a number from 1 to 100.'],
      ['/leaderboards/duel?offset=-1', 400, 'Choose a number from 0 to 100000.'],
      ['/leaderboards/duel?player=bot:2v2:2', 400, 'Choose a valid player.'],
      ['/leaderboards/duel?mode=duel', 400, 'Choose supported filters once each.'],
    ] as const) {
      const rejected = await request<{ error: string }>(path)
      expect([path, rejected.status, rejected.body.error]).toEqual([path, status, error])
    }
  } finally {
    sqlite.close()
  }
})

interface RatedPlayer {
  id: string
  rating: number
  games: number
  effectiveGames?: number
}

/** Players with the inputs of their ladder tier, as the bot saves them, and the ladder rebuilt from them. */
async function addRatedPlayers(db: Awaited<ReturnType<typeof setup>>['db'], rows: RatedPlayer[], mode = 'duel') {
  await db.insert(players).values(rows.map(row => ({ id: row.id, displayName: `Player ${row.id}`, createdAt: 0 })))
  await db.insert(playerRatings).values(
    rows.map(row => ({
      playerId: row.id,
      mode,
      publicRating: row.rating,
      gamesPlayed: row.games,
      wins: Math.floor(row.games / 2),
      effectiveGames: row.effectiveGames ?? row.games,
    })),
  )
  await db.insert(seasonRatingStates).values(
    rows.map(row => ({
      seasonId: 'season-one',
      playerId: row.id,
      mode,
      mu: 25,
      sigma: 8,
      publicRating: row.rating,
      seasonGames: row.games,
      seasonWins: Math.floor(row.games / 2),
      evidence: { effectiveGames: row.effectiveGames ?? row.games },
      updatedAt: 1,
    })),
  )
}

test('the distribution of the current ladder equals the tiers of the players shown on it', async () => {
  const { db, sqlite, kv, request } = await setup()
  try {
    // No Champions, so the counts are the tiers alone.
    await configureLabels(kv, 0)
    await addRatedPlayers(
      db,
      [
        { id: '201', rating: 1550, games: 24 },
        // Enough RP for Elite, but one rated game short of it.
        { id: '202', rating: 1550, games: 24, effectiveGames: 17 },
        // Enough RP for Elite, but too few rated games for the top two tiers.
        { id: '203', rating: 1520, games: 24, effectiveGames: 12 },
        { id: '204', rating: 1510, games: 24 },
        // Enough RP, too few rated games for the top two tiers.
        { id: '205', rating: 1300, games: 24, effectiveGames: 8 },
        { id: '206', rating: 1250, games: 24 },
        { id: '207', rating: 1000, games: 8 },
        { id: '208', rating: 700, games: 5 },
        { id: '209', rating: 300, games: 5 },
        // Under the minimum games: no position, so not counted.
        { id: '210', rating: 1600, games: 4 },
      ],
      'ffa',
    )
    await rebuildLeaderboardModeSnapshot(db, kv, 'ffa')

    const { body: page } = await request<PublicLeaderboardPage>('/leaderboards/ffa?limit=100')
    expect(page.total).toBe(9)
    const tiers = new Map<string, number>()
    for (const row of page.items) {
      const profile = await request<PublicPlayerProfile>(`/players/${row.player.playerId}?mode=ffa`)
      expect(row.rank.tier).toBe(profile.body.ratings[0]!.tier)
      tiers.set(row.rank.tier!, (tiers.get(row.rank.tier!) ?? 0) + 1)
    }
    // Games decide the tiers, not the RP alone, and the ladder lists players by RP.
    expect(page.items.map(row => [row.player.playerId, row.rank.tier])).toEqual([
      ['201', 'tier1'],
      ['202', 'tier2'],
      ['203', 'tier3'],
      ['204', 'tier1'],
      ['205', 'tier3'],
      ['206', 'tier2'],
      ['207', 'tier3'],
      ['208', 'tier4'],
      ['209', 'tier5'],
    ])
    // The same counts as the rows, from the top tier down, with the guild's names for the tiers.
    expect(page.distribution).toEqual(
      [...tiers]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([tier, count]) => ({
          tier,
          divisionMinimum: null,
          label: expect.stringMatching(/^Rank \d$/),
          players: count,
        })),
    )
    expect(page.distribution!.map(row => [row.tier, row.players])).toEqual([
      ['tier1', 2],
      ['tier2', 2],
      ['tier3', 3],
      ['tier4', 1],
      ['tier5', 1],
    ])
    const stored = await getStoredLeaderboardModeSnapshot(kv, 'ffa')
    expect(stored?.leadingTiers).toEqual(page.items.map(row => row.rank.tier))
    // Each stored row keeps the division its ladder gives, which agrees with the tier shown.
    const storedTierByPlayer = new Map(
      stored!.rows.map(row => [
        row.playerId,
        PUBLIC_RATING_BANDS.find(band => band.minimum === row.rankMinimum)?.tier ?? null,
      ]),
    )
    expect(page.items.map(row => storedTierByPlayer.get(row.player.playerId))).toEqual(
      page.items.map(row => row.rank.tier),
    )
    // The stored rows keep the games that limit the rank.
    expect(stored!.rows.find(row => row.playerId === '202')?.effectiveGames).toBe(17)
    expect(Object.keys(stored!.rows.find(row => row.playerId === '201')!).sort()).toEqual(
      [
        'effectiveGames',
        'gamesPlayed',
        'lastPlayedAt',
        'mode',
        'mu',
        'pastRanks',
        'playerId',
        'publicRating',
        'rankMinimum',
        'seasonGames',
        'seasonGamesMinimum',
        'seasonWins',
        'sigma',
        'wins',
      ].sort(),
    )
  } finally {
    sqlite.close()
  }
})

test('Champions are the Elite players in the top positions, on the rows and apart from Elite in the distribution', async () => {
  const { db, sqlite, kv, request } = await setup()
  try {
    await configureLabels(kv, 1)
    await addRatedPlayers(
      db,
      [
        { id: '201', rating: 1550, games: 24 },
        // More RP than the second Elite player, but one rated game short of Elite.
        { id: '203', rating: 1520, games: 24, effectiveGames: 17 },
        { id: '204', rating: 1510, games: 24 },
        { id: '202', rating: 1505, games: 24, effectiveGames: 17 },
        { id: '206', rating: 1250, games: 24 },
      ],
      'ffa',
    )
    await rebuildLeaderboardModeSnapshot(db, kv, 'ffa')

    const { body: page } = await request<PublicLeaderboardPage>('/leaderboards/ffa')
    const rows = page.items.map(row => [row.player.playerId, row.rank.tier, row.rank.champion])
    expect(rows).toEqual([
      ['201', 'tier1', true],
      ['203', 'tier2', false],
      ['204', 'tier1', false],
      ['202', 'tier2', false],
      ['206', 'tier2', false],
    ])
    const profile = await request<PublicPlayerProfile>('/players/201?mode=ffa')
    expect(profile.body.ratings[0]!.champion).toBe(true)
    expect(page.distribution!.map(row => [row.tier, row.players])).toEqual([
      ['champion', 1],
      ['tier1', 1],
      ['tier2', 3],
    ])

    // The count is read with the page, so a change shows without a rebuild; Elite goes when all of it is Champion.
    // Only Elite players in the top positions are Champions, so three positions make two.
    await configureLabels(kv, 3)
    const { body: wider } = await request<PublicLeaderboardPage>('/leaderboards/ffa')
    expect(wider.distribution!.map(row => [row.tier, row.players])).toEqual([
      ['champion', 2],
      ['tier2', 3],
    ])
  } finally {
    sqlite.close()
  }
})

test('the current ladder has no distribution without divisions, for Red Death, or before its next rebuild', async () => {
  const { db, sqlite, kv, request } = await setup()
  try {
    await addRatedPlayers(
      db,
      [
        { id: '201', rating: 1550, games: 24 },
        { id: '202', rating: 900, games: 8 },
      ],
      'ffa',
    )
    await addRatedPlayers(db, [{ id: '203', rating: 900, games: 8 }], 'red-death')
    await rebuildLeaderboardModeSnapshot(db, kv, 'ffa')
    await rebuildLeaderboardModeSnapshot(db, kv, 'red-death')
    expect((await getStoredLeaderboardModeSnapshot(kv, 'ffa'))?.tierCounts).toHaveLength(2)

    // Without a division policy the rows show no tier of their own.
    expect((await request<PublicLeaderboardPage>('/leaderboards/ffa')).body).toMatchObject({
      ready: true,
      total: 2,
      distribution: null,
    })

    await configureLabels(kv)
    expect((await request<PublicLeaderboardPage>('/leaderboards/ffa')).body.distribution).toHaveLength(2)
    const redDeath = await getStoredLeaderboardModeSnapshot(kv, 'red-death')
    expect(redDeath?.tierCounts).toBeUndefined()
    expect(redDeath?.leadingTiers).toBeUndefined()
    expect((await request<PublicLeaderboardPage>('/leaderboards/red-death')).body).toMatchObject({
      ready: true,
      distribution: null,
    })

    // A ladder stored before the counts existed still shows its page.
    const raw = (await kv.get(leaderboardModeSnapshotKey('ffa'), 'json')) as Record<string, unknown>
    delete raw.tierCounts
    delete raw.leadingTiers
    await kv.put(leaderboardModeSnapshotKey('ffa'), JSON.stringify(raw))
    expect((await request<PublicLeaderboardPage>('/leaderboards/ffa')).body).toMatchObject({
      ready: true,
      total: 2,
      distribution: null,
    })
    // Damaged counts are ignored too.
    await kv.put(leaderboardModeSnapshotKey('ffa'), JSON.stringify({ ...raw, tierCounts: [{ tier: 'x', players: 1 }] }))
    expect((await request<PublicLeaderboardPage>('/leaderboards/ffa')).body).toMatchObject({
      ready: true,
      distribution: null,
    })
    await rebuildLeaderboardModeSnapshot(db, kv, 'ffa')
    expect((await request<PublicLeaderboardPage>('/leaderboards/ffa')).body.distribution).toHaveLength(2)
  } finally {
    sqlite.close()
  }
})

test('the leading tiers follow the positions and stop at 50', async () => {
  const { db, sqlite, kv } = await setup()
  try {
    const ladder = Array.from({ length: 60 }, (_, index) => ({
      id: String(300 + index),
      rating: 1600 - index * 20,
      games: 20,
    }))
    await addRatedPlayers(db, ladder)
    await rebuildLeaderboardModeSnapshot(db, kv, 'duel')
    const tierOf = (rating: number) =>
      rating >= 1500 ? 'tier1' : rating >= 1200 ? 'tier2' : rating >= 900 ? 'tier3' : rating >= 600 ? 'tier4' : 'tier5'
    const expected = ladder.map(row => tierOf(row.rating))
    const stored = await getStoredLeaderboardModeSnapshot(kv, 'duel')
    expect(stored?.leadingTiers).toEqual(expected.slice(0, 50))
    expect(stored?.tierCounts).toEqual(
      ['tier1', 'tier2', 'tier3', 'tier4', 'tier5'].map(tier => ({
        tier,
        players: expected.filter(value => value === tier).length,
      })),
    )
  } finally {
    sqlite.close()
  }
})

test('counting the tiers adds no queries to a rebuild and none to a ladder request', async () => {
  const count = async (players: number) => {
    const { db: seedDb, sqlite, kv, env, request } = await setup()
    try {
      await configureLabels(kv)
      await addRatedPlayers(
        seedDb,
        Array.from({ length: players }, (_, index) => ({
          id: String(400 + index),
          rating: 1000 + index,
          games: 10,
        })),
      )
      let statements = 0
      const prepare = env.DB.prepare.bind(env.DB)
      env.DB.prepare = (query: string) => {
        statements++
        return prepare(query)
      }
      await rebuildLeaderboardModeSnapshot(createDb(env.DB), kv, 'duel')
      const rebuild = statements
      let reads = 0
      const get = kv.get.bind(kv)
      kv.get = ((...args: Parameters<typeof get>) => {
        reads++
        return get(...args)
      }) as typeof kv.get
      statements = 0
      await request('/leaderboards/duel')
      const withCounts = [statements, reads]
      // The same ladder as stored before the counts existed.
      const raw = (await kv.get(leaderboardModeSnapshotKey('duel'), 'json')) as Record<string, unknown>
      delete raw.tierCounts
      delete raw.leadingTiers
      await kv.put(leaderboardModeSnapshotKey('duel'), JSON.stringify(raw))
      statements = 0
      reads = 0
      await request('/leaderboards/duel')
      expect([statements, reads]).toEqual(withCounts)
      return rebuild
    } finally {
      sqlite.close()
    }
  }
  // The rebuild reads the ladder, the season's decay and rating rules, the saved skills and whether the season has an
  // overall leaderboard in a fixed number of queries however many players it has.
  const few = await count(3)
  expect(await count(40)).toBe(few)
  expect(few).toBe(10)
})
