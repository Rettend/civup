import type { LobbySnapshot } from '../../src/services/activity/session-state.ts'
import { describe, expect, spyOn, test } from 'bun:test'
import {
  playerRatings,
  players,
  publicRatingCalibrations,
  seasonRatingConfigurations,
  seasonRatingStates,
  seasons,
} from '@civup/db'
import { sharedSkill } from '@civup/rating'
import { attachLobbyBalanceRatingsToSnapshot } from '../../src/services/activity/session-state.ts'
import { buildLeaderboardRankByPlayer } from '../../src/services/leaderboard/rank.ts'
import {
  buildLeaderboardModeSnapshotsFromD1,
  getStoredLeaderboardModeSnapshot,
  leaderboardModeSnapshotKey,
  rebuildLeaderboardModeSnapshot,
} from '../../src/services/leaderboard/snapshot.ts'
import { loadSharedSkills } from '../../src/services/season/rating-skill.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const veteran = '100000000000000001'
const newcomer = '100000000000000002'

describe('saved rating skill', () => {
  test('keeps the Placement season and only sends states for seated players, even with no history', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    try {
      await db.insert(seasons).values({
        id: 's1',
        name: 'Season 1',
        seasonNumber: 1,
        startsAt: 1000,
        active: true,
        ratingSystem: 'rp',
        publicReadsEnabled: true,
        isolatedRatingsEnabled: true,
      })
      for (const mode of ['global', 'duel']) {
        const calibration = { version: mode, scope: mode, sourceDigest: 'test', population: 0, anchors: [] }
        await db.insert(publicRatingCalibrations).values({
          version: mode,
          scope: mode,
          sourceDigest: 'test',
          calibration,
          createdAt: 0,
        })
        await db.insert(seasonRatingConfigurations).values({
          seasonId: 's1',
          mode,
          formulaVersion: 'test',
          calibrationVersion: mode,
          ratingPolicy: 'placement-v1',
        })
      }
      const global = { policy: 'placement-v1', startsAt: 1000, statesByPlayerId: {} }
      const empty = { ...global, modeStatesByPlayerId: {} }
      const snapshot = { draftConfig: {}, entries: [{ playerId: newcomer }] } as LobbySnapshot
      await rebuildLeaderboardModeSnapshot(db, kv, 'duel', 2000)
      expect((await attachLobbyBalanceRatingsToSnapshot(kv, '1v1', snapshot)).placement).toEqual(empty)
      expect((await loadSharedSkills(db, 'red-death')).placement).toBeUndefined()

      const state = { m: 1.3, v: 0.35, k: 15, e: 13.5, last: 1.25 }
      await db.insert(players).values({ id: veteran, displayName: veteran, createdAt: 0 })
      await db.insert(seasonRatingStates).values({
        seasonId: 's1',
        playerId: veteran,
        mode: 'global',
        mu: 1.3,
        sigma: 0.59,
        evidence: {},
        updatedAt: 2000,
      })
      sqlite.run('UPDATE season_rating_states SET engine_state = ?', [JSON.stringify(state)])
      expect((await loadSharedSkills(db, 'duel', [newcomer])).placement).toEqual(global)
      const loaded = await loadSharedSkills(db, 'squad', [veteran])
      expect(loaded.skillsByPlayerId.size).toBe(0)
      expect(loaded.placement).toEqual({ ...global, statesByPlayerId: { [veteran]: state } })
      // Built together, each mode keeps its own copy of the shared states and Red Death gets none.
      const boards = await buildLeaderboardModeSnapshotsFromD1(db, ['duel', 'squad', 'red-death'], 2500)
      const [duelBoard, squadBoard] = [boards.get('duel')!.placement!, boards.get('squad')!.placement!]
      expect(squadBoard).toEqual({ ...loaded.placement!, modeStatesByPlayerId: {} })
      expect(duelBoard).toEqual(squadBoard)
      expect(duelBoard).not.toBe(squadBoard)
      expect(duelBoard.statesByPlayerId).not.toBe(squadBoard.statesByPlayerId)
      expect(boards.get('red-death')!.placement).toBeUndefined()
      await db.insert(playerRatings).values({
        playerId: veteran,
        mode: 'duel',
        mu: 1.3,
        sigma: 0.59,
        publicRating: 1500,
        gamesPlayed: 60,
        effectiveGames: 60,
      })
      await db.insert(seasonRatingStates).values({
        seasonId: 's1',
        playerId: veteran,
        mode: 'duel',
        mu: 1.3,
        sigma: 0.59,
        evidence: {},
        updatedAt: 2000,
        seasonGames: 0,
      })
      const modeState = { ...state, m: -0.8 }
      sqlite.run("UPDATE season_rating_states SET engine_state = ? WHERE mode = 'duel'", [JSON.stringify(modeState)])
      await rebuildLeaderboardModeSnapshot(db, kv, 'duel', 3000)
      const board = (await getStoredLeaderboardModeSnapshot(kv, 'duel'))!
      expect(board.rows[0]?.rankMinimum).toBeNull()
      expect(board.leadingTiers).toEqual([])
      expect(buildLeaderboardRankByPlayer(board).size).toBe(0)
      expect((await attachLobbyBalanceRatingsToSnapshot(kv, '1v1', snapshot)).placement).toEqual(empty)
      const lobby = await attachLobbyBalanceRatingsToSnapshot(kv, '1v1', {
        ...snapshot,
        entries: [{ ...snapshot.entries[0]!, playerId: veteran }],
      })
      expect(lobby.placement).toEqual({ ...loaded.placement, modeStatesByPlayerId: { [veteran]: modeState } })
      expect(lobby.ratingRules).toBeUndefined()
      expect(lobby.entries[0]?.balanceRating?.skill).toBeUndefined()
      expect(lobby.entries[0]?.balanceRating?.modeRank).toBeNull()
      // A carried rating keeps its rank from the first game, but a board position needs 5 rated games this season.
      sqlite.run("UPDATE season_rating_states SET season_games = 4 WHERE mode = 'duel'")
      const short = await rebuildLeaderboardModeSnapshot(db, kv, 'duel', 4000)
      expect(short.rows[0]?.rankMinimum).not.toBeNull()
      expect(short.tierCounts).toEqual([])
      expect(buildLeaderboardRankByPlayer(short).size).toBe(0)
      const stale = (await kv.get(leaderboardModeSnapshotKey('duel'), 'json')) as Record<string, unknown>
      await kv.put(
        leaderboardModeSnapshotKey('duel'),
        JSON.stringify({ ...stale, tierCounts: [{ tier: 'tier1', players: 1 }], leadingTiers: ['tier1'] }),
      )
      const loadedStale = (await getStoredLeaderboardModeSnapshot(kv, 'duel'))!
      expect(loadedStale).toMatchObject({ tierCounts: [], leadingTiers: [] })
      expect(buildLeaderboardRankByPlayer(loadedStale).size).toBe(0)
      sqlite.run("UPDATE season_rating_states SET season_games = 5 WHERE mode = 'duel'")
      const played = await rebuildLeaderboardModeSnapshot(db, kv, 'duel', 5000)
      expect(played.rows[0]?.rankMinimum).not.toBeNull()
      expect(played.leadingTiers).toHaveLength(1)
      expect(buildLeaderboardRankByPlayer(played).get(veteran)).toBe(1)
    } finally {
      sqlite.close()
    }
  })

  test('reads the overall skill for every mode and keeps it in the leaderboard snapshot', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    try {
      const columns = sqlite.query('PRAGMA table_info(season_rating_states)').all() as { name: string }[]
      if (!columns.some(column => column.name === 'engine_state'))
        sqlite.run('ALTER TABLE season_rating_states ADD COLUMN engine_state TEXT')
      await db.insert(seasons).values({
        id: 's9',
        name: 'Season 9',
        seasonNumber: 9,
        startsAt: 1000,
        active: true,
        ratingSystem: 'rp',
        publicReadsEnabled: true,
        isolatedRatingsEnabled: true,
      })
      for (const id of [veteran, newcomer]) await db.insert(players).values({ id, displayName: id, createdAt: 0 })
      for (const mode of ['global', 'duel']) {
        await db.insert(seasonRatingStates).values({
          seasonId: 's9',
          playerId: veteran,
          mode,
          mu: 1,
          sigma: 0.5,
          evidence: {},
          updatedAt: 0,
        })
      }
      sqlite.run(
        `UPDATE season_rating_states SET engine_state = CASE mode
          WHEN 'global' THEN '{"m":1,"v":0.5,"k":8,"e":8,"last":1,"bm":0.75,"bv":0.5}'
          ELSE '{"d":0.25,"w":0.05,"e":3}' END`,
      )

      // The overall m and v, unrounded; the hybrid base and the mode's own state play no part.
      const duel = { mean: 1, variance: 0.5 }
      expect(sharedSkill({ m: 1, v: 0.5 })).toEqual(duel)
      expect((await loadSharedSkills(db, 'duel', [veteran, newcomer])).skillsByPlayerId).toEqual(
        new Map([[veteran, duel]]),
      )
      expect((await loadSharedSkills(db, 'squad')).skillsByPlayerId.get(veteran)).toEqual(duel)
      expect((await loadSharedSkills(db, 'red-death')).skillsByPlayerId).toEqual(new Map())
      expect((await loadSharedSkills(db, 'duel', [])).skillsByPlayerId).toEqual(new Map())

      await db.insert(playerRatings).values({ playerId: newcomer, mode: 'duel', mu: 0, sigma: 1 })
      await rebuildLeaderboardModeSnapshot(db, kv, 'duel', 2000)
      expect((await getStoredLeaderboardModeSnapshot(kv, 'duel'))?.skillsByPlayerId).toEqual({ [veteran]: duel })

      const lobby = await attachLobbyBalanceRatingsToSnapshot(kv, '1v1', {
        draftConfig: { redDeath: false, civBlitz: false },
        entries: [veteran, newcomer].map(playerId => ({ playerId, displayName: playerId })),
      } as LobbySnapshot)
      expect(lobby.entries.map(entry => entry?.balanceRating?.skill)).toEqual([duel, undefined])
    } finally {
      sqlite.close()
    }
  })

  test('shows a player new to a mode at the newcomer RP, and logs malformed saved states', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const columns = sqlite.query('PRAGMA table_info(season_rating_states)').all() as { name: string }[]
      if (!columns.some(column => column.name === 'engine_state'))
        sqlite.run('ALTER TABLE season_rating_states ADD COLUMN engine_state TEXT')
      await db.insert(seasons).values({
        id: 's9',
        name: 'Season 9',
        seasonNumber: 9,
        startsAt: 1000,
        active: true,
        ratingSystem: 'rp',
        publicReadsEnabled: true,
        isolatedRatingsEnabled: true,
      })
      const broken = '100000000000000003'
      for (const id of [veteran, newcomer, broken])
        await db.insert(players).values({ id, displayName: id, createdAt: 0 })
      for (const playerId of [veteran, broken])
        await db.insert(seasonRatingStates).values({
          seasonId: 's9',
          playerId,
          mode: 'global',
          mu: 1,
          sigma: 0.5,
          evidence: {},
          updatedAt: 0,
        })
      sqlite.run(
        `UPDATE season_rating_states SET engine_state = CASE player_id
          WHEN '${veteran}' THEN '{"m":1,"v":0.5,"k":40,"e":40,"last":1,"bm":1.5,"bv":0.5}'
          ELSE '{"m":1}' END`,
      )
      await db.insert(playerRatings).values({ playerId: newcomer, mode: 'duel', mu: 0, sigma: 1, publicRating: 760 })
      await rebuildLeaderboardModeSnapshot(db, kv, 'duel', 2000)
      expect(logged).toHaveBeenCalledWith(
        '[rating-skill] Ignoring a malformed saved rating state',
        expect.objectContaining({ playerId: broken }),
      )

      const lobby = await attachLobbyBalanceRatingsToSnapshot(kv, '1v1', {
        draftConfig: { redDeath: false, civBlitz: false },
        entries: [veteran, broken].map(playerId => ({ playerId, displayName: playerId })),
      } as LobbySnapshot)
      // No duel games yet: each mode has its own RP, so the duel RP starts at the newcomer RP.
      expect(lobby.entries.map(entry => entry?.balanceRating?.publicRating)).toEqual([750, 750])
      expect(lobby.entries.map(entry => entry?.balanceRating?.skill)).toEqual([{ mean: 1, variance: 0.5 }, undefined])
    } finally {
      logged.mockRestore()
      sqlite.close()
    }
  })
})
