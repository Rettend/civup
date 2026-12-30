import type { Env } from '../../src/env.ts'
import type {
  PublicLeaderPage,
  PublicMatch,
  PublicMatchPage,
  PublicMatchSummary,
  PublicPlayerProfile,
  PublicPlayerSummaryPage,
} from '@civup/session/public-statistics'
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import {
  divisionRankPolicies,
  divisionRankStates,
  matches,
  matchParticipants,
  playerCivStats,
  playerRatingEvents,
  playerRatings,
  players,
  playerTrophies,
  seasons,
  sessionDirectory,
  seasonRatingStates,
  seasonStandingSnapshots,
  tournaments,
  tournamentMatches,
} from '@civup/db'
import {
  createDefaultGameSettingsAgreement,
  GAME_MODES,
  hasBetaLeaderData,
  parseGameSettingsAgreement,
  redDeathLeaderMap,
} from '@civup/game'
import { OVERALL_RANK_POLICY_VERSION, publicRatingRank, resolveModeRank, resolveOverallRank } from '@civup/rating'
import { registerMatchRoutes } from '../../src/routes/match.ts'
import { registerPublicStatisticsRoutes } from '../../src/routes/public-statistics.ts'
import { registerUploadRoutes } from '../../src/routes/uploads.ts'
import { civLeaderboardSnapshotKey } from '../../src/services/leaderboard/civ-snapshot.ts'
import { loadPlayerCivRankingSummaries } from '../../src/services/leaderboard/player-civ-stats.ts'
import { leaderboardModeSnapshotKey } from '../../src/services/leaderboard/snapshot.ts'
import { getStoredGameModeContext } from '../../src/services/match/draft-data.ts'
import { drainPlayerSummaryQueue } from '../../src/services/player-summary/projection.ts'
import { loadPlayerSummaryRows } from '../../src/services/player-summary/read.ts'
import { publicMatchContext } from '../../src/services/public-statistics/context.ts'
import { getPublicPlayerLeader } from '../../src/services/public-statistics/leaders.ts'
import { buildPublicMatchListQuery } from '../../src/services/public-statistics/matches.ts'
import { storedLeaderboardMode, storedPlayType } from '../../src/services/public-statistics/rating-mode.ts'
import { currentRankAssignmentsKey } from '../../src/services/ranked/role-sync.ts'
import { RANKED_ROLE_CONFIG_KEY_PREFIX } from '../../src/services/ranked/roles.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { setRankProof } from '../helpers/rank-proof.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'
import { trackSqlite } from '../helpers/tracked-sqlite.ts'

const base = '/api/public/statistics'

const agreement = (playType: 'normal' | 'ranked') => ({
  schemaVersion: 1,
  policyVersion: 1,
  revision: 3,
  playType,
  ruleset: 'standard',
  values: {},
})

test('Normal games remain in descriptive records but never invalidate Ranked RP contributions or rated counters', async () => {
  const { db, sqlite, request } = await setup()
  try {
    await db.update(seasons).set({ isolatedRatingsEnabled: false }).where(eq(seasons.id, 'season-one'))
    await db.insert(playerRatings).values({ playerId: '101', mode: 'duel', publicRating: 800, gamesPlayed: 1, wins: 1 })
    for (const playType of ['normal', 'ranked'] as const) {
      await db.insert(matches).values({
        id: `${playType}-game`,
        status: 'completed',
        gameMode: '1v1',
        seasonId: 'season-one',
        createdAt: 100,
        draftData: JSON.stringify({ gameSettings: agreement(playType) }),
      })
      await db.insert(matchParticipants).values({
        matchId: `${playType}-game`,
        playerId: '101',
        civId: 'rome-trajan',
        placement: 1,
        ratingBeforeMu: 25,
        ratingBeforeSigma: 1,
        ratingAfterMu: 50,
        ratingAfterSigma: 1,
      })
    }
    await db.insert(playerRatingEvents).values({
      matchId: 'ranked-game',
      playerId: '101',
      mode: 'duel',
      gameMode: '1v1',
      ratingBeforeMu: 25,
      ratingBeforeSigma: 1,
      ratingAfterMu: 50,
      ratingAfterSigma: 1,
      matchCreatedAt: 100,
      seasonId: 'season-one',
      publicRatingBefore: 750,
      publicRatingAfter: 800,
    })
    const all = await getPublicPlayerLeader(db, '101', 'rome-trajan', { season: 'current', mode: '1v1' })
    expect(all.ratingContribution).toEqual({ games: 1, gained: 50, lost: 0, net: 50, ready: true })
    for (const playType of ['normal', 'ranked'] as const) {
      const history = (await (await request(`/matches?playType=${playType}`)).json()) as PublicMatchPage
      expect(history.items.map(match => match.id)).toEqual([`${playType}-game`])
      expect(history.items[0]?.playType).toBe(playType)
      if (playType === 'normal')
        expect(history.items[0]?.participants[0]?.rating).toMatchObject({ system: null, ready: false })
      const profile = (await (await request(`/players/101?playType=${playType}`)).json()) as PublicPlayerProfile
      expect(profile.record.games).toBe(1)
      expect(profile.leaders[0]).toMatchObject({ leaderId: 'rome-trajan', games: 1 })
      expect(profile.ratings[0]).toMatchObject({ rating: 800, games: 1, wins: 1 })
      const leader = await getPublicPlayerLeader(db, '101', 'rome-trajan', { season: 'current', mode: '1v1', playType })
      expect(leader.record.games).toBe(1)
      expect(leader.ranking.populationPicks).toBe(1)
      expect(leader.ratingContribution.games).toBe(playType === 'normal' ? 0 : 1)
      expect(leader.ratingContribution.ready).toBe(playType === 'ranked')
    }
    expect((await request('/matches?playType=private')).status).toBe(400)
    expect((await request('/leaders?playType=normal')).status).toBe(400)
    expect((await request('/leaders?ruleset=standard')).status).toBe(400)
  } finally {
    sqlite.close()
  }
})

test('rated aggregates keep matches without settings and exclude other players', async () => {
  const { db, sqlite, request } = await setup()
  try {
    await db.update(seasons).set({ isolatedRatingsEnabled: false }).where(eq(seasons.id, 'season-one'))
    await db.insert(playerRatings).values({ playerId: '101', mode: 'duel', publicRating: 800 })
    const fixtures = [
      { id: 'ranked', data: { gameSettings: agreement('ranked') }, placement: 1, delta: 25 },
      { id: 'legacy', data: {}, placement: 2, delta: -10 },
      { id: 'legacy-null', data: { gameSettings: null }, placement: 1, delta: 5 },
      { id: 'normal', data: { gameSettings: agreement('normal') }, placement: 1 },
    ]
    for (const fixture of fixtures) {
      await db.insert(matches).values({
        id: fixture.id,
        gameMode: '1v1',
        status: 'completed',
        seasonId: 'season-one',
        createdAt: 1,
        draftData: JSON.stringify(fixture.data),
      })
      await db
        .insert(matchParticipants)
        .values({ matchId: fixture.id, playerId: '101', civId: 'rome-trajan', placement: fixture.placement })
      if (fixture.delta != null) {
        await db.insert(playerRatingEvents).values({
          matchId: fixture.id,
          playerId: '101',
          mode: 'duel',
          gameMode: '1v1',
          ratingBeforeMu: 25,
          ratingBeforeSigma: 8,
          ratingAfterMu: 26,
          ratingAfterSigma: 8,
          matchCreatedAt: 1,
          seasonId: 'season-one',
          publicRatingBefore: 750,
          publicRatingAfter: 750 + fixture.delta,
        })
      }
    }
    await db.insert(matches).values({
      id: 'other-player',
      gameMode: '1v1',
      status: 'completed',
      seasonId: 'season-one',
      createdAt: 1,
      draftData: JSON.stringify({ gameSettings: agreement('ranked') }),
    })
    await db
      .insert(matchParticipants)
      .values({ matchId: 'other-player', playerId: '202', civId: 'rome-trajan', placement: 1 })
    for (const [playType, games, contribution] of [
      ['all', 4, { games: 3, gained: 30, lost: 10, net: 20, ready: true }],
      ['ranked', 1, { games: 1, gained: 25, lost: 0, net: 25, ready: true }],
      ['normal', 1, { games: 0, gained: null, lost: null, net: null, ready: false }],
    ] as const) {
      const profile = (await (await request(`/players/101?playType=${playType}`)).json()) as PublicPlayerProfile
      expect(profile.record.games).toBe(games)
      expect(profile.ratings[0]).toMatchObject({ mode: 'duel', games: 3, wins: 2 })
      const leader = await getPublicPlayerLeader(db, '101', 'rome-trajan', { season: 'current', mode: '1v1', playType })
      expect(leader.ratingContribution).toEqual(contribution)
      if (playType !== 'all') expect(leader.record.games).toBe(1)
    }
  } finally {
    sqlite.close()
  }
})

test('completed match context exposes normalized agreements and final draft selections without private state or historical guesses', async () => {
  const { db, sqlite, request } = await setup()
  try {
    const settings = {
      ...agreement('normal'),
      values: { speed: 'online', mapType: 'standard', mapScript: 'pangaea' },
      preset: { id: 'example-preset', revision: 2, privateKey: 'hidden-preset' },
      privateKey: 'hidden-settings',
    }
    await db.insert(matches).values([
      {
        id: 'context-game',
        gameMode: '1v1',
        status: 'completed',
        createdAt: 1,
        seasonId: 'season-one',
        draftData: JSON.stringify({
          gameSettings: settings,
          leaderDataVersion: 'beta',
          mapVoteResult: {
            mapType: 'east-vs-west',
            mapScript: 'pangaea',
            privateKey: 'hidden-map',
            ballots: ['hidden-ballot'],
          },
          chat: ['hidden-chat'],
          reliability: 'hidden-reliability',
          steamLobbyLink: 'hidden-link',
          state: {
            formatId: 'duel-format',
            seats: [{ playerId: '101', privateKey: 'hidden-seat' }],
            bans: [{ civId: 'greece-pericles', stepIndex: 0, seatIndex: 0, privateKey: 'hidden-ban' }],
            picks: [{ civId: 'rome-trajan', stepIndex: 1, seatIndex: 0 }],
            submissions: { 0: ['hidden-choice'] },
            availableCivIds: ['hidden-pool'],
          },
        }),
      },
      { id: 'old-context', gameMode: '1v1', status: 'completed', createdAt: 1 },
    ])
    await db
      .insert(matchParticipants)
      .values({ matchId: 'context-game', playerId: '101', civId: 'rome-trajan', placement: 1 })
    const result = (await (await request('/matches/context-game')).json()) as PublicMatch
    expect(result.gameSettings).toEqual(
      parseGameSettingsAgreement(settings).ok
        ? (parseGameSettingsAgreement(settings) as { value: unknown }).value
        : null,
    )
    expect(result).toMatchObject({
      playType: 'normal',
      ruleset: 'standard',
      leaderDataVersion: 'beta',
      resolvedMap: { mapType: 'east-vs-west', mapScript: 'pangaea', mapId: 'pangaea-east-vs-west', source: 'vote' },
      draft: {
        formatId: 'duel-format',
        bans: [{ leaderId: 'greece-pericles', playerId: '101', step: 0 }],
        picks: [{ leaderId: 'rome-trajan', playerId: '101', step: 1 }],
      },
    })
    expect(JSON.stringify(result)).not.toMatch(/hidden-|privateKey|submissions|steamLobbyLink|reliability|ballots/)
    const old = (await (await request('/matches/old-context')).json()) as PublicMatch
    expect(old).toMatchObject({
      playType: null,
      ruleset: null,
      gameSettings: null,
      resolvedMap: null,
      draft: null,
      leaderDataVersion: null,
    })
    expect(((await (await request('/matches?season=all&playType=ranked')).json()) as PublicMatchPage).items).toEqual([])
  } finally {
    sqlite.close()
  }
})

test('statistics rate a match exactly when the match itself was rated', async () => {
  const { db, sqlite } = await setup()
  try {
    const drafts = [
      null,
      'not-json',
      ...[
        {},
        { gameSettings: null },
        { gameSettings: agreement('normal') },
        { gameSettings: agreement('ranked') },
        { gameSettings: createDefaultGameSettingsAgreement({ playType: 'ranked' }) },
        { gameSettings: { ...agreement('ranked'), values: { settingAddedLater: 'on' } } },
        { gameSettings: { ...agreement('normal'), values: { settingAddedLater: 'on' } } },
      ].flatMap(data =>
        [data, { ...data, redDeath: true }, { ...data, civBlitz: true }].map(row => JSON.stringify(row)),
      ),
    ]
    for (const gameMode of [...GAME_MODES, 'unknown']) {
      for (const [index, draftData] of drafts.entries()) {
        const id = `${gameMode}-${index}`
        await db.insert(matches).values({ id, gameMode, status: 'completed', createdAt: 0, draftData })
        const [stored] = await db
          .select({ mode: storedLeaderboardMode, playType: storedPlayType })
          .from(matches)
          .where(eq(matches.id, id))
        expect(stored, `${gameMode} ${draftData}`).toEqual({
          mode: getStoredGameModeContext(gameMode, draftData)?.leaderboardMode ?? null,
          playType: draftData?.startsWith('{') ? (JSON.parse(draftData).gameSettings?.playType ?? null) : null,
        })
      }
    }
    const later = (playType: 'normal' | 'ranked') =>
      JSON.stringify({ gameSettings: { ...agreement(playType), values: { settingAddedLater: 'on' } } })
    expect(getStoredGameModeContext('1v1', later('ranked'))?.leaderboardMode).toBe('duel')
    expect(getStoredGameModeContext('1v1', later('normal'))?.leaderboardMode).toBeNull()
  } finally {
    sqlite.close()
  }
})

test('filtered profiles share one classification scan without narrowing the shared ladder or ordinary-leader samples', async () => {
  const { db, sqlite, request } = await setup()
  try {
    await db.update(seasons).set({ isolatedRatingsEnabled: false }).where(eq(seasons.id, 'season-one'))
    await db.insert(seasons).values({
      id: 'closed-history',
      seasonNumber: 2,
      name: 'Closed history',
      startsAt: 0,
      active: false,
      ratingSystem: 'rp',
      publicReadsEnabled: true,
      isolatedRatingsEnabled: true,
    })
    await db
      .insert(tournaments)
      .values({ id: 'synthetic-cup', name: 'Synthetic cup', createdById: '101', createdAt: 0, updatedAt: 0 })
    const redLeader = [...redDeathLeaderMap.keys()][0]!
    const fixtures: Array<{
      id: string
      gameMode?: string
      playType?: 'normal' | 'ranked'
      draftData?: string
      leaderId?: string | null
      seasonId?: string
      playerId?: string
      status?: string
      placement?: number
      tournament?: boolean
    }> = [
      { id: 'ranked-small' },
      { id: 'normal-small', playType: 'normal', placement: 2 },
      { id: 'ranked-large', gameMode: '4v4', placement: 2 },
      { id: 'normal-large', gameMode: '4v4', playType: 'normal' },
      { id: 'duel', gameMode: '1v1' },
      { id: 'tournament', tournament: true },
      { id: 'no-leader', leaderId: null },
      { id: 'empty-leader', leaderId: '' },
      { id: 'faction-leader', leaderId: redLeader },
      { id: 'blitz', draftData: JSON.stringify({ gameSettings: agreement('ranked'), civBlitz: true }) },
      { id: 'red-death', draftData: JSON.stringify({ gameSettings: agreement('ranked'), redDeath: true }) },
      { id: 'unknown-mode', gameMode: 'unknown' },
      { id: 'legacy', draftData: '{"gameSettings":null}' },
      { id: 'past-normal', seasonId: 'closed-history', playType: 'normal' },
      { id: 'past-ranked', seasonId: 'closed-history', placement: 2 },
      { id: 'active', status: 'active' },
      { id: 'other-player', playerId: '202' },
      ...Array.from({ length: 12 }, (_, index) => ({
        id: `tie-${index}`,
        leaderId: `synthetic-leader-${String(index).padStart(2, '0')}`,
        placement: (index % 2) + 1,
      })),
    ]
    const rows = fixtures.map(fixture =>
      Object.assign(
        {
          gameMode: '3v3',
          leaderId: 'rome-trajan' as string | null,
          seasonId: 'season-one',
          playerId: '101',
          status: 'completed',
          placement: 1,
        },
        fixture,
        {
          draftData: fixture.draftData ?? JSON.stringify({ gameSettings: agreement(fixture.playType ?? 'ranked') }),
        },
      ),
    )
    for (const row of rows) {
      await db.insert(matches).values({
        id: row.id,
        gameMode: row.gameMode,
        status: row.status,
        seasonId: row.seasonId,
        createdAt: 0,
        draftData: row.draftData,
      })
      await db
        .insert(matchParticipants)
        .values({ matchId: row.id, playerId: row.playerId, civId: row.leaderId, placement: row.placement })
      if (row.tournament) {
        await db
          .insert(tournamentMatches)
          .values({ sessionId: row.id, tournamentId: 'synthetic-cup', matchId: null, createdAt: 0, updatedAt: 0 })
      }
    }
    const modes = ['duel', 'squad', 'red-death'] as const
    for (const [index, mode] of modes.entries()) {
      await db
        .insert(playerRatings)
        .values({ playerId: '101', mode, publicRating: 800, gamesPlayed: 100 + index, wins: 50 + index })
      for (const seasonId of ['season-one', 'closed-history']) {
        await db.insert(seasonRatingStates).values({
          playerId: '101',
          seasonId,
          mode,
          mu: 25,
          sigma: 8,
          publicRating: 800,
          seasonGames: 40 + index,
          seasonWins: 10 + index,
          evidence: {},
          updatedAt: 0,
        })
      }
    }
    await db.insert(playerRatings).values({ playerId: '202', mode: 'squad', publicRating: 800 })
    await db.insert(playerCivStats).values({
      seasonId: 'season-one',
      playerId: '101',
      gameMode: '3v3',
      civId: 'cached-leader',
      picks: 99,
      wins: 50,
      updatedAt: 0,
    })
    const parsed = rows.map(row => {
      const data = JSON.parse(row.draftData)
      const settings = parseGameSettingsAgreement(data.gameSettings)
      return Object.assign({}, row, {
        data,
        playType: settings.ok ? settings.value.playType : null,
        ratedMode: getStoredGameModeContext(row.gameMode, row.draftData)?.leaderboardMode ?? null,
      })
    })
    for (const season of ['current', 'all', '2'] as const) {
      const candidates = parsed.filter(
        row =>
          row.playerId === '101' &&
          row.status === 'completed' &&
          (season === 'all' || row.seasonId === (season === '2' ? 'closed-history' : 'season-one')),
      )
      for (const mode of ['all', '3v3'] as const) {
        for (const playType of ['normal', 'ranked'] as const) {
          const descriptive = candidates.filter(
            row => row.playType === playType && (mode === 'all' || row.gameMode === mode),
          )
          const ordinary = descriptive.filter(
            row =>
              row.leaderId &&
              !redDeathLeaderMap.has(row.leaderId) &&
              row.data.civBlitz !== true &&
              row.data.redDeath !== true &&
              !row.tournament,
          )
          const groups = new Map<string, { leaderId: string; games: number; wins: number }>()
          for (const row of ordinary) {
            const group = groups.get(row.leaderId!) ?? { leaderId: row.leaderId!, games: 0, wins: 0 }
            group.games++
            group.wins += Number(row.placement === 1)
            groups.set(group.leaderId, group)
          }
          const leaders = [...groups.values()]
            .sort((a, b) => b.games - a.games || (a.leaderId < b.leaderId ? -1 : Number(a.leaderId > b.leaderId)))
            .slice(0, 10)
            .map(row => ({
              leaderId: row.leaderId,
              games: row.games,
              wins: row.wins,
              firstPlaceRate: (row.wins / row.games) * 100,
            }))
          const profile = (await (
            await request(`/players/101?season=${season}&mode=${mode}&playType=${playType}`)
          ).json()) as PublicPlayerProfile
          expect(profile.record).toEqual({
            games: descriptive.length,
            wins: descriptive.filter(row => row.placement === 1).length,
            firstPlaceRate: descriptive.length
              ? (descriptive.filter(row => row.placement === 1).length / descriptive.length) * 100
              : null,
          })
          expect(profile.leaders).toEqual(leaders)
          for (const rating of profile.ratings) {
            const index = modes.indexOf(rating.mode as (typeof modes)[number])
            const eligible = candidates.filter(row => !row.tournament && row.ratedMode === rating.mode)
            expect(rating.games).toBe(season === 'current' ? eligible.length : (season === '2' ? 40 : 100) + index)
            expect(rating.wins).toBe(
              season === 'current'
                ? eligible.filter(row => row.placement === 1).length
                : (season === '2' ? 10 : 50) + index,
            )
          }
        }
      }
    }
    const empty = (await (await request('/players/202?mode=3v3&playType=normal')).json()) as PublicPlayerProfile
    expect(empty.record.games).toBe(0)
    expect(empty.leaders).toEqual([])
    expect(empty.ratings[0]?.games).toBe(1)
    const unfiltered = (await (await request('/players/101?mode=3v3')).json()) as PublicPlayerProfile
    expect(unfiltered.leaders[0]).toMatchObject({ leaderId: 'cached-leader', games: 99 })
    const contribution = await getPublicPlayerLeader(db, '101', 'rome-trajan', { season: 'current', mode: 'all' })
    expect(contribution.ratingContribution.games).toBe(
      parsed.filter(
        row =>
          row.playerId === '101' &&
          row.status === 'completed' &&
          row.seasonId === 'season-one' &&
          row.leaderId === 'rome-trajan' &&
          !row.tournament &&
          row.ratedMode &&
          !Number(row.data.civBlitz ?? 0) &&
          !Number(row.data.redDeath ?? 0),
      ).length,
    )
    await db.update(seasons).set({ isolatedRatingsEnabled: true }).where(eq(seasons.id, 'season-one'))
    const isolated = (await (await request('/players/101?mode=3v3&playType=normal')).json()) as PublicPlayerProfile
    expect(isolated.ratings[0]).toMatchObject({ mode: 'squad', games: 41, wins: 11 })
    // Profiles and scouting cards read only the players' summary rows for the selected and rating seasons.
    for (const ids of [['101'], ['101', '202', '303']]) {
      const statement = loadPlayerSummaryRows(db, ids, ['season-one', 'closed-history']).toSQL()
      const plan = sqlite.query(`explain query plan ${statement.sql}`).all(...(statement.params as never[])) as Array<{
        detail: string
      }>
      // The ID list is a subquery, so the plan also lists it; the summary table is only ever searched by key.
      const summaryPlan = plan.map(row => row.detail).filter(detail => detail.includes('player_summaries'))
      expect(summaryPlan).toEqual([
        expect.stringMatching(
          /^SEARCH player_summaries USING INDEX sqlite_autoindex_player_summaries_1 \(player_id=\? AND season_id=\?\)/,
        ),
      ])
    }
    const query = loadPlayerSummaryRows(db, ['101'], ['season-one', 'closed-history'])
    expect((await query).length).toBeLessThanOrEqual(20)
  } finally {
    sqlite.close()
  }
})

test('profiles show recent form, peak RP and average enemy only while the season RP is public', async () => {
  const { db, sqlite, request } = await setup()
  try {
    await db.insert(playerRatings).values({ playerId: '101', mode: 'duel', publicRating: 830 })
    // Oldest first: 101 wins, wins, loses; 202's RP before each match is the enemy rating.
    const games = [
      { id: 'g1', at: 1000, won: true, before: 800, after: 830, enemy: 900 },
      { id: 'g2', at: 2000, won: true, before: 830, after: 860, enemy: 950 },
      { id: 'g3', at: 3000, won: false, before: 860, after: 830, enemy: 700 },
    ]
    for (const game of games) {
      await db.insert(matches).values({
        id: game.id,
        gameMode: '1v1',
        status: 'completed',
        seasonId: 'season-one',
        createdAt: game.at - 100,
        completedAt: game.at,
        draftData: JSON.stringify({ gameSettings: agreement('ranked') }),
      })
      await db.insert(matchParticipants).values([
        { matchId: game.id, playerId: '101', team: 0, civId: 'rome-trajan', placement: game.won ? 1 : 2 },
        { matchId: game.id, playerId: '202', team: 1, civId: 'egypt-cleopatra', placement: game.won ? 2 : 1 },
      ])
      await db.insert(playerRatingEvents).values(
        [
          { playerId: '101', before: game.before, after: game.after },
          { playerId: '202', before: game.enemy, after: game.enemy + (game.won ? -30 : 30) },
        ].map(event => ({
          matchId: game.id,
          playerId: event.playerId,
          mode: 'duel',
          gameMode: '1v1',
          ratingBeforeMu: 25,
          ratingBeforeSigma: 8,
          ratingAfterMu: 25,
          ratingAfterSigma: 8,
          matchCreatedAt: game.at - 100,
          seasonId: 'season-one',
          publicRatingBefore: event.before,
          publicRatingAfter: event.after,
        })),
      )
    }
    const profile = (await (await request('/players/101?mode=1v1')).json()) as PublicPlayerProfile
    const enemy = Math.round((900 + 950 + 700) / 3)
    const band = publicRatingRank(enemy)
    expect(profile.ratings[0]).toMatchObject({
      mode: 'duel',
      peak: { rating: 860, matchId: 'g2', at: 2000 },
      averageEnemy: { rating: enemy, games: 3, tier: band.tier, divisionMinimum: band.minimum },
    })
    expect(profile.recent).toMatchObject({
      games: 3,
      wins: 2,
      ratingChange: 30,
      streak: { result: 'loss', count: 1 },
      leaders: [{ leaderId: 'rome-trajan', games: 3, wins: 2 }],
    })
    expect(profile.recent.results.map(result => [result.matchId, result.result, result.ratingChange])).toEqual([
      ['g3', 'loss', -30],
      ['g2', 'win', 30],
      ['g1', 'win', 30],
    ])
    expect(profile.lastPlayedAt).toBe(3000)
    expect(profile.summaryUpdatedAt).not.toBeNull()

    await db.update(seasons).set({ publicReadsEnabled: false }).where(eq(seasons.id, 'season-one'))
    const hidden = (await (await request('/players/101?mode=1v1')).json()) as PublicPlayerProfile
    // Ratings, and the peak and average enemy that belong to them, are left out entirely.
    expect(hidden.ratings).toEqual([])
    expect(hidden.recent.ratingChange).toBeNull()
    expect(hidden.recent.results.every(result => result.ratingChange === null)).toBe(true)
    expect(hidden.recent.games).toBe(3)

    await db
      .update(seasons)
      .set({ publicReadsEnabled: true, ratingSystem: 'legacy' })
      .where(eq(seasons.id, 'season-one'))
    const legacy = (await (await request('/players/101?mode=1v1')).json()) as PublicPlayerProfile
    expect(legacy.ratings[0]).toMatchObject({ system: 'legacy', peak: null, averageEnemy: null })
    expect(legacy.recent.ratingChange).toBeNull()
  } finally {
    sqlite.close()
  }
})

test('scouting cards cover one ladder for up to ten players in the same number of queries as one', async () => {
  const { db, sqlite, kv, env, request } = await setup()
  try {
    await db.update(seasons).set({ isolatedRatingsEnabled: false }).where(eq(seasons.id, 'season-one'))
    await db.insert(players).values({ id: '303', displayName: 'Player Three', createdAt: 0 })
    await db.insert(playerRatings).values([
      { playerId: '101', mode: 'duel', publicRating: 1000, gamesPlayed: 12, wins: 6, effectiveGames: 12 },
      { playerId: '202', mode: 'duel', publicRating: 900, gamesPlayed: 12, wins: 6, effectiveGames: 12 },
    ])
    await kv.put(
      leaderboardModeSnapshotKey('duel'),
      JSON.stringify({
        version: 6,
        ratingSystem: 'rp',
        publicReadsEnabled: true,
        seasonNumber: 1,
        updatedAt: 100,
        rows: [
          { playerId: '101', mode: 'duel', mu: 25, sigma: 8, publicRating: 1000, gamesPlayed: 12, wins: 6 },
          { playerId: '202', mode: 'duel', mu: 25, sigma: 8, publicRating: 900, gamesPlayed: 12, wins: 6 },
        ].map(row => ({ ...row, effectiveGames: 18, seasonGames: 12, lastPlayedAt: 100 })),
      }),
    )
    // Player 101's leaders, oldest first: Trajan 5, Cleopatra 4, Qin 2, Pericles 1, then Trajan in a Normal game.
    const leaders = [
      ...Array.from({ length: 5 }, () => 'rome-trajan'),
      ...Array.from({ length: 4 }, () => 'egypt-cleopatra'),
      'china-qin',
      'china-qin',
      'greece-pericles',
    ]
    const games = [
      ...leaders.map((leader, index) => ({ id: `r${index}`, mode: '1v1', playType: 'ranked' as const, leader })),
      { id: 'n1', mode: '1v1', playType: 'normal' as const, leader: 'rome-trajan' },
      // Duo is another ladder, so this game is left out of every Duel card.
      { id: 'd1', mode: '2v2', playType: 'ranked' as const, leader: 'rome-trajan' },
    ]
    for (const [index, game] of games.entries()) {
      const at = 1000 * (index + 1)
      const won = index % 2 === 0
      await db.insert(matches).values({
        id: game.id,
        gameMode: game.mode,
        status: 'completed',
        seasonId: 'season-one',
        createdAt: at - 100,
        completedAt: at,
        draftData: JSON.stringify({ gameSettings: agreement(game.playType) }),
      })
      await db.insert(matchParticipants).values([
        { matchId: game.id, playerId: '101', team: 0, civId: game.leader, placement: won ? 1 : 2 },
        { matchId: game.id, playerId: '202', team: 1, civId: 'japan-hojo', placement: won ? 2 : 1 },
      ])
      if (game.playType === 'normal') continue
      await db.insert(playerRatingEvents).values(
        ['101', '202'].map(playerId => ({
          matchId: game.id,
          playerId,
          mode: game.mode === '1v1' ? 'duel' : 'duo',
          gameMode: game.mode,
          ratingBeforeMu: 25,
          ratingBeforeSigma: 8,
          ratingAfterMu: 25,
          ratingAfterSigma: 8,
          matchCreatedAt: at - 100,
          seasonId: 'season-one',
          publicRatingBefore: 950,
          publicRatingAfter: (playerId === '101') === won ? 960 : 940,
        })),
      )
    }

    const prepare = env.DB.prepare.bind(env.DB)
    let statements = 0
    env.DB.prepare = (query: string) => {
      statements++
      return prepare(query)
    }
    const one = (await (await request('/players?ids=101&mode=duel')).json()) as PublicPlayerSummaryPage
    const oneStatements = statements
    expect(oneStatements).toBeGreaterThan(3)
    statements = 0
    const page = (await (await request('/players?ids=202,999,101,303,101&mode=duel')).json()) as PublicPlayerSummaryPage
    expect(statements).toBe(oneStatements)

    expect(page.season).toMatchObject({ selection: 'current', id: 'season-one' })
    // Requested order, unknown players left out, repeats once.
    expect(page.items.map(item => item.player.playerId)).toEqual(['202', '101', '303'])
    const [second, first, newcomer] = page.items
    expect(one.items).toEqual([first!])
    expect(first).toMatchObject({
      player: { playerId: '101', displayName: 'Player One' },
      // Rated games come from the season's Ranked games; the record also counts the Normal game.
      rank: { mode: 'duel', system: 'rp', rating: 1000, rank: 1, games: 12, wins: 6 },
      record: { games: 13, wins: 7 },
      leaders: [
        { leaderId: 'rome-trajan', games: 6, wins: 4 },
        { leaderId: 'egypt-cleopatra', games: 4, wins: 2 },
        { leaderId: 'china-qin', games: 2, wins: 1 },
      ],
    })
    expect(first!.recent).toHaveLength(10)
    expect(first!.recent.map(result => result.matchId).slice(0, 3)).toEqual(['n1', 'r11', 'r10'])
    expect(first!.recent.slice(0, 2).map(result => [result.result, result.ratingChange])).toEqual([
      ['win', null],
      ['loss', -10],
    ])
    expect(second).toMatchObject({
      rank: { rating: 900, rank: 2, games: 12, wins: 6 },
      record: { games: 13, wins: 6 },
      leaders: [{ leaderId: 'japan-hojo', games: 13, wins: 6 }],
    })
    expect(newcomer).toEqual({
      player: { playerId: '303', displayName: 'Player Three', avatarUrl: null },
      rank: null,
      record: { games: 0, wins: 0 },
      recent: [],
      leaders: [],
      tags: [{ id: 'new-to-ranked', values: { games: 0 }, sample: null }],
    })
    // The games were long ago, so each player in the lobby returns after a break. Player 101 has
    // 10 of 13 games on Trajan and Cleopatra; player 202 played Hojo only and lost their last game,
    // which the three-tag limit leaves out.
    expect(first!.tags.map(tag => tag.id)).toEqual(['top-10', 'back-after-break', 'specialist'])
    expect(first!.tags[2]!.values).toEqual({ leaderId: 'rome-trajan', secondLeaderId: 'egypt-cleopatra', share: 77 })
    expect(second!.tags.map(tag => tag.id)).toEqual(['top-10', 'back-after-break', 'specialist'])
    // A profile describes recent play, so a long time since the last game is not a return.
    const profile = (await (await request('/players/101?mode=1v1')).json()) as PublicPlayerProfile
    expect(profile.tags.map(tag => tag.id)).toEqual(['top-10', 'specialist', 'good-mood'])

    await db.update(seasons).set({ publicReadsEnabled: false }).where(eq(seasons.id, 'season-one'))
    const hidden = (await (await request('/players?ids=101&mode=duel')).json()) as PublicPlayerSummaryPage
    expect(hidden.items[0]).toMatchObject({ rank: null, record: { games: 13, wins: 7 } })
    expect(hidden.items[0]!.recent.every(result => result.ratingChange === null)).toBe(true)

    for (const [path, error] of [
      ['/players?ids=101', 'Choose Duel, Duo, Squad, FFA, or Red Death.'],
      ['/players?ids=101&mode=1v1', 'Choose Duel, Duo, Squad, FFA, or Red Death.'],
      ['/players?mode=duel', 'Choose from 1 to 10 players.'],
      [
        `/players?mode=duel&ids=${Array.from({ length: 11 }, (_, index) => 101 + index).join(',')}`,
        'Choose from 1 to 10 players.',
      ],
      ['/players?mode=duel&ids=101,abc', 'Choose a valid player.'],
    ] as const) {
      const response = await request(path)
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error })
    }
  } finally {
    sqlite.close()
  }
})

test('profiles reuse the saved overall division and reject ranks from another season without writes or role IDs', async () => {
  const { db, sqlite, kv, env, request, settle } = await setup()
  try {
    env.ALLOWED_DISCORD_GUILD_ID = 'fixture-guild'
    await kv.put(
      `${RANKED_ROLE_CONFIG_KEY_PREFIX}fixture-guild`,
      JSON.stringify({
        divisionPolicy: { version: OVERALL_RANK_POLICY_VERSION, roleIdsByMinimum: { 900: 'private-role-id' } },
        tiers: Array.from({ length: 5 }, (_, i) => ({ label: `Rank ${i + 1}`, roleId: `private-role-${i}` })),
      }),
    )
    const saved = resolveOverallRank({ modes: [{ mode: 'duel', rating: 900, effectiveGames: 20, proof: null }] })
    await db.insert(divisionRankPolicies).values({
      guildId: 'fixture-guild',
      seasonId: 'season-one',
      version: OVERALL_RANK_POLICY_VERSION,
      phase: 'active',
      configJson: '{}',
      updatedAt: 0,
    })
    await db.insert(divisionRankStates).values({
      guildId: 'fixture-guild',
      playerId: '101',
      resultJson: JSON.stringify(saved),
      desiredRoleId: 'private-role-id',
    })
    await db
      .insert(playerRatings)
      .values({ playerId: '101', mode: 'duel', publicRating: 1700, gamesPlayed: 20, effectiveGames: 20 })
    const snapshot = {
      version: 6,
      ratingSystem: 'rp',
      publicReadsEnabled: true,
      seasonNumber: 99,
      updatedAt: 100,
      rows: [
        {
          playerId: '101',
          mode: 'duel',
          mu: 25,
          sigma: 8,
          publicRating: 1700,
          gamesPlayed: 20,
          seasonGames: 20,
          wins: 10,
          lastPlayedAt: 100,
        },
      ],
    }
    await kv.put(leaderboardModeSnapshotKey('duel'), JSON.stringify(snapshot))
    const stale = (await (await request('/players/101?mode=1v1')).json()) as PublicPlayerProfile
    expect(stale.ratings[0]?.rank).toBeNull()
    expect(stale.rankingsReady).toBe(false)
    await kv.put(leaderboardModeSnapshotKey('duel'), JSON.stringify({ ...snapshot, seasonNumber: 1 }))
    await settle()
    const tracker = trackSqlite(sqlite)
    kv.put = (async () => {
      throw new Error('Statistics must not write to KV')
    }) as KVNamespace['put']
    const current = (await (await request('/players/101?mode=1v1')).json()) as PublicPlayerProfile
    expect(current.overall).toMatchObject({ tier: saved.band!.tier, divisionMinimum: saved.band!.minimum })
    expect(current.ratings[0]).toMatchObject({ rating: 1700, rank: 1 })
    expect(current.rankingsReady).toBe(true)
    expect(JSON.stringify(current)).not.toMatch(/private-role|"(?:mu|sigma|desiredRoleId|guildId)"/)
    expect(tracker.counts.rowsWritten).toBe(0)
    tracker.restore()
  } finally {
    sqlite.close()
  }
})

test('profiles show the mode rank games played allow, the same one /stats shows, whatever the recent wins', async () => {
  const { db, sqlite, kv, env, request } = await setup()
  try {
    env.ALLOWED_DISCORD_GUILD_ID = 'fixture-guild'
    await kv.put(
      `${RANKED_ROLE_CONFIG_KEY_PREFIX}fixture-guild`,
      JSON.stringify({
        divisionPolicy: { version: OVERALL_RANK_POLICY_VERSION, roleIdsByMinimum: {} },
        tiers: Array.from({ length: 5 }, (_, i) => ({ label: `Rank ${i + 1}`, roleId: `role-${i}` })),
      }),
    )
    await db
      .insert(playerRatings)
      .values({ playerId: '101', mode: 'duel', publicRating: 1700, gamesPlayed: 20, effectiveGames: 20 })
    const proof = { seasonGames: 30, tier1: 0, tier2: 1, tier3: 3 }
    await setRankProof(db, { seasonId: 'season-one', playerId: '101', mode: 'duel', ...proof })
    const shown = resolveModeRank({ rating: 1700, effectiveGames: 20, proof: null })
    expect(shown.band!.minimum).toBe(publicRatingRank(1700).minimum)

    const profile = (await (await request('/players/101?mode=1v1')).json()) as PublicPlayerProfile
    expect(profile.ratings[0]).toMatchObject({
      rating: 1700,
      tier: shown.band!.tier,
      divisionMinimum: shown.band!.minimum,
    })
  } finally {
    sqlite.close()
  }
})
test('without a division policy, profiles show the overall rank RP holds instead of saved legacy ranks', async () => {
  const { db, sqlite, kv, env, request } = await setup()
  try {
    env.ALLOWED_DISCORD_GUILD_ID = 'fixture-guild'
    await kv.put(
      `${RANKED_ROLE_CONFIG_KEY_PREFIX}fixture-guild`,
      JSON.stringify({ tiers: Array.from({ length: 5 }, (_, i) => ({ label: `Rank ${i + 1}`, roleId: `role-${i}` })) }),
    )
    await kv.put(
      currentRankAssignmentsKey('fixture-guild'),
      JSON.stringify({ byPlayerId: { '101': { tier: 'tier5', sourceMode: 'duel' } } }),
    )
    await db
      .insert(playerRatings)
      .values({ playerId: '101', mode: 'duel', publicRating: 1700, gamesPlayed: 20, effectiveGames: 20 })
    const proof = { seasonGames: 30, tier1: 0, tier2: 1, tier3: 3 }
    await setRankProof(db, { seasonId: 'season-one', playerId: '101', mode: 'duel', ...proof })
    const held = resolveOverallRank({ modes: [{ mode: 'duel', rating: 1700, effectiveGames: 20, proof }] })
    expect(held.band!.tier).toBe('tier2')

    const profile = (await (await request('/players/101?mode=1v1')).json()) as PublicPlayerProfile
    expect(profile.overall).toMatchObject({ tier: 'tier2', divisionMinimum: held.band!.minimum })
  } finally {
    sqlite.close()
  }
})

test("profiles list the player's own trophies, newest first", async () => {
  const { db, sqlite, request } = await setup()
  try {
    const trophy = (id: string, playerId: string, event: string, placement: number, awardedAt: number) => ({
      id,
      playerId,
      event,
      placement,
      awardedAt,
      source: 'moderator' as const,
      url: null,
      createdBy: 'account-moderator',
      createdAt: 1,
    })
    await db
      .insert(playerTrophies)
      .values([
        trophy('t-old', '101', 'Spring Cup', 3, 1_700_000_000_000),
        trophy('t-new', '101', 'Autumn Cup', 1, 1_760_000_000_000),
        trophy('t-mid', '101', 'Summer Cup', 2, 1_730_000_000_000),
        trophy('t-other', '202', 'Winter Cup', 1, 1_770_000_000_000),
      ])
    const profile = (await (await request('/players/101')).json()) as PublicPlayerProfile
    expect(profile.trophies.map(entry => [entry.id, entry.event, entry.placement])).toEqual([
      ['t-new', 'Autumn Cup', 1],
      ['t-mid', 'Summer Cup', 2],
      ['t-old', 'Spring Cup', 3],
    ])
    expect(profile.trophies[0]).toEqual({
      id: 't-new',
      event: 'Autumn Cup',
      placement: 1,
      awardedAt: 1_760_000_000_000,
      source: 'moderator',
      url: null,
    })
    const none = (await (await request('/players/303')).json()) as { error: string }
    expect(none.error).toBe('Player not found.')
  } finally {
    sqlite.close()
  }
})

test('Champion goes to the top Elite players on a ladder, as many as the community allows', async () => {
  const { db, sqlite, kv, env, request } = await setup()
  try {
    env.ALLOWED_DISCORD_GUILD_ID = 'fixture-guild'
    const config = (extra: object = {}) =>
      kv.put(
        `${RANKED_ROLE_CONFIG_KEY_PREFIX}fixture-guild`,
        JSON.stringify({
          divisionPolicy: { version: OVERALL_RANK_POLICY_VERSION, roleIdsByMinimum: { 900: 'role-id' } },
          tiers: Array.from({ length: 5 }, (_, i) => ({ label: `Rank ${i + 1}`, roleId: `role-${i}` })),
          ...extra,
        }),
      )
    await config()
    await db.update(seasons).set({ isolatedRatingsEnabled: false }).where(eq(seasons.id, 'season-one'))
    // Positions follow RP. Player 303 sits third but lacks the games Elite needs; 606 and 707 are Elite below the top 5.
    const ladder = [
      { id: '101', rating: 1700, games: 20 },
      { id: '202', rating: 1650, games: 20 },
      { id: '303', rating: 1600, games: 10 },
      { id: '404', rating: 1550, games: 20 },
      { id: '505', rating: 1520, games: 20 },
      { id: '606', rating: 1510, games: 20 },
      { id: '707', rating: 1500, games: 20 },
    ]
    await db
      .insert(players)
      .values(['303', '404', '505', '606', '707'].map(id => ({ id, displayName: `Player ${id}`, createdAt: 0 })))
    await db.insert(playerRatings).values(
      ladder.flatMap(({ id, rating, games }) => [
        { playerId: id, mode: 'duel', publicRating: rating, gamesPlayed: games, effectiveGames: games },
        {
          playerId: id,
          mode: 'global',
          publicRating: rating,
          gamesPlayed: games,
          effectiveGames: games,
          winsVsTier1: 1,
          winsVsTier2Plus: 4,
        },
      ]),
    )
    await kv.put(
      leaderboardModeSnapshotKey('duel'),
      JSON.stringify({
        version: 6,
        ratingSystem: 'rp',
        publicReadsEnabled: true,
        seasonNumber: 1,
        updatedAt: 100,
        rows: ladder.map(({ id, rating, games }) => ({
          playerId: id,
          mode: 'duel',
          mu: 25,
          sigma: 8,
          publicRating: rating,
          gamesPlayed: games,
          seasonGames: games,
          wins: 10,
          lastPlayedAt: 100,
        })),
      }),
    )
    const read = async () => {
      const page = (await (
        await request('/players?mode=duel&ids=101,202,303,404,505,606,707')
      ).json()) as PublicPlayerSummaryPage
      return page.items.map(item => [item.player.playerId, item.rank?.rank, item.rank?.tier, item.rank?.champion])
    }
    // The top five by default.
    expect(await read()).toEqual([
      ['101', 1, 'tier1', true],
      ['202', 2, 'tier1', true],
      ['303', 3, expect.not.stringMatching(/^tier1$/), false],
      ['404', 4, 'tier1', true],
      ['505', 5, 'tier1', true],
      ['606', 6, 'tier1', false],
      ['707', 7, 'tier1', false],
    ])
    const profile = (await (await request('/players/505?mode=1v1')).json()) as PublicPlayerProfile
    expect(profile.ratings[0]).toMatchObject({ rank: 5, tier: 'tier1', champion: true })

    await config({ championCount: 6 })
    expect((await read()).map(row => row[3])).toEqual([true, true, false, true, true, true, false])
    await config({ championCount: 0 })
    expect((await read()).map(row => row[3])).toEqual([false, false, false, false, false, false, false])
  } finally {
    sqlite.close()
  }
})

async function setup() {
  const { db, sqlite } = await createTestDatabase()
  const kv = createTestKv()
  const env = { DB: createSqliteD1Database(sqlite), KV: kv, CIVUP_SECRET: 'test-secret' } as Env['Bindings']
  const app = new Hono<Env>()
  registerPublicStatisticsRoutes(app)
  await db.insert(players).values([
    { id: '101', displayName: 'Player One', createdAt: 0 },
    { id: '202', displayName: 'Player Two', createdAt: 0 },
  ])
  await db.insert(seasons).values([
    {
      id: 'season-one',
      seasonNumber: 1,
      name: 'Season One',
      startsAt: 0,
      active: true,
      ratingSystem: 'rp',
      publicReadsEnabled: true,
      isolatedRatingsEnabled: true,
    },
  ])
  // Fixtures write rows directly; draining first stands in for the report refresh and maintenance.
  // Tests that count rows settle before counting, so the drain inside requests finds nothing.
  const settle = async () => {
    while ((await drainPlayerSummaryQueue(db)).more);
  }
  const request = async (path: string, method = 'GET') => {
    await settle()
    return app.request(`https://stats.example${base}${path}`, { method }, env)
  }
  return { db, sqlite, kv, app, env, request, settle }
}

test('anonymous completed results are allowlisted; live state and administrative files remain private', async () => {
  const { db, sqlite, app, env, request } = await setup()
  registerMatchRoutes(app)
  registerUploadRoutes(app)
  try {
    for (const [id, status] of [
      ['finished', 'completed'],
      ['live', 'active'],
      ['scrapped', 'cancelled'],
    ] as const) {
      await db.insert(matches).values({
        id,
        status,
        gameMode: '1v1',
        seasonId: 'season-one',
        createdAt: 100,
        completedAt: status === 'completed' ? 200 : null,
        draftData: JSON.stringify({
          secret: 'private-state',
          chat: ['private-message'],
          state: { submissions: { hidden: 'choice' } },
        }),
      })
      await db.insert(matchParticipants).values({
        matchId: id,
        playerId: '101',
        civId: 'rome-trajan',
        placement: 1,
        ratingBeforeMu: 11,
        ratingBeforeSigma: 1,
        ratingAfterMu: 99,
        ratingAfterSigma: 1,
      })
    }
    await db.insert(playerRatingEvents).values({
      matchId: 'finished',
      playerId: '101',
      mode: 'duel',
      gameMode: '1v1',
      ratingBeforeMu: 10,
      ratingBeforeSigma: 1,
      ratingAfterMu: 60,
      ratingAfterSigma: 1,
      matchCreatedAt: 100,
      seasonId: 'season-one',
      publicRatingBefore: 750.4,
      publicRatingAfter: 775.6,
    })
    const response = await request('/matches/finished')
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toContain('public')
    const result = (await response.json()) as PublicMatch
    expect(result.participants[0]?.rating).toEqual({ system: 'rp', before: 750, after: 776, delta: 26, ready: true })
    expect(Object.keys(result).sort()).toEqual(
      [
        'analysis',
        'completedAt',
        'createdAt',
        'gameMode',
        'id',
        'legacy',
        'modeLabel',
        'participants',
        'seasonId',
        'tournament',
        'playType',
        'ruleset',
        'gameSettings',
        'resolvedMap',
        'draft',
        'leaderDataVersion',
      ].sort(),
    )
    expect(JSON.stringify(result)).not.toMatch(/private|submissions|ratingBeforeMu|sigma|draftData|roleId|objectKey/)
    for (const id of ['live', 'scrapped', 'missing']) {
      const hidden = await request(`/matches/${id}`)
      expect(hidden.status).toBe(404)
      expect(hidden.headers.get('Cache-Control')).toBe('no-store')
    }
    expect((await app.request('https://stats.example/api/match/state/finished', {}, env)).status).toBe(401)
    expect((await app.request('https://stats.example/api/uploads/autosaves', {}, env)).status).toBe(401)
    const leaderRecord = await getPublicPlayerLeader(db, '101', 'rome-trajan', { season: 'current', mode: '1v1' })
    expect(leaderRecord.ratingContribution).toEqual({ games: 1, gained: 26, lost: 0, net: 26, ready: true })
    await db.update(seasons).set({ publicReadsEnabled: false }).where(eq(seasons.id, 'season-one'))
    const notReady = (await (await request('/matches/finished')).json()) as PublicMatch
    expect(notReady.participants[0]?.rating).toEqual({
      system: 'rp',
      before: null,
      after: null,
      delta: null,
      ready: false,
    })
    const pendingContribution = await getPublicPlayerLeader(db, '101', 'rome-trajan', {
      season: 'current',
      mode: '1v1',
    })
    expect(pendingContribution.ratingContribution).toEqual({
      games: 1,
      gained: null,
      lost: null,
      net: null,
      ready: false,
    })
  } finally {
    sqlite.close()
  }
})

test('anonymous completed results resolve distinct session and match IDs without publishing live aliases', async () => {
  const { db, sqlite, request, settle } = await setup()
  try {
    for (const [suffix, status] of [
      ['completed', 'completed'],
      ['active', 'active'],
      ['cancelled', 'cancelled'],
    ] as const) {
      const matchId = `persisted-${suffix}`
      await db.insert(matches).values({
        id: matchId,
        status,
        gameMode: '1v1',
        seasonId: 'season-one',
        createdAt: 100,
        completedAt: status === 'completed' ? 200 : null,
      })
      await db.insert(matchParticipants).values({ matchId, playerId: '101', civId: 'rome-trajan', placement: 1 })
      await db.insert(sessionDirectory).values({
        sessionId: `canonical-${suffix}`,
        matchId,
        phase: 'reported',
        mode: '1v1',
        hostId: '101',
        version: 9,
        rosterJson: '{"private":"not-public"}',
        configJson: '{"private":"not-public"}',
        createdAt: 100,
        updatedAt: 200,
        lastActivityAt: 200,
      })
    }
    await settle()
    const tracker = trackSqlite(sqlite)
    const direct = await request('/matches/persisted-completed')
    const alias = await request('/matches/canonical-completed')
    expect(direct.status).toBe(200)
    expect(alias.status).toBe(200)
    const result = (await alias.json()) as PublicMatch
    expect(result).toEqual(await direct.json())
    expect(result.id).toBe('persisted-completed')
    expect(JSON.stringify(result)).not.toMatch(/canonical-|not-public|rosterJson|configJson/)
    expect((await request('/matches/canonical-active')).status).toBe(404)
    expect((await request('/matches/canonical-cancelled')).status).toBe(404)
    expect((await request('/matches/canonical-missing')).status).toBe(404)
    expect(tracker.counts.rowsWritten).toBe(0)
    tracker.restore()
    await db
      .update(sessionDirectory)
      .set({ matchId: 'persisted-active' })
      .where(eq(sessionDirectory.sessionId, 'canonical-completed'))
    expect((await request('/matches/canonical-completed')).status).toBe(404)
    expect((await request('/matches/persisted-completed')).status).toBe(200)
  } finally {
    sqlite.close()
  }
})

test('history keysets remain stable at equal timestamps, batch only one page, and bind filters to the cursor', async () => {
  const { db, sqlite, request, settle } = await setup()
  try {
    for (let i = 0; i < 110; i++) {
      const id = `match-${String(i).padStart(3, '0')}`
      await db.insert(matches).values({
        id,
        status: 'completed',
        gameMode: i < 100 ? '1v1' : '2v2',
        seasonId: 'season-one',
        createdAt: 100,
        completedAt: 200,
      })
      await db.insert(matchParticipants).values([
        { matchId: id, playerId: '101', civId: 'rome-trajan', placement: 1 },
        { matchId: id, playerId: '202', civId: 'greece-pericles', placement: 2 },
      ])
    }
    await settle()
    const tracker = trackSqlite(sqlite)
    const first = (await (
      await request('/matches?playerId=101&leaderId=rome-trajan&mode=1v1&limit=2')
    ).json()) as PublicMatchPage
    expect(first.items.map(row => row.id)).toEqual(['match-099', 'match-098'])
    expect(tracker.counts.rowsRead).toBeLessThan(20)
    const plan = sqlite
      .query(
        "explain query plan select id from matches where status = 'completed' and season_id = 'season-one' order by coalesce(completed_at, created_at) desc, id desc limit 3",
      )
      .all() as Array<{ detail: string }>
    expect(plan.some(row => row.detail.includes('TEMP B-TREE'))).toBe(false)
    for (const filter of [
      { playerId: '999' },
      { leaderId: 'never-picked' },
      { playerId: '999', leaderId: 'rome-trajan' },
    ]) {
      const statement = buildPublicMatchListQuery(
        db,
        { season: 'current', mode: 'all', withIds: [], againstIds: [], limit: 20, playType: 'normal', ...filter },
        'season-one',
      ).toSQL()
      const filteredPlan = sqlite
        .query(`explain query plan ${statement.sql}`)
        .all(...(statement.params as never[])) as Array<{ detail: string }>
      expect(filteredPlan.some(row => /SEARCH match_participants .*\((player_id|civ_id)=\?\)/.test(row.detail))).toBe(
        true,
      )
      expect(filteredPlan.some(row => /SEARCH matches .*\(id=\?\)/.test(row.detail))).toBe(true)
      expect(filteredPlan.some(row => /SCAN matches|matches_public_(season_)?history/.test(row.detail))).toBe(false)
    }
    const second = (await (
      await request(`/matches?playerId=101&leaderId=rome-trajan&mode=1v1&limit=2&cursor=${first.nextCursor}`)
    ).json()) as PublicMatchPage
    expect(second.items.map(row => row.id)).toEqual(['match-097', 'match-096'])
    expect(
      (await request(`/matches?playerId=202&leaderId=rome-trajan&mode=1v1&limit=2&cursor=${first.nextCursor}`)).status,
    ).toBe(400)
    const otherLeader = (await (
      await request('/matches?playerId=101&leaderId=greece-pericles')
    ).json()) as PublicMatchPage
    expect(otherLeader.items).toEqual([])
    for (const query of [
      'limit=0',
      'limit=51',
      'limit=2.5',
      'mode=unknown',
      'season=-1',
      'playerId=not-a-player',
      'limit=1&limit=2',
      'cursor=broken',
      'from=200&to=100',
      'secret=value',
    ]) {
      const response = await request(`/matches?${query}`)
      expect(response.status).toBe(400)
      expect(response.headers.get('Cache-Control')).toBe('no-store')
    }
    tracker.restore()
  } finally {
    sqlite.close()
  }
})

test('profiles keep closed-season ranks and ratings frozen; all-time records use the displayed rating season', async () => {
  const { db, sqlite, request } = await setup()
  try {
    await db.insert(seasons).values({
      id: 'closed',
      seasonNumber: 2,
      name: 'Closed Season',
      startsAt: 1,
      endsAt: 1000,
      active: false,
      ratingSystem: 'rp',
      publicReadsEnabled: true,
      isolatedRatingsEnabled: true,
      standingsRevision: 2,
    })
    await db
      .insert(playerRatings)
      .values({ playerId: '101', mode: 'duel', publicRating: 1700, gamesPlayed: 100, wins: 60 })
    await db.insert(seasonRatingStates).values([
      {
        seasonId: 'closed',
        playerId: '101',
        mode: 'duel',
        mu: 25,
        sigma: 8,
        publicRating: 900,
        seasonGames: 12,
        seasonWins: 7,
        evidence: {},
        updatedAt: 1000,
      },
      {
        seasonId: 'season-one',
        playerId: '101',
        mode: 'duel',
        mu: 25,
        sigma: 8,
        publicRating: 1700,
        seasonGames: 2,
        seasonWins: 1,
        evidence: {},
        updatedAt: 1000,
      },
    ])
    await db.insert(seasonStandingSnapshots).values({
      seasonId: 'closed',
      revision: 2,
      version: 2,
      payload: JSON.stringify({
        modes: [{ playerId: '101', mode: 'duel', rating: 900, position: 3, peakTier: 'tier3', peakRating: 1000 }],
        peaks: [{ playerId: '101', tier: 'tier3', divisionMinimum: 1000 }],
      }),
    })
    for (const [id, seasonId] of [
      ['old-result', 'closed'],
      ['new-result', 'season-one'],
    ] as const) {
      await db.insert(matches).values({ id, status: 'completed', gameMode: '1v1', seasonId, createdAt: 100 })
      await db.insert(matchParticipants).values({ matchId: id, playerId: '101', placement: 1 })
    }
    await db.update(seasons).set({ standingsRevision: 2 }).where(eq(seasons.id, 'closed'))
    const closed = (await (await request('/players/101?season=2')).json()) as PublicPlayerProfile
    expect(closed.ratings[0]).toMatchObject({ rating: 900, games: 12, wins: 7, rank: 3, tier: 'tier3' })
    expect(closed.overall).toMatchObject({ tier: 'tier3', divisionMinimum: 1000 })
    expect(closed.record.games).toBe(1)
    await db
      .update(seasonStandingSnapshots)
      .set({ payload: JSON.stringify({ modes: [], peaks: [], graphScores: [] }) })
      .where(eq(seasonStandingSnapshots.seasonId, 'closed'))
    const emptySnapshot = (await (await request('/players/101?season=2')).json()) as PublicPlayerProfile
    expect(emptySnapshot.rankingsReady).toBe(true)
    expect(emptySnapshot.ratings[0]?.rank).toBeNull()
    for (const state of [
      { revision: 1, version: 2 },
      { revision: 2, version: 1 },
    ]) {
      await db.update(seasonStandingSnapshots).set(state).where(eq(seasonStandingSnapshots.seasonId, 'closed'))
      const unavailable = (await (await request('/players/101?season=2')).json()) as PublicPlayerProfile
      expect(unavailable.rankingsReady).toBe(false)
    }
    await db.delete(seasonStandingSnapshots).where(eq(seasonStandingSnapshots.seasonId, 'closed'))
    expect(((await (await request('/players/101?season=2')).json()) as PublicPlayerProfile).rankingsReady).toBe(false)
    const current = (await (await request('/players/101')).json()) as PublicPlayerProfile
    expect(current.ratings[0]).toMatchObject({ rating: 1700, games: 2, wins: 1 })
    const all = (await (await request('/players/101?season=all')).json()) as PublicPlayerProfile
    expect(all.record.games).toBe(2)
    expect(all.ratingSeason?.id).toBe('season-one')
    expect(all.ratings[0]?.rating).toBe(1700)
    await db.update(seasons).set({ publicReadsEnabled: false }).where(eq(seasons.id, 'closed'))
    const pending = (await (await request('/players/101?season=2')).json()) as PublicPlayerProfile
    expect(pending.ratingsReady).toBe(false)
    expect(pending.ratings).toEqual([])
    expect(pending.overall.tier).toBeNull()
    await db
      .update(seasons)
      .set({ ratingSystem: 'legacy', isolatedRatingsEnabled: false })
      .where(eq(seasons.id, 'season-one'))
    await db.update(matches).set({ draftData: 'older-unstructured-draft' }).where(eq(matches.id, 'new-result'))
    await db.insert(matches).values({
      id: 'unranked-result',
      status: 'completed',
      gameMode: '1v1',
      seasonId: 'season-one',
      createdAt: 100,
      draftData: JSON.stringify({ civBlitz: true }),
    })
    await db.insert(matchParticipants).values({ matchId: 'unranked-result', playerId: '101', placement: 1 })
    const legacy = (await (await request('/players/101')).json()) as PublicPlayerProfile
    expect(legacy.record.games).toBe(2)
    expect(legacy.ratings[0]).toMatchObject({ games: 1, wins: 1, system: 'legacy' })
  } finally {
    sqlite.close()
  }
})

test('bounded player-on-leader SQL preserves the existing adjusted, raw-record, and tied-game ranks', async () => {
  const { db, sqlite, settle } = await setup()
  try {
    const records = [
      { id: '101', picks: 9, wins: 6, mu: 20 },
      { id: '202', picks: 9, wins: 6, mu: 30 },
      { id: '303', picks: 20, wins: 7, mu: 50 },
      { id: '404', picks: 4, wins: 4, mu: 40 },
    ]
    await db.insert(players).values([
      { id: '303', displayName: 'Player Three', createdAt: 0 },
      { id: '404', displayName: 'Player Four', createdAt: 0 },
    ])
    for (const record of records) {
      await db.insert(playerCivStats).values({
        seasonId: 'season-one',
        gameMode: '1v1',
        playerId: record.id,
        civId: 'rome-trajan',
        picks: record.picks,
        wins: record.wins,
        updatedAt: 100,
      })
      await db.insert(playerRatings).values({ playerId: record.id, mode: 'global', mu: record.mu, sigma: 3 })
    }
    for (const record of records) {
      const expected = (
        await loadPlayerCivRankingSummaries(db, { seasonId: 'season-one', mode: '1v1' }, record.id, ['rome-trajan'])
      ).get('rome-trajan')!
      await settle()
      const tracker = trackSqlite(sqlite)
      const actual = await getPublicPlayerLeader(db, record.id, 'rome-trajan', { season: 'current', mode: '1v1' })
      expect(actual.record.games).toBe(record.picks)
      expect(actual.ranking).toMatchObject({
        adjustedRank: expected.playerAdjustedWinRateRank,
        adjustedWinRate: expected.playerAdjustedWinRatePct,
        winRateRank: expected.playerWinRateRank,
        gamesRank: expected.playerGamesRank,
        populationPicks: expected.serverPicks,
      })
      expect(tracker.counts.rowsRead).toBeLessThan(6)
      tracker.restore()
    }
    await db.insert(players).values({ id: '505', displayName: 'Player Five', createdAt: 0 })
    const noGames = await getPublicPlayerLeader(db, '505', 'rome-trajan', { season: 'current', mode: '1v1' })
    expect(noGames.record.games).toBe(0)
    expect(noGames.ranking).toMatchObject({ populationPicks: 42, adjustedRank: null, gamesRank: null, ready: true })
    await db.update(seasons).set({ active: false }).where(eq(seasons.id, 'season-one'))
    const missingFrozen = await getPublicPlayerLeader(db, '101', 'rome-trajan', { season: 1, mode: '1v1' })
    expect(missingFrozen.ranking.adjustedRank).toBeNull()
    expect(missingFrozen.ranking.ready).toBe(false)
  } finally {
    sqlite.close()
  }
})

test('leader boards preserve release-period readiness, denominators, minimum samples, and stable ties without writes', async () => {
  const { kv, sqlite, request } = await setup()
  try {
    const before = (await (await request('/leaders')).json()) as PublicLeaderPage
    expect(before.ready).toBe(false)
    expect(before.items).toEqual([])
    expect(await kv.get(civLeaderboardSnapshotKey())).toBeNull()
    await kv.put(
      civLeaderboardSnapshotKey(),
      JSON.stringify({
        periodId: 'period-one',
        updatedAt: 100,
        historyInitialized: true,
        label: 'Release One',
        modeScope: 'all',
        completedMatchCount: 100,
        rows: [
          {
            civId: 'b-leader',
            leaderName: 'Leader B',
            picks: 30,
            wins: 15,
            bans: 9,
            poolGames: 80,
            pickRatePct: 37.5,
            winRatePct: 50,
            banRatePct: 11.3,
          },
          {
            civId: 'a-leader',
            leaderName: 'Leader A',
            picks: 30,
            wins: 15,
            bans: 9,
            poolGames: 80,
            pickRatePct: 37.5,
            winRatePct: 50,
            banRatePct: 11.3,
          },
          {
            civId: 'c-leader',
            leaderName: 'Leader C',
            picks: 29,
            wins: 29,
            bans: 0,
            poolGames: 100,
            pickRatePct: 29,
            winRatePct: 100,
            banRatePct: 0,
          },
        ],
      }),
    )
    const page = (await (await request('/leaders?sort=winRate&limit=1')).json()) as PublicLeaderPage
    expect(page.items.map(row => row.leaderId)).toEqual(['a-leader'])
    expect(page.items[0]).toMatchObject({ poolGames: 80, pickRate: 37.5, firstPlaceRate: 50 })
    expect(page.nextOffset).toBe(1)
    expect(page.period.id).toBe('period-one')
    expect(await (await request('/leaders?version=live&sort=winRate&limit=1')).json()).toEqual(page)
    const beta = await request('/leaders?version=beta')
    expect(beta.status).toBe(hasBetaLeaderData ? 200 : 400)
    if (hasBetaLeaderData) expect(await beta.json()).toMatchObject({ ready: false, items: [] })
    expect((await request('/leaders?version=unknown')).status).toBe(400)
    expect((await request('/leaders?version=live&version=beta')).status).toBe(400)
    expect((await request('/leaders?season=1')).status).toBe(400)
    expect((await request('/leaders?scope=ffa')).status).toBe(400)
    expect((await request('/leaders', 'POST')).status).toBe(405)
  } finally {
    sqlite.close()
  }
})

type StatisticsTestDb = Awaited<ReturnType<typeof setup>>['db']

async function addPlayers(db: StatisticsTestDb, rows: Array<{ id: string; displayName: string }>) {
  await db
    .insert(players)
    .values(rows.map(row => ({ ...row, createdAt: 0 })))
    .onConflictDoNothing()
}

async function addLineupMatch(
  db: StatisticsTestDb,
  match: {
    id: string
    mode: string
    at: number
    participants: Array<{ playerId: string; team: number | null; placement: number | null; civId?: string }>
  },
) {
  await db.insert(matches).values({
    id: match.id,
    status: 'completed',
    gameMode: match.mode,
    seasonId: 'season-one',
    createdAt: match.at,
    completedAt: match.at,
  })
  await db.insert(matchParticipants).values(
    match.participants.map(participant => ({
      matchId: match.id,
      playerId: participant.playerId,
      team: participant.team,
      placement: participant.placement,
      civId: participant.civId ?? null,
    })),
  )
}

test('head-to-head summaries count duels and the leader the player picked', async () => {
  const { db, sqlite, request } = await setup()
  try {
    await addPlayers(db, [{ id: '303', displayName: 'Player Three' }])
    await addLineupMatch(db, {
      id: 'duel-win',
      mode: '1v1',
      at: 100,
      participants: [
        { playerId: '101', team: 0, placement: 1, civId: 'rome-trajan' },
        { playerId: '202', team: 1, placement: 2, civId: 'greece-pericles' },
      ],
    })
    await addLineupMatch(db, {
      id: 'duel-loss',
      mode: '1v1',
      at: 200,
      participants: [
        { playerId: '101', team: 0, placement: 2, civId: 'egypt-cleopatra' },
        { playerId: '202', team: 1, placement: 1, civId: 'rome-trajan' },
      ],
    })
    await addLineupMatch(db, {
      id: 'duel-vs-other',
      mode: '1v1',
      at: 300,
      participants: [
        { playerId: '101', team: 0, placement: 1, civId: 'rome-trajan' },
        { playerId: '303', team: 1, placement: 2, civId: 'greece-pericles' },
      ],
    })
    const page = (await (await request('/matches?playerId=101&against=202&limit=20')).json()) as PublicMatchPage
    expect(page.items.map(match => match.id)).toEqual(['duel-loss', 'duel-win'])
    const summary = (await (await request('/matches/summary?playerId=101&against=202')).json()) as PublicMatchSummary
    expect(summary).toMatchObject({
      games: 2,
      wins: 1,
      losses: 1,
      winRate: 50,
      firstAt: 100,
      lastAt: 200,
      truncated: false,
    })
    expect(summary.season).toMatchObject({ selection: 'current', id: 'season-one', number: 1 })
    expect(summary.byMode).toHaveLength(1)
    expect(summary.byMode[0]).toMatchObject({ mode: '1v1', games: 2, wins: 1, losses: 1 })
    expect(typeof summary.byMode[0]?.modeLabel).toBe('string')
    expect(summary.leaders).toEqual([
      { leaderId: 'rome-trajan', games: 1, wins: 1 },
      { leaderId: 'egypt-cleopatra', games: 1, wins: 0 },
    ])
  } finally {
    sqlite.close()
  }
})

test('teammate filters keep team games only when the player shared the team', async () => {
  const { db, sqlite, request } = await setup()
  try {
    await addPlayers(db, [
      { id: '303', displayName: 'Player Three' },
      { id: '404', displayName: 'Player Four' },
    ])
    await addLineupMatch(db, {
      id: 'duo-win',
      mode: '2v2',
      at: 100,
      participants: [
        { playerId: '101', team: 0, placement: 1, civId: 'rome-trajan' },
        { playerId: '202', team: 0, placement: 1, civId: 'greece-pericles' },
        { playerId: '303', team: 1, placement: 2, civId: 'egypt-cleopatra' },
        { playerId: '404', team: 1, placement: 2, civId: 'china-qin' },
      ],
    })
    await addLineupMatch(db, {
      id: 'duo-loss',
      mode: '2v2',
      at: 200,
      participants: [
        { playerId: '101', team: 0, placement: 2, civId: 'rome-trajan' },
        { playerId: '303', team: 0, placement: 2, civId: 'egypt-cleopatra' },
        { playerId: '202', team: 1, placement: 1, civId: 'greece-pericles' },
        { playerId: '404', team: 1, placement: 1, civId: 'china-qin' },
      ],
    })
    const page = (await (await request('/matches?playerId=101&with=202')).json()) as PublicMatchPage
    expect(page.items.map(match => match.id)).toEqual(['duo-win'])
    const summary = (await (await request('/matches/summary?playerId=101&with=202')).json()) as PublicMatchSummary
    expect(summary).toMatchObject({ games: 1, wins: 1, losses: 0, winRate: 100 })
    expect(summary.leaders).toEqual([{ leaderId: 'rome-trajan', games: 1, wins: 1 }])
  } finally {
    sqlite.close()
  }
})

test('opponent filters cross teams in multi-team games and skip teammates', async () => {
  const { db, sqlite, request } = await setup()
  try {
    await addPlayers(db, [
      { id: '303', displayName: 'Player Three' },
      { id: '404', displayName: 'Player Four' },
      { id: '505', displayName: 'Player Five' },
    ])
    await addLineupMatch(db, {
      id: 'three-teams',
      mode: '2v2',
      at: 100,
      participants: [
        { playerId: '101', team: 2, placement: 1, civId: 'rome-trajan' },
        { playerId: '303', team: 2, placement: 1, civId: 'egypt-cleopatra' },
        { playerId: '202', team: 0, placement: 3, civId: 'greece-pericles' },
        { playerId: '404', team: 0, placement: 3, civId: 'china-qin' },
        { playerId: '505', team: 1, placement: 2, civId: 'japan-hojo' },
      ],
    })
    for (const opponent of ['202', '505']) {
      const page = (await (await request(`/matches?playerId=101&against=${opponent}`)).json()) as PublicMatchPage
      expect(page.items.map(match => match.id)).toEqual(['three-teams'])
    }
    expect((await (await request('/matches?playerId=101&against=303')).json()) as PublicMatchPage).toMatchObject({
      items: [],
    })
    const page = (await (await request('/matches?playerId=101&against=202,505')).json()) as PublicMatchPage
    expect(page.items.map(match => match.id)).toEqual(['three-teams'])
    const summary = (await (
      await request('/matches/summary?playerId=101&against=202,505')
    ).json()) as PublicMatchSummary
    expect(summary).toMatchObject({ games: 1, wins: 1, losses: 0 })
  } finally {
    sqlite.close()
  }
})

test('free-for-all opponents are beaten by finishing ahead, not only by winning', async () => {
  const { db, sqlite, request } = await setup()
  try {
    await addPlayers(db, [{ id: '303', displayName: 'Player Three' }])
    for (const [id, at, placement, opponentPlacement, otherPlacement] of [
      ['ffa-first', 100, 1, 3, 2],
      ['ffa-ahead', 200, 2, 3, 1],
      ['ffa-behind', 300, 3, 2, 1],
    ] as const) {
      await addLineupMatch(db, {
        id,
        mode: 'ffa',
        at,
        participants: [
          { playerId: '101', team: null, placement, civId: 'rome-trajan' },
          { playerId: '202', team: null, placement: opponentPlacement, civId: 'greece-pericles' },
          { playerId: '303', team: null, placement: otherPlacement, civId: 'egypt-cleopatra' },
        ],
      })
    }
    const againstTwo = (await (await request('/matches/summary?playerId=101&against=202')).json()) as PublicMatchSummary
    expect(againstTwo).toMatchObject({ games: 3, wins: 2, losses: 1 })
    expect(againstTwo.winRate).toBe((2 / 3) * 100)
    const againstThree = (await (
      await request('/matches/summary?playerId=101&against=303')
    ).json()) as PublicMatchSummary
    expect(againstThree).toMatchObject({ games: 3, wins: 1, losses: 2 })
    const withoutOpponent = (await (await request('/matches/summary?playerId=101')).json()) as PublicMatchSummary
    expect(withoutOpponent).toMatchObject({ games: 3, wins: 1, losses: 2 })
  } finally {
    sqlite.close()
  }
})

test('free-for-all games without a placed opponent are neither won nor lost', async () => {
  const { db, sqlite, request } = await setup()
  try {
    await addPlayers(db, [{ id: '303', displayName: 'Player Three' }])
    await addLineupMatch(db, {
      id: 'ffa-unplaced',
      mode: 'ffa',
      at: 100,
      participants: [
        { playerId: '101', team: null, placement: 2, civId: 'rome-trajan' },
        { playerId: '202', team: null, placement: null, civId: 'greece-pericles' },
        { playerId: '303', team: null, placement: 1, civId: 'egypt-cleopatra' },
      ],
    })
    const summary = (await (await request('/matches/summary?playerId=101&against=202')).json()) as PublicMatchSummary
    expect(summary).toMatchObject({ games: 1, wins: 0, losses: 0, winRate: null })
    expect(summary.byMode[0]).toMatchObject({ mode: 'ffa', games: 1, wins: 0, losses: 0 })
    const againstBoth = (await (
      await request('/matches/summary?playerId=101&against=202,303')
    ).json()) as PublicMatchSummary
    expect(againstBoth).toMatchObject({ games: 1, wins: 0, losses: 1 })
  } finally {
    sqlite.close()
  }
})

test('teammate filters drop free-for-all games', async () => {
  const { db, sqlite, request } = await setup()
  try {
    await addLineupMatch(db, {
      id: 'ffa-pair',
      mode: 'ffa',
      at: 100,
      participants: [
        { playerId: '101', team: null, placement: 1, civId: 'rome-trajan' },
        { playerId: '202', team: null, placement: 2, civId: 'greece-pericles' },
      ],
    })
    expect((await (await request('/matches?playerId=101&with=202')).json()) as PublicMatchPage).toMatchObject({
      items: [],
    })
    const summary = (await (await request('/matches/summary?playerId=101&with=202')).json()) as PublicMatchSummary
    expect(summary).toMatchObject({
      games: 0,
      wins: 0,
      losses: 0,
      winRate: null,
      byMode: [],
      leaders: [],
      firstAt: null,
      lastAt: null,
      truncated: false,
    })
  } finally {
    sqlite.close()
  }
})

test('matches without a placement count as games but not as wins or losses', async () => {
  const { db, sqlite, request } = await setup()
  try {
    await addLineupMatch(db, {
      id: 'duel-unknown',
      mode: '1v1',
      at: 100,
      participants: [
        { playerId: '101', team: 0, placement: null, civId: 'rome-trajan' },
        { playerId: '202', team: 1, placement: null, civId: 'greece-pericles' },
      ],
    })
    const summary = (await (await request('/matches/summary?playerId=101&against=202')).json()) as PublicMatchSummary
    expect(summary).toMatchObject({ games: 1, wins: 0, losses: 0, winRate: null })
    expect(summary.byMode[0]).toMatchObject({ mode: '1v1', games: 1, wins: 0, losses: 0 })
    expect(summary.leaders).toEqual([{ leaderId: 'rome-trajan', games: 1, wins: 0 }])
  } finally {
    sqlite.close()
  }
})

test('cursors stay bound to teammate and opponent filters', async () => {
  const { db, sqlite, request } = await setup()
  try {
    for (const [id, at] of [
      ['duel-one', 100],
      ['duel-two', 200],
      ['duel-three', 300],
    ] as const) {
      await addLineupMatch(db, {
        id,
        mode: '1v1',
        at,
        participants: [
          { playerId: '101', team: 0, placement: 1, civId: 'rome-trajan' },
          { playerId: '202', team: 1, placement: 2, civId: 'greece-pericles' },
        ],
      })
    }
    const first = (await (await request('/matches?playerId=101&against=202&limit=1')).json()) as PublicMatchPage
    expect(first.items.map(match => match.id)).toEqual(['duel-three'])
    expect(first.nextCursor).not.toBeNull()
    const cursor = first.nextCursor
    expect(
      (
        (await (await request(`/matches?playerId=101&against=202&limit=1&cursor=${cursor}`)).json()) as PublicMatchPage
      ).items.map(match => match.id),
    ).toEqual(['duel-two'])
    expect((await request(`/matches?playerId=101&limit=1&cursor=${cursor}`)).status).toBe(400)
    expect((await request(`/matches?playerId=101&against=303&limit=1&cursor=${cursor}`)).status).toBe(400)
    expect((await request(`/matches?playerId=101&against=202&with=303&limit=1&cursor=${cursor}`)).status).toBe(400)
  } finally {
    sqlite.close()
  }
})

test('lineup filters need a player and at most five different other players', async () => {
  const { sqlite, request } = await setup()
  try {
    for (const [path, message] of [
      ['/matches?with=202', 'Choose a player before filtering by teammates or opponents.'],
      ['/matches/summary?with=202', 'Choose a player before filtering by teammates or opponents.'],
      ['/matches?playerId=101&with=1,2,3,4,5,6', 'Choose up to 5 teammates and 5 opponents.'],
      ['/matches?playerId=101&against=1,2,3,4,5,6', 'Choose up to 5 teammates and 5 opponents.'],
      ['/matches?playerId=101&with=202,202', 'Choose different players for teammates and opponents.'],
      ['/matches?playerId=101&with=101', 'Choose different players for teammates and opponents.'],
      ['/matches?playerId=101&against=101', 'Choose different players for teammates and opponents.'],
      ['/matches?playerId=101&with=202&against=202', 'Choose different players for teammates and opponents.'],
      ['/matches?playerId=101&with=abc', 'Choose a valid player.'],
      ['/matches/summary', 'Choose a player.'],
    ] as const) {
      const response = await request(path)
      expect(response.status).toBe(400)
      expect(((await response.json()) as { error: string }).error).toBe(message)
    }
    expect((await request('/matches?playerId=101&with=303,404,505,606,707')).status).toBe(200)
  } finally {
    sqlite.close()
  }
})

test('a match shows how it ended only while the winners are still the reported ones', () => {
  const outcome = (value: unknown, winners: string[]) =>
    publicMatchContext(JSON.stringify({ outcome: value }), ['1', '2'], winners).outcome
  const culture = { type: 'victory', victoryType: 'culture', winners: ['1'] }
  expect(outcome(culture, ['1'])).toEqual({ type: 'victory', victoryType: 'culture' })
  expect(outcome({ type: 'concession', winners: ['1'] }, ['1'])).toEqual({ type: 'concession' })
  expect(outcome({ type: 'concession' }, ['2'])).toEqual({ type: 'concession' })
  expect(outcome({ type: 'concession' }, [])).toBeUndefined()
  expect(outcome(culture, ['2'])).toBeUndefined()
  expect(outcome(culture, ['1', '2'])).toBeUndefined()
  expect(outcome({ ...culture, victoryType: 'other' }, ['1'])).toBeUndefined()
  expect(publicMatchContext(null, ['1', '2'], ['1'])).not.toHaveProperty('outcome')
})
