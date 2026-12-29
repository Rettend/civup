import type { Env } from '../../src/env.ts'
import type { PublicLeaderboardPage } from '@civup/session/public-statistics'
import { afterEach, expect, spyOn, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import {
  leaderboardMessageStates,
  playerRatings,
  players,
  publicRatingSeeds,
  seasonRatingConfigurations,
  seasonRatingStates,
  seasons,
} from '@civup/db'
import { combinedRP, PUBLIC_RATING_BANDS, resolveCombinedRank } from '@civup/rating'
import { registerPublicStatisticsRoutes } from '../../src/routes/public-statistics.ts'
import {
  buildOverallLeaderboardImageData,
  buildPlayerLeaderboardImageData,
  renderPlayerLeaderboardSvg,
} from '../../src/services/leaderboard/image.ts'
import { upsertLeaderboardMessagesForChannel } from '../../src/services/leaderboard/message.ts'
import {
  getStoredOverallLeaderboardSnapshot,
  OVERALL_LADDER_GAMES,
  rebuildOverallLeaderboardSnapshot,
} from '../../src/services/leaderboard/overall.ts'
import {
  BOARD_SEASON_GAMES_SINCE,
  buildLeaderboardRankByPlayer,
  ladderBand,
  leaderboardRankIndex,
} from '../../src/services/leaderboard/rank.ts'
import {
  ensureLeaderboardModeSnapshots,
  getStoredLeaderboardModeSnapshot,
  leaderboardModeSnapshotKey,
  rebuildLeaderboardModeSnapshots,
} from '../../src/services/leaderboard/snapshot.ts'
import { getPublicLeaderboard } from '../../src/services/public-statistics/leaderboard.ts'
import { useCombinedRating } from '../helpers/combined-season.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { usePlacementRating } from '../helpers/placement-rating.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const leader = '100000000000000001'
const second = '100000000000000002'
const short = '100000000000000003'
const steady = '100000000000000004'
const idle = '100000000000000005'
const broken = '100000000000000006'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

function engine(m: number, e: number) {
  return { m, v: 0.4, k: e, e, last: 1, bm: m, bv: 0.4 }
}

async function setup(configure = useCombinedRating) {
  const { db, sqlite } = await createTestDatabase()
  const kv = createTestKv()
  const columns = sqlite.query('PRAGMA table_info(season_rating_states)').all() as { name: string }[]
  if (!columns.some(column => column.name === 'engine_state'))
    sqlite.run('ALTER TABLE season_rating_states ADD COLUMN engine_state TEXT')
  await db.insert(seasons).values([
    {
      id: 's8',
      name: 'Season 8',
      seasonNumber: 8,
      startsAt: 100,
      endsAt: 900,
      active: false,
      ratingSystem: 'rp',
      publicReadsEnabled: true,
      isolatedRatingsEnabled: true,
    },
    {
      id: 's9',
      name: 'Season 9',
      seasonNumber: 9,
      startsAt: 1000,
      active: true,
      ratingSystem: 'rp',
      publicReadsEnabled: true,
      isolatedRatingsEnabled: true,
    },
  ])
  await configure(db, 's9')
  const states = [
    { playerId: leader, state: engine(2, 30), games: 34, wins: 25 },
    { playerId: second, state: engine(1, OVERALL_LADDER_GAMES), games: 18, wins: 11 },
    // The highest RP, one effective game short of a position.
    { playerId: short, state: engine(3, OVERALL_LADDER_GAMES - 1), games: 17, wins: 15 },
    { playerId: steady, state: engine(0.5, 40), games: 45, wins: 22 },
    { playerId: idle, state: engine(2.5, 30), games: 0, wins: 0 },
    { playerId: broken, state: { m: 'x' }, games: 30, wins: 20 },
  ]
  await db
    .insert(players)
    .values(states.map(row => ({ id: row.playerId, displayName: `Player ${row.playerId.slice(-1)}`, createdAt: 0 })))
  await db.insert(seasonRatingStates).values(
    states.map(row => ({
      seasonId: 's9',
      playerId: row.playerId,
      mode: 'global',
      mu: 0,
      sigma: 1,
      publicRating: typeof row.state.m === 'number' ? combinedRP(row.state as ReturnType<typeof engine>) : 750,
      seasonGames: row.games,
      seasonWins: row.wins,
      evidence: {},
      updatedAt: 1,
    })),
  )
  for (const row of states)
    sqlite.run('UPDATE season_rating_states SET engine_state = ? WHERE player_id = ? AND mode = ?', [
      JSON.stringify(row.state),
      row.playerId,
      'global',
    ])
  return { db, sqlite, kv }
}

test('Placement mode ranks use seasonal effective games, including half games, at every threshold', () => {
  for (const mode of ['duel', 'duo', 'squad', 'ffa'] as const) {
    for (const [seasonEffectiveGames, tier] of [
      [0, null],
      [3.5, null],
      [4, 'tier4'],
      [5.5, 'tier4'],
      [6, 'tier3'],
      [15.5, 'tier3'],
      [16, 'tier2'],
      [17.5, 'tier2'],
      [18, 'tier1'],
    ] as const) {
      const row = {
        mode,
        publicRating: 1600,
        placement: true,
        effectiveGames: 60,
        seasonGames: Math.ceil(seasonEffectiveGames),
        seasonEffectiveGames,
      }
      const band = ladderBand(row)
      expect(band?.tier ?? null).toBe(tier)
      expect(leaderboardRankIndex(row)).toBe(band ? PUBLIC_RATING_BANDS.indexOf(band) : -1)
      expect(ladderBand({ ...row, placement: false })?.tier).toBe('tier1')
      expect(PUBLIC_RATING_BANDS[leaderboardRankIndex({ ...row, mode: 'red-death' })]?.tier).toBe('tier1')
    }
  }
})

test('Placement snapshots use opening evidence, reject stale tiers and reset mode ranks in Season 10', async () => {
  const { db, sqlite, kv } = await setup(async (database, id) => usePlacementRating(database, id, ['duel']))
  try {
    sqlite.run('UPDATE season_rating_states SET engine_state = NULL WHERE player_id = ?', [broken])
    const rows = [leader, second, steady].map((playerId, i) => ({
      playerId,
      mode: 'duel',
      publicRating: 1600 - i,
      gamesPlayed: 50,
      effectiveGames: 44 - i / 2,
    }))
    await db.insert(playerRatings).values(rows)
    await db.insert(seasonRatingStates).values(
      rows.map(row => ({
        ...row,
        seasonId: 's9',
        seasonGames: 5,
        mu: 0,
        sigma: 1,
        evidence: { gamesPlayed: 50, effectiveGames: row.effectiveGames },
        updatedAt: 1,
      })),
    )
    await db.insert(publicRatingSeeds).values(
      rows.map((row, i) => ({
        seasonId: 's9',
        playerId: row.playerId,
        mode: row.mode,
        rating: 1500,
        hiddenMu: 0,
        hiddenSigma: 1,
        sourceMu: 0,
        sourceSigma: 1,
        sourceHiddenScore: 0,
        effectiveAt: 1000,
        formulaVersion: 'test',
        calibrationVersion: 'test-placement',
        seedVersion: 'test',
        evidence: { effectiveGames: i === 0 ? 0 : 40 },
        engineState: i === 0 ? engine(1, 40) : null,
      })),
    )
    const [snapshot] = (await rebuildLeaderboardModeSnapshots(db, kv, ['duel'])).values()
    expect(snapshot?.tierCounts).toEqual([{ tier: 'tier4', players: 1 }])
    const stored = (await getStoredLeaderboardModeSnapshot(kv, 'duel'))!
    expect(stored.rows.find(row => row.playerId === second)).toMatchObject({
      seasonEffectiveGames: 3.5,
      effectiveGames: 43.5,
      rankMinimum: null,
    })
    expect([...buildLeaderboardRankByPlayer(stored)]).toEqual([[leader, 1]])
    expect((await buildPlayerLeaderboardImageData(db, 'duel', stored.rows)).rows).toMatchObject([
      { playerId: leader, rankTier: 'tier4' },
    ])
    const page = await getPublicLeaderboard(db, kv, undefined, 'duel', { season: 'current', offset: 0, limit: 10 })
    expect(page.items).toMatchObject([{ position: 1, rank: { tier: 'tier4', rating: 1600, rank: 1 } }])
    expect(page.distribution).toMatchObject([{ tier: 'tier4', players: 1 }])
    const key = leaderboardModeSnapshotKey('duel')
    await kv.put(
      key,
      JSON.stringify({
        ...stored,
        version: 8,
        rows: stored.rows.map(row => Object.assign({}, row, { seasonEffectiveGames: undefined, rankMinimum: 1500 })),
      }),
    )
    expect(await getStoredLeaderboardModeSnapshot(kv, 'duel')).toBeNull()
    expect((await ensureLeaderboardModeSnapshots(db, kv, ['duel'])).get('duel')?.leadingTiers).toEqual(['tier4'])
    await db.update(seasons).set({ active: false }).where(eq(seasons.id, 's9'))
    await db.insert(seasons).values({
      id: 's10',
      seasonNumber: 10,
      name: 'Season 10',
      startsAt: 2000,
      active: true,
      ratingSystem: 'rp',
      publicReadsEnabled: true,
      isolatedRatingsEnabled: true,
    })
    await db.insert(seasonRatingConfigurations).values(
      ['global', 'duel'].map(mode => ({
        seasonId: 's10',
        mode,
        formulaVersion: 'test',
        calibrationVersion: 'test-placement',
        ratingPolicy: 'placement-v1',
      })),
    )
    const next = (await rebuildLeaderboardModeSnapshots(db, kv, ['duel'])).get('duel')!
    expect(next.seasonNumber).toBe(10)
    expect(next.rows.map(row => row.rankMinimum)).toEqual([null, null, null])
    expect(buildLeaderboardRankByPlayer(next).size).toBe(0)
  } finally {
    sqlite.close()
  }
})

test('the FFA image marks only provisional Placement ratings', async () => {
  const { db, sqlite } = await setup()
  try {
    const rows = [leader, second, steady].map((playerId, index) => ({
      playerId,
      mode: 'ffa' as const,
      publicRating: 900,
      gamesPlayed: 10,
      seasonGames: 5,
      wins: 3,
      lastPlayedAt: null,
      mu: 0,
      sigma: 1,
      placement: index !== 2,
      effectiveGames: index === 1 ? 10 : 9.5,
    }))
    const image = await buildPlayerLeaderboardImageData(db, 'ffa', rows)
    expect(image.rows.filter(row => row.provisional).map(row => row.playerId)).toEqual([leader])
    expect(await renderPlayerLeaderboardSvg(image, { avatarData: new Map() })).not.toContain('Provisional')
  } finally {
    sqlite.close()
  }
})

test('Placement uses saved overall RP and effective games for both eligibility and rank', async () => {
  const { db, sqlite, kv } = await setup(usePlacementRating)
  try {
    sqlite.run('UPDATE season_rating_states SET evidence = ?, public_rating = 1500 WHERE player_id = ?', [
      JSON.stringify({ effectiveGames: 50 }),
      steady,
    ])
    sqlite.run('UPDATE season_rating_states SET evidence = ? WHERE player_id = ?', [
      JSON.stringify({ effectiveGames: OVERALL_LADDER_GAMES - 0.5 }),
      leader,
    ])
    const snapshot = await rebuildOverallLeaderboardSnapshot(db, kv)
    expect(snapshot?.rows).toMatchObject([
      { playerId: steady, publicRating: 1500, effectiveGames: 50, rankMinimum: 1500 },
    ])
  } finally {
    sqlite.close()
  }
})

test('Placement Overall positions need 5 rated games this season across Duel, Duo, Squad and FFA', async () => {
  const { db, sqlite, kv } = await setup(async (db, seasonId) => usePlacementRating(db, seasonId, ['duel', 'ffa']))
  const logged = spyOn(console, 'error').mockImplementation(() => {})
  try {
    const env = { DB: createSqliteD1Database(sqlite), KV: kv, CIVUP_SECRET: 'test-secret' } as Env['Bindings']
    const app = new Hono<Env>()
    registerPublicStatisticsRoutes(app)
    const page = async (path: string) =>
      (await (
        await app.request(`https://stats.example/api/public/statistics/leaderboards/${path}`, {}, env)
      ).json()) as PublicLeaderboardPage
    // The leader carries 50 effective games from earlier seasons but has 4 rated games this season.
    sqlite.run("UPDATE season_rating_states SET evidence = ? WHERE mode = 'global' AND player_id IN (?, ?, ?)", [
      JSON.stringify({ effectiveGames: 50 }),
      leader,
      second,
      steady,
    ])
    sqlite.run("UPDATE season_rating_states SET season_games = 4 WHERE mode = 'global' AND player_id = ?", [leader])
    // The second player has 2 Duel and 3 FFA games: 5 across modes, but fewer than 5 in either mode.
    sqlite.run("UPDATE season_rating_states SET season_games = 5 WHERE mode = 'global' AND player_id = ?", [second])
    await db.insert(playerRatings).values(
      (['duel', 'ffa'] as const).map(mode => ({
        playerId: second,
        mode,
        mu: 0,
        sigma: 1,
        publicRating: 1500,
        gamesPlayed: 40,
        effectiveGames: 40,
      })),
    )
    await db.insert(seasonRatingStates).values(
      (['duel', 'ffa'] as const).map((mode, index) => ({
        seasonId: 's9',
        playerId: second,
        mode,
        mu: 0,
        sigma: 1,
        publicRating: 1500,
        seasonGames: index + 2,
        evidence: { effectiveGames: 40, gamesPlayed: 40 },
        updatedAt: 1,
      })),
    )

    // A board saved before the rule still lists the leader, so it is replaced.
    const old = await rebuildOverallLeaderboardSnapshot(db, kv, 2000)
    await kv.put(
      'leaderboard:snapshot:overall',
      JSON.stringify({
        version: 1,
        ...old,
        rows: [{ ...old!.rows[0], playerId: leader, seasonGames: 4 }, ...old!.rows],
      }),
    )
    expect(await getStoredOverallLeaderboardSnapshot(kv)).toBeNull()

    const modes = await rebuildLeaderboardModeSnapshots(db, kv, ['duel', 'ffa'], 3000)
    expect([...modes.values()].map(snapshot => buildLeaderboardRankByPlayer(snapshot).size)).toEqual([0, 0])
    const overall = (await getStoredOverallLeaderboardSnapshot(kv))!
    expect(overall.rows.map(row => [row.playerId, row.seasonGames])).toEqual([
      [second, 5],
      [steady, 45],
    ])
    expect(overall.tierCounts.reduce((sum, tier) => sum + tier.players, 0)).toBe(2)

    const board = await page(`overall?player=${leader}`)
    expect(board).toMatchObject({ total: 2, focus: null, minimumGames: OVERALL_LADDER_GAMES, minimumSeasonGames: 5 })
    expect(await page('duel')).toMatchObject({ total: 0, minimumSeasonGames: 5 })
    expect((await page('red-death')).minimumSeasonGames).toBeUndefined()
  } finally {
    logged.mockRestore()
    sqlite.close()
  }
})

test('Overall boards without Placement also need 5 rated games this season', async () => {
  const { db, sqlite, kv } = await setup()
  const logged = spyOn(console, 'error').mockImplementation(() => {})
  try {
    const positions = async (games: number) => {
      sqlite.run("UPDATE season_rating_states SET season_games = ? WHERE mode = 'global' AND player_id = ?", [
        games,
        second,
      ])
      return (await rebuildOverallLeaderboardSnapshot(db, kv))?.rows.map(row => row.playerId)
    }
    expect(await positions(4)).toEqual([leader, steady])
    expect(await positions(5)).toEqual([leader, second, steady])
    // A season finalized before the rule keeps the board it closed with.
    await db
      .update(seasons)
      .set({ active: false, finalizedAt: BOARD_SEASON_GAMES_SINCE - 1 })
      .where(eq(seasons.id, 's9'))
    expect(await positions(4)).toEqual([leader, second, steady])
  } finally {
    logged.mockRestore()
    sqlite.close()
  }
})

test('the overall leaderboard lists players with 18 effective games by combined RP, with the rank that is their role', async () => {
  const { db, sqlite, kv } = await setup()
  const logged = spyOn(console, 'error').mockImplementation(() => {})
  try {
    // A Duel result rebuilds the overall leaderboard along with the Duel one.
    await db.insert(playerRatings).values({ playerId: leader, mode: 'duel', mu: 25, sigma: 5, gamesPlayed: 3 })
    await rebuildLeaderboardModeSnapshots(db, kv, ['duel'], 2000)
    const snapshot = (await getStoredOverallLeaderboardSnapshot(kv))!
    expect(snapshot).toMatchObject({ seasonId: 's9', seasonNumber: 9, updatedAt: 2000 })
    expect(snapshot.rows.map(row => row.playerId)).toEqual([leader, second, steady])
    const band = resolveCombinedRank(engine(2, 30)).band
    expect(snapshot.rows[0]).toEqual({
      playerId: leader,
      publicRating: combinedRP(engine(2, 30)),
      seasonGames: 34,
      seasonWins: 25,
      effectiveGames: 30,
      tier: band?.tier ?? null,
      rankMinimum: band?.minimum ?? null,
    })
    expect(snapshot.tierCounts.reduce((sum, tier) => sum + tier.players, 0)).toBe(3)
    expect(snapshot.leadingTiers).toEqual(snapshot.rows.map(row => row.tier))
    expect(logged).toHaveBeenCalledWith(
      '[leaderboard] Leaving a malformed overall rating off the combined leaderboard',
      expect.objectContaining({ playerId: broken }),
    )

    const image = await buildOverallLeaderboardImageData(db, snapshot, { titlePrefix: 'Season 9' })
    expect(image.mode).toBe('overall')
    expect(image.rows.map(row => [row.playerId, row.rank, row.gamesPlayed, row.wins, row.rankTier])).toEqual(
      snapshot.rows.map((row, index) => [row.playerId, index + 1, row.seasonGames, row.seasonWins, row.tier]),
    )
    const svg = await renderPlayerLeaderboardSvg(image, { avatarData: new Map() })
    expect(svg).toContain('Overall Leaderboard')

    // A season without the combined rank has no overall leaderboard, and its stored one is removed.
    await db.update(seasons).set({ active: false })
    await db.insert(seasons).values({
      id: 's10',
      name: 'Season 10',
      seasonNumber: 10,
      startsAt: 5000,
      active: true,
      ratingSystem: 'rp',
      publicReadsEnabled: true,
      isolatedRatingsEnabled: true,
    })
    expect(await rebuildOverallLeaderboardSnapshot(db, kv)).toBeNull()
    expect(await getStoredOverallLeaderboardSnapshot(kv)).toBeNull()
  } finally {
    logged.mockRestore()
    sqlite.close()
  }
})

test("the overall leaderboard page shows combined RP, the role, games in every mode and the viewer's page", async () => {
  const { db, sqlite, kv } = await setup()
  const logged = spyOn(console, 'error').mockImplementation(() => {})
  try {
    const env = { DB: createSqliteD1Database(sqlite), KV: kv, CIVUP_SECRET: 'test-secret' } as Env['Bindings']
    const app = new Hono<Env>()
    registerPublicStatisticsRoutes(app)
    const request = async <T>(path: string) => {
      const response = await app.request(`https://stats.example/api/public/statistics${path}`, {}, env)
      return { status: response.status, body: (await response.json()) as T }
    }
    // Before any rebuild the page reads the season's ratings directly.
    const page = (await request<PublicLeaderboardPage>('/leaderboards/overall?limit=2')).body
    expect(page).toMatchObject({ mode: 'overall', ready: true, total: 3, minimumGames: 18, offset: 0, nextOffset: 2 })
    expect(page.minimumSeasonGames).toBe(5)
    expect(page.items.map(item => [item.position, item.player.playerId, item.rank.rating, item.rank.games])).toEqual([
      [1, leader, Math.round(combinedRP(engine(2, 30))), 34],
      [2, second, Math.round(combinedRP(engine(1, 18))), 18],
    ])
    const band = resolveCombinedRank(engine(2, 30)).band!
    expect(page.items[0]!.rank).toMatchObject({
      mode: 'overall',
      tier: band.tier,
      divisionMinimum: band.minimum,
      champion: band.tier === 'tier1',
    })

    await rebuildOverallLeaderboardSnapshot(db, kv, 3000)
    const focused = (await request<PublicLeaderboardPage>(`/leaderboards/overall?limit=2&player=${steady}`)).body
    expect(focused).toMatchObject({ offset: 2, focus: { playerId: steady, position: 3 }, updatedAt: 3000 })
    expect(focused.items.map(item => item.player.playerId)).toEqual([steady])
    expect((await request<PublicLeaderboardPage>(`/leaderboards/overall?player=${short}`)).body.focus).toBeNull()

    const past = await request<{ error: string }>('/leaderboards/overall?season=8')
    expect(past).toEqual({ status: 404, body: { error: 'This season has no overall leaderboard.' } })
  } finally {
    logged.mockRestore()
    sqlite.close()
  }
})

test('the leaderboard channel posts the overall leaderboard first, reposting boards posted before it', async () => {
  const { db, sqlite, kv } = await setup()
  const logged = spyOn(console, 'error').mockImplementation(() => {})
  const posted: string[] = []
  globalThis.fetch = (async (input, init) => {
    const method = init?.method ?? 'GET'
    if (method === 'GET') return new Response('', { status: 404 })
    posted.push(`${method} ${String(input).replace(/^.*\/channels\//, '')}`)
    return Response.json({ id: `message-${posted.length}` })
  }) as typeof fetch
  const scopes = async () =>
    Object.fromEntries((await db.select().from(leaderboardMessageStates)).map(row => [row.scope, row.messageId]))
  try {
    await rebuildLeaderboardModeSnapshots(db, kv, ['duel', 'squad'], 2000)
    await upsertLeaderboardMessagesForChannel(db, kv, 'token', 'channel', { modes: ['duel', 'squad'] })
    expect(await scopes()).toEqual({
      'player:overall:season:s9': 'message-1',
      'player:duel:season:s9': 'message-2',
      'player:squad:season:s9': 'message-3',
    })

    // Red Death alone does not move the overall leaderboard.
    posted.length = 0
    await upsertLeaderboardMessagesForChannel(db, kv, 'token', 'channel', { modes: ['red-death'], forceRefresh: true })
    expect(posted).toHaveLength(0)

    // Boards posted before the Overall board existed are deleted and posted again below it, once.
    sqlite.run("delete from leaderboard_message_states where scope = 'player:overall:season:s9'")
    await upsertLeaderboardMessagesForChannel(db, kv, 'token', 'channel', { modes: ['duel'] })
    expect(posted.filter(request => request.startsWith('DELETE')).sort()).toEqual([
      'DELETE channel/messages/message-2',
      'DELETE channel/messages/message-3',
    ])
    const created = posted.filter(request => request.startsWith('POST'))
    expect(created).toHaveLength(5)
    const order = Object.entries(await scopes())
      .sort(([, a], [, b]) => Number(a.split('-')[1]) - Number(b.split('-')[1]))
      .map(([scope]) => scope.split(':')[1])
    expect(order).toEqual(['overall', 'duel', 'duo', 'squad', 'ffa'])

    posted.length = 0
    await upsertLeaderboardMessagesForChannel(db, kv, 'token', 'channel', { modes: ['duel'] })
    expect(posted.filter(request => !request.startsWith('PATCH'))).toEqual([])
  } finally {
    logged.mockRestore()
    sqlite.close()
  }
})
