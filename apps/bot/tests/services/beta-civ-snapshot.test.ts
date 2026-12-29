import type { CivLeaderboardDisplayConfig } from '../../src/services/leaderboard/civ-snapshot.ts'
import type { Database } from '@civup/db'
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createDb, matches, matchParticipants, players } from '@civup/db'
import { betaLeaderDataVersionLabel } from '@civup/game'
import { advanceCivReleaseProjection } from '../../src/services/leaderboard/civ-release.ts'
import {
  backfillCivLeaderboardStatsFromHistory,
  civLeaderboardSnapshotKey,
  ensureCivLeaderboardSnapshot,
  getStoredCivLeaderboardDisplayConfig,
  getCivLeaderboardStatsStatus,
  getStoredCivLeaderboardSnapshot,
  getStoredCivLeaderboardSnapshots,
  rebuildCivLeaderboardSnapshot,
  rebuildCivLeaderboardSnapshots,
  reconcileCivLeaderboardMatchContribution,
  repairCivLeaderboardStatsFromContributions,
  setCivLeaderboardDisplayConfig,
} from '../../src/services/leaderboard/civ-snapshot.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const betaSeries = betaLeaderDataVersionLabel?.split('.').slice(0, 2).join('.')
const beta = { leaderDataVersion: 'beta', bbgBetaVersion: betaLeaderDataVersionLabel }
const pick = 'rome-trajan'
const ban = 'greece-pericles'

async function report(db: Database, id: string, gameMode: string, draft: Record<string, unknown> = beta) {
  await db.insert(players).values({ id, displayName: id, createdAt: 1 })
  await db.insert(matches).values({
    id,
    gameMode,
    status: 'completed',
    createdAt: 10,
    completedAt: 20,
    draftData: JSON.stringify({ state: { bans: [{ civId: ban }, { civId: ban }] }, ...draft }),
  })
  await db.insert(matchParticipants).values({ matchId: id, playerId: id, civId: pick, placement: 1 })
  await reconcileCivLeaderboardMatchContribution(db, id)
}

test.skipIf(!betaLeaderDataVersionLabel)(
  'beta snapshots require the current draft marker and isolate pools, modes and cached results',
  async () => {
    const { sqlite } = await createTestDatabase()
    const db = createDb(createSqliteD1Database(sqlite))
    const kv = createTestKv()
    try {
      await report(db, 'live', '1v1', { ...beta, leaderDataVersion: 'live' })
      await report(db, 'legacy', '1v1', { leaderDataVersion: 'beta' })
      await report(db, 'old', '2v2', { ...beta, bbgBetaVersion: 'old' })
      await report(db, 'blitz', '2v2', { ...beta, civBlitz: true })
      await report(db, 'red', '4v4', { ...beta, redDeath: true })
      const live = await rebuildCivLeaderboardSnapshot(db, kv, 30)
      expect(live.completedMatchCount).toBe(1)
      expect(civLeaderboardSnapshotKey()).toBe('leaderboard:civ:snapshot:distinct-bans-v1')
      expect((await ensureCivLeaderboardSnapshot(db, kv, 'all', 'beta')).completedMatchCount).toBe(0)
      await report(db, 'one', '1v1')
      await report(db, 'two', '2v2', { ...beta, bbgBetaVersion: `${betaSeries}.0` })
      await report(db, 'four', '4v4')
      await report(db, 'ffa', 'ffa', { ...beta, state: { availableCivIds: ['russia-peter'] } })
      await reconcileCivLeaderboardMatchContribution(db, 'one')
      const snapshots = await rebuildCivLeaderboardSnapshots(db, kv, undefined, 40, 'beta')
      expect(await getStoredCivLeaderboardSnapshots(kv, undefined, 'beta')).toEqual(snapshots)
      expect(await getStoredCivLeaderboardSnapshot(kv)).toEqual(live)
      expect(await getCivLeaderboardStatsStatus(db)).toMatchObject({ completedMatchCount: 1, civRowCount: 2 })
      expect(snapshots.size).toBe(4)
      for (const [mode, snapshot] of snapshots) {
        const count = mode === 'all' ? 4 : 1
        expect(snapshot.label).toBe(`BBG ${betaLeaderDataVersionLabel} Beta`)
        expect(snapshot.periodId).toBe(`beta:${betaSeries}.0`)
        expect(snapshot.completedMatchCount).toBe(count)
        expect(snapshot.rows.find(row => row.civId === pick)).toMatchObject({
          picks: count,
          wins: count,
          poolGames: count,
        })
        const bans = mode === 'all' ? 3 : 1
        expect(snapshot.rows.find(row => row.civId === ban)).toMatchObject({ bans, poolGames: bans, banRatePct: 100 })
      }
      for (const rebuild of [repairCivLeaderboardStatsFromContributions, backfillCivLeaderboardStatsFromHistory]) {
        expect((await rebuild(db)).snapshot.completedMatchCount).toBe(1)
        const repaired = await rebuildCivLeaderboardSnapshots(db, kv, undefined, 40, 'beta')
        for (const [mode, snapshot] of snapshots)
          expect(repaired.get(mode)).toEqual({ ...snapshot, historyInitialized: true })
      }
    } finally {
      sqlite.close()
    }
  },
)

test.skipIf(!betaLeaderDataVersionLabel)(
  'beta corrections, marker changes and cancellations reverse the original contribution once',
  async () => {
    const { sqlite } = await createTestDatabase()
    const db = createDb(createSqliteD1Database(sqlite))
    const kv = createTestKv()
    const refresh = () => rebuildCivLeaderboardSnapshot(db, kv, 40, 'all', 'beta')
    try {
      await report(db, 'a', '1v1')
      await report(db, 'b', '1v1')
      await db.update(matchParticipants).set({ placement: 2 }).where(eq(matchParticipants.matchId, 'a'))
      await reconcileCivLeaderboardMatchContribution(db, 'a')
      expect((await refresh()).rows[0]).toMatchObject({ picks: 2, wins: 1, poolGames: 2 })
      await db
        .update(matches)
        .set({ draftData: JSON.stringify({ ...beta, bbgBetaVersion: 'other' }) })
        .where(eq(matches.id, 'a'))
      await reconcileCivLeaderboardMatchContribution(db, 'a')
      expect((await refresh()).rows[0]).toMatchObject({ picks: 1, wins: 1, poolGames: 1 })
      await db
        .update(matches)
        .set({ draftData: JSON.stringify({ ...beta, state: { availableCivIds: [pick] } }) })
        .where(eq(matches.id, 'a'))
      await reconcileCivLeaderboardMatchContribution(db, 'a')
      expect((await refresh()).completedMatchCount).toBe(2)
      await db.update(matches).set({ status: 'cancelled' }).where(eq(matches.id, 'a'))
      await repairCivLeaderboardStatsFromContributions(db)
      await reconcileCivLeaderboardMatchContribution(db, 'a')
      expect((await refresh()).rows[0]).toMatchObject({ picks: 1, wins: 1, poolGames: 1 })
      await db.update(matches).set({ status: 'cancelled' }).where(eq(matches.id, 'b'))
      await reconcileCivLeaderboardMatchContribution(db, 'b')
      expect(await refresh()).toMatchObject({ completedMatchCount: 0, rows: [] })
    } finally {
      sqlite.close()
    }
  },
)

test.skipIf(!betaLeaderDataVersionLabel)(
  'a frozen live sample can carry beta games forward independently of the beta board',
  async () => {
    const { sqlite } = await createTestDatabase()
    const db = createDb(createSqliteD1Database(sqlite))
    const kv = createTestKv()
    try {
      await report(db, 'seed', '1v1')
      await report(db, 'other', '2v2')
      const release: CivLeaderboardDisplayConfig = {
        version: 1,
        label: 'BBG release',
        liveFrom: 100,
        betaFrom: 0,
        betaUntil: 100,
        pendingBetaFrom: 100,
        betaReplacement: 'one-for-one',
        betaSeedMatchIds: ['seed'],
      }
      await setCivLeaderboardDisplayConfig(kv, release)
      expect((await repairCivLeaderboardStatsFromContributions(db, 150, release)).snapshot.completedMatchCount).toBe(1)
      expect((await rebuildCivLeaderboardSnapshot(db, kv, 160, 'all', 'beta')).completedMatchCount).toBe(2)
      while (!(await advanceCivReleaseProjection(db, await getStoredCivLeaderboardDisplayConfig(kv)))) {}
      expect(await rebuildCivLeaderboardSnapshot(db, kv, 170)).toMatchObject({
        completedMatchCount: 1,
        periodId: 'BBG release:100',
      })
      expect((await getStoredCivLeaderboardSnapshot(kv, 'all', 'beta'))?.completedMatchCount).toBe(2)
    } finally {
      sqlite.close()
    }
  },
)
