import type { MatchVoiceCoordinator as Coordinator } from '../../src/services/match-voice/coordinator-do.ts'
import { beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import {
  matchVoiceCoordinatorName,
  matchVoiceLocationHint,
  sendMatchVoiceEvent,
} from '../../src/services/match-voice/client.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

mock.module('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}))

const GUILD = '100000000000000001'

class FakeStorage {
  values = new Map<string, unknown>()
  alarm: number | null = null
  async get<T>(key: string) {
    return this.values.get(key) as T | undefined
  }
  async put(key: string, value: unknown) {
    this.values.set(key, value)
  }
  async setAlarm(at: number) {
    this.alarm = at
  }
  async deleteAlarm() {
    this.alarm = null
  }
}

let CoordinatorClass: typeof Coordinator
let db: D1Database

beforeAll(async () => {
  ;({ MatchVoiceCoordinator: CoordinatorClass } = await import('../../src/services/match-voice/coordinator-do.ts'))
  db = createSqliteD1Database((await createTestDatabase()).sqlite)
})

function coordinatorWith(storage: FakeStorage, hint?: string) {
  const env = { DB: db, KV: createTestKv(), DISCORD_TOKEN: 'test-token', MATCH_VOICE_LOCATION_HINT: hint }
  return new CoordinatorClass({ storage } as never, env as never)
}

function event(name: string | undefined) {
  return new Request('https://match-voice.local/event', {
    method: 'POST',
    body: JSON.stringify({ guildId: GUILD, ...(name === undefined ? {} : { name }), event: { type: 'status' } }),
  })
}

describe('voice coordinator placement', () => {
  let warn: ReturnType<typeof spyOn>
  beforeEach(() => {
    warn?.mockRestore()
    warn = spyOn(console, 'warn').mockImplementation(() => {})
  })

  test('a location hint gives the coordinator its own name; no or an unknown hint keeps the server id', () => {
    expect(matchVoiceCoordinatorName(GUILD, undefined)).toBe(GUILD)
    expect(matchVoiceCoordinatorName(GUILD, 'mars')).toBe(GUILD)
    expect(matchVoiceCoordinatorName(GUILD, ' EEUR ')).toBe(`${GUILD}@eeur`)
    expect(matchVoiceLocationHint('weur')).toBe('weur')
    expect(matchVoiceLocationHint('')).toBeUndefined()
  })

  test('events go to the hinted coordinator with its location and name', async () => {
    const used: { name: string; options: unknown; body: unknown }[] = []
    const namespace = {
      idFromName: (name: string) => name,
      get: (name: string, options?: unknown) => ({
        fetch: async (_url: string, init: RequestInit) => {
          used.push({ name, options, body: JSON.parse(String(init.body)) })
          return Response.json({ ok: true })
        },
      }),
    } as unknown as DurableObjectNamespace
    await sendMatchVoiceEvent(namespace, GUILD, { type: 'maintain' }, 'eeur')
    await sendMatchVoiceEvent(namespace, GUILD, { type: 'maintain' })
    expect(used).toEqual([
      {
        name: `${GUILD}@eeur`,
        options: { locationHint: 'eeur' },
        body: { guildId: GUILD, name: `${GUILD}@eeur`, event: { type: 'maintain' } },
      },
      { name: GUILD, options: undefined, body: { guildId: GUILD, name: GUILD, event: { type: 'maintain' } } },
    ])
  })

  test('the current coordinator records its name and does the work', async () => {
    const storage = new FakeStorage()
    const response = await coordinatorWith(storage, 'eeur').fetch(event(`${GUILD}@eeur`))
    expect(response.status).toBe(200)
    expect(storage.values.get('name')).toBe(`${GUILD}@eeur`)
    expect(storage.values.get('guild-id')).toBe(GUILD)
  })

  test('a coordinator from before the location hint refuses events and stops its alarm', async () => {
    const storage = new FakeStorage()
    storage.values.set('guild-id', GUILD)
    storage.alarm = 123
    const old = coordinatorWith(storage, 'eeur')
    expect((await old.fetch(event(undefined))).status).toBe(409)
    await old.alarm()
    expect(storage.alarm).toBeNull()
    expect(storage.values.has('name')).toBe(false)
  })

  test('without a hint the server-named coordinator keeps working, and a hinted one retires', async () => {
    const legacy = new FakeStorage()
    legacy.values.set('guild-id', GUILD)
    expect((await coordinatorWith(legacy).fetch(event(undefined))).status).toBe(200)
    expect(legacy.values.get('name')).toBe(GUILD)

    const hinted = new FakeStorage()
    hinted.values.set('guild-id', GUILD)
    hinted.values.set('name', `${GUILD}@eeur`)
    hinted.alarm = 456
    await coordinatorWith(hinted).alarm()
    expect(hinted.alarm).toBeNull()
  })
})
