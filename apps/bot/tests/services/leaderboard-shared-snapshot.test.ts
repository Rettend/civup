import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import {
  clearLeaderboardModeSnapshot,
  getSharedLeaderboardModeSnapshot,
  getStoredLeaderboardModeSnapshot,
  leaderboardModeSnapshotKey,
  rebuildLeaderboardModeSnapshot,
} from '../../src/services/leaderboard/snapshot.ts'
import { buildLobbyLiveSnapshot } from '../../src/services/lobby/live-snapshot.ts'
import { createLobby } from '../helpers/lobby-runtime.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const key = leaderboardModeSnapshotKey('duo')

function buildBoard(updatedAt: number) {
  const state = { m: 25, v: 30, k: 0, e: 12, last: 1 }
  return {
    version: 8,
    updatedAt,
    ratingSystem: 'rp',
    publicReadsEnabled: true,
    seasonNumber: 3,
    placement: { policy: 'placement-v1', startsAt: 1, statesByPlayerId: { 'host-1': state, 'stranger': state } },
    rows: ['stranger', 'host-1'].map((playerId, index) => ({
      playerId,
      mu: 30 - index,
      sigma: 3,
      gamesPlayed: 12,
      wins: 7,
      lastPlayedAt: 1,
      publicRating: 1200 - index * 100,
      seasonGames: 12,
      seasonEffectiveGames: 12,
      seasonWins: 7,
      rankMinimum: null,
    })),
  }
}

async function setup() {
  const kv = createTestKv()
  await kv.put(key, JSON.stringify(buildBoard(1)))
  const reads = spyOn(kv, 'get')
  return { kv, boardReads: () => reads.mock.calls.filter(call => call[0] === key).length }
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  return value
}

describe('shared leaderboard snapshot', () => {
  afterEach(() => {
    setSystemTime()
  })

  test('lobby views share one parsed board without changing it', async () => {
    const { kv, boardReads } = await setup()
    const lobby = await createLobby(kv, { mode: '2v2', hostId: 'host-1', channelId: 'channel-1', messageId: 'm1' })
    const entries = [{ playerId: 'host-1', displayName: 'Host', avatarUrl: null, joinedAt: 1 }]
    const board = freeze((await getSharedLeaderboardModeSnapshot(kv, 'duo'))!)
    const copy = structuredClone(board)

    const first = await buildLobbyLiveSnapshot(null, kv, '2v2', lobby, entries)
    const second = await buildLobbyLiveSnapshot(null, kv, '2v2', lobby, entries)

    expect(boardReads()).toBe(1)
    expect(second).toEqual(first)
    expect(first.entries[0]?.balanceRating).toMatchObject({ mu: 29, publicRating: 1100 })
    expect(Object.keys(first.placement!.statesByPlayerId)).toEqual(['host-1'])
    expect(board).toEqual(copy)
  })

  test('loads again after ten seconds, and the stored read never waits for that', async () => {
    const { kv, boardReads } = await setup()
    setSystemTime(1_000_000)
    await getSharedLeaderboardModeSnapshot(kv, 'duo')
    await kv.put(key, JSON.stringify(buildBoard(2)))

    setSystemTime(1_009_999)
    expect((await getSharedLeaderboardModeSnapshot(kv, 'duo'))?.updatedAt).toBe(1)
    expect((await getStoredLeaderboardModeSnapshot(kv, 'duo'))?.updatedAt).toBe(2)
    setSystemTime(1_010_000)
    expect((await getSharedLeaderboardModeSnapshot(kv, 'duo'))?.updatedAt).toBe(2)
    expect(boardReads()).toBe(3)
  })

  test('keeps neither a failed nor an empty load', async () => {
    const { kv } = await setup()
    await kv.delete(key)
    expect(await getSharedLeaderboardModeSnapshot(kv, 'duo')).toBeNull()

    await kv.put(key, JSON.stringify(buildBoard(2)))
    const failure = spyOn(kv, 'get').mockImplementationOnce(() => Promise.reject(new Error('KV is down')))
    await expect(getSharedLeaderboardModeSnapshot(kv, 'duo')).rejects.toThrow('KV is down')
    failure.mockRestore()

    expect((await getSharedLeaderboardModeSnapshot(kv, 'duo'))?.updatedAt).toBe(2)
  })

  test('a rebuild replaces the shared board and a clear drops it', async () => {
    const { kv, boardReads } = await setup()
    const { sqlite, db } = await createTestDatabase()
    try {
      await getSharedLeaderboardModeSnapshot(kv, 'duo')
      await rebuildLeaderboardModeSnapshot(db, kv, 'duo', 5)
      const reads = boardReads()
      expect((await getSharedLeaderboardModeSnapshot(kv, 'duo'))?.updatedAt).toBe(5)
      expect(boardReads()).toBe(reads)

      await clearLeaderboardModeSnapshot(kv, 'duo')
      expect(await getSharedLeaderboardModeSnapshot(kv, 'duo')).toBeNull()
    } finally {
      sqlite.close()
    }
  })

  test('a load that finishes after a rebuild does not put the older board back', async () => {
    const { kv } = await setup()
    const { sqlite, db } = await createTestDatabase()
    const get = kv.get.bind(kv)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const slow = spyOn(kv, 'get').mockImplementationOnce((async (name: string, type: 'json') => {
      const value = await get(name, type)
      started.resolve()
      await release.promise
      return value
    }) as typeof kv.get)
    try {
      const loading = getSharedLeaderboardModeSnapshot(kv, 'duo')
      await started.promise
      await rebuildLeaderboardModeSnapshot(db, kv, 'duo', 5)
      release.resolve()
      await loading

      expect((await getSharedLeaderboardModeSnapshot(kv, 'duo'))?.updatedAt).toBe(5)
    } finally {
      slow.mockRestore()
      sqlite.close()
    }
  })
})
