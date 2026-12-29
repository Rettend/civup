import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { matches, sessionDirectory, sessionDirectoryMembers } from '@civup/db'
import { PARTYSERVER_NAMESPACE_HEADER, PARTYSERVER_ROOM_HEADER } from '@civup/utils'
import { DEFAULT_DRAFT_CONFIG } from '../../src/services/lobby/normalize.ts'
import { SessionDO } from '../../src/session-runtime/session-do.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createFakeDurableObjectState } from '../helpers/session-runtime.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const NOW = 1_800_000_000_000
const RECORD = 'session-record'
const MARKER = 'reported-discord-sync'
const INTENT = 'session-commit-intent'

async function setup() {
  const { db, sqlite } = await createTestDatabase()
  const state = createFakeDurableObjectState()
  const d1 = createSqliteD1Database(sqlite)
  const env = { DB: d1, KV: createTestKv(), CIVUP_SECRET: 'secret', DISCORD_TOKEN: 'token' }
  const room = new SessionDO(state, env as Cloudflare.Env)
  const request = (path: string, body?: unknown) =>
    room.fetch(
      new Request(`https://session.local${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { [PARTYSERVER_ROOM_HEADER]: 'session-1', [PARTYSERVER_NAMESPACE_HEADER]: 'session' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )
  const created = await request('/commands/create-from-lobby', {
    lobby: {
      id: 'session-1',
      mode: '1v1',
      status: 'open',
      guildId: null,
      hostId: 'host',
      channelId: 'channel-1',
      messageId: 'message-1',
      matchId: null,
      steamLobbyLink: null,
      minRole: null,
      maxRole: null,
      lastArrange: null,
      lastActivityAt: 1,
      memberPlayerIds: ['host', 'guest'],
      slots: ['host', 'guest'],
      draftConfig: { ...DEFAULT_DRAFT_CONFIG },
      createdAt: 1,
      updatedAt: 1,
      revision: 1,
    },
    queueEntries: ['host', 'guest'].map((playerId, index) => ({
      playerId,
      displayName: playerId,
      avatarUrl: null,
      joinedAt: 10 + index,
    })),
  })
  expect(created.status).toBe(200)
  const storage = state.storage
  const open = (await storage.get<any>(RECORD))!
  const directory = async () =>
    (await db.select().from(sessionDirectory).where(eq(sessionDirectory.sessionId, 'session-1')))[0]!
  const liveMembers = async () =>
    (await db.select().from(sessionDirectoryMembers)).filter(member => member.leftAt == null).length
  return { db, sqlite, room, env, d1, storage, open, request, directory, liveMembers }
}

function finished(open: any, type: 'mark-reported' | 'cancel-session', nextRetryAt: number) {
  return {
    ...open,
    phase: type === 'mark-reported' ? 'reported' : 'cancelled',
    matchId: 'session-1',
    version: open.version + 1,
    closedAt: 50,
    terminalSync: {
      command: { type, matchId: 'session-1', at: 50 },
      owner: { type: 'session' },
      attempts: 3,
      nextRetryAt,
    },
  }
}

describe('session repairs', () => {
  let logs: Array<{ mockRestore: () => void }> = []
  beforeEach(() => {
    logs = [spyOn(console, 'warn').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation(() => {})]
    setSystemTime(NOW)
  })
  afterEach(() => {
    setSystemTime()
    for (const log of logs) log.mockRestore()
  })

  test('drops the reported Discord update of a deleted match', async () => {
    const h = await setup()
    try {
      await h.storage.put(RECORD, { ...h.open, phase: 'reported', matchId: 'session-1', terminalSync: null })
      await h.storage.put(MARKER, { matchId: 'session-1', attempts: 9, nextRetryAt: 1, createdAt: 1, updatedAt: 1 })

      await h.room.onAlarm()

      expect(await h.storage.get(MARKER)).toBeUndefined()
      expect(await h.storage.getAlarm()).toBeNull()
    } finally {
      h.sqlite.close()
    }
  })

  test('keeps retrying a reported Discord update that Discord refused', async () => {
    const h = await setup()
    const discord = spyOn(globalThis, 'fetch').mockImplementation((() =>
      Promise.reject(new Error('Discord is down'))) as unknown as typeof fetch)
    try {
      await h.db.insert(matches).values({ id: 'session-1', gameMode: '1v1', status: 'completed', createdAt: 1 })
      await h.storage.put(RECORD, { ...h.open, phase: 'reported', matchId: 'session-1', terminalSync: null })
      await h.storage.put(MARKER, { matchId: 'session-1', attempts: 1, nextRetryAt: 1, createdAt: 1, updatedAt: 1 })

      await h.room.onAlarm()

      expect(await h.storage.get<any>(MARKER)).toMatchObject({ attempts: 2 })
      expect(await h.storage.getAlarm()).toBeGreaterThan(NOW)
    } finally {
      discord.mockRestore()
      h.sqlite.close()
    }
  })

  test.each(['mark-reported', 'cancel-session'] as const)(
    'gives up finishing a deleted match (%s) and frees its players',
    async type => {
      const h = await setup()
      try {
        await h.storage.put(RECORD, finished(h.open, type, 1))
        expect(await h.liveMembers()).toBe(2)

        await h.room.onAlarm()

        expect((await h.storage.get<any>(RECORD)).terminalSync).toBeNull()
        expect(await h.storage.getAlarm()).toBeNull()
        expect((await h.directory()).phase).toBe(type === 'mark-reported' ? 'reported' : 'cancelled')
        expect(await h.liveMembers()).toBe(0)
      } finally {
        h.sqlite.close()
      }
    },
  )

  test('keeps retrying to finish a match while the database is failing', async () => {
    const h = await setup()
    const prepare = h.d1.prepare.bind(h.d1)
    try {
      await h.storage.put(RECORD, finished(h.open, 'mark-reported', 1))
      h.d1.prepare = () => {
        throw new Error('D1 is down')
      }

      await h.room.onAlarm()

      expect((await h.storage.get<any>(RECORD)).terminalSync).toMatchObject({ attempts: 4 })
      expect(await h.storage.getAlarm()).toBeGreaterThan(NOW)
    } finally {
      h.d1.prepare = prepare
      h.sqlite.close()
    }
  })

  test('match finishing that is interrupted already has a retry scheduled', async () => {
    const h = await setup()
    try {
      await h.db.insert(matches).values({ id: 'session-1', gameMode: '1v1', status: 'active', createdAt: 1 })
      await h.storage.put(RECORD, { ...h.open, phase: 'active', matchId: 'session-1' })
      let saved: unknown
      spyOn(h.room as any, 'finishTerminalSync').mockImplementation(async () => {
        saved = [(await h.storage.get<any>(RECORD)).terminalSync.nextRetryAt, await h.storage.getAlarm()]
        throw new Error('the object stopped here')
      })

      await h.request('/commands/session-lifecycle', { type: 'mark-reported', matchId: 'session-1' }).catch(() => {})

      expect(saved).toEqual([NOW + 30_000, NOW + 30_000])
    } finally {
      h.sqlite.close()
    }
  })

  test('a draft event that is interrupted already has a retry scheduled', async () => {
    const h = await setup()
    try {
      let saved: unknown
      spyOn(h.room as any, 'syncDraftCompleted').mockImplementation(async () => {
        saved = [(await h.storage.get<any>(RECORD)).lifecycleSync.nextRetryAt, await h.storage.getAlarm()]
        return { ok: true }
      })

      await h.request('/commands/draft-lifecycle-sync', {
        outcome: 'complete',
        matchId: 'session-1',
        eventId: 'event-1',
        eventKind: 'DraftCompleted',
        eventSequence: 1,
        completedAt: 5,
        hostId: 'host',
        state: { status: 'complete', seats: [], picks: [], bans: [] },
      })

      expect(saved).toEqual([NOW + 30_000, NOW + 30_000])
    } finally {
      h.sqlite.close()
    }
  })

  test.each(['lifecycleSync', 'terminalSync'])('schedules %s saved without a retry time', async key => {
    const h = await setup()
    try {
      const record =
        key === 'terminalSync'
          ? finished(h.open, 'mark-reported', 0)
          : { ...h.open, lifecycleSync: { payload: { eventId: 'event-1' }, attempts: 0, nextRetryAt: 0 } }
      await h.storage.put(RECORD, record)

      await (h.room as any).rescheduleSessionAlarm(record)

      expect(await h.storage.getAlarm()).toBe(NOW)
    } finally {
      h.sqlite.close()
    }
  })

  test('drops a saved draft event that a later one has passed', async () => {
    const h = await setup()
    try {
      const payload = { outcome: 'complete', matchId: 'session-1', eventId: 'event-1', eventSequence: 1 }
      await h.storage.put(RECORD, {
        ...h.open,
        lifecycleEventSequence: 2,
        lifecycleSync: { payload, attempts: 4, nextRetryAt: 1 },
      })

      await h.room.onAlarm()

      expect((await h.storage.get<any>(RECORD)).lifecycleSync).toBeNull()
      expect(await h.storage.getAlarm()).toBeNull()
    } finally {
      h.sqlite.close()
    }
  })

  test('backs off a failing commit repair from seconds to five minutes and then saves it', async () => {
    const h = await setup()
    const prepare = h.d1.prepare.bind(h.d1)
    try {
      const next = { ...h.open, version: h.open.version + 1, updatedAt: 60 }
      // Saved without an attempt count, as before.
      await h.storage.put(INTENT, { record: next, createdAt: 1 })
      h.d1.prepare = () => {
        throw new Error('D1 is down')
      }

      const delays: number[] = []
      for (let attempt = 0; attempt < 11; attempt++) {
        const now = Date.now()
        await h.room.onAlarm().catch(() => {})
        const alarm = (await h.storage.getAlarm()) as number
        // A request in between retries at once but leaves the backoff alone.
        await h.request('/record').catch(() => {})
        expect(await h.storage.getAlarm()).toBe(alarm)
        delays.push(alarm - now)
        setSystemTime(alarm)
      }
      expect(delays.slice(0, 4)).toEqual([1_000, 2_000, 4_000, 8_000])
      expect(delays.slice(-2)).toEqual([300_000, 300_000])
      expect(await h.storage.get<any>(INTENT)).toMatchObject({ attempts: 11 })

      h.d1.prepare = prepare
      await h.request('/record')
      expect(await h.storage.get(INTENT)).toBeUndefined()
      expect((await h.storage.get<any>(RECORD)).version).toBe(next.version)
    } finally {
      h.d1.prepare = prepare
      h.sqlite.close()
    }
  })
})
