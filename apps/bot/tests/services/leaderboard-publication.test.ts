import type { CivLeaderboardSnapshot } from '../../src/services/leaderboard/civ-snapshot.ts'
import type { Database } from '@civup/db'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { leaderboardDirtyStates, leaderboardMessageStates, playerRatings, players, seasons } from '@civup/db'
import { civLeaderboardSnapshotKey } from '../../src/services/leaderboard/civ-snapshot.ts'
import * as image from '../../src/services/leaderboard/image.ts'
import {
  markLeaderboardsDirty,
  refreshConfiguredCivLeaderboards,
  refreshConfiguredLeaderboards,
  refreshDirtyLeaderboards,
  upsertCivLeaderboardMessageForChannel,
  upsertLeaderboardMessagesForChannel,
} from '../../src/services/leaderboard/message.ts'
import { leaderboardModeSnapshotKey, rebuildLeaderboardModeSnapshot } from '../../src/services/leaderboard/snapshot.ts'
import { getDisplaySeason } from '../../src/services/season/index.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const originalFetch = globalThis.fetch
const HOUR = 60 * 60 * 1000
const PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/9X8AAAAASUVORK5CYII='),
  char => char.charCodeAt(0),
)

afterEach(() => {
  globalThis.fetch = originalFetch
})

function captureDelivery() {
  const requests: Array<{ method: string; url: string }> = []
  let failure = false
  let missing = false
  let avatarFailure = false
  globalThis.fetch = (async (input, init) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    requests.push({ method, url })
    if (method === 'GET') {
      return avatarFailure
        ? new Response('', { status: 404 })
        : new Response(PNG, { headers: { 'content-type': 'image/png' } })
    }
    if (failure) return new Response('delivery failed', { status: 403 })
    if (missing && method === 'PATCH') return new Response('missing', { status: 404 })
    return Response.json({ id: `message-${requests.length}` })
  }) as typeof fetch
  return {
    requests,
    fail(value: boolean) {
      failure = value
    },
    missing(value: boolean) {
      missing = value
    },
    avatarFailure(value: boolean) {
      avatarFailure = value
    },
  }
}

async function seedPlayer(db: Database, kv: KVNamespace) {
  await db
    .insert(players)
    .values({ id: 'player', displayName: 'Player', avatarUrl: 'https://cdn.example.test/avatar.png', createdAt: 1 })
  await db.insert(playerRatings).values({
    playerId: 'player',
    mode: 'duel',
    mu: 30,
    sigma: 3,
    gamesPlayed: 20,
    effectiveGames: 20,
    wins: 6,
    publicRating: 1100,
  })
  await rebuildLeaderboardModeSnapshot(db, kv, 'duel')
}

async function seedCivSnapshot(kv: KVNamespace, overrides: Partial<CivLeaderboardSnapshot> = {}) {
  const snapshot: CivLeaderboardSnapshot = {
    updatedAt: 1,
    historyInitialized: true,
    modeScope: 'all',
    label: 'Release 1',
    completedMatchCount: 1,
    rows: [],
    ...overrides,
  }
  await kv.put(civLeaderboardSnapshotKey(snapshot.modeScope), JSON.stringify(snapshot))
}

describe('leaderboard publication fingerprints', () => {
  test('unchanged images skip avatars, rendering and Discord without renewing reconciliation time', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    const delivery = captureDelivery()
    const render = spyOn(image, 'renderPlayerLeaderboardPng')
    try {
      await seedPlayer(db, kv)
      const publish = () =>
        upsertLeaderboardMessagesForChannel(db, kv, 'token', 'channel', { modes: ['duel'], useCachedSnapshots: true })
      const first = await publish()
      expect(first[0]?.contentHash).toMatch(/^[a-f0-9]{64}$/)
      expect(delivery.requests.map(request => request.method)).toEqual(['GET', 'POST'])
      expect(await publish()).toEqual(first)
      expect(await publish()).toEqual(first)
      expect(render).toHaveBeenCalledTimes(1)
      expect(delivery.requests).toHaveLength(2)
    } finally {
      render.mockRestore()
      sqlite.close()
    }
  })

  test('names, avatar URLs, ratings, wins and games invalidate image fingerprints', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    const delivery = captureDelivery()
    try {
      await seedPlayer(db, kv)
      const publish = async () => {
        await rebuildLeaderboardModeSnapshot(db, kv, 'duel')
        return upsertLeaderboardMessagesForChannel(db, kv, 'token', 'channel', {
          modes: ['duel'],
          useCachedSnapshots: true,
        })
      }
      let [previous] = await publish()
      const changes = [
        () => db.update(players).set({ displayName: 'Renamed Player' }),
        () => db.update(players).set({ avatarUrl: 'https://cdn.example.test/avatar-new.png' }),
        () => db.update(playerRatings).set({ publicRating: 1150 }),
        () => db.update(playerRatings).set({ wins: 7 }),
        () => db.update(playerRatings).set({ gamesPlayed: 21 }),
      ]
      for (const change of changes) {
        await change()
        const [next] = await publish()
        expect(next?.contentHash).not.toBe(previous?.contentHash)
        previous = next
      }
      expect(delivery.requests.filter(request => request.method === 'PATCH')).toHaveLength(changes.length)
      await publish()
      expect(delivery.requests.filter(request => request.method === 'PATCH')).toHaveLength(changes.length)
    } finally {
      sqlite.close()
    }
  })

  test('channel and message identity changes, forced creation and manual refresh bypass the skip', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    const delivery = captureDelivery()
    try {
      await seedPlayer(db, kv)
      const options = { modes: ['duel'] as const, useCachedSnapshots: true }
      await upsertLeaderboardMessagesForChannel(db, kv, 'token', 'channel', options)
      await upsertLeaderboardMessagesForChannel(db, kv, 'token', 'new-channel', options)
      await db.update(leaderboardMessageStates).set({ messageId: 'replacement' })
      await upsertLeaderboardMessagesForChannel(db, kv, 'token', 'new-channel', options)
      await upsertLeaderboardMessagesForChannel(db, kv, 'token', 'new-channel', { ...options, forceCreate: true })
      await kv.put('system:channel:leaderboard', 'new-channel')
      await refreshConfiguredLeaderboards(db, kv, 'token', { modes: ['duel'] })
      const sends = delivery.requests.filter(request => request.method !== 'GET')
      expect(sends.map(request => request.method)).toEqual(['POST', 'POST', 'PATCH', 'POST', 'PATCH'])
      expect(sends[2]?.url).toEndWith('/new-channel/messages/replacement')
    } finally {
      sqlite.close()
    }
  })

  test('season identity and title changes invalidate publication while old season messages remain', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    const delivery = captureDelivery()
    try {
      await db.insert(seasons).values({
        id: 's1',
        seasonNumber: 1,
        name: 'Season 1',
        startsAt: 1,
        active: true,
        ratingSystem: 'rp',
        publicReadsEnabled: true,
      })
      const publish = () => upsertLeaderboardMessagesForChannel(db, kv, 'token', 'channel', { modes: ['duel'] })
      await publish()
      await db.update(seasons).set({ name: 'Renamed Season' })
      await publish()
      await db.update(seasons).set({ active: false })
      await db.insert(seasons).values({
        id: 's2',
        seasonNumber: 2,
        name: 'Renamed Season',
        startsAt: 2,
        active: true,
        ratingSystem: 'rp',
        publicReadsEnabled: true,
      })
      await publish()
      await publish()
      expect(delivery.requests.map(request => request.method)).toEqual(['POST', 'PATCH', 'POST'])
      expect((await db.select().from(leaderboardMessageStates)).map(state => state.scope).sort()).toEqual([
        'player:duel:season:s1',
        'player:duel:season:s2',
      ])
    } finally {
      sqlite.close()
    }
  })

  test('expired image hashes reconcile, refetch fallback avatars and recreate a deleted message', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    const delivery = captureDelivery()
    try {
      await seedPlayer(db, kv)
      delivery.avatarFailure(true)
      const publish = () =>
        upsertLeaderboardMessagesForChannel(db, kv, 'token', 'channel', { modes: ['duel'], useCachedSnapshots: true })
      await publish()
      await publish()
      delivery.avatarFailure(false)
      delivery.missing(true)
      await db.update(leaderboardMessageStates).set({ updatedAt: Date.now() - HOUR })
      const [repaired] = await publish()
      expect(delivery.requests.map(request => request.method)).toEqual(['GET', 'POST', 'GET', 'PATCH', 'POST'])
      expect(repaired?.messageId).toBe('message-5')
      await publish()
      expect(delivery.requests).toHaveLength(5)
    } finally {
      sqlite.close()
    }
  })

  test('failed sends never save a new image hash and retries do not skip', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    const delivery = captureDelivery()
    try {
      await seedPlayer(db, kv)
      const publish = () =>
        upsertLeaderboardMessagesForChannel(db, kv, 'token', 'channel', { modes: ['duel'], useCachedSnapshots: true })
      delivery.fail(true)
      await expect(publish()).rejects.toThrow()
      expect(await db.select().from(leaderboardMessageStates)).toHaveLength(0)
      delivery.fail(false)
      await publish()
      await db.update(players).set({ displayName: 'Renamed Player' })
      delivery.fail(true)
      await expect(publish()).rejects.toThrow()
      expect((await db.select().from(leaderboardMessageStates))[0]?.contentHash).toBeNull()
      delivery.fail(false)
      await publish()
      expect((await db.select().from(leaderboardMessageStates))[0]?.contentHash).not.toBeNull()
      expect(delivery.requests.filter(request => request.method !== 'GET')).toHaveLength(4)
    } finally {
      sqlite.close()
    }
  })

  test('successful delivery followed by a failed state write cannot skip an A to B to A retry', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    const delivery = captureDelivery()
    try {
      await seedPlayer(db, kv)
      const publish = () =>
        upsertLeaderboardMessagesForChannel(db, kv, 'token', 'channel', { modes: ['duel'], useCachedSnapshots: true })
      await publish()
      const [original] = await db.select().from(leaderboardMessageStates)
      sqlite.exec(
        "CREATE TRIGGER fail_state_write BEFORE INSERT ON leaderboard_message_states BEGIN SELECT RAISE(FAIL, 'state unavailable'); END",
      )
      await db.update(players).set({ displayName: 'Changed Player' })
      await expect(publish()).rejects.toThrow('state unavailable')
      expect((await db.select().from(leaderboardMessageStates))[0]?.contentHash).toBeNull()
      sqlite.exec('DROP TRIGGER fail_state_write')
      await db.update(players).set({ displayName: 'Player' })
      await publish()
      expect((await db.select().from(leaderboardMessageStates))[0]?.contentHash).toBe(original?.contentHash)
      expect(delivery.requests.filter(request => request.method === 'PATCH')).toHaveLength(2)
    } finally {
      sqlite.close()
    }
  })

  test('unchanged partial-mode refresh clears only processed dirty scopes and keeps newer dirtiness', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    const delivery = captureDelivery()
    try {
      await kv.put('system:channel:leaderboard', 'channel')
      await upsertLeaderboardMessagesForChannel(db, kv, 'token', 'channel', { modes: ['duel'] })
      const dirtyAt = Date.now()
      await markLeaderboardsDirty(db, 'report', { modes: ['duel', 'duo'], now: dirtyAt })
      await refreshDirtyLeaderboards(db, kv, 'token', { playerModeLimit: 1, now: dirtyAt })
      expect(delivery.requests.map(request => request.method)).toEqual(['POST'])
      expect((await db.select().from(leaderboardDirtyStates)).map(state => state.scope)).toEqual(['player:duo'])
      await markLeaderboardsDirty(db, 'later-report', { modes: ['duel'], now: dirtyAt + 1 })
      let marked = false
      const concurrentKv = {
        ...kv,
        async get(key: string, type?: 'json') {
          if (!marked && key === leaderboardModeSnapshotKey('duel')) {
            marked = true
            await markLeaderboardsDirty(db, 'concurrent-report', { modes: ['duel'], now: dirtyAt + 2 })
          }
          return type === 'json' ? kv.get(key, 'json') : kv.get(key)
        },
      } as KVNamespace
      await refreshDirtyLeaderboards(db, concurrentKv, 'token', { modes: ['duel'], now: dirtyAt + 1 })
      expect(delivery.requests.map(request => request.method)).toEqual(['POST'])
      expect((await db.select().from(leaderboardDirtyStates)).filter(state => state.scope === 'player:duel')).toEqual([
        { scope: 'player:duel', dirtyAt: dirtyAt + 2, reason: 'concurrent-report' },
      ])
    } finally {
      sqlite.close()
    }
  })

  test('civ hashes include full embed footers, preserve release scopes and clean up unused groups on skips', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    const delivery = captureDelivery()
    try {
      await seedCivSnapshot(kv, { periodId: 'release-1' })
      const publish = () => upsertCivLeaderboardMessageForChannel(db, kv, 'token', 'channel')
      const first = await publish()
      await db
        .insert(leaderboardMessageStates)
        .values({ scope: 'civ:2:release:release-1', channelId: 'channel', messageId: 'unused', updatedAt: 1 })
      expect(await publish()).toEqual(first)
      expect(delivery.requests.map(request => request.method)).toEqual(['POST', 'DELETE'])
      await seedCivSnapshot(kv, { periodId: 'release-1', completedMatchCount: 2 })
      const changed = await publish()
      expect(changed?.contentHash).not.toBe(first?.contentHash)
      await seedCivSnapshot(kv, { periodId: 'release-2', completedMatchCount: 2 })
      await publish()
      expect(delivery.requests.map(request => request.method)).toEqual(['POST', 'DELETE', 'PATCH', 'POST'])
      expect((await db.select().from(leaderboardMessageStates)).map(state => state.scope).sort()).toEqual([
        'civ:release:release-1',
        'civ:release:release-2',
      ])
    } finally {
      sqlite.close()
    }
  })

  test('partially failed publication keeps dirty scopes and retries only undelivered modes', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    try {
      await kv.put('system:channel:leaderboard', 'channel')
      await markLeaderboardsDirty(db, 'report', { modes: ['duel', 'duo'], now: 1 })
      const attempts: string[] = []
      let failDuo = true
      globalThis.fetch = (async (_input, init) => {
        const body = init?.body as FormData
        const filename = JSON.parse(String(body.get('payload_json'))).attachments[0].filename as string
        attempts.push(filename)
        if (failDuo && filename === 'leaderboard-duo.png') return new Response('delivery failed', { status: 403 })
        return Response.json({ id: filename })
      }) as typeof fetch
      const refresh = () => refreshDirtyLeaderboards(db, kv, 'token', { modes: ['duel', 'duo'] })
      await expect(refresh()).rejects.toThrow()
      expect((await db.select().from(leaderboardDirtyStates)).map(state => state.scope).sort()).toEqual([
        'player:duel',
        'player:duo',
      ])
      const states = await db.select().from(leaderboardMessageStates)
      expect(states).toHaveLength(1)
      expect(states[0]?.scope).toBe('player:duel')
      expect(states[0]?.contentHash).not.toBeNull()
      failDuo = false
      expect(await refresh()).toBe(true)
      expect(attempts).toEqual(['leaderboard-duel.png', 'leaderboard-duo.png', 'leaderboard-duo.png'])
      expect(await db.select().from(leaderboardDirtyStates)).toHaveLength(0)
    } finally {
      sqlite.close()
    }
  })

  test('civ reconciliation repairs 404s, failed edits keep no hash and manual refresh forces delivery', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    const delivery = captureDelivery()
    try {
      await seedCivSnapshot(kv)
      const publish = () => upsertCivLeaderboardMessageForChannel(db, kv, 'token', 'channel')
      await publish()
      await publish()
      await db.update(leaderboardMessageStates).set({ updatedAt: Date.now() - HOUR })
      delivery.missing(true)
      await publish()
      delivery.missing(false)
      await seedCivSnapshot(kv, { completedMatchCount: 2 })
      delivery.fail(true)
      await expect(publish()).rejects.toThrow()
      expect((await db.select().from(leaderboardMessageStates))[0]?.contentHash).toBeNull()
      delivery.fail(false)
      await publish()
      await upsertCivLeaderboardMessageForChannel(db, kv, 'token', 'channel', { forceCreate: true })
      await kv.put('system:channel:civ-leaderboard', 'channel')
      await refreshConfiguredCivLeaderboards(db, kv, 'token')
      expect(delivery.requests.map(request => request.method)).toEqual([
        'POST',
        'PATCH',
        'POST',
        'PATCH',
        'PATCH',
        'POST',
        'PATCH',
      ])
    } finally {
      sqlite.close()
    }
  })

  test('preloaded seasons preserve public-read validation and distinguish null from an omitted season', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await db.insert(seasons).values({
        id: 's1',
        seasonNumber: 1,
        name: 'Season 1',
        startsAt: 1,
        active: true,
        ratingSystem: 'rp',
        publicReadsEnabled: false,
      })
      const season = await getDisplaySeason(db)
      const input = [{ mode: 'duel' as const, rows: [] }]
      await expect(image.buildPlayerLeaderboardImageDataBatch(db, input, { displaySeason: season })).rejects.toThrow(
        'not ready',
      )
      await expect(image.buildPlayerLeaderboardImageDataBatch(db, input)).rejects.toThrow('not ready')
      expect((await image.buildPlayerLeaderboardImageDataBatch(db, input, { displaySeason: null }))[0]?.rows).toEqual(
        [],
      )
      await db.update(seasons).set({ publicReadsEnabled: true }).where(eq(seasons.id, 's1'))
      const publicSeason = await getDisplaySeason(db)
      await expect(
        image.buildPlayerLeaderboardImageDataBatch(
          db,
          [
            {
              mode: 'duel',
              rows: [
                {
                  playerId: 'player',
                  mode: 'duel',
                  mu: 30,
                  sigma: 3,
                  publicRating: null,
                  gamesPlayed: 10,
                  wins: 6,
                  lastPlayedAt: null,
                },
              ],
            },
          ],
          { displaySeason: publicSeason },
        ),
      ).rejects.toThrow('incomplete')
    } finally {
      sqlite.close()
    }
  })
})
