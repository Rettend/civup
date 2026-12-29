import type { Database } from '@civup/db'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { and, desc, eq } from 'drizzle-orm'
import {
  createDb,
  matches,
  matchParticipants,
  playerMatchResults,
  playerRatingEvents,
  players,
  playerSummaries,
  playerSummaryDirty,
  seasons,
} from '@civup/db'
import { createDefaultGameSettingsAgreement } from '@civup/game'
import { reportMatch, resolveMatchByModerator } from '../../src/services/match/index.ts'
import {
  drainPlayerSummaryQueue,
  drainPlayerSummaryQueueWithin,
  refreshPlayerSummariesForMatch,
} from '../../src/services/player-summary/projection.ts'
import { ALL_SEASONS, mergeSummaries } from '../../src/services/player-summary/summaries.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { insertRunningRpSeason } from '../helpers/ranked-season.ts'
import { createTestDatabase, createTestDatabaseWithAtomicBatch, createTestKv } from '../helpers/test-env.ts'

const directTerminalOptions = { allowDirectTerminalWriteForTests: true }

async function seedPlayers(db: Database, count: number) {
  await db.insert(players).values(
    Array.from({ length: count }, (_, index) => ({
      id: `p${index + 1}`,
      displayName: `Player ${index + 1}`,
      createdAt: 1,
    })),
  )
}

/** A finished match with RP events; `ratings` holds each player's RP before the match. */
async function seedRatedMatch(
  db: Database,
  id: string,
  gameMode: '1v1' | '2v2' | 'ffa',
  ratings: number[],
  teams: Array<number | null>,
) {
  const mode = gameMode === '1v1' ? 'duel' : gameMode === '2v2' ? 'duo' : 'ffa'
  await db.insert(matches).values({ id, gameMode, status: 'completed', createdAt: 100, completedAt: 200 })
  await db.insert(matchParticipants).values(
    ratings.map((_, index) => ({
      matchId: id,
      playerId: `p${index + 1}`,
      team: teams[index],
      civId: 'rome-trajan',
      placement: index + 1,
    })),
  )
  await db.insert(playerRatingEvents).values(
    ratings.map((rating, index) => ({
      matchId: id,
      playerId: `p${index + 1}`,
      mode,
      gameMode,
      ratingBeforeMu: 25,
      ratingBeforeSigma: 6,
      ratingAfterMu: 25,
      ratingAfterSigma: 6,
      matchCreatedAt: 100,
      publicRatingBefore: rating,
      publicRatingAfter: rating + (index === 0 ? 10 : -10),
    })),
  )
}

async function enemyRatings(db: Database, matchId: string) {
  const rows = await db.select().from(playerMatchResults).where(eq(playerMatchResults.matchId, matchId))
  return Object.fromEntries(rows.map(row => [row.playerId, row.enemyRating]))
}

describe('player match results', () => {
  let clock: ReturnType<typeof spyOn>
  beforeEach(() => {
    clock = spyOn(Date, 'now').mockReturnValue(20_000)
  })
  afterEach(() => {
    clock.mockRestore()
  })

  test('reporting a match creates its rows and a correction flips the result', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    const kv = createTestKv()
    try {
      await seedPlayers(db, 2)
      await insertRunningRpSeason(db)
      await db.insert(matches).values({
        id: 'm1',
        gameMode: '1v1',
        status: 'active',
        createdAt: 1,
        seasonId: 's9',
        draftData: JSON.stringify({
          completedAt: 1,
          state: {
            seats: [
              { playerId: 'p1', team: 0 },
              { playerId: 'p2', team: 1 },
            ],
          },
        }),
      })
      await db.insert(matchParticipants).values([
        { matchId: 'm1', playerId: 'p1', team: 0, civId: 'rome-trajan' },
        { matchId: 'm1', playerId: 'p2', team: 1, civId: 'egypt-cleopatra' },
      ])
      // Live drafts do not queue work.
      expect(await db.select().from(playerSummaryDirty)).toEqual([])

      const reported = await reportMatch(
        db,
        kv,
        { matchId: 'm1', reporterId: 'p1', placements: '<@p1>' },
        directTerminalOptions,
      )
      expect(reported).not.toHaveProperty('error')
      expect(await db.select({ matchId: playerSummaryDirty.matchId }).from(playerSummaryDirty)).toEqual([
        { matchId: 'm1' },
      ])
      await drainPlayerSummaryQueue(db)
      expect(await db.select().from(playerSummaryDirty)).toEqual([])
      const rows = await db.select().from(playerMatchResults).orderBy(playerMatchResults.playerId)
      expect(rows.map(row => [row.playerId, row.won, row.mode, row.ratingMode, row.rated, row.leaderId])).toEqual([
        ['p1', true, 'duel', 'duel', true, 'rome-trajan'],
        ['p2', false, 'duel', 'duel', true, 'egypt-cleopatra'],
      ])
      expect(rows[0]).toMatchObject({
        seasonId: 's9',
        gameMode: '1v1',
        variant: 'standard',
        playType: '',
        ordinaryLeader: true,
      })

      const corrected = await resolveMatchByModerator(
        db,
        kv,
        { matchId: 'm1', placements: '<@p2>', resolvedAt: 30_000 },
        directTerminalOptions,
      )
      expect(corrected).not.toHaveProperty('error')
      await drainPlayerSummaryQueue(db)
      const after = await db.select().from(playerMatchResults).orderBy(playerMatchResults.playerId)
      expect(after.map(row => [row.playerId, row.won, row.placement])).toEqual([
        ['p1', false, 2],
        ['p2', true, 1],
      ])
    } finally {
      sqlite.close()
    }
  })

  test('a ranked match with the default settings of a new lobby counts as rated', async () => {
    const { db, sqlite } = await createTestDatabaseWithAtomicBatch()
    try {
      await seedPlayers(db, 2)
      await seedRatedMatch(db, 'm1', '1v1', [1000, 900], [0, 1])
      const gameSettings = createDefaultGameSettingsAgreement({ playType: 'ranked' })
      await db
        .update(matches)
        .set({ draftData: JSON.stringify({ gameSettings }) })
        .where(eq(matches.id, 'm1'))
      await drainPlayerSummaryQueue(db)
      const rows = await db.select().from(playerMatchResults).orderBy(playerMatchResults.playerId)
      expect(rows.map(row => [row.playType, row.ratingMode, row.rated, row.ratingAfter])).toEqual([
        ['ranked', 'duel', true, 1010],
        ['ranked', 'duel', true, 890],
      ])
    } finally {
      sqlite.close()
    }
  })

  test("a replay that changes an opponent's RP updates the enemy rating of that match", async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await seedPlayers(db, 2)
      await seedRatedMatch(db, 'duel', '1v1', [1000, 1100], [0, 1])
      await drainPlayerSummaryQueue(db)
      expect(await enemyRatings(db, 'duel')).toEqual({ p1: 1100, p2: 1000 })

      await db
        .update(playerRatingEvents)
        .set({ publicRatingBefore: 1150 })
        .where(and(eq(playerRatingEvents.matchId, 'duel'), eq(playerRatingEvents.playerId, 'p2')))
      await drainPlayerSummaryQueue(db)
      expect(await enemyRatings(db, 'duel')).toEqual({ p1: 1150, p2: 1000 })
    } finally {
      sqlite.close()
    }
  })

  test('opponents are the other team, or every other player in FFA, and one missing rating leaves no average', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await seedPlayers(db, 4)
      await seedRatedMatch(db, 'ffa', 'ffa', [1000, 1100, 1200, 1300], [null, null, null, null])
      await seedRatedMatch(db, 'duo', '2v2', [1000, 1100, 1200, 1300], [0, 1, 0, 1])
      await drainPlayerSummaryQueue(db)
      expect(await enemyRatings(db, 'ffa')).toEqual({
        p1: 1200,
        p2: (1000 + 1200 + 1300) / 3,
        p3: (1000 + 1100 + 1300) / 3,
        p4: 1100,
      })
      expect(await enemyRatings(db, 'duo')).toEqual({ p1: 1200, p2: 1100, p3: 1200, p4: 1100 })

      await db
        .delete(playerRatingEvents)
        .where(and(eq(playerRatingEvents.matchId, 'duo'), eq(playerRatingEvents.playerId, 'p4')))
      await drainPlayerSummaryQueue(db)
      expect(await enemyRatings(db, 'duo')).toEqual({ p1: null, p2: 1100, p3: null, p4: 1100 })
    } finally {
      sqlite.close()
    }
  })

  test('merged summaries match a direct query over the same matches, for one season and for all seasons', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await seedPlayers(db, 2)
      await db.insert(seasons).values([
        { id: 'old', seasonNumber: 1, name: 'Season 1', startsAt: 0, active: false },
        { id: 'new', seasonNumber: 2, name: 'Season 2', startsAt: 1000, active: true },
      ])
      const settings = (playType: 'ranked' | 'normal') =>
        JSON.stringify({
          gameSettings: { schemaVersion: 1, policyVersion: 1, revision: 1, playType, ruleset: 'standard', values: {} },
        })
      const draftData = [null, settings('ranked'), settings('normal'), JSON.stringify({ redDeath: true }), '{bad']
      const gameModes = ['1v1', '2v2', 'ffa'] as const
      const leaders = ['rome-trajan', 'egypt-cleopatra', 'china-qin-shi-huang']
      for (let index = 0; index < 45; index++) {
        const id = `m${String(index).padStart(2, '0')}`
        await db.insert(matches).values({
          id,
          gameMode: gameModes[index % 3]!,
          status: 'completed',
          seasonId: index % 7 === 0 ? null : index % 2 ? 'old' : 'new',
          draftData: draftData[index % 5]!,
          // Several matches share a finish time so ties fall back to the match id.
          createdAt: 100 + Math.floor(index / 2),
        })
        await db.insert(matchParticipants).values([
          { matchId: id, playerId: 'p1', team: 0, civId: leaders[index % 3]!, placement: index % 4 ? 2 : 1 },
          { matchId: id, playerId: 'p2', team: 1, civId: 'rome-trajan', placement: index % 4 ? 1 : 2 },
        ])
      }
      while ((await drainPlayerSummaryQueue(db)).more);

      const direct = await db
        .select({
          matchId: matchParticipants.matchId,
          placement: matchParticipants.placement,
          at: matches.createdAt,
          seasonId: matches.seasonId,
        })
        .from(matchParticipants)
        .innerJoin(matches, eq(matches.id, matchParticipants.matchId))
        .where(eq(matchParticipants.playerId, 'p1'))
        .orderBy(desc(matches.createdAt), desc(matches.id))
      const summaries = await db.select().from(playerSummaries).where(eq(playerSummaries.playerId, 'p1'))
      for (const season of [ALL_SEASONS, 'old']) {
        const expected = direct.filter(row => season === ALL_SEASONS || row.seasonId === season)
        const merged = mergeSummaries(summaries.filter(row => row.seasonId === season))
        expect(merged.games).toBe(expected.length)
        expect(merged.wins).toBe(expected.filter(row => row.placement === 1).length)
        expect(merged.recentJson.map(row => row.matchId)).toEqual(expected.slice(0, 20).map(row => row.matchId))
      }
      // The all-seasons rows are the merge of the season rows.
      const seasonRows = summaries.filter(row => row.seasonId !== ALL_SEASONS)
      const allRows = summaries.filter(row => row.seasonId === ALL_SEASONS)
      expect(mergeSummaries(allRows)).toEqual(mergeSummaries(seasonRows))
    } finally {
      sqlite.close()
    }
  })

  test('a match marked again while it is processed stays queued', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await seedPlayers(db, 2)
      await seedRatedMatch(db, 'raced', '1v1', [1000, 1100], [0, 1])
      // A correction lands between reading the match and clearing its queue entry.
      let raced = false
      const racing = new Proxy(db, {
        get(target, property, receiver) {
          if (property !== 'delete') return Reflect.get(target, property, receiver)
          return (table: unknown) => {
            if (table === playerSummaryDirty && !raced) {
              raced = true
              sqlite.run("UPDATE match_participants SET placement = 3 - placement WHERE match_id = 'raced'")
            }
            return target.delete(table as typeof playerSummaryDirty)
          }
        },
      })
      await drainPlayerSummaryQueue(racing)
      expect(raced).toBe(true)
      expect(await db.select({ matchId: playerSummaryDirty.matchId }).from(playerSummaryDirty)).toEqual([
        { matchId: 'raced' },
      ])
      await drainPlayerSummaryQueue(db)
      const rows = await db.select().from(playerMatchResults).orderBy(playerMatchResults.playerId)
      expect(rows.map(row => [row.playerId, row.won])).toEqual([
        ['p1', false],
        ['p2', true],
      ])
      expect(await db.select().from(playerSummaryDirty)).toEqual([])
    } finally {
      sqlite.close()
    }
  })

  test('a report-time refresh updates the summaries and leaves the match for the maintenance drain', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await seedPlayers(db, 2)
      await seedRatedMatch(db, 'fresh', '1v1', [1000, 1100], [0, 1])
      await refreshPlayerSummariesForMatch(db, 'fresh')
      const [summary] = await db
        .select()
        .from(playerSummaries)
        .where(and(eq(playerSummaries.playerId, 'p1'), eq(playerSummaries.seasonId, ALL_SEASONS)))
      expect(summary).toMatchObject({ games: 1, wins: 1 })
      expect(await db.select({ matchId: playerSummaryDirty.matchId }).from(playerSummaryDirty)).toEqual([
        { matchId: 'fresh' },
      ])

      await drainPlayerSummaryQueue(db)
      expect(await db.select().from(playerSummaryDirty)).toEqual([])
    } finally {
      sqlite.close()
    }
  })

  test('a drain request counts D1 calls exactly and never goes past its query budget', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await seedPlayers(db, 12)
      for (let index = 0; index < 30; index++) {
        await seedRatedMatch(
          db,
          `ffa-${index}`,
          'ffa',
          Array.from({ length: 12 }, (_, player) => 1000 + player * 10),
          Array.from({ length: 12 }, () => null),
        )
      }
      // D1 counts a batch as one query against its per-invocation limit.
      let calls = 0
      let batching = false
      const d1 = createSqliteD1Database(sqlite)
      const counted = createDb({
        prepare(query: string) {
          const statement = d1.prepare(query)
          return {
            bind(...values: unknown[]) {
              const bound = statement.bind(...values)
              const count =
                <T>(run: () => T) =>
                () => {
                  if (!batching) calls++
                  return run()
                }
              return Object.assign(Object.create(bound), {
                all: count(() => bound.all()),
                raw: count(() => bound.raw()),
                run: count(() => bound.run()),
                first: count(() => bound.first()),
              })
            },
          }
        },
        async batch(statements: D1PreparedStatement[]) {
          calls++
          batching = true
          try {
            return await d1.batch(statements)
          } finally {
            batching = false
          }
        },
        exec: d1.exec.bind(d1),
      } as unknown as D1Database)

      const small = await drainPlayerSummaryQueueWithin(counted, { queries: 100, milliseconds: 60_000, batches: 8 })
      expect(small.queries).toBe(calls)
      expect(calls).toBeLessThanOrEqual(100)
      expect(small).toMatchObject({ more: true })
      expect(small.processed).toBeGreaterThan(0)

      calls = 0
      const rest = await drainPlayerSummaryQueueWithin(counted, { queries: 800, milliseconds: 60_000, batches: 8 })
      expect(rest.queries).toBe(calls)
      expect(calls).toBeLessThanOrEqual(800)
      expect(small.processed + rest.processed).toBe(30)
      expect(rest.more).toBe(false)
      expect(await db.select().from(playerMatchResults)).toHaveLength(360)
      const [summary] = await db
        .select()
        .from(playerSummaries)
        .where(and(eq(playerSummaries.playerId, 'p1'), eq(playerSummaries.seasonId, ALL_SEASONS)))
      expect(summary).toMatchObject({ games: 30, wins: 30 })
    } finally {
      sqlite.close()
    }
  })

  test('cancelling a completed match removes its rows', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await seedPlayers(db, 2)
      await seedRatedMatch(db, 'gone', '1v1', [1000, 1100], [0, 1])
      await drainPlayerSummaryQueue(db)
      expect(await db.select().from(playerMatchResults)).toHaveLength(2)
      await db.update(matches).set({ status: 'cancelled' }).where(eq(matches.id, 'gone'))
      await drainPlayerSummaryQueue(db)
      expect(await db.select().from(playerMatchResults)).toEqual([])
    } finally {
      sqlite.close()
    }
  })
})
