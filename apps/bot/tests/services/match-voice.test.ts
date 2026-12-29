import type { MatchVoiceEnv, MatchVoiceInput, MatchVoiceSyncResult } from '../../src/services/match-voice/index.ts'
import type { SessionRecord } from '../../src/session-runtime/session-record.ts'
import type { Database } from 'bun:sqlite'
import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { normalizeDraftConfig, normalizeDraftConfigForMode } from '../../src/services/lobby/normalize.ts'
import { MatchVoiceCoordinatorError } from '../../src/services/match-voice/client.ts'
import { MatchVoiceCoordinatorCore } from '../../src/services/match-voice/coordinator.ts'
import { MatchVoiceAbandonedError } from '../../src/services/match-voice/discord-calls.ts'
import {
  collectGuildVoiceStates,
  openWorkerGatewaySocket,
  VOICE_SNAPSHOT_MAX_PAYLOAD,
} from '../../src/services/match-voice/gateway.ts'
import {
  getMatchVoiceLinks,
  matchVoiceLinksForMessage,
  matchVoicePlayers,
  MATCH_VOICE_DELETE_DEADLINE_MS,
  MATCH_VOICE_POLL_INTERVAL_MS,
  MATCH_VOICE_SLOW_POLL_AFTER_MS,
  MATCH_VOICE_SLOW_POLL_INTERVAL_MS,
  MATCH_VOICE_POLL_WINDOW_MS,
  MATCH_VOICE_PREP_IDLE_MS,
  MATCH_VOICE_RECHECK_MS,
  MATCH_VOICE_UNMUTE_RETRY_MS,
  matchVoiceDeps,
  pollMatchVoice as pollSession,
  PLAYER_VOICE_PERMISSIONS,
  planMatchVoiceRooms,
  retryPendingUnmutes as retryUnmutes,
  setMatchVoiceSetting,
  voiceSnapshotDeps,
  withMatchVoiceLinks,
} from '../../src/services/match-voice/index.ts'
import { addModRole } from '../../src/services/permissions/index.ts'
import { setSystemChannel } from '../../src/services/system/channels.ts'
import { discordMatchVoiceInput, DiscordMatchVoiceRunner } from '../../src/session-runtime/discord-match-voice.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const GUILD = '100000000000000001'
const CATEGORY = '100000000000000002'
const AFK = '100000000000000003'
const LOBBY_CHANNEL = '100000000000000004'
const LOBBY_MESSAGE = '100000000000000005'
const MOD_LOG = '100000000000000006'
const GENERAL_VOICE = '100000000000000007'
const MOD_ROLE = '100000000000000008'
const ADMIN_ROLE = '100000000000000009'
const OTHER_CATEGORY = '100000000000000010'
const OWNER = '100000000000000098'
const OUTSIDER = '100000000000000099'
const P = ['200000000000000001', '200000000000000002', '200000000000000003', '200000000000000004']
const SUB = '200000000000000009'
const Q = ['200000000000000011', '200000000000000012', '200000000000000013', '200000000000000014']
const STRANGERS = ['400000000000000001', '400000000000000002', '400000000000000003', '400000000000000004']
const T0 = 1_800_000_000_000

interface FakeChannel {
  id: string
  name: string
  type?: number
  parent_id: string | null
  permission_overwrites: { id: string; type: number; allow: string; deny: string }[]
  permanent?: boolean
}

class FakeDiscord {
  channels = new Map<string, FakeChannel>()
  voice = new Map<string, { channel_id: string; mute: boolean }>()
  audit: {
    id: string
    user_id: string
    target_id?: string
    action_type: number
    changes?: unknown[]
    options?: unknown
  }[] = []
  members = new Map<string, string[]>()
  roles = [
    { id: GUILD, permissions: '0' },
    { id: MOD_ROLE, permissions: '0' },
    { id: ADMIN_ROLE, permissions: String(1n << 5n) },
  ]
  messages: { channelId: string; content: string }[] = []
  edits: { channelId: string; messageId: string; body: Record<string, unknown> }[] = []
  lobbyEmbeds: unknown[] = [
    {
      title: 'Draft',
      fields: [
        { name: 'Team A', value: `1. <@${P[0]}>\n2. <@${P[1]}>`, inline: true },
        { name: 'Team B', value: `1. <@${P[2]}>\n2. <@${P[3]}>`, inline: true },
      ],
    },
  ]
  calls: string[] = []
  deny = new Set<string>()
  ambiguousCreate = false
  nextId = 300000000000000000n
  /** People in voice who are not match players. Only the gateway snapshot sees them. */
  strangers = new Map<string, string>()
  gateway = { remaining: 1000, hang: false, identifies: 0, closeWith: 0 }
  /** Runs when the bot looks up the gateway address. */
  onGatewayInfo: (() => void) | undefined
  /** Runs once while the next identify waits for server data. */
  onIdentify: (() => Promise<unknown>) | undefined
  /**
   * Runs before each request. A response is sent instead of handling the request; a promise holds the request,
   * which is still applied once it resolves, even after the bot stopped waiting; `afterApply` applies the request
   * and answers with the given response instead.
   */
  intercept:
    | ((method: string, path: string) => Response | Promise<unknown> | { afterApply: Response } | undefined)
    | undefined
  private remove: () => void
  private originalDeps = { ...voiceSnapshotDeps }

  constructor() {
    this.channels.set(CATEGORY, {
      id: CATEGORY,
      name: 'Matches',
      parent_id: null,
      permission_overwrites: [{ id: MOD_ROLE, type: 0, allow: '1024', deny: '0' }],
    })
    const original = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      (await this.handle(new Request(input, init))) ?? original(input, init)) as typeof fetch
    voiceSnapshotDeps.timeoutMs = 50
    voiceSnapshotDeps.connect = async url => {
      if (url !== 'wss://gateway.test') throw new Error('unexpected gateway address')
      return this.fakeSocket()
    }
    this.remove = () => {
      globalThis.fetch = original
      Object.assign(voiceSnapshotDeps, this.originalDeps)
    }
  }

  private fakeSocket() {
    const listeners = new Map<string, ((event: any) => void)[]>()
    const emit = (type: string, event: unknown) => {
      for (const listener of listeners.get(type) ?? []) listener(event)
    }
    const message = (payload: unknown) => emit('message', { data: JSON.stringify(payload) })
    setTimeout(() => message({ op: 10, d: { heartbeat_interval: 41250 } }), 0)
    return {
      send: (data: string) => {
        const payload = JSON.parse(data)
        if (payload.op !== 2) return
        this.gateway.identifies++
        expect(payload.d.intents).toBe(1 | 128)
        if (this.gateway.closeWith) {
          const code = this.gateway.closeWith
          queueMicrotask(() => emit('close', { code }))
          return
        }
        if (this.gateway.hang) return
        const during = this.onIdentify
        this.onIdentify = undefined
        void (during?.() ?? Promise.resolve()).then(() => {
          message({
            op: 0,
            t: 'READY',
            d: {
              guilds: [
                { id: OUTSIDER, unavailable: true },
                { id: GUILD, unavailable: true },
              ],
            },
          })
          message({ op: 0, t: 'GUILD_CREATE', d: { id: OUTSIDER, voice_states: [] } })
          const states = [
            ...this.voice,
            ...[...this.strangers].map(([id, channel_id]) => [id, { channel_id }] as const),
          ]
          message({
            op: 0,
            t: 'GUILD_CREATE',
            d: {
              id: GUILD,
              channels: [],
              voice_states: states.map(([user_id, state]) => ({ user_id, channel_id: state.channel_id })),
            },
          })
        })
      },
      close: () => {},
      addEventListener: (type: string, listener: (event: any) => void) => {
        listeners.set(type, [...(listeners.get(type) ?? []), listener])
      },
    }
  }

  close() {
    this.remove()
  }

  matchChannels() {
    return [...this.channels.values()].filter(channel => channel.parent_id === CATEGORY && !channel.permanent)
  }

  addChannel(name: string, parentId: string, type = 0) {
    const id = String(this.nextId++)
    this.channels.set(id, { id, name, type, parent_id: parentId, permission_overwrites: [], permanent: true })
    return id
  }

  /** Adds the server's own "War N" voice channels to the category. */
  addPool(...numbers: number[]) {
    return numbers.map(number => this.addChannel(`War ${number}`, CATEGORY, 2))
  }

  channelName(id: string | undefined) {
    return id ? this.channels.get(id)?.name : undefined
  }

  private json(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  }

  error(status: number, code: number) {
    return this.json({ message: 'error', code }, status)
  }

  private async handle(request: Request): Promise<Response | undefined> {
    const url = new URL(request.url)
    if (url.hostname !== 'discord.com') return undefined
    const path = url.pathname.replace('/api/v10', '')
    const method = request.method
    const key = `${method} ${path.replace(/\d{17,20}/g, ':id')}`
    this.calls.push(`${method} ${path}`)
    if (this.deny.has(key)) return this.error(403, 50013)
    const intercepted = this.intercept?.(method, path)
    if (intercepted instanceof Response) return intercepted
    if (intercepted instanceof Promise) await intercepted
    const response = await this.serve(request, url, path, method)
    return intercepted && 'afterApply' in intercepted ? intercepted.afterApply : response
  }

  private async serve(request: Request, url: URL, path: string, method: string): Promise<Response> {
    const body = method === 'GET' || method === 'DELETE' ? null : ((await request.json()) as Record<string, any>)
    let match: RegExpExecArray | null
    if (method === 'GET' && path === `/guilds/${GUILD}`)
      return this.json({ id: GUILD, afk_channel_id: AFK, owner_id: OWNER })
    if (method === 'GET' && path === `/guilds/${GUILD}/channels`) return this.json([...this.channels.values()])
    if (method === 'GET' && path === `/guilds/${GUILD}/roles`) return this.json(this.roles)
    if (method === 'GET' && path === '/gateway/bot') {
      this.onGatewayInfo?.()
      return this.json({
        url: 'wss://gateway.test',
        shards: 1,
        session_start_limit: { total: 1000, remaining: this.gateway.remaining, reset_after: 1000, max_concurrency: 1 },
      })
    }
    if (method === 'GET' && (match = /^\/guilds\/\d+\/members\/(\d+)$/.exec(path)))
      return this.json({ user: { id: match[1] }, roles: this.members.get(match[1]!) ?? [] })
    if (method === 'GET' && (match = /^\/channels\/(\d+)$/.exec(path))) {
      const channel = this.channels.get(match[1]!)
      return channel ? this.json(channel) : this.error(404, 10003)
    }
    if (method === 'POST' && path === `/guilds/${GUILD}/channels`) {
      const id = String(this.nextId++)
      this.channels.set(id, {
        id,
        name: body!.name,
        type: body!.type,
        parent_id: body!.parent_id,
        permission_overwrites: body!.permission_overwrites,
      })
      return this.ambiguousCreate ? this.error(502, 0) : this.json({ id })
    }
    if (method === 'DELETE' && (match = /^\/channels\/(\d+)$/.exec(path))) {
      if (!this.channels.delete(match[1]!)) return this.error(404, 10003)
      return this.json({ id: match[1] })
    }
    if ((match = /^\/channels\/(\d+)\/permissions\/(\d+)$/.exec(path))) {
      const channel = this.channels.get(match[1]!)
      if (!channel) return this.error(404, 10003)
      channel.permission_overwrites = channel.permission_overwrites.filter(overwrite => overwrite.id !== match![2])
      if (method === 'PUT')
        channel.permission_overwrites.push({ id: match[2]!, type: body!.type, allow: body!.allow, deny: body!.deny })
      return new Response(null, { status: 204 })
    }
    if (method === 'GET' && (match = /^\/guilds\/\d+\/voice-states\/(\d+)$/.exec(path))) {
      const state = this.voice.get(match[1]!)
      return state ? this.json({ user_id: match[1], ...state }) : this.error(404, 10065)
    }
    if (method === 'PATCH' && (match = /^\/guilds\/\d+\/members\/(\d+)$/.exec(path))) {
      const state = this.voice.get(match[1]!)
      if (!state) return this.error(400, 40032)
      if ('channel_id' in body!) state.channel_id = body!.channel_id
      if ('mute' in body!) state.mute = body!.mute
      return this.json({ user: { id: match[1] } })
    }
    if (method === 'GET' && path === `/guilds/${GUILD}/audit-logs`) {
      const type = Number(url.searchParams.get('action_type'))
      const entries = this.audit
        .filter(entry => entry.action_type === type)
        .sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1))
      const before = url.searchParams.get('before')
      return this.json({
        audit_log_entries: entries.filter(entry => !before || BigInt(entry.id) < BigInt(before)).slice(0, 100),
      })
    }
    if (method === 'POST' && (match = /^\/channels\/(\d+)\/messages$/.exec(path))) {
      this.messages.push({ channelId: match[1]!, content: body!.content })
      return this.json({ id: String(this.nextId++) })
    }
    if (method === 'GET' && (match = /^\/channels\/\d+\/messages\/(\d+)$/.exec(path)))
      return this.json({ id: match[1], embeds: this.lobbyEmbeds })
    if (method === 'PATCH' && (match = /^\/channels\/(\d+)\/messages\/(\d+)$/.exec(path))) {
      this.edits.push({ channelId: match[1]!, messageId: match[2]!, body: body! })
      if (body!.embeds) this.lobbyEmbeds = body!.embeds
      return this.json({ id: match[2] })
    }
    return this.json({ message: `unhandled ${method} ${path}` }, 500)
  }
}

function snowflake(ms: number): string {
  return String((BigInt(ms) - 1420070400000n) << 22n)
}

let discord: FakeDiscord
let env: MatchVoiceEnv
let warn: ReturnType<typeof spyOn>
let log: ReturnType<typeof spyOn>

let sqlite: Database

/** The coordinator's clock. The helpers below set it to the time each step gives. */
let now = T0
let alarms = new Map<string, number | null>()
let cores = new WeakMap<MatchVoiceEnv, Map<string, MatchVoiceCoordinatorCore>>()
let steps: Promise<unknown> = Promise.resolve()
const originalTimeout = matchVoiceDeps.discordTimeoutMs

/** The server's coordinator. A different env stands for a restarted coordinator. */
function coordinator(target: MatchVoiceEnv = env, guildId = GUILD) {
  let byGuild = cores.get(target)
  if (!byGuild) cores.set(target, (byGuild = new Map()))
  let core = byGuild.get(guildId)
  if (!core) {
    core = new MatchVoiceCoordinatorCore(target, guildId, {
      clock: () => now,
      sleep: async ms => {
        now += ms
      },
      setAlarm: async time => {
        alarms.set(guildId, time)
      },
    })
    byGuild.set(guildId, core)
  }
  return core
}

/** Runs one step at the given time. Steps run in the order the test starts them. */
function atTime<T>(time: number, step: () => Promise<T>): Promise<T> {
  const run = steps.then(() => {
    now = time
    return step()
  })
  steps = run.catch(() => {})
  return run
}

function syncMatchVoice(target: MatchVoiceEnv, input: MatchVoiceInput, time: number) {
  return atTime(
    time,
    () => coordinator(target, input.guildId ?? GUILD).handle({ type: 'sync', input }) as Promise<MatchVoiceSyncResult>,
  )
}

function pollMatchVoice(target: MatchVoiceEnv, sessionId: string, time: number) {
  return atTime(time, () => pollSession(target, sessionId, time))
}

function runMatchVoiceMaintenance(target: MatchVoiceEnv, time: number) {
  return atTime(time, () => coordinator(target).handle({ type: 'maintain' }))
}

function retryPendingUnmutes(target: MatchVoiceEnv, time: number) {
  return atTime(time, () => retryUnmutes(target, GUILD, time))
}

/** Fires the coordinator's alarm. */
function alarm(time: number) {
  return atTime(time, () => coordinator().alarm())
}

beforeAll(async () => {
  sqlite = (await createTestDatabase()).sqlite
})

beforeEach(async () => {
  discord = new FakeDiscord()
  for (const table of [
    'match_voice_sessions',
    'match_voice_channels',
    'match_voice_grants',
    'match_voice_unmutes',
    'match_voice_names',
    'match_voice_gateway',
    'match_voice_snapshots',
    'match_voice_guilds',
    'match_voice_events',
  ])
    sqlite.run(`DELETE FROM ${table}`)
  now = T0
  alarms = new Map()
  cores = new WeakMap()
  steps = Promise.resolve()
  matchVoiceDeps.discordTimeoutMs = 100
  env = { DB: createSqliteD1Database(sqlite), KV: createTestKv(), DISCORD_TOKEN: 'test-token', clock: () => now }
  await setMatchVoiceSetting(env.KV, { guildId: GUILD, categoryId: CATEGORY })
  await setSystemChannel(env.KV, 'mod-log', MOD_LOG)
  warn = spyOn(console, 'warn').mockImplementation(() => {})
  log = spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  matchVoiceDeps.discordTimeoutMs = originalTimeout
  discord.close()
  warn.mockRestore()
  log.mockRestore()
})

function teamInput(overrides: Partial<MatchVoiceInput> = {}): MatchVoiceInput {
  return {
    sessionId: 'lobby-1',
    guildId: GUILD,
    matchId: 'match-1',
    mode: '2v2',
    phase: 'draft',
    epoch: 'match-1:1',
    players: matchVoicePlayers('2v2', P),
    message: { channelId: LOBBY_CHANNEL, messageId: LOBBY_MESSAGE },
    appVoice: false,
    ...overrides,
  }
}

function teamFieldValues() {
  return (discord.lobbyEmbeds[0] as { fields: { value: string }[] }).fields.map(field => field.value)
}

function connect(playerId: string, channelId = GENERAL_VOICE) {
  discord.voice.set(playerId, { channel_id: channelId, mute: false })
}

function connectTeams() {
  connect(P[0]!)
  connect(P[2]!)
}

/** A database whose statements pass through `hook`, which can delay, fail or watch them. */
function hookDatabase(
  db: D1Database,
  hook: (sql: string, call: () => Promise<unknown>) => Promise<unknown>,
): D1Database {
  const originals = new WeakMap<object, D1PreparedStatement>()
  const wrap = (sql: string, statement: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, property) {
        if (property === 'bind') return (...values: unknown[]) => wrap(sql, target.bind(...values))
        const value = Reflect.get(target, property, target) as unknown
        if (typeof value !== 'function') return value
        if (property === 'first' || property === 'run' || property === 'all')
          return (...args: unknown[]) =>
            hook(sql, () => (value as (...a: unknown[]) => Promise<unknown>).apply(target, args))
        return (value as (...a: unknown[]) => unknown).bind(target)
      },
    })
    originals.set(proxy, statement)
    return proxy
  }
  return new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') return (sql: string) => wrap(sql, target.prepare(sql))
      if (property === 'batch')
        return (statements: D1PreparedStatement[]) => target.batch(statements.map(s => originals.get(s) ?? s))
      const value = Reflect.get(target, property, target) as unknown
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
    },
  })
}

function overwriteFor(channel: FakeChannel | undefined, id: string) {
  return channel?.permission_overwrites.find(overwrite => overwrite.id === id)
}

describe('match voice channels', () => {
  test('creates one channel per team at draft start, grants players and moves those already in voice', async () => {
    connectTeams()
    discord.voice.set(P[0]!, { channel_id: GENERAL_VOICE, mute: false })
    discord.voice.set(P[1]!, { channel_id: AFK, mute: false })

    const result = await syncMatchVoice(env, teamInput(), T0)

    const channels = discord.matchChannels().sort((a, b) => a.name.localeCompare(b.name))
    expect(channels.map(channel => channel.name)).toEqual(['War 1', 'War 2'])
    const [teamA, teamB] = channels
    expect(overwriteFor(teamA, MOD_ROLE)).toEqual({ id: MOD_ROLE, type: 0, allow: '1024', deny: '0' })
    expect(overwriteFor(teamA, P[0]!)?.allow).toBe(PLAYER_VOICE_PERMISSIONS.toString())
    expect(overwriteFor(teamA, P[2]!)).toBeUndefined()
    expect(
      teamB!.permission_overwrites
        .filter(overwrite => overwrite.type === 1)
        .map(overwrite => overwrite.id)
        .sort(),
    ).toEqual([P[2]!, P[3]!].sort())
    const teamOf = (playerId: string) => (overwriteFor(teamA, playerId) ? teamA : teamB)
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(teamOf(P[0]!)!.id)
    expect(discord.voice.get(P[1]!)?.channel_id).toBe(AFK)
    expect(result.links?.rooms).toHaveLength(2)
    expect(result.pollAt).toBe(T0 + MATCH_VOICE_POLL_INTERVAL_MS)
    expect(discord.edits.at(-1)?.body.content).toBeNull()
    expect(teamFieldValues()).toEqual([
      `1. <@${P[0]}>\n2. <@${P[1]}>\n<#${teamA!.id}>`,
      `1. <@${P[2]}>\n2. <@${P[3]}>\n<#${teamB!.id}>`,
    ])
    expect((await matchVoiceLinksForMessage(env.KV, { id: 'lobby-1', status: 'drafting' }))?.rooms).toHaveLength(2)
    expect(await matchVoiceLinksForMessage(env.KV, { id: 'lobby-1', status: 'open' })).toBeNull()

    const calls = discord.calls.length
    await syncMatchVoice(env, teamInput(), T0 + 1000)
    expect(discord.matchChannels()).toHaveLength(2)
    expect(discord.calls.slice(calls).filter(call => !call.startsWith('GET'))).toEqual([])
  })

  test('uses one shared channel for free-for-all and duels', async () => {
    connect(P[0]!)
    await syncMatchVoice(env, teamInput({ mode: 'ffa', players: matchVoicePlayers('ffa', P) }), T0)
    expect(discord.matchChannels().map(channel => channel.name)).toEqual(['War 1'])
    await syncMatchVoice(
      env,
      teamInput({
        sessionId: 'lobby-2',
        mode: '1v1',
        players: matchVoicePlayers('1v1', P.slice(0, 2)),
      }),
      T0,
    )
    expect(discord.matchChannels().map(channel => channel.name)).toEqual(['War 1', 'War 2'])
  })

  test('names channels with the lowest free War number in the category, also for concurrent drafts', async () => {
    connectTeams()
    discord.addChannel('War 1', CATEGORY)
    discord.addChannel(' war 3 ', CATEGORY)
    discord.addChannel('War 2', OTHER_CATEGORY)
    discord.addChannel('War 4 lounge', CATEGORY)

    await Promise.all([
      syncMatchVoice(env, teamInput(), T0),
      syncMatchVoice(env, teamInput({ sessionId: 'lobby-2', matchId: 'match-2', epoch: 'match-2:1' }), T0),
    ])
    const names = () =>
      discord
        .matchChannels()
        .map(channel => channel.name)
        .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    expect(names()).toEqual(['War 2', 'War 4', 'War 5', 'War 6'])
    const numbersFor = (sessionId: string) =>
      (
        sqlite.query('SELECT number FROM match_voice_names WHERE session_id = ? ORDER BY number').all(sessionId) as {
          number: number
        }[]
      ).map(row => row.number)
    const first = numbersFor('lobby-1')
    const second = numbersFor('lobby-2')
    expect(first).toHaveLength(2)
    expect([...first, ...second].sort((a, b) => a - b)).toEqual([2, 4, 5, 6])

    connectTeams()
    await syncMatchVoice(env, teamInput({ phase: 'cancelled', epoch: null }), T0 + 60_000)
    expect(names()).toEqual(second.map(number => `War ${number}`))
    expect(numbersFor('lobby-1')).toEqual([])

    await syncMatchVoice(env, teamInput({ sessionId: 'lobby-3', matchId: 'match-3', epoch: 'match-3:1' }), T0 + 120_000)
    expect(numbersFor('lobby-3')).toEqual(first)
  })

  test('creates no channels and moves nobody when the host turned voice channels off', async () => {
    connectTeams()
    const result = await syncMatchVoice(env, teamInput({ matchVoice: false }), T0)
    expect(result).toEqual({ tracked: false, links: null, pollAt: null })
    expect(discord.calls).toEqual([])
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(GENERAL_VOICE)
  })

  test('ends existing channels like a finished match when voice is turned off before the next draft', async () => {
    connectTeams()
    await syncMatchVoice(env, teamInput(), T0)
    expect(discord.matchChannels()).toHaveLength(2)
    await syncMatchVoice(env, teamInput({ phase: 'open', epoch: null }), T0 + 10_000)
    discord.voice.clear()
    await syncMatchVoice(env, teamInput({ epoch: 'match-1:2', matchVoice: false }), T0 + 20_000)
    expect(discord.matchChannels()).toHaveLength(0)
    expect(await getMatchVoiceLinks(env.KV, 'lobby-1')).toBeNull()
  })

  test('does nothing when the feature is off, the server differs or the match uses app voice', async () => {
    await syncMatchVoice(env, teamInput({ appVoice: true }), T0)
    await syncMatchVoice(env, teamInput({ sessionId: 'lobby-2', guildId: OUTSIDER }), T0)
    await setMatchVoiceSetting(env.KV, null)
    await syncMatchVoice(env, teamInput({ sessionId: 'lobby-3' }), T0)
    await syncMatchVoice(env, teamInput({ sessionId: 'lobby-4', phase: 'open', epoch: null }), T0)
    expect(discord.calls).toEqual([])
  })

  test('keeps an empty draft tracked without creating channels, even for AFK players, then cleans up', async () => {
    connect(P[0]!, AFK)
    const result = await syncMatchVoice(env, teamInput(), T0)
    expect(result).toEqual({ tracked: true, links: null, pollAt: T0 + MATCH_VOICE_POLL_INTERVAL_MS })
    expect(discord.matchChannels()).toHaveLength(0)
    expect(discord.calls.filter(call => call.includes('/voice-states/'))).toHaveLength(4)
    expect(discord.gateway.identifies).toBe(0)
    connect(P[0]!)
    expect(await pollMatchVoice(env, 'lobby-1', T0 + MATCH_VOICE_POLL_WINDOW_MS)).toBeNull()
    await runMatchVoiceMaintenance(env, T0 + MATCH_VOICE_POLL_WINDOW_MS + 1000)
    expect(discord.matchChannels()).toHaveLength(0)
    await syncMatchVoice(env, teamInput({ phase: 'cancelled', epoch: null }), T0 + MATCH_VOICE_POLL_WINDOW_MS + 2000)
    expect(sqlite.query('SELECT state FROM match_voice_sessions').get()).toEqual({ state: 'done' })
    expect(discord.calls.some(call => call.includes('/audit-logs'))).toBe(false)
  })

  test('creates only connected teams, restores pending moves after restart and never pulls visitors back', async () => {
    connect(P[2]!)
    const result = await syncMatchVoice(env, teamInput(), T0)
    const [teamB] = discord.matchChannels()
    expect(result.links?.rooms).toEqual([{ room: 'team:1', channelId: teamB!.id }])
    expect(overwriteFor(teamB, P[3]!)).toBeDefined()
    expect(discord.calls.filter(call => call.includes('/voice-states/'))).toHaveLength(4)
    connect(P[2]!)
    connect(P[3]!)
    connect(P[0]!)
    const restarted = { ...env, DB: createSqliteD1Database(sqlite) }
    const before = discord.calls.length
    await pollMatchVoice(restarted, 'lobby-1', T0 + MATCH_VOICE_POLL_INTERVAL_MS)
    const [, teamA] = discord.matchChannels()
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(teamA!.id)
    expect(discord.voice.get(P[3]!)?.channel_id).toBe(teamB!.id)
    expect(discord.voice.get(P[2]!)?.channel_id).toBe(GENERAL_VOICE)
    expect(discord.calls.slice(before).filter(call => call.includes('/voice-states/'))).toHaveLength(3)
    expect(discord.calls.slice(before)).not.toContain(`GET /guilds/${GUILD}/voice-states/${P[2]}`)
    expect(teamFieldValues()).toEqual([
      `1. <@${P[0]}>\n2. <@${P[1]}>\n<#${teamA!.id}>`,
      `1. <@${P[2]}>\n2. <@${P[3]}>\n<#${teamB!.id}>`,
    ])
    expect(sqlite.query('SELECT * FROM match_voice_grants').all()).toHaveLength(4)
    await syncMatchVoice(restarted, teamInput({ phase: 'active' }), T0 + 30_000)
    expect(discord.voice.get(P[2]!)?.channel_id).toBe(GENERAL_VOICE)
    await syncMatchVoice(restarted, teamInput({ phase: 'open', epoch: null }), T0 + 40_000)
    expect(sqlite.query('SELECT * FROM match_voice_grants').all()).toHaveLength(0)
    expect(discord.matchChannels()).toHaveLength(2)
  })

  test('backs off when the category fills, then cron recovers a missed alarm without touching permanent rooms', async () => {
    for (let n = 1; n <= 49; n++) discord.addChannel(`War ${n}`, CATEGORY)
    connectTeams()
    const result = await syncMatchVoice(env, teamInput(), T0)
    expect(discord.matchChannels().map(channel => channel.name)).toEqual(['War 50'])
    expect(result.pollAt).toBeGreaterThan(T0 + MATCH_VOICE_POLL_INTERVAL_MS)
    const count = discord.calls.length
    expect(await pollMatchVoice(env, 'lobby-1', T0 + MATCH_VOICE_POLL_INTERVAL_MS)).toBe(result.pollAt)
    expect(discord.calls).toHaveLength(count)
    const freed = [...discord.channels.values()].find(c => c.name === 'War 35')!
    discord.channels.delete(freed.id)
    await runMatchVoiceMaintenance(env, T0 + 5 * 60_000)
    const [, second] = discord.matchChannels()
    expect(second!.name).toBe('War 35')
    expect(discord.voice.get(P[2]!)?.channel_id).toBe(second!.id)
    discord.voice.clear()
    await syncMatchVoice(env, teamInput({ phase: 'reported', epoch: null }), T0 + 6 * 60_000)
    expect(discord.matchChannels()).toHaveLength(0)
    const permanent = [...discord.channels.values()].filter(channel => channel.permanent)
    expect(permanent).toHaveLength(48)
    expect(permanent.every(channel => !channel.permission_overwrites.length)).toBe(true)
  })

  test('retries failed guild and move requests without creating a room for an AFK player', async () => {
    connect(P[0]!, AFK)
    connect(P[2]!)
    discord.deny.add('GET /guilds/:id')
    const result = await syncMatchVoice(env, teamInput(), T0)
    expect(discord.matchChannels()).toHaveLength(0)
    discord.deny.clear()
    discord.deny.add('PATCH /guilds/:id/members/:id')
    const retry = await pollMatchVoice(env, 'lobby-1', result.pollAt!)
    expect(discord.matchChannels()).toHaveLength(1)
    expect(discord.voice.get(P[2]!)?.channel_id).toBe(GENERAL_VOICE)
    discord.deny.clear()
    await pollMatchVoice(env, 'lobby-1', retry!)
    expect(discord.voice.get(P[2]!)?.channel_id).toBe(discord.matchChannels()[0]!.id)
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(AFK)
  })

  test('a substitute can trigger the first room and a removed player is no longer polled', async () => {
    await syncMatchVoice(env, teamInput(), T0)
    connect(P[0]!)
    connect(SUB)
    const players = matchVoicePlayers('2v2', [SUB, ...P.slice(1)])
    await syncMatchVoice(env, teamInput({ phase: 'active', players }), T0 + 1000)
    const [room] = discord.matchChannels()
    expect(discord.voice.get(SUB)?.channel_id).toBe(room!.id)
    expect(overwriteFor(room, P[1]!)).toBeDefined()
    expect(overwriteFor(room, P[0]!)).toBeUndefined()
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(GENERAL_VOICE)
  })

  test('recovers after a transient channel failure without a second voice check on the successful poll', async () => {
    connect(P[0]!)
    discord.deny.add('POST /guilds/:id/channels')
    const result = await syncMatchVoice(env, teamInput(), T0)
    expect(result.links).toBeNull()
    expect(result.pollAt).toBeGreaterThan(T0 + MATCH_VOICE_POLL_INTERVAL_MS)
    discord.deny.clear()
    const before = discord.calls.length
    await pollMatchVoice(env, 'lobby-1', result.pollAt!)
    expect(discord.matchChannels()).toHaveLength(1)
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(discord.matchChannels()[0]!.id)
    expect(discord.calls.slice(before).filter(call => call.includes('/voice-states/'))).toHaveLength(P.length)
  })

  test('an unreported match keeps occupied or unchecked rooms and retires them once players have left', async () => {
    sqlite.run("INSERT INTO matches (id, game_mode, status, created_at) VALUES ('idle-game', '2v2', 'active', ?)", T0)
    connect(P[0]!)
    await syncMatchVoice(env, teamInput({ matchId: 'idle-game' }), T0)
    const late = T0 + 7 * 60 * 60_000
    await runMatchVoiceMaintenance(env, late)
    expect(discord.matchChannels()).toHaveLength(1)
    expect(overwriteFor(discord.matchChannels()[0], P[0]!)).toBeDefined()
    discord.voice.clear()
    discord.deny.add('GET /guilds/:id/voice-states/:id')
    await runMatchVoiceMaintenance(env, late + 3 * 60 * 60_000)
    expect(discord.matchChannels()).toHaveLength(1)
    discord.deny.clear()
    await runMatchVoiceMaintenance(env, late + 4 * 60 * 60_000)
    expect(discord.matchChannels()).toHaveLength(0)
    expect(sqlite.query('SELECT state FROM match_voice_sessions').get()).toEqual({ state: 'done' })
    expect(sqlite.query("SELECT status FROM matches WHERE id = 'idle-game'").get()).toEqual({ status: 'active' })
  })

  test('moves waiting players once when they join voice and stops checking after the time limit', async () => {
    await syncMatchVoice(env, teamInput(), T0)
    discord.voice.set(P[1]!, { channel_id: GENERAL_VOICE, mute: false })
    const next = await pollMatchVoice(env, 'lobby-1', T0 + MATCH_VOICE_POLL_INTERVAL_MS)
    const target = discord.matchChannels().find(channel => overwriteFor(channel, P[1]!))!
    expect(discord.voice.get(P[1]!)?.channel_id).toBe(target.id)
    expect(next).toBe(T0 + 2 * MATCH_VOICE_POLL_INTERVAL_MS)

    discord.voice.set(P[1]!, { channel_id: GENERAL_VOICE, mute: false })
    await pollMatchVoice(env, 'lobby-1', T0 + 2 * MATCH_VOICE_POLL_INTERVAL_MS)
    expect(discord.voice.get(P[1]!)?.channel_id).toBe(GENERAL_VOICE)

    const before = discord.calls.length
    expect(await pollMatchVoice(env, 'lobby-1', T0 + MATCH_VOICE_POLL_WINDOW_MS)).toBeNull()
    expect(discord.calls.length).toBe(before)
  })

  test('checks for players not in voice every 20 seconds for five minutes, then less often', async () => {
    await syncMatchVoice(env, teamInput(), T0)
    expect(await pollMatchVoice(env, 'lobby-1', T0 + MATCH_VOICE_POLL_INTERVAL_MS)).toBe(
      T0 + 2 * MATCH_VOICE_POLL_INTERVAL_MS,
    )
    const late = T0 + MATCH_VOICE_SLOW_POLL_AFTER_MS + 1000
    expect(await pollMatchVoice(env, 'lobby-1', late)).toBe(late + MATCH_VOICE_SLOW_POLL_INTERVAL_MS)
    expect(await pollMatchVoice(env, 'lobby-1', late + 30_000)).toBe(late + MATCH_VOICE_SLOW_POLL_INTERVAL_MS)
    discord.voice.set(P[1]!, { channel_id: GENERAL_VOICE, mute: false })
    await pollMatchVoice(env, 'lobby-1', late + MATCH_VOICE_SLOW_POLL_INTERVAL_MS)
    const target = discord.matchChannels().find(channel => overwriteFor(channel, P[1]!))!
    expect(discord.voice.get(P[1]!)?.channel_id).toBe(target.id)
  })

  test('moves the permissions from a replaced player to the substitute', async () => {
    connect(P[0]!)
    await syncMatchVoice(env, teamInput(), T0)
    discord.voice.set(SUB, { channel_id: GENERAL_VOICE, mute: false })
    const slots = [SUB, P[1]!, P[2]!, P[3]!]
    await syncMatchVoice(env, teamInput({ phase: 'active', players: matchVoicePlayers('2v2', slots) }), T0 + 60_000)
    const channel = discord.matchChannels().find(candidate => overwriteFor(candidate, SUB))!
    expect(overwriteFor(channel, P[0]!)).toBeUndefined()
    expect(discord.voice.get(SUB)?.channel_id).toBe(channel.id)
  })

  test('keeps the previous grant until Discord accepts a revoke, even when creating another room', async () => {
    connect(P[0]!)
    const playerId = P[0]!
    const input = (room: string) => teamInput({ players: [{ playerId, room }] })
    await syncMatchVoice(env, input('team:0'), T0)
    discord.deny.add('DELETE /channels/:id/permissions/:id')
    await syncMatchVoice(env, input('team:1'), T0 + 1000)
    const [first, second] = discord.matchChannels()
    const grant = () => sqlite.query('SELECT channel_id FROM match_voice_grants').get()
    expect(grant()).toEqual({ channel_id: first!.id })
    expect(overwriteFor(first, playerId)).toBeDefined()
    expect(overwriteFor(second, playerId)).toBeUndefined()
    discord.deny.clear()
    await runMatchVoiceMaintenance(env, T0 + 65_000)
    expect(overwriteFor(first, playerId)).toBeUndefined()
    expect(overwriteFor(second, playerId)).toBeDefined()
    expect(grant()).toEqual({ channel_id: second!.id })
  })

  test('keeps category member permissions and direct denies through grants and lobby cleanup', async () => {
    connect(P[0]!)
    const denied = { id: P[0]!, type: 1, allow: '2048', deny: String(1n << 22n) }
    const other = { id: P[1]!, type: 1, allow: '4096', deny: '0' }
    discord.channels.get(CATEGORY)!.permission_overwrites.push(denied, other)
    await syncMatchVoice(env, teamInput(), T0)
    const [team] = discord.matchChannels()
    expect(overwriteFor(team, P[0]!)).toEqual({ ...denied, allow: String(2048n | 1024n | (1n << 20n)) })
    expect(overwriteFor(team, P[1]!)?.allow).toBe(String(4096n | PLAYER_VOICE_PERMISSIONS))
    discord.deny.add('PUT /channels/:id/permissions/:id')
    await syncMatchVoice(env, teamInput({ phase: 'open', epoch: null }), T0 + 1000)
    expect(overwriteFor(team, P[1]!)).not.toEqual(other)
    discord.deny.clear()
    await runMatchVoiceMaintenance(env, T0 + 1000 + MATCH_VOICE_RECHECK_MS)
    expect(overwriteFor(team, P[0]!)).toEqual(denied)
    expect(overwriteFor(team, P[1]!)).toEqual(other)
    expect(sqlite.query('SELECT * FROM match_voice_grants').all()).toEqual([])
    await syncMatchVoice(env, teamInput({ epoch: 'match-1:2' }), T0 + 3000)
    expect(overwriteFor(team, P[1]!)?.allow).toBe(String(4096n | PLAYER_VOICE_PERMISSIONS))
  })

  test('never retries or grants on a channel whose creation was ambiguous', async () => {
    connect(P[0]!)
    discord.ambiguousCreate = true
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const input = teamInput({ players: [{ playerId: P[0]!, room: 'all' }] })
      await syncMatchVoice(env, input, T0)
      await runMatchVoiceMaintenance(env, T0 + 60_000)
      expect(discord.matchChannels()).toHaveLength(1)
      expect(overwriteFor(discord.matchChannels()[0], P[0]!)).toBeUndefined()
      expect(sqlite.query('SELECT * FROM match_voice_grants').all()).toEqual([])
    } finally {
      errors.mockRestore()
    }
  })

  test('deletes a newly created channel when recording it fails', async () => {
    connect(P[0]!)
    sqlite.exec(
      "CREATE TEMP TRIGGER fail_record BEFORE INSERT ON match_voice_channels BEGIN SELECT RAISE(FAIL, 'test'); END",
    )
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await syncMatchVoice(env, teamInput(), T0)
      expect(discord.calls).toContain(`POST /guilds/${GUILD}/channels`)
      expect(discord.matchChannels()).toHaveLength(0)
      expect(sqlite.query('SELECT * FROM match_voice_grants').all()).toEqual([])
      expect(sqlite.query('SELECT * FROM match_voice_names').all()).toEqual([])
    } finally {
      sqlite.exec('DROP TRIGGER fail_record')
      errors.mockRestore()
    }
  })

  test('keeps the channels when the match goes back to the lobby and reuses them for the next draft', async () => {
    connectTeams()
    await syncMatchVoice(env, teamInput(), T0)
    const ids = discord
      .matchChannels()
      .map(channel => channel.id)
      .sort()
    await syncMatchVoice(env, teamInput({ phase: 'open', epoch: null }), T0 + 1000)
    await runMatchVoiceMaintenance(env, T0 + 2000)
    expect(
      discord
        .matchChannels()
        .map(channel => channel.id)
        .sort(),
    ).toEqual(ids)
    discord.voice.set(P[3]!, { channel_id: GENERAL_VOICE, mute: false })
    await syncMatchVoice(env, teamInput({ epoch: 'match-1:2' }), T0 + 3000)
    expect(
      discord
        .matchChannels()
        .map(channel => channel.id)
        .sort(),
    ).toEqual(ids)
    expect(ids).toContain(discord.voice.get(P[3]!)!.channel_id)
  })

  test('after the match, undoes player mutes, reports to the mod log and deletes empty channels', async () => {
    connectTeams()
    await syncMatchVoice(env, teamInput(), T0)
    await syncMatchVoice(env, teamInput({ phase: 'active' }), T0 + 1000)
    const [teamA] = discord.matchChannels()
    const muter = teamA!.permission_overwrites.find(overwrite => overwrite.type === 1)!.id
    discord.voice.set(P[3]!, { channel_id: GENERAL_VOICE, mute: true })
    discord.voice.set(muter, { channel_id: teamA!.id, mute: false })
    discord.audit.push(
      {
        id: snowflake(T0 + 1000),
        user_id: muter,
        target_id: P[3]!,
        action_type: 24,
        changes: [{ key: 'mute', new_value: true }],
      },
      {
        id: snowflake(T0 + 2000),
        user_id: muter,
        target_id: OUTSIDER,
        action_type: 24,
        changes: [{ key: 'mute', new_value: true }],
      },
      { id: snowflake(T0 + 3000), user_id: muter, action_type: 26, options: { count: '2', channel_id: teamA!.id } },
      {
        id: snowflake(T0 + 4000),
        user_id: OUTSIDER,
        target_id: P[0]!,
        action_type: 24,
        changes: [{ key: 'mute', new_value: true }],
      },
    )

    await syncMatchVoice(env, teamInput({ phase: 'reported', epoch: null }), T0 + 60_000)

    expect(discord.voice.get(P[3]!)?.mute).toBe(false)
    expect(discord.matchChannels()).toHaveLength(2)
    expect(discord.matchChannels().every(channel => channel.permission_overwrites.every(o => o.type === 0))).toBe(true)
    const note = discord.messages.find(message => message.channelId === MOD_LOG)!.content
    expect(note).toContain(`<@${muter}> muted <@${P[3]}>. Unmuted.`)
    expect(note).toContain(`<@${muter}> muted <@${OUTSIDER}>. The bot will check again when they join voice.`)
    expect(note).toContain(`<@${muter}> moved 2 members.`)
    expect(note).not.toContain(`<@${OUTSIDER}> muted`)
    expect(await getMatchVoiceLinks(env.KV, 'lobby-1')).toBeNull()

    discord.voice.clear()
    await runMatchVoiceMaintenance(env, T0 + 5 * 60_000)
    expect(discord.matchChannels()).toHaveLength(0)
    expect(discord.messages.filter(message => message.channelId === MOD_LOG)).toHaveLength(1)
  })

  test('leaves mutes set by players who are moderators', async () => {
    connectTeams()
    await addModRole(env.KV, GUILD, MOD_ROLE)
    await syncMatchVoice(env, teamInput(), T0)
    await syncMatchVoice(env, teamInput({ phase: 'active' }), T0 + 1000)
    discord.members.set(P[0]!, [MOD_ROLE])
    discord.members.set(P[1]!, [ADMIN_ROLE])
    for (const target of [OUTSIDER, SUB, P[3]!]) discord.voice.set(target, { channel_id: GENERAL_VOICE, mute: true })
    const mute = (ms: number, actor: string, target: string) => ({
      id: snowflake(T0 + ms),
      user_id: actor,
      target_id: target,
      action_type: 24,
      changes: [{ key: 'mute', new_value: true }],
    })
    discord.audit.push(mute(1000, P[0]!, OUTSIDER), mute(2000, P[1]!, SUB), mute(3000, P[2]!, P[3]!))

    await syncMatchVoice(env, teamInput({ phase: 'reported', epoch: null }), T0 + 60_000)

    expect(discord.voice.get(OUTSIDER)?.mute).toBe(true)
    expect(discord.voice.get(SUB)?.mute).toBe(true)
    expect(discord.voice.get(P[3]!)?.mute).toBe(false)
    const note = discord.messages.find(message => message.channelId === MOD_LOG)!.content
    expect(note).toContain(`<@${P[2]}> muted <@${P[3]}>. Unmuted.`)
    expect(note).not.toContain(`<@${P[0]}> muted`)
    expect(note).not.toContain(`<@${P[1]}> muted`)
    expect(sqlite.query('SELECT count(*) AS count FROM match_voice_unmutes').get()).toEqual({ count: 0 })
  })

  test('deletes the channels at the deadline even when players stay in them', async () => {
    connectTeams()
    await syncMatchVoice(env, teamInput(), T0)
    await syncMatchVoice(env, teamInput({ phase: 'active' }), T0 + 1000)
    const [teamA] = discord.matchChannels()
    discord.voice.set(P[0]!, { channel_id: teamA!.id, mute: false })
    await syncMatchVoice(env, teamInput({ phase: 'cancelled', epoch: null }), T0 + 60_000)
    expect(discord.matchChannels()).toHaveLength(2)
    await runMatchVoiceMaintenance(env, T0 + 60_000 + MATCH_VOICE_DELETE_DEADLINE_MS)
    expect(discord.matchChannels()).toHaveLength(0)
  })

  test('retries an unmute until the member joins voice, unless someone changed their mute since', async () => {
    connectTeams()
    await syncMatchVoice(env, teamInput(), T0)
    await syncMatchVoice(env, teamInput({ phase: 'active' }), T0 + 1000)
    discord.audit.push(
      {
        id: snowflake(T0 + 1000),
        user_id: P[0]!,
        target_id: OUTSIDER,
        action_type: 24,
        changes: [{ key: 'mute', new_value: true }],
      },
      {
        id: snowflake(T0 + 1500),
        user_id: P[0]!,
        target_id: SUB,
        action_type: 24,
        changes: [{ key: 'mute', new_value: true }],
      },
    )
    await syncMatchVoice(env, teamInput({ phase: 'reported', epoch: null }), T0 + 60_000)

    const later = T0 + 60_000 + MATCH_VOICE_UNMUTE_RETRY_MS
    discord.voice.set(OUTSIDER, { channel_id: GENERAL_VOICE, mute: true })
    discord.voice.set(SUB, { channel_id: GENERAL_VOICE, mute: true })
    discord.audit.push({
      id: snowflake(T0 + 120_000),
      user_id: MOD_ROLE,
      target_id: SUB,
      action_type: 24,
      changes: [{ key: 'mute', new_value: true }],
    })
    await retryPendingUnmutes(env, later)
    expect(discord.voice.get(OUTSIDER)?.mute).toBe(false)
    expect(discord.voice.get(SUB)?.mute).toBe(true)
    expect(sqlite.query('SELECT count(*) AS count FROM match_voice_unmutes').get()).toEqual({ count: 0 })
  })

  test('only considers moderation during a confirmed grant and before the match ended', async () => {
    connectTeams()
    await syncMatchVoice(env, teamInput(), T0)
    const players = matchVoicePlayers('2v2', [SUB, ...P.slice(1)])
    await syncMatchVoice(env, teamInput({ players }), T0 + 2000)
    for (const [i, actor, time] of [
      [0, P[0]!, 3000],
      [1, SUB, 1000],
      [2, SUB, 5000],
      [3, P[2]!, -1000],
    ] as const) {
      discord.voice.set(P[i]!, { channel_id: GENERAL_VOICE, mute: true })
      discord.audit.push({
        id: snowflake(T0 + time),
        user_id: actor,
        target_id: P[i]!,
        action_type: 24,
        changes: [{ key: 'mute', new_value: true }],
      })
    }
    await syncMatchVoice(env, teamInput({ phase: 'reported', epoch: null }), T0 + 4000)
    expect(P.every(id => discord.voice.get(id)?.mute)).toBe(true)
    expect(discord.messages).toEqual([])
  })

  test.each(['missing', 'wrong actor', 'unmuted', 'incomplete', 'now moderator', 'truncated'])(
    'does not unmute on retry when audit evidence is unsafe: %s',
    async reason => {
      connect(P[0]!)
      await syncMatchVoice(env, teamInput(), T0)
      const mute = {
        id: snowflake(T0 + 1000),
        user_id: P[0]!,
        target_id: SUB,
        action_type: 24,
        changes: [{ key: 'mute', new_value: true }],
      }
      discord.audit.push(mute)
      await syncMatchVoice(env, teamInput({ phase: 'reported', epoch: null }), T0 + 2000)
      expect(sqlite.query('SELECT * FROM match_voice_unmutes').all()).toHaveLength(1)
      discord.voice.set(SUB, { channel_id: GENERAL_VOICE, mute: true })
      if (reason === 'missing') discord.audit = []
      if (reason === 'wrong actor') mute.user_id = OWNER
      if (reason === 'unmuted') mute.changes[0]!.new_value = false
      if (reason === 'incomplete') discord.audit.push({ ...mute, id: snowflake(T0 + 3000), changes: [] })
      if (reason === 'now moderator') discord.members.set(P[0]!, [ADMIN_ROLE])
      if (reason === 'truncated')
        for (let i = 0; i < 100; i++) discord.audit.push({ ...mute, id: snowflake(T0 + 3000 + i), target_id: OUTSIDER })
      await retryPendingUnmutes(env, T0 + 2000 + MATCH_VOICE_UNMUTE_RETRY_MS)
      expect(discord.voice.get(SUB)?.mute).toBe(true)
    },
  )

  test('a missing permission never throws and posts one note to the mod log', async () => {
    connect(P[0]!)
    discord.deny.add('POST /guilds/:id/channels')
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const result = await syncMatchVoice(env, teamInput(), T0)
      await syncMatchVoice(env, teamInput({ sessionId: 'lobby-2' }), T0)
      expect(result.links).toBeNull()
      const notes = discord.messages.filter(message => message.channelId === MOD_LOG)
      expect(notes).toHaveLength(1)
      expect(notes[0]!.content).toContain('Manage Channels')
    } finally {
      errors.mockRestore()
    }
  })

  test('moves players already in voice before players who are not in voice are granted', async () => {
    connectTeams()
    matchVoiceDeps.discordTimeoutMs = 10_000
    let release = () => {}
    const held = new Promise<void>(resolve => {
      release = resolve
    })
    discord.intercept = (method, path) => (method === 'PUT' && path.endsWith(`/permissions/${P[1]}`) ? held : undefined)
    const sync = syncMatchVoice(env, teamInput(), T0)
    for (let wait = 0; wait < 400 && discord.voice.get(P[0]!)?.channel_id === GENERAL_VOICE; wait++) await Bun.sleep(5)
    const [teamA] = discord.matchChannels().filter(channel => overwriteFor(channel, P[0]!))
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(teamA!.id)
    expect(discord.calls).toContain(`PUT /channels/${teamA!.id}/permissions/${P[1]}`)
    expect(overwriteFor(teamA, P[1]!)).toBeUndefined()
    release()
    await sync
    expect(overwriteFor(teamA, P[1]!)?.allow).toBe(PLAYER_VOICE_PERMISSIONS.toString())
    expect(discord.voice.get(P[2]!)?.channel_id).not.toBe(GENERAL_VOICE)
  })

  test('a rate limited grant or move is sent again after the wait', async () => {
    connect(P[0]!)
    const limited = new Set<string>()
    discord.intercept = (method, path) => {
      const kind =
        method === 'PUT' && path.endsWith(`/permissions/${P[0]}`)
          ? 'grant'
          : method === 'PATCH' && path === `/guilds/${GUILD}/members/${P[0]}`
            ? 'move'
            : null
      if (!kind || limited.has(kind)) return undefined
      limited.add(kind)
      return new Response(JSON.stringify({ message: 'rate limited', retry_after: 0.01, global: false }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    await syncMatchVoice(env, teamInput(), T0)
    expect([...limited].sort()).toEqual(['grant', 'move'])
    const [teamA] = discord.matchChannels().filter(channel => overwriteFor(channel, P[0]!))
    expect(overwriteFor(teamA, P[0]!)?.allow).toBe(PLAYER_VOICE_PERMISSIONS.toString())
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(teamA!.id)
    expect(discord.calls.filter(call => call === `PATCH /guilds/${GUILD}/members/${P[0]}`)).toHaveLength(2)
  })

  test('grants refused at the same time post one note to the mod log', async () => {
    connectTeams()
    discord.deny.add('PUT /channels/:id/permissions/:id')
    await syncMatchVoice(env, teamInput(), T0)
    expect(discord.calls.filter(call => call.startsWith('PUT /channels/')).length).toBeGreaterThanOrEqual(4)
    expect(discord.messages.filter(message => message.channelId === MOD_LOG)).toHaveLength(1)
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(GENERAL_VOICE)
  })

  test('the cron ends a session whose match is gone and cleans it up', async () => {
    connect(P[0]!)
    await syncMatchVoice(env, teamInput(), T0)
    discord.voice.clear()
    await runMatchVoiceMaintenance(env, T0 + 11 * 60_000)
    expect(discord.matchChannels()).toHaveLength(0)
    expect(sqlite.query('SELECT state FROM match_voice_sessions').get()).toEqual({ state: 'done' })
  })
})
describe('server War channels', () => {
  const held = (sessionId = 'lobby-1') =>
    Object.fromEntries(
      (
        sqlite
          .query('SELECT room, channel_id FROM match_voice_channels WHERE session_id = ? AND deleted_at IS NULL')
          .all(sessionId) as { room: string; channel_id: string }[]
      ).map(row => [row.room, discord.channelName(row.channel_id)]),
    )
  const voiceStateCalls = () => discord.calls.filter(call => call.includes('/voice-states/'))
  const second = (players = matchVoicePlayers('2v2', Q)) =>
    teamInput({ sessionId: 'lobby-2', matchId: 'match-2', epoch: 'match-2:1', players })

  test('borrows the lowest empty War channel that no other match holds, without creating one', async () => {
    const [war1, war2, war3, war4] = discord.addPool(1, 2, 3, 4, 5)
    connect(Q[0]!)
    await syncMatchVoice(env, second(matchVoicePlayers('1v1', Q.slice(0, 2))), T0)
    expect(held('lobby-2')).toEqual({ all: 'War 1' })
    expect(discord.voice.get(Q[0]!)?.channel_id).toBe(war1)
    discord.strangers.set(STRANGERS[0]!, war2!)
    connectTeams()
    await syncMatchVoice(env, teamInput(), T0 + 20_000)
    expect(held()).toEqual({ 'team:0': 'War 3', 'team:1': 'War 4' })
    expect(discord.matchChannels()).toEqual([])
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(war3)
    expect(discord.voice.get(P[2]!)?.channel_id).toBe(war4)
    expect(overwriteFor(discord.channels.get(war3!), P[1]!)?.allow).toBe(PLAYER_VOICE_PERMISSIONS.toString())
    expect(voiceStateCalls()).toEqual([])
    expect(discord.gateway.identifies).toBe(2)
    expect(teamFieldValues()).toEqual([
      `1. <@${P[0]}>\n2. <@${P[1]}>\n<#${war3}>`,
      `1. <@${P[2]}>\n2. <@${P[3]}>\n<#${war4}>`,
    ])
  })

  test('a team keeps the War channel it mostly fills; other people there stay or go to their own room', async () => {
    const [war1, war9] = discord.addPool(1, 9)
    for (const playerId of P.slice(0, 3)) connect(playerId, war9)
    connect(P[3]!)
    connect(Q[0]!, war9)
    discord.strangers.set(STRANGERS[0]!, war9!)
    await syncMatchVoice(env, teamInput({ mode: '4v4', players: matchVoicePlayers('4v4', [...P, ...Q]) }), T0)
    expect(held()).toEqual({ 'team:0': 'War 9', 'team:1': 'War 1' })
    expect(P.map(playerId => discord.voice.get(playerId)?.channel_id)).toEqual([war9, war9, war9, war9])
    expect(discord.voice.get(Q[0]!)?.channel_id).toBe(war1)
    expect(discord.strangers.get(STRANGERS[0]!)).toBe(war9)
    expect(overwriteFor(discord.channels.get(war9!), STRANGERS[0]!)).toBeUndefined()
    expect(discord.matchChannels()).toEqual([])
  })

  test('one player alone with other people does not claim their War channel', async () => {
    const [war1, war2] = discord.addPool(1, 2)
    connect(P[0]!, war1)
    for (const id of STRANGERS) discord.strangers.set(id, war1!)
    await syncMatchVoice(env, teamInput(), T0)
    expect(held()).toEqual({ 'team:0': 'War 2' })
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(war2)
  })

  test('when both teams have as many players in a channel, Team A keeps it', async () => {
    const [war1, , war3] = discord.addPool(1, 2, 3)
    connect(P[0]!, war3)
    connect(P[2]!, war3)
    await syncMatchVoice(env, teamInput(), T0)
    expect(held()).toEqual({ 'team:0': 'War 3', 'team:1': 'War 1' })
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(war3)
    expect(discord.voice.get(P[2]!)?.channel_id).toBe(war1)
  })

  test('a duel uses the War channel both players are already in', async () => {
    const [, war2] = discord.addPool(1, 2)
    connect(P[0]!, war2)
    connect(P[1]!, war2)
    discord.strangers.set(STRANGERS[0]!, war2!)
    await syncMatchVoice(env, teamInput({ mode: '1v1', players: matchVoicePlayers('1v1', P.slice(0, 2)) }), T0)
    expect(held()).toEqual({ all: 'War 2' })
    expect(discord.calls.filter(call => /^PATCH \/guilds\/\d+\/members\//.test(call))).toEqual([])
    expect(overwriteFor(discord.channels.get(war2!), P[1]!)).toBeDefined()
  })

  test('drafts that start together borrow different channels and share one snapshot', async () => {
    discord.addPool(1, 2, 3, 4)
    connectTeams()
    connect(Q[0]!)
    connect(Q[2]!)
    await Promise.all([syncMatchVoice(env, teamInput(), T0), syncMatchVoice(env, second(), T0 + 1000)])
    const names = [...Object.values(held()), ...Object.values(held('lobby-2'))].sort()
    expect(names).toEqual(['War 1', 'War 2', 'War 3', 'War 4'])
    expect(discord.matchChannels()).toEqual([])
    expect(discord.gateway.identifies).toBe(1)
    expect(voiceStateCalls()).toEqual([])
  })

  test('reuses a snapshot for a few seconds, then reads voice again', async () => {
    discord.addPool(1, 2, 3, 4, 5, 6)
    connectTeams()
    connect(Q[0]!)
    connect(Q[2]!)
    await syncMatchVoice(env, teamInput(), T0)
    await syncMatchVoice(env, second(), T0 + 3000)
    expect(discord.gateway.identifies).toBe(1)
    expect(held('lobby-2')).toEqual({ 'team:0': 'War 3', 'team:1': 'War 4' })
    connect(SUB)
    await syncMatchVoice(
      env,
      teamInput({
        sessionId: 'lobby-3',
        matchId: 'match-3',
        epoch: 'match-3:1',
        players: [{ playerId: SUB, room: 'all' }],
      }),
      T0 + 20_000,
    )
    expect(discord.gateway.identifies).toBe(2)
    expect(held('lobby-3')).toEqual({ all: 'War 5' })
    expect(voiceStateCalls()).toEqual([])
  })

  test.each(['few session starts', 'long backoff', 'stopped after a refused connection'])(
    'when the gateway is out for a while, reads player voice states and creates extra channels: %s',
    async reason => {
      const [war1, war2] = discord.addPool(1, 2)
      discord.strangers.set(STRANGERS[0]!, war1!)
      connectTeams()
      if (reason === 'few session starts') discord.gateway.remaining = 50
      if (reason !== 'few session starts')
        sqlite.run(
          'INSERT INTO match_voice_gateway (id, holder, lease_until, identified_at, blocked_until, blocked_kind) VALUES (1, NULL, 0, 0, ?, ?)',
          reason === 'long backoff' ? [T0 + 10 * 60_000, 'backoff'] : [T0 + 6 * 60 * 60_000, 'fatal'],
        )
      await syncMatchVoice(env, teamInput(), T0)
      expect(voiceStateCalls()).toHaveLength(4)
      expect(held()).toEqual({ 'team:0': 'War 3', 'team:1': 'War 4' })
      expect(discord.matchChannels().map(channel => channel.name)).toEqual(['War 3', 'War 4'])
      expect([war1, war2]).not.toContain(discord.voice.get(P[0]!)?.channel_id)
      expect([war1, war2]).not.toContain(discord.voice.get(P[2]!)?.channel_id)
      expect(discord.channels.get(war1!)!.permission_overwrites).toEqual([])
      expect(discord.gateway.identifies).toBe(0)
      expect(discord.calls.filter(call => call === 'GET /gateway/bot')).toHaveLength(
        reason === 'few session starts' ? 1 : 0,
      )
    },
  )

  test.each(['timeout', 'busy'])(
    'when the gateway is only briefly limited, waits for the next snapshot instead of creating channels: %s',
    async reason => {
      const [war1, war2, war3] = discord.addPool(1, 2, 3)
      discord.strangers.set(STRANGERS[0]!, war1!)
      connectTeams()
      if (reason === 'timeout') discord.gateway.hang = true
      if (reason === 'busy')
        sqlite.run(
          "INSERT INTO match_voice_gateway (id, holder, lease_until, identified_at) VALUES (1, 'other', ?, ?)",
          [T0 + 5000, T0 - 100],
        )
      const result = await syncMatchVoice(env, teamInput(), T0)
      expect(held()).toEqual({})
      expect(discord.matchChannels()).toEqual([])
      expect(result.pollAt).toBe(reason === 'timeout' ? T0 + 30_000 : T0 + 5000)
      discord.gateway.hang = false
      let at = result.pollAt!
      for (let i = 0; i < 3 && !Object.keys(held()).length; i++) at = (await pollMatchVoice(env, 'lobby-1', at)) ?? at
      expect(held()).toEqual({ 'team:0': 'War 2', 'team:1': 'War 3' })
      expect(discord.matchChannels()).toEqual([])
      expect(discord.voice.get(P[0]!)?.channel_id).toBe(war2)
      expect(discord.voice.get(P[2]!)?.channel_id).toBe(war3)
    },
  )
  test('a lobby going back to open gives its War channels back, and a redraft reclaims them', async () => {
    const [war1, war2] = discord.addPool(1, 2, 3)
    connectTeams()
    await syncMatchVoice(env, teamInput(), T0)
    expect(held()).toEqual({ 'team:0': 'War 1', 'team:1': 'War 2' })
    await syncMatchVoice(env, teamInput({ phase: 'open', epoch: null }), T0 + 1000)
    expect(held()).toEqual({})
    expect(sqlite.query('SELECT * FROM match_voice_grants').all()).toEqual([])
    expect(overwriteFor(discord.channels.get(war1!), P[0]!)).toBeUndefined()
    expect(discord.channels.get(war1!)?.name).toBe('War 1')
    await runMatchVoiceMaintenance(env, T0 + 2000)
    expect(held()).toEqual({})

    connect(P[1]!)
    await syncMatchVoice(env, teamInput({ epoch: 'match-1:2' }), T0 + 30_000)
    expect(held()).toEqual({ 'team:0': 'War 1', 'team:1': 'War 2' })
    expect(discord.gateway.identifies).toBe(2)
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(war1)
    expect(discord.voice.get(P[1]!)?.channel_id).toBe(war1)
    expect(discord.voice.get(P[2]!)?.channel_id).toBe(war2)
    expect(discord.matchChannels()).toEqual([])
  })

  test('another draft can borrow a War channel while the first lobby is back to open', async () => {
    discord.addPool(1)
    connect(P[0]!)
    await syncMatchVoice(env, teamInput({ players: [{ playerId: P[0]!, room: 'all' }] }), T0)
    expect(held()).toEqual({ all: 'War 1' })
    discord.voice.clear()
    await syncMatchVoice(
      env,
      teamInput({ phase: 'open', epoch: null, players: [{ playerId: P[0]!, room: 'all' }] }),
      T0 + 1000,
    )
    connect(Q[0]!)
    await syncMatchVoice(env, second([{ playerId: Q[0]!, room: 'all' }]), T0 + 20_000)
    expect(held('lobby-2')).toEqual({ all: 'War 1' })
    expect(discord.matchChannels()).toEqual([])
  })

  test('creates an extra channel only when no War channel is free, and deletes only that one', async () => {
    const [war1] = discord.addPool(1)
    const pool = discord.channels.get(war1!)!
    const own = { id: P[0]!, type: 1, allow: '2048', deny: '0' }
    pool.permission_overwrites.push(
      { id: MOD_ROLE, type: 0, allow: '1024', deny: '0' },
      { id: OUTSIDER, type: 1, allow: '0', deny: '1024' },
      own,
    )
    const sorted = (overwrites: FakeChannel['permission_overwrites']) =>
      [...overwrites].sort((a, b) => a.id.localeCompare(b.id))
    const before = sorted(pool.permission_overwrites)
    connectTeams()
    await syncMatchVoice(env, teamInput(), T0)
    expect(held()).toEqual({ 'team:0': 'War 1', 'team:1': 'War 2' })
    expect(discord.matchChannels().map(channel => channel.name)).toEqual(['War 2'])
    expect(overwriteFor(pool, P[0]!)?.allow).toBe(String(2048n | PLAYER_VOICE_PERMISSIONS))
    expect(overwriteFor(pool, P[1]!)?.allow).toBe(PLAYER_VOICE_PERMISSIONS.toString())

    await syncMatchVoice(env, teamInput({ phase: 'reported', epoch: null }), T0 + 60_000)
    expect(sorted(pool.permission_overwrites)).toEqual(before)
    expect(held()).toEqual({ 'team:1': 'War 2' })
    discord.voice.clear()
    await runMatchVoiceMaintenance(env, T0 + 5 * 60_000)
    expect(discord.matchChannels()).toEqual([])
    expect(discord.channels.get(war1!)?.name).toBe('War 1')
    expect(discord.calls.filter(call => /^(PATCH|DELETE) \/channels\/\d+$/.test(call) && call.endsWith(war1!))).toEqual(
      [],
    )
    expect(sqlite.query('SELECT state FROM match_voice_sessions').get()).toEqual({ state: 'done' })
  })

  test('the category limit counts War channels, so a full category waits instead of creating', async () => {
    discord.addPool(1)
    for (let n = 1; n <= 49; n++) discord.addChannel(`Lounge ${n}`, CATEGORY)
    connectTeams()
    const result = await syncMatchVoice(env, teamInput(), T0)
    expect(held()).toEqual({ 'team:0': 'War 1' })
    expect(discord.matchChannels()).toEqual([])
    expect(result.pollAt).toBeGreaterThan(T0 + MATCH_VOICE_POLL_INTERVAL_MS)
  })

  test('a later poll borrows a channel for a team that joins voice after the draft started', async () => {
    const [war1, war2] = discord.addPool(1, 2)
    connect(P[0]!)
    await syncMatchVoice(env, teamInput(), T0)
    expect(held()).toEqual({ 'team:0': 'War 1' })
    connect(P[2]!, war2)
    connect(P[3]!, war2)
    // A draft opens at most one gateway connection a minute, so the team waits for the next one.
    expect(await pollMatchVoice(env, 'lobby-1', T0 + MATCH_VOICE_POLL_INTERVAL_MS)).toBe(T0 + 60_000)
    expect(held()).toEqual({ 'team:0': 'War 1' })
    expect(discord.matchChannels()).toEqual([])
    expect(discord.gateway.identifies).toBe(1)
    await pollMatchVoice(env, 'lobby-1', T0 + 60_000)
    expect(held()).toEqual({ 'team:0': 'War 1', 'team:1': 'War 2' })
    expect(discord.gateway.identifies).toBe(2)
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(war1)
  })
  test("a War channel another match just gave back never keeps that match's permissions as the player's own", async () => {
    const [war1, war2] = discord.addPool(1, 2)
    discord.strangers.set(STRANGERS[0]!, war2!)
    connect(P[0]!)
    const solo = (sessionId: string, matchId: string, overrides: Partial<MatchVoiceInput> = {}) =>
      teamInput({
        sessionId,
        matchId,
        epoch: `${matchId}:1`,
        players: [{ playerId: P[0]!, room: 'all' }],
        ...overrides,
      })
    await syncMatchVoice(env, solo('lobby-2', 'match-2'), T0)
    expect(held('lobby-2')).toEqual({ all: 'War 1' })
    await syncMatchVoice(env, solo('lobby-2', 'match-2', { phase: 'reported', epoch: null }), T0 + 20_000)
    await syncMatchVoice(env, solo('lobby-1', 'match-1'), T0 + 20_000)
    expect(held('lobby-2')).toEqual({})
    expect(held()).toEqual({ all: 'War 1' })
    expect(overwriteFor(discord.channels.get(war1!), P[0]!)?.allow).toBe(PLAYER_VOICE_PERMISSIONS.toString())
    await syncMatchVoice(env, solo('lobby-1', 'match-1', { phase: 'reported', epoch: null }), T0 + 60_000)
    expect(overwriteFor(discord.channels.get(war1!), P[0]!)).toBeUndefined()
  })

  test("keeps a moderator's change to a player's War channel permissions during and after the match", async () => {
    const [war1] = discord.addPool(1, 2)
    const pool = discord.channels.get(war1!)!
    pool.permission_overwrites.push({ id: P[0]!, type: 1, allow: '2048', deny: '0' })
    connect(P[0]!)
    await syncMatchVoice(env, teamInput(), T0)
    expect(held()).toEqual({ 'team:0': 'War 1' })
    const mine = overwriteFor(pool, P[0]!)!
    expect(mine.allow).toBe(String(2048n | PLAYER_VOICE_PERMISSIONS))
    const blockConnect = String(1n << 20n)
    mine.deny = blockConnect
    await syncMatchVoice(env, teamInput({ phase: 'active' }), T0 + 1000)
    expect(overwriteFor(pool, P[0]!)?.deny).toBe(blockConnect)
    await syncMatchVoice(env, teamInput({ phase: 'reported', epoch: null }), T0 + 60_000)
    expect(overwriteFor(pool, P[0]!)).toEqual({ id: P[0]!, type: 1, allow: '2048', deny: blockConnect })
  })

  test('a deleted category does not stop cleanup, and War channels are still given back', async () => {
    const [war1] = discord.addPool(1)
    connectTeams()
    await syncMatchVoice(env, teamInput(), T0)
    expect(held()).toEqual({ 'team:0': 'War 1', 'team:1': 'War 2' })
    const [created] = discord.matchChannels()
    // Grants saved before grants recorded what the bot wrote fall back to the category's permissions.
    sqlite.run('UPDATE match_voice_grants SET base = NULL, applied = NULL WHERE channel_id = ?', [created!.id])
    discord.channels.delete(CATEGORY)
    await syncMatchVoice(env, teamInput({ phase: 'reported', epoch: null }), T0 + 60_000)
    expect(held()).toEqual({ 'team:1': 'War 2' })
    expect(discord.channels.get(war1!)!.permission_overwrites).toEqual([])
    expect(created!.permission_overwrites.filter(overwrite => overwrite.type === 1)).toEqual([])
    expect(sqlite.query('SELECT * FROM match_voice_grants').all()).toEqual([])
    discord.voice.clear()
    await runMatchVoiceMaintenance(env, T0 + 5 * 60_000)
    expect(discord.channels.has(created!.id)).toBe(false)
    expect(sqlite.query('SELECT state FROM match_voice_sessions').get()).toEqual({ state: 'done' })
  })

  test('a War channel the server deleted during the match counts as cleaned up', async () => {
    const [war1] = discord.addPool(1, 2)
    connectTeams()
    await syncMatchVoice(env, teamInput(), T0)
    discord.channels.delete(war1!)
    await syncMatchVoice(env, teamInput({ phase: 'reported', epoch: null }), T0 + 60_000)
    expect(held()).toEqual({})
    expect(sqlite.query('SELECT * FROM match_voice_grants').all()).toEqual([])
    expect(sqlite.query('SELECT state FROM match_voice_sessions').get()).toEqual({ state: 'done' })
  })
  test('the cron cleans up holds and grants that a finished session still has', async () => {
    const [war1] = discord.addPool(1)
    connect(P[0]!)
    await syncMatchVoice(env, teamInput(), T0)
    expect(held()).toEqual({ 'team:0': 'War 1' })
    sqlite.run("UPDATE match_voice_sessions SET state = 'done'")
    discord.voice.clear()
    await runMatchVoiceMaintenance(env, T0 + 60_000)
    expect(held()).toEqual({})
    expect(discord.channels.get(war1!)!.permission_overwrites).toEqual([])
    expect(sqlite.query('SELECT * FROM match_voice_grants').all()).toEqual([])
    expect(sqlite.query('SELECT state FROM match_voice_sessions').get()).toEqual({ state: 'done' })
  })

  test('six idle hours keep borrowed War channels while players are still in them', async () => {
    sqlite.run("INSERT INTO matches (id, game_mode, status, created_at) VALUES ('long-game', '2v2', 'active', ?)", [T0])
    const [war1] = discord.addPool(1, 2)
    connect(P[0]!)
    await syncMatchVoice(env, teamInput({ matchId: 'long-game' }), T0)
    expect(held()).toEqual({ 'team:0': 'War 1' })
    await runMatchVoiceMaintenance(env, T0 + 7 * 60 * 60_000)
    expect(held()).toEqual({ 'team:0': 'War 1' })
    expect(overwriteFor(discord.channels.get(war1!), P[0]!)).toBeDefined()
    discord.voice.clear()
    await runMatchVoiceMaintenance(env, T0 + 8 * 60 * 60_000)
    expect(held()).toEqual({})
  })

  test('scrapping a draft clears its voice links before the next draft', async () => {
    discord.addPool(1, 2)
    connectTeams()
    await syncMatchVoice(env, teamInput(), T0)
    expect((await getMatchVoiceLinks(env.KV, 'lobby-1'))?.rooms).toHaveLength(2)
    await syncMatchVoice(env, teamInput({ phase: 'open', epoch: null }), T0 + 1000)
    expect(await getMatchVoiceLinks(env.KV, 'lobby-1')).toBeNull()
  })

  test('turning voice off and on again gives the next draft voice channels', async () => {
    connectTeams()
    await syncMatchVoice(env, teamInput(), T0)
    await syncMatchVoice(env, teamInput({ phase: 'open', epoch: null }), T0 + 10_000)
    discord.voice.clear()
    await syncMatchVoice(env, teamInput({ phase: 'open', epoch: null, matchVoice: false }), T0 + 20_000)
    expect(sqlite.query('SELECT state FROM match_voice_sessions').get()).toEqual({ state: 'done' })
    expect(discord.matchChannels()).toEqual([])
    connectTeams()
    const result = await syncMatchVoice(env, teamInput({ epoch: 'match-1:2' }), T0 + 30_000)
    expect(result.links?.rooms).toHaveLength(2)
    expect(discord.matchChannels()).toHaveLength(2)
    expect(discord.matchChannels().map(channel => channel.id)).toContain(discord.voice.get(P[0]!)!.channel_id)
  })
  test('a quick second draft after a scrap does not send a second group into the same War channel', async () => {
    const [, war2] = discord.addPool(1, 2)
    const solo = [{ playerId: P[0]!, room: 'all' }]
    connect(P[0]!)
    connect(Q[0]!)
    await syncMatchVoice(env, teamInput({ players: solo }), T0)
    expect(held()).toEqual({ all: 'War 1' })
    await syncMatchVoice(env, teamInput({ phase: 'open', epoch: null, players: solo }), T0 + 1000)
    expect(held()).toEqual({})
    await syncMatchVoice(env, second([{ playerId: Q[0]!, room: 'all' }]), T0 + 3000)
    expect(discord.gateway.identifies).toBe(1)
    expect(held('lobby-2')).toEqual({ all: 'War 2' })
    expect(discord.voice.get(Q[0]!)?.channel_id).toBe(war2)
  })
  test('does not identify when its gateway turn ran out during the address lookup', async () => {
    discord.addPool(1, 2)
    discord.onGatewayInfo = () => sqlite.run("UPDATE match_voice_gateway SET holder = 'other'")
    connectTeams()
    await syncMatchVoice(env, teamInput(), T0)
    expect(discord.gateway.identifies).toBe(0)
    expect(discord.matchChannels()).toHaveLength(2)
  })

  test('a slower draft never replaces a newer voice snapshot', async () => {
    discord.addPool(1, 2)
    discord.onIdentify = async () =>
      sqlite.run("INSERT INTO match_voice_snapshots (guild_id, voice_states, taken_at) VALUES (?, '[]', ?)", [
        GUILD,
        T0 + 20_000,
      ])
    connectTeams()
    await syncMatchVoice(env, teamInput(), T0)
    expect(sqlite.query('SELECT taken_at FROM match_voice_snapshots').get()).toEqual({ taken_at: T0 + 20_000 })
  })

  test('after Discord refuses the connection, stops identifying for hours and logs it once', async () => {
    discord.addPool(1, 2, 3, 4)
    discord.gateway.closeWith = 4014
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    try {
      connectTeams()
      connect(Q[0]!)
      connect(SUB)
      await syncMatchVoice(env, teamInput(), T0)
      await syncMatchVoice(env, second([{ playerId: Q[0]!, room: 'all' }]), T0 + 60_000)
      await syncMatchVoice(
        env,
        teamInput({
          sessionId: 'lobby-3',
          matchId: 'match-3',
          epoch: 'match-3:1',
          players: [{ playerId: SUB, room: 'all' }],
        }),
        T0 + 5 * 60 * 60_000,
      )
      expect(discord.calls.filter(call => call === 'GET /gateway/bot')).toHaveLength(1)
      expect(errors).toHaveBeenCalledTimes(1)
    } finally {
      errors.mockRestore()
    }
  })

  test('waits before trying the gateway again after a failure', async () => {
    discord.addPool(1, 2, 3, 4)
    discord.gateway.hang = true
    connectTeams()
    connect(Q[0]!)
    await syncMatchVoice(env, teamInput(), T0)
    await syncMatchVoice(env, second([{ playerId: Q[0]!, room: 'all' }]), T0 + 10_000)
    expect(discord.calls.filter(call => call === 'GET /gateway/bot')).toHaveLength(1)
  })

  test('a draft that keeps retrying opens at most one gateway connection a minute and five in total', async () => {
    const [war1] = discord.addPool(1)
    discord.strangers.set(STRANGERS[0]!, war1!)
    for (let n = 1; n <= 49; n++) discord.addChannel(`Lounge ${n}`, CATEGORY)
    connectTeams()
    await syncMatchVoice(env, teamInput(), T0)
    await pollMatchVoice(env, 'lobby-1', T0 + 30_000)
    for (let k = 1; k <= 8; k++) await pollMatchVoice(env, 'lobby-1', T0 + k * 61_000)
    expect(discord.gateway.identifies).toBe(5)
    expect(discord.matchChannels()).toEqual([])
  })

  test('stops opening gateway connections once the hourly limit is reached', async () => {
    discord.addPool(1, 2)
    sqlite.run(
      'INSERT INTO match_voice_gateway (id, holder, lease_until, identified_at, hour_start, hour_count) VALUES (1, NULL, 0, 0, ?, 35)',
      [T0 - 1000],
    )
    connectTeams()
    await syncMatchVoice(env, teamInput(), T0)
    expect(discord.gateway.identifies).toBe(0)
    expect(discord.matchChannels()).toHaveLength(2)
  })
})

describe('voice coordinator', () => {
  const CONNECT = 1n << 20n
  const held = (sessionId = 'lobby-1') =>
    Object.fromEntries(
      (
        sqlite
          .query('SELECT room, channel_id FROM match_voice_channels WHERE session_id = ? AND deleted_at IS NULL')
          .all(sessionId) as { room: string; channel_id: string }[]
      ).map(row => [row.room, discord.channelName(row.channel_id)]),
    )
  const second = (players = matchVoicePlayers('2v2', Q)) =>
    teamInput({ sessionId: 'lobby-2', matchId: 'match-2', epoch: 'match-2:1', players })
  const state = () => sqlite.query('SELECT state FROM match_voice_sessions WHERE session_id = ?').get('lobby-1')
  const grants = () => sqlite.query('SELECT * FROM match_voice_grants').all()
  /** Holds the next matching request until the returned function runs; the request still applies then. */
  const holdNext = (method: string, path: string) => {
    let land: () => void = () => {}
    const landed = new Promise<void>(resolve => {
      land = resolve
    })
    discord.intercept = (m, p) => {
      if (m !== method || p !== path) return undefined
      discord.intercept = undefined
      return landed
    }
    return async () => {
      land()
      await Bun.sleep(5)
    }
  }

  test('a permission write that lands after the match was cleaned up is found and removed', async () => {
    const [war1] = discord.addPool(1, 2)
    connect(P[0]!)
    const land = holdNext('PUT', `/channels/${war1}/permissions/${P[0]}`)
    await syncMatchVoice(env, teamInput(), T0)
    expect(held()).toEqual({ 'team:0': 'War 1' })
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(GENERAL_VOICE)
    await syncMatchVoice(env, teamInput({ phase: 'reported', epoch: null }), T0 + 60_000)
    await land()
    expect(overwriteFor(discord.channels.get(war1!), P[0]!)?.allow).toBe(PLAYER_VOICE_PERMISSIONS.toString())
    expect(held()).toEqual({ 'team:0': 'War 1' })
    expect(alarms.get(GUILD)).toBe(T0 + 60_000 + MATCH_VOICE_RECHECK_MS)
    await alarm(T0 + 60_000 + MATCH_VOICE_RECHECK_MS)
    expect(discord.channels.get(war1!)!.permission_overwrites).toEqual([])
    for (let check = 0; check < 3 && grants().length; check++) await alarm(alarms.get(GUILD)!)
    expect(grants()).toEqual([])
    expect(held()).toEqual({})
    expect(state()).toEqual({ state: 'done' })
  })

  test("a grant retried after Discord failed it keeps a moderator's newer deny", async () => {
    const [war1] = discord.addPool(1, 2)
    const pool = discord.channels.get(war1!)!
    connect(P[0]!)
    discord.intercept = (method, path) => {
      if (method !== 'PUT' || path !== `/channels/${war1}/permissions/${P[0]}`) return undefined
      discord.intercept = undefined
      return discord.error(500, 0)
    }
    const result = await syncMatchVoice(env, teamInput(), T0)
    expect(overwriteFor(pool, P[0]!)).toBeUndefined()
    const blockSpeak = String(1n << 21n)
    pool.permission_overwrites.push({ id: P[0]!, type: 1, allow: '0', deny: blockSpeak })
    await pollMatchVoice(env, 'lobby-1', result.pollAt!)
    const retried = overwriteFor(pool, P[0]!)!
    expect(retried.deny).toBe(blockSpeak)
    expect(BigInt(retried.allow) & CONNECT).toBe(CONNECT)
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(war1)
    await syncMatchVoice(env, teamInput({ phase: 'reported', epoch: null }), T0 + 120_000)
    expect(overwriteFor(pool, P[0]!)).toEqual({ id: P[0]!, type: 1, allow: '0', deny: blockSpeak })
    expect(grants()).toEqual([])
  })

  test.each(['scrap first', 'draft first'])(
    'a draft and a scrap at the same time never send two groups into War 1: %s',
    async order => {
      const [war1, war2] = discord.addPool(1, 2)
      const solo = [{ playerId: P[0]!, room: 'all' }]
      connect(P[0]!)
      connect(Q[0]!)
      await syncMatchVoice(env, teamInput({ players: solo }), T0)
      expect(held()).toEqual({ all: 'War 1' })
      now = T0 + 3000
      const scrap = () =>
        coordinator().handle({ type: 'sync', input: teamInput({ phase: 'open', epoch: null, players: solo }) })
      const draft = () => coordinator().handle({ type: 'sync', input: second([{ playerId: Q[0]!, room: 'all' }]) })
      await Promise.all(order === 'scrap first' ? [scrap(), draft()] : [draft(), scrap()])
      expect(held('lobby-2')).toEqual({ all: 'War 2' })
      expect(discord.voice.get(Q[0]!)?.channel_id).toBe(war2)
      expect(discord.voice.get(P[0]!)?.channel_id).toBe(war1)
    },
  )

  test('voice back on before an occupied extra room was deleted reuses it, and the old deadline leaves it alone', async () => {
    sqlite.run("INSERT INTO matches (id, game_mode, status, created_at) VALUES ('rearm-game', '2v2', 'active', ?)", [
      T0,
    ])
    connectTeams()
    await syncMatchVoice(env, teamInput(), T0)
    const rooms = discord.matchChannels().map(channel => channel.id)
    expect(rooms).toHaveLength(2)
    await syncMatchVoice(env, teamInput({ phase: 'reported', epoch: null }), T0 + 60_000)
    expect(state()).toEqual({ state: 'ended' })
    await syncMatchVoice(env, teamInput({ phase: 'open', epoch: null, matchVoice: false }), T0 + 70_000)
    const result = await syncMatchVoice(env, teamInput({ matchId: 'rearm-game', epoch: 'rearm-game:1' }), T0 + 80_000)
    expect(state()).toEqual({ state: 'live' })
    expect(result.links?.rooms.map(room => room.channelId).sort()).toEqual([...rooms].sort())
    expect(grants()).toHaveLength(4)
    await runMatchVoiceMaintenance(env, T0 + 60_000 + MATCH_VOICE_DELETE_DEADLINE_MS)
    expect(
      discord
        .matchChannels()
        .map(channel => channel.id)
        .sort(),
    ).toEqual([...rooms].sort())
    expect(rooms).toContain(discord.voice.get(P[0]!)?.channel_id)
    expect(rooms).toContain(discord.voice.get(P[2]!)?.channel_id)
    expect(state()).toEqual({ state: 'live' })
  })

  test('spaces gateway connections by when they happened, also after a slow placement', async () => {
    discord.addPool(1, 2)
    connect(P[0]!)
    let slow = true
    discord.intercept = (method, path) => {
      if (slow && method === 'GET' && path === `/guilds/${GUILD}`) {
        slow = false
        now += 50_000
      }
      return undefined
    }
    await syncMatchVoice(env, teamInput(), T0)
    expect(discord.gateway.identifies).toBe(1)
    expect(sqlite.query('SELECT snapshot_at FROM match_voice_sessions').get()).toEqual({ snapshot_at: T0 + 50_000 })
    connect(P[2]!)
    const next = await pollMatchVoice(env, 'lobby-1', T0 + 61_000)
    expect(discord.gateway.identifies).toBe(1)
    expect(held()).toEqual({ 'team:0': 'War 1' })
    expect(next).toBe(T0 + 110_000)
  })

  test('a newer voice snapshot wins over an older voice state read', async () => {
    discord.addPool(1, 2)
    await syncMatchVoice(env, teamInput(), T0)
    expect(discord.gateway.identifies).toBe(1)
    connectTeams()
    discord.intercept = (method, path) => {
      if (method === 'GET' && path === '/gateway/bot') {
        discord.voice.set(P[2]!, { channel_id: AFK, mute: false })
        now += 1
      }
      return undefined
    }
    await pollMatchVoice(env, 'lobby-1', T0 + 61_000)
    expect(discord.gateway.identifies).toBe(2)
    expect(held()).toEqual({ 'team:0': 'War 1' })
    expect(discord.voice.get(P[2]!)?.channel_id).toBe(AFK)
    expect(discord.matchChannels()).toEqual([])
  })

  test('events for the same server run one at a time', async () => {
    discord.addPool(1, 2, 3, 4)
    connectTeams()
    connect(Q[0]!)
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let first = true
    discord.intercept = (method, path) => {
      if (!first || method !== 'GET' || path !== `/guilds/${GUILD}`) return undefined
      first = false
      return gate
    }
    const drafts = Promise.all([
      coordinator().handle({ type: 'sync', input: teamInput() }),
      coordinator().handle({ type: 'sync', input: second() }),
    ])
    await Bun.sleep(10)
    const during = discord.calls.length
    await Bun.sleep(30)
    expect(discord.calls).toHaveLength(during)
    release()
    await drafts
    expect(held()).toEqual({ 'team:0': 'War 1', 'team:1': 'War 2' })
    expect(held('lobby-2')).toEqual({ 'team:0': 'War 3' })
  })

  test('ignores a repeated or older event from a session', async () => {
    connectTeams()
    const send = (seq: number, input: MatchVoiceInput) => coordinator().handle({ type: 'sync', seq, input })
    await send(2, teamInput())
    expect(discord.matchChannels()).toHaveLength(2)
    await send(1, teamInput({ phase: 'cancelled', epoch: null }))
    await send(2, teamInput({ phase: 'cancelled', epoch: null }))
    expect(state()).toEqual({ state: 'live' })
    await send(3, teamInput({ phase: 'cancelled', epoch: null }))
    expect(state()).not.toEqual({ state: 'live' })
  })

  test('a drain takes back War channel grants exactly, also late ones, and stops new placements', async () => {
    const [war1, war2] = discord.addPool(1, 2, 3)
    discord.channels.get(war1!)!.permission_overwrites.push({ id: P[1]!, type: 1, allow: '2048', deny: '0' })
    connectTeams()
    const land = holdNext('PUT', `/channels/${war2}/permissions/${P[3]}`)
    await syncMatchVoice(env, teamInput(), T0)
    expect(held()).toEqual({ 'team:0': 'War 1', 'team:1': 'War 2' })
    await land()
    const report = await atTime(T0 + 10_000, () => coordinator().handle({ type: 'drain' }))
    expect(report).toEqual({ drained: true, borrowedGrants: 0, borrowedHolds: 0, problems: [] })
    expect(discord.channels.get(war1!)!.permission_overwrites).toEqual([
      { id: P[1]!, type: 1, allow: '2048', deny: '0' },
    ])
    expect(discord.channels.get(war2!)!.permission_overwrites).toEqual([])
    expect(held()).toEqual({})
    expect(grants()).toEqual([])
    connect(Q[0]!)
    await syncMatchVoice(env, second(), T0 + 120_000)
    expect(held('lobby-2')).toEqual({})
    expect(discord.matchChannels()).toEqual([])
    const resumed = await atTime(T0 + 130_000, () => coordinator().handle({ type: 'resume' }))
    expect(resumed).toMatchObject({ drained: false })
  })

  test('a grant stays recorded while Discord keeps failing to remove it, and the drain says it is not done', async () => {
    const [war1, war2] = discord.addPool(1, 2)
    connectTeams()
    await syncMatchVoice(env, teamInput(), T0)
    expect(grants()).toHaveLength(4)
    let failed = 0
    discord.intercept = (method, path) => {
      if ((method !== 'DELETE' && method !== 'PUT') || !path.includes('/permissions/')) return undefined
      failed++
      return discord.error(503, 0)
    }
    const report = await atTime(T0 + 10_000, () => coordinator().handle({ type: 'drain' }))
    expect(failed).toBeGreaterThanOrEqual(7)
    expect(report).toMatchObject({ drained: true, borrowedGrants: 4 })
    expect(report.problems.length).toBeGreaterThan(0)
    expect(grants()).toHaveLength(4)
    expect(overwriteFor(discord.channels.get(war1!), P[0]!)).toBeDefined()
    const due = alarms.get(GUILD)!
    expect(due).toBeGreaterThan(now)
    discord.intercept = undefined
    for (let check = 0; check < 6 && grants().length; check++) await alarm(alarms.get(GUILD)!)
    expect(grants()).toEqual([])
    expect(discord.channels.get(war1!)!.permission_overwrites).toEqual([])
    expect(discord.channels.get(war2!)!.permission_overwrites).toEqual([])
    const again = await atTime(now + 1000, () => coordinator().handle({ type: 'drain' }))
    expect(again).toEqual({ drained: true, borrowedGrants: 0, borrowedHolds: 0, problems: [] })
  })

  test('a permission write that lands after the first clean check is still found and removed', async () => {
    const [war1] = discord.addPool(1, 2)
    connect(P[0]!)
    const land = holdNext('PUT', `/channels/${war1}/permissions/${P[0]}`)
    await syncMatchVoice(env, teamInput(), T0)
    await syncMatchVoice(env, teamInput({ phase: 'reported', epoch: null }), T0 + 60_000)
    await alarm(T0 + 60_000 + MATCH_VOICE_RECHECK_MS)
    expect(grants()).toHaveLength(1)
    await land()
    expect(overwriteFor(discord.channels.get(war1!), P[0]!)).toBeDefined()
    for (let check = 0; check < 4 && grants().length; check++) await alarm(alarms.get(GUILD)!)
    expect(discord.channels.get(war1!)!.permission_overwrites).toEqual([])
    expect(grants()).toEqual([])
    expect(held()).toEqual({})
  })

  test('a removal Discord refuses is tried again later with growing waits, and reported once', async () => {
    discord.addPool(1, 2)
    connect(P[0]!)
    const solo = [{ playerId: P[0]!, room: 'all' }]
    await syncMatchVoice(env, teamInput({ players: solo }), T0)
    discord.deny.add('DELETE /channels/:id/permissions/:id')
    discord.deny.add('PUT /channels/:id/permissions/:id')
    const granted = discord.calls.length
    await syncMatchVoice(env, teamInput({ phase: 'reported', epoch: null, players: solo }), T0 + 60_000)
    const tries = () =>
      discord.calls.slice(granted).filter(call => /^(DELETE|PUT) \/channels\/\d+\/permissions\//.test(call)).length
    expect(tries()).toBe(1)
    const ended = T0 + 60_000
    for (let round = 0; round < 30 && alarms.get(GUILD)! < ended + 10 * 60_000; round++) {
      expect(alarms.get(GUILD)!).toBeGreaterThan(now)
      await alarm(alarms.get(GUILD)!)
    }
    // Tried after 30 seconds, then 1, 2 and 4 minutes more; the next try waits 8 minutes.
    expect(tries()).toBe(5)
    const retry = MATCH_VOICE_RECHECK_MS
    expect(grants()).toMatchObject([{ failures: 5, recheck_at: ended + retry * (1 + 2 + 4 + 8) + retry * 16 }])
    const notes = discord.messages.filter(message => message.channelId === MOD_LOG)
    expect(notes).toHaveLength(1)
    const logged = warn.mock.calls.filter(call => String(call[0]).includes('could not remove voice permissions'))
    expect(logged).toHaveLength(1)
  })

  test('a stuck gateway lookup or answer never holds up the server', async () => {
    discord.addPool(1, 2)
    connectTeams()
    discord.intercept = (method, path) =>
      method === 'GET' && path === '/gateway/bot' ? new Promise(() => {}) : undefined
    await syncMatchVoice(env, teamInput(), T0)
    expect(discord.calls).toContain('GET /gateway/bot')
    expect(await atTime(T0 + 1000, () => coordinator().handle({ type: 'status' }))).toMatchObject({ drained: false })
    sqlite.run('DELETE FROM match_voice_gateway')
    discord.intercept = (method, path) =>
      method === 'PUT' && path.includes('/permissions/')
        ? { afterApply: new Response(new ReadableStream({ start() {} }), { status: 200 }) }
        : undefined
    connect(Q[0]!)
    await syncMatchVoice(env, second(), T0 + 10_000)
    expect(sqlite.query("SELECT uncertain FROM match_voice_grants WHERE session_id = 'lobby-2'").all()).toEqual([
      { uncertain: 1 },
      { uncertain: 1 },
    ])
    expect(await atTime(T0 + 11_000, () => coordinator().handle({ type: 'status' }))).toMatchObject({ drained: false })
  })

  test('work that runs past its deadline is stopped without blocking the next event or changing Discord', async () => {
    discord.addPool(1, 2)
    connectTeams()
    matchVoiceDeps.discordTimeoutMs = 1_000
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    discord.intercept = (method, path) => (method === 'GET' && path === `/guilds/${GUILD}` ? gate : undefined)
    const core = new MatchVoiceCoordinatorCore(env, GUILD, {
      clock: () => now,
      sleep: async () => {},
      setAlarm: async () => {},
      operationDeadlineMs: 100,
    })
    sqlite.run("INSERT INTO match_voice_snapshots (guild_id, voice_states, taken_at) VALUES (?, '[]', ?)", [GUILD, T0])
    const stuck = core.handle({ type: 'sync', input: teamInput() })
    const status = core.handle({ type: 'status' })
    expect(await stuck.catch(error => error)).toBeInstanceOf(MatchVoiceAbandonedError)
    expect(await status).toMatchObject({ drained: false })
    expect(sqlite.query('SELECT * FROM match_voice_snapshots').all()).toEqual([])
    const before = discord.calls.length
    discord.intercept = undefined
    release()
    await Bun.sleep(30)
    expect(discord.calls.slice(before).filter(call => !call.startsWith('GET '))).toEqual([])
    expect(errors).toHaveBeenCalledWith('[match-voice] stopped voice work that took too long', { guildId: GUILD })
    errors.mockRestore()
  })

  test('an end event for a session the coordinator never saw still stops its older draft', async () => {
    connectTeams()
    const send = (seq: number, input: MatchVoiceInput) => coordinator().handle({ type: 'sync', seq, input })
    await send(5, teamInput({ phase: 'cancelled', epoch: null }))
    await send(4, teamInput())
    expect(discord.matchChannels()).toEqual([])
    expect(sqlite.query('SELECT seq FROM match_voice_events').all()).toEqual([{ seq: 5 }])
  })

  test('a move that applies without a clear answer makes the next draft read voice again', async () => {
    const [war1, war2] = discord.addPool(1, 2)
    const solo = [{ playerId: P[0]!, room: 'all' }]
    connect(P[0]!)
    connect(Q[0]!)
    discord.intercept = (method, path) => {
      if (method !== 'PATCH' || path !== `/guilds/${GUILD}/members/${P[0]}`) return undefined
      discord.intercept = undefined
      return { afterApply: discord.error(503, 0) }
    }
    await syncMatchVoice(env, teamInput({ players: solo }), T0)
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(war1)
    await syncMatchVoice(env, teamInput({ phase: 'open', epoch: null, players: solo }), T0 + 1000)
    const waiting = await syncMatchVoice(env, second([{ playerId: Q[0]!, room: 'all' }]), T0 + 3000)
    expect(held('lobby-2')).toEqual({})
    await pollMatchVoice(env, 'lobby-2', waiting.pollAt!)
    expect(discord.gateway.identifies).toBe(2)
    expect(held('lobby-2')).toEqual({ all: 'War 2' })
    expect(discord.voice.get(Q[0]!)?.channel_id).toBe(war2)
  })

  test('identifies only when the gateway turn is confirmed in time to keep the spacing', async () => {
    discord.addPool(1, 2)
    connectTeams()
    const slowEnv = {
      ...env,
      DB: hookDatabase(env.DB, async (sql, call) => {
        const result = await call()
        if (sql.includes('UPDATE match_voice_gateway SET identified_at')) now += 3000
        return result
      }),
    }
    await syncMatchVoice(slowEnv, teamInput(), T0)
    expect(discord.gateway.identifies).toBe(0)
    expect(discord.matchChannels()).toHaveLength(2)
  })

  test('a drain finishes giving back War channels even when that fails part way', async () => {
    discord.addPool(1, 2)
    connectTeams()
    await syncMatchVoice(env, teamInput(), T0)
    let failures = 1
    const flaky = {
      ...env,
      DB: hookDatabase(env.DB, async (sql, call) => {
        if (sql.startsWith('UPDATE match_voice_channels SET deleted_at') && failures-- > 0)
          throw new Error('D1 is down')
        return call()
      }),
    }
    const report = await atTime(T0 + 10_000, () => coordinator(flaky).handle({ type: 'drain' }))
    expect(report).toEqual({ drained: true, borrowedGrants: 0, borrowedHolds: 0, problems: [] })
    expect(held()).toEqual({})

    await syncMatchVoice(env, teamInput({ phase: 'open', epoch: null }), T0 + 20_000)
    await atTime(T0 + 30_000, () => coordinator().handle({ type: 'resume' }))
    await syncMatchVoice(env, teamInput({ epoch: 'match-1:2' }), T0 + 40_000)
    expect(Object.keys(held())).toHaveLength(2)
    failures = 100
    const stuck = await atTime(T0 + 50_000, () => coordinator(flaky).handle({ type: 'drain' }))
    expect(stuck.borrowedGrants).toBe(0)
    expect(stuck.borrowedHolds).toBe(2)
    expect(stuck.problems.length).toBeGreaterThan(0)
    await alarm(alarms.get(GUILD) ?? T0 + 60_000)
    expect(held()).toEqual({})
  })
})
describe('preparing voice before the draft', () => {
  const ACCESS = ((1n << 10n) | (1n << 20n)).toString()
  const held = (sessionId = 'lobby-1') =>
    Object.fromEntries(
      (
        sqlite
          .query('SELECT room, channel_id FROM match_voice_channels WHERE session_id = ? AND deleted_at IS NULL')
          .all(sessionId) as { room: string; channel_id: string }[]
      ).map(row => [row.room, discord.channelName(row.channel_id)]),
    )
  const grants = () => sqlite.query('SELECT * FROM match_voice_grants').all()
  const state = (sessionId = 'lobby-1') =>
    (sqlite.query('SELECT state FROM match_voice_sessions WHERE session_id = ?').get(sessionId) as { state: string })
      ?.state
  const moveCalls = () => discord.calls.filter(call => /^PATCH \/guilds\/\d+\/members\//.test(call))
  const prep = (overrides: Partial<MatchVoiceInput> = {}) =>
    teamInput({ phase: 'open', matchId: null, epoch: null, prepare: true, ...overrides })
  const start = (time: number, overrides: Partial<MatchVoiceInput> = {}) =>
    syncMatchVoice(env, teamInput({ epoch: `match-1:${time}`, ...overrides }), time)
  const placedLog = () =>
    log.mock.calls.filter(call => call[0] === '[match-voice] placed players').at(-1)?.[1] as Record<string, unknown>

  test('holds War channels and gives view and connect only, without moving anyone or showing links', async () => {
    const [war1, war2] = discord.addPool(1, 2, 3)
    connectTeams()
    const result = await syncMatchVoice(env, prep(), T0)
    expect(result).toEqual({ tracked: true, links: null, pollAt: null })
    expect(state()).toBe('prepared')
    expect(held()).toEqual({ 'team:0': 'War 1', 'team:1': 'War 2' })
    for (const [channel, players] of [
      [war1, [P[0], P[1]]],
      [war2, [P[2], P[3]]],
    ] as const)
      for (const playerId of players)
        expect(overwriteFor(discord.channels.get(channel!), playerId!)?.allow).toBe(ACCESS)
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(GENERAL_VOICE)
    expect(moveCalls()).toEqual([])
    expect(discord.edits).toEqual([])
    expect(await getMatchVoiceLinks(env.KV, 'lobby-1')).toBeNull()
    expect(discord.gateway.identifies).toBe(1)
  })

  test('Start moves prepared players right away without reading voice again, then adds the match permissions', async () => {
    const [war1, war2] = discord.addPool(1, 2, 3)
    connectTeams()
    await syncMatchVoice(env, prep(), T0)
    const result = await start(T0 + 30_000)
    expect(discord.gateway.identifies).toBe(1)
    expect(held()).toEqual({ 'team:0': 'War 1', 'team:1': 'War 2' })
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(war1)
    expect(discord.voice.get(P[2]!)?.channel_id).toBe(war2)
    for (const playerId of P)
      expect(
        overwriteFor(discord.channels.get(playerId === P[0] || playerId === P[1] ? war1! : war2!), playerId)?.allow,
      ).toBe(PLAYER_VOICE_PERMISSIONS.toString())
    expect(result.links?.rooms).toHaveLength(2)
    const placed = placedLog()
    expect(placed).toMatchObject({ prepared: 4, fastMoves: 2, moved: 2 })
    expect(placed.firstMoveSinceStartMs).toBeNumber()
    const handled = log.mock.calls.filter(call => call[0] === '[match-voice] voice event handled').at(-1)?.[1]
    expect(handled).toMatchObject({ phase: 'draft', sinceStartMs: 0 })
    const recorded = sqlite.query('SELECT granted_at, applied FROM match_voice_grants').all() as {
      granted_at: number
      applied: string
    }[]
    expect(recorded.every(grant => grant.granted_at > 0 && !JSON.parse(grant.applied).access)).toBe(true)
  })

  test('after Start shuffles team numbers, each group keeps the channel prepared for it', async () => {
    const [war1, war2] = discord.addPool(1, 2, 3)
    connectTeams()
    await syncMatchVoice(env, prep(), T0)
    await start(T0 + 30_000, { players: matchVoicePlayers('2v2', [P[2]!, P[3]!, P[0]!, P[1]!]) })
    expect(held()).toEqual({ 'team:0': 'War 2', 'team:1': 'War 1' })
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(war1)
    expect(discord.voice.get(P[2]!)?.channel_id).toBe(war2)
    expect(discord.gateway.identifies).toBe(1)
    expect(placedLog()).toMatchObject({ fastMoves: 2 })
  })

  test('a player who changed team just before Start is moved only after their new grant is confirmed', async () => {
    const [war1, war2] = discord.addPool(1, 2, 3)
    connectTeams()
    await syncMatchVoice(env, prep(), T0)
    await start(T0 + 30_000, { players: matchVoicePlayers('2v2', [P[0]!, P[2]!, P[1]!, P[3]!]) })
    expect(held()).toEqual({ 'team:0': 'War 1', 'team:1': 'War 2' })
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(war1)
    expect(discord.voice.get(P[2]!)?.channel_id).toBe(war1)
    expect(overwriteFor(discord.channels.get(war2!), P[2]!)).toBeUndefined()
    expect(overwriteFor(discord.channels.get(war1!), P[2]!)?.allow).toBe(PLAYER_VOICE_PERMISSIONS.toString())
    const grantAt = discord.calls.lastIndexOf(`PUT /channels/${war1}/permissions/${P[2]}`)
    const moveAt = discord.calls.indexOf(`PATCH /guilds/${GUILD}/members/${P[2]}`)
    expect(grantAt).toBeGreaterThan(-1)
    expect(moveAt).toBeGreaterThan(grantAt)
    expect(placedLog()).toMatchObject({ fastMoves: 1, moved: 2 })
  })

  test('a lobby grant Discord refused never moves the player early', async () => {
    const [war1] = discord.addPool(1, 2)
    connect(P[0]!)
    discord.intercept = (method, path) => {
      if (method !== 'PUT' || path !== `/channels/${war1}/permissions/${P[0]}`) return undefined
      discord.intercept = undefined
      return discord.error(403, 50013)
    }
    await syncMatchVoice(env, prep(), T0)
    expect(overwriteFor(discord.channels.get(war1!), P[0]!)).toBeUndefined()
    await start(T0 + 30_000)
    const grantAt = discord.calls.lastIndexOf(`PUT /channels/${war1}/permissions/${P[0]}`)
    const moveAt = discord.calls.indexOf(`PATCH /guilds/${GUILD}/members/${P[0]}`)
    expect(moveAt).toBeGreaterThan(grantAt)
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(war1)
    expect(placedLog()).toMatchObject({ fastMoves: 0, moved: 1 })
  })

  test('a lobby that can no longer start gives everything back and finishes', async () => {
    const [war1] = discord.addPool(1, 2)
    connectTeams()
    await syncMatchVoice(env, prep(), T0)
    const result = await syncMatchVoice(env, teamInput({ phase: 'open', matchId: null, epoch: null }), T0 + 5000)
    expect(held()).toEqual({})
    expect(grants()).toEqual([])
    expect(overwriteFor(discord.channels.get(war1!), P[0]!)).toBeUndefined()
    expect(state()).toBe('done')
    expect(result.tracked).toBe(true)
    expect(log.mock.calls.some(call => call[0] === '[match-voice] released prepared voice')).toBe(true)
    await syncMatchVoice(env, prep(), T0 + 120_000)
    expect(state()).toBe('prepared')
    expect(held()).toEqual({ 'team:0': 'War 1', 'team:1': 'War 2' })
  })

  test('a prepared lobby with no news for five minutes is released by the alarm', async () => {
    const [war1] = discord.addPool(1, 2)
    connectTeams()
    await syncMatchVoice(env, prep(), T0)
    expect(alarms.get(GUILD)).toBe(T0 + MATCH_VOICE_PREP_IDLE_MS)
    await alarm(T0 + MATCH_VOICE_PREP_IDLE_MS)
    expect(held()).toEqual({})
    expect(grants()).toEqual([])
    expect(overwriteFor(discord.channels.get(war1!), P[0]!)).toBeUndefined()
    expect(state()).toBe('done')
    expect(alarms.get(GUILD)).toBeNull()
  })

  test('a cancelled lobby leaves nothing held or granted', async () => {
    const [war1, war2] = discord.addPool(1, 2)
    connectTeams()
    await syncMatchVoice(env, prep(), T0)
    await syncMatchVoice(
      env,
      teamInput({ phase: 'cancelled', matchId: null, epoch: null, endedAt: T0 + 1000 }),
      T0 + 1000,
    )
    expect(held()).toEqual({})
    expect(grants()).toEqual([])
    for (const channel of [war1, war2])
      expect(discord.channels.get(channel!)?.permission_overwrites.filter(o => o.type === 1)).toEqual([])
    expect(state()).toBe('done')
    expect(discord.messages).toEqual([])
    expect(discord.calls.some(call => call.includes('/audit-logs'))).toBe(false)
  })

  test('a roster change reads voice at most once a minute; another update only when the last read is old', async () => {
    discord.addPool(1, 2, 3)
    connectTeams()
    await syncMatchVoice(env, prep(), T0)
    await syncMatchVoice(env, prep({ players: matchVoicePlayers('2v2', [P[0]!, P[1]!, P[2]!, SUB]) }), T0 + 30_000)
    expect(discord.gateway.identifies).toBe(1)
    const swapped = matchVoicePlayers('2v2', [P[0]!, P[1]!, P[2]!, SUB])
    await syncMatchVoice(env, prep({ players: swapped }), T0 + 100_000)
    expect(discord.gateway.identifies).toBe(1)
    await syncMatchVoice(env, prep({ players: swapped }), T0 + 130_000)
    expect(discord.gateway.identifies).toBe(2)
  })

  test('a lobby opens at most two gateway connections', async () => {
    discord.addPool(1, 2, 3)
    connectTeams()
    for (let k = 0; k < 6; k++)
      await syncMatchVoice(
        env,
        prep({ players: matchVoicePlayers('2v2', k % 2 ? [P[0]!, P[1]!, P[2]!, SUB] : P) }),
        T0 + k * 61_000,
      )
    expect(discord.gateway.identifies).toBe(2)
  })

  test('lobbies stop reading voice after 15 gateway connections in an hour, leaving the rest to drafts', async () => {
    discord.addPool(1, 2, 3)
    sqlite.run(
      'INSERT INTO match_voice_gateway (id, holder, lease_until, identified_at, hour_start, hour_count) VALUES (1, NULL, 0, 0, ?, 15)',
      [T0 - 1000],
    )
    connectTeams()
    await syncMatchVoice(env, prep(), T0)
    expect(discord.gateway.identifies).toBe(0)
    expect(sqlite.query('SELECT holder, lease_until FROM match_voice_gateway').get()).toEqual({
      holder: null,
      lease_until: 0,
    })
    expect(held()).toEqual({})
    expect(state()).toBe('prepared')
    await start(T0 + 1000)
    expect(discord.gateway.identifies).toBe(1)
    expect(held()).toEqual({ 'team:0': 'War 1', 'team:1': 'War 2' })
  })

  test('a held War channel that other people filled is given back and another one is held', async () => {
    const [war1] = discord.addPool(1, 2)
    connect(P[0]!)
    await syncMatchVoice(env, prep(), T0)
    expect(held()).toEqual({ 'team:0': 'War 1' })
    for (const id of STRANGERS.slice(0, 3)) discord.strangers.set(id, war1!)
    await syncMatchVoice(env, prep({ players: matchVoicePlayers('2v2', [P[0]!, P[1]!, P[2]!, SUB]) }), T0 + 61_000)
    expect(held()).toEqual({})
    expect(overwriteFor(discord.channels.get(war1!), P[0]!)).toBeUndefined()
    await syncMatchVoice(env, prep({ players: matchVoicePlayers('2v2', [P[0]!, P[1]!, P[2]!, SUB]) }), T0 + 70_000)
    expect(held()).toEqual({ 'team:0': 'War 2' })
    expect(discord.gateway.identifies).toBe(2)
  })

  test('a lobby that empties and fills again keeps its gateway budget', async () => {
    discord.addPool(1, 2, 3)
    connectTeams()
    const unfilled = () => teamInput({ phase: 'open', matchId: null, epoch: null })
    await syncMatchVoice(env, prep(), T0)
    await syncMatchVoice(env, unfilled(), T0 + 5000)
    expect(state()).toBe('done')
    await syncMatchVoice(env, prep(), T0 + 20_000)
    expect(discord.gateway.identifies).toBe(1)
    expect(held()).toEqual({ 'team:0': 'War 1', 'team:1': 'War 2' })
    for (let k = 1; k < 7; k++) {
      await syncMatchVoice(env, unfilled(), T0 + k * 61_000 + 10_000)
      await syncMatchVoice(env, prep(), T0 + (k + 1) * 61_000 + 20_000)
    }
    expect(discord.gateway.identifies).toBe(2)
  })

  test('a scrapped draft gives the lobby a new budget but keeps the spacing', async () => {
    discord.addPool(1, 2, 3)
    connectTeams()
    await start(T0)
    expect(discord.gateway.identifies).toBe(1)
    await syncMatchVoice(env, prep(), T0 + 30_000)
    expect(discord.gateway.identifies).toBe(1)
    expect(sqlite.query('SELECT snapshot_count, snapshot_at FROM match_voice_sessions').get()).toEqual({
      snapshot_count: 0,
      snapshot_at: T0,
    })
    await syncMatchVoice(env, prep({ players: matchVoicePlayers('2v2', [P[0]!, P[1]!, P[2]!, SUB]) }), T0 + 61_000)
    expect(discord.gateway.identifies).toBe(2)
  })

  test('moves already started finish before an operation that fails ends, and the failure is reported', async () => {
    const [war1] = discord.addPool(1)
    connect(P[0]!)
    await syncMatchVoice(env, prep(), T0)
    expect(held()).toEqual({ 'team:0': 'War 1' })
    connect(P[2]!)
    let release!: () => void
    const moving = new Promise<void>(resolve => (release = resolve))
    discord.intercept = (method, path) => {
      if (method === 'PATCH' && path === `/guilds/${GUILD}/members/${P[0]}`) return moving
      if (method === 'GET' && path === `/guilds/${GUILD}/channels`) {
        setTimeout(release, 20)
        return discord.error(403, 50013)
      }
      return undefined
    }
    const failures: (string | undefined)[] = []
    const error = spyOn(console, 'error').mockImplementation((message: unknown) => {
      if (message === '[match-voice] could not update match voice') failures.push(discord.voice.get(P[0]!)?.channel_id)
    })
    try {
      await start(T0 + 30_000)
    } finally {
      error.mockRestore()
    }
    expect(failures).toEqual([war1])
  })

  test('a failed save after Start leaves the prepared rooms with their old team numbers', async () => {
    discord.addPool(1, 2, 3)
    connectTeams()
    await syncMatchVoice(env, prep(), T0)
    sqlite.run(`CREATE TRIGGER fail_live BEFORE UPDATE OF state ON match_voice_sessions WHEN NEW.state = 'live'
      BEGIN SELECT RAISE(ABORT, 'D1 is down'); END`)
    try {
      await start(T0 + 30_000, { players: matchVoicePlayers('2v2', [P[2]!, P[3]!, P[0]!, P[1]!]) }).catch(() => null)
    } finally {
      sqlite.run('DROP TRIGGER fail_live')
    }
    expect(state()).toBe('prepared')
    expect(held()).toEqual({ 'team:0': 'War 1', 'team:1': 'War 2' })
  })

  test('rooms move to the new team numbers even when the lobby keeps a room nobody prepared for', async () => {
    const [war1, war2] = discord.addPool(1, 2, 3)
    const kept = discord.addChannel('War 9', CATEGORY, 2)
    connectTeams()
    await syncMatchVoice(env, prep(), T0)
    sqlite.run(
      'INSERT INTO match_voice_channels (session_id, room, channel_id, created_at, reused) VALUES (?, ?, ?, ?, 0)',
      ['lobby-1', 'team:2', kept, T0],
    )
    await start(T0 + 30_000, { players: matchVoicePlayers('2v2', [P[2]!, P[3]!, P[0]!, P[1]!]) })
    expect(held()).toEqual({ 'team:0': 'War 2', 'team:1': 'War 1', 'team:2': 'War 9' })
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(war1)
    expect(discord.voice.get(P[2]!)?.channel_id).toBe(war2)
  })

  test('a lobby grant a moderator changed is kept, the player still moves, and nothing is tried again', async () => {
    const [war1] = discord.addPool(1, 2, 3)
    connectTeams()
    await syncMatchVoice(env, prep(), T0)
    const changed = (BigInt(ACCESS) | (1n << 21n)).toString()
    overwriteFor(discord.channels.get(war1!), P[0]!)!.allow = changed
    const calls = discord.calls.length
    await start(T0 + 30_000)
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(war1)
    const kept = () =>
      warn.mock.calls.filter(
        call => call[0] === '[match-voice] kept a changed voice permission instead of adding match permissions',
      ).length
    expect(kept()).toBe(1)
    await pollMatchVoice(env, 'lobby-1', T0 + 30_000 + MATCH_VOICE_POLL_INTERVAL_MS)
    await runMatchVoiceMaintenance(env, T0 + 120_000)
    expect(kept()).toBe(1)
    expect(discord.calls.slice(calls)).not.toContain(`PUT /channels/${war1}/permissions/${P[0]}`)
    expect(overwriteFor(discord.channels.get(war1!), P[0]!)?.allow).toBe(changed)
  })

  test('when Discord refuses the match permissions, the lobby grant stays and is not tried again', async () => {
    const [war1] = discord.addPool(1, 2, 3)
    connectTeams()
    await syncMatchVoice(env, prep(), T0)
    const path = `/channels/${war1}/permissions/${P[0]}`
    discord.intercept = (method, target) =>
      method === 'PUT' && target === path ? discord.error(403, 50013) : undefined
    const calls = discord.calls.length
    await start(T0 + 30_000)
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(war1)
    const refusals = () => discord.calls.slice(calls).filter(call => call === `PUT ${path}`).length
    expect(refusals()).toBe(1)
    await pollMatchVoice(env, 'lobby-1', T0 + 30_000 + MATCH_VOICE_POLL_INTERVAL_MS)
    await runMatchVoiceMaintenance(env, T0 + 120_000)
    expect(refusals()).toBe(1)
    expect(overwriteFor(discord.channels.get(war1!), P[0]!)?.allow).toBe(ACCESS)
  })

  test('a scrapped draft whose grants could not be taken back does not prepare until they are', async () => {
    discord.addPool(1, 2, 3)
    connectTeams()
    await start(T0)
    expect(held()).toEqual({ 'team:0': 'War 1', 'team:1': 'War 2' })
    let failures = 1
    const flaky = {
      ...env,
      DB: hookDatabase(env.DB, async (sql, call) => {
        if (sql.startsWith('UPDATE match_voice_channels SET deleted_at') && failures-- > 0)
          throw new Error('D1 is down')
        return call()
      }),
    }
    const error = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await syncMatchVoice(flaky, prep(), T0 + 30_000)
    } finally {
      error.mockRestore()
    }
    expect(state()).toBe('lobby')
    expect(log.mock.calls.some(call => call[0] === '[match-voice] prepared voice')).toBe(false)
    await syncMatchVoice(env, prep(), T0 + 100_000)
    expect(state()).toBe('prepared')
    const applied = (sqlite.query('SELECT applied FROM match_voice_grants').all() as { applied: string }[]).map(
      grant => JSON.parse(grant.applied).allow,
    )
    expect(applied.length).toBeGreaterThan(0)
    expect(applied.every(allow => allow === ACCESS)).toBe(true)
  })

  test('a redraft that kept its rooms but has nobody to move early reads voice first', async () => {
    connect(P[0]!)
    await start(T0)
    expect(Object.keys(held())).toEqual(['team:0'])
    await syncMatchVoice(env, teamInput({ phase: 'open', matchId: null, epoch: null }), T0 + 1000)
    discord.addPool(5)
    connect(P[2]!)
    let callsAtIdentify = -1
    discord.onIdentify = async () => {
      callsAtIdentify = discord.calls.length
    }
    const calls = discord.calls.length
    await start(T0 + 70_000)
    expect(callsAtIdentify).toBeGreaterThan(-1)
    expect(discord.calls.slice(calls, callsAtIdentify).some(call => call.includes('/voice-states/'))).toBe(false)
  })

  test('a drained server does not prepare, and draining releases prepared lobbies', async () => {
    discord.addPool(1, 2, 3, 4)
    connectTeams()
    await syncMatchVoice(env, prep(), T0)
    expect(held()).toEqual({ 'team:0': 'War 1', 'team:1': 'War 2' })
    const report = (await atTime(T0 + 1000, () => coordinator().handle({ type: 'drain' }))) as { borrowedHolds: number }
    expect(report.borrowedHolds).toBe(0)
    expect(held()).toEqual({})
    expect(grants()).toEqual([])
    expect(state()).not.toBe('prepared')
    connect(Q[0]!)
    await syncMatchVoice(env, prep({ sessionId: 'lobby-2', players: matchVoicePlayers('2v2', Q) }), T0 + 2000)
    expect(held('lobby-2')).toEqual({})
    expect(discord.gateway.identifies).toBe(1)
  })
})

describe('session record to match voice input for open lobbies', () => {
  const lobby = (slots: (string | null)[], overrides: Record<string, unknown> = {}) =>
    ({
      id: 'lobby-1',
      phase: 'open',
      hostId: P[0],
      guildId: GUILD,
      mode: '2v2',
      matchId: null,
      roster: {
        participants: slots.filter(Boolean).map(playerId => ({ playerId, displayName: null })),
        slots,
      },
      projectionState: { channelId: LOBBY_CHANNEL, messageId: LOBBY_MESSAGE },
      config: { matchVoice: true },
      readyPlayerIds: [P[2], P[0]],
      ...overrides,
    }) as unknown as SessionRecord
  const memoryStorage = () => {
    const values = new Map<string, unknown>()
    return {
      async get(key: string) {
        return structuredClone(values.get(key))
      },
      async put(key: string, value: unknown) {
        values.set(key, structuredClone(value))
      },
      async delete(key: string) {
        return values.delete(key)
      },
    } as unknown as DurableObjectStorage
  }

  test('prepares only a lobby that could start with voice on, and leaves out who is ready', () => {
    const full = discordMatchVoiceInput(lobby(P), GUILD, false)
    expect(full.prepare).toBe(true)
    expect('ready' in full).toBe(false)
    const readied = discordMatchVoiceInput(lobby(P, { readyPlayerIds: [P[1]!] }), GUILD, false)
    expect(JSON.stringify(readied)).toBe(JSON.stringify(full))
    const short = discordMatchVoiceInput(lobby([P[0]!, P[1]!, P[2]!, null]), GUILD, false)
    expect('prepare' in short || 'ready' in short).toBe(false)
    const off = discordMatchVoiceInput(lobby(P, { config: { matchVoice: false } }), GUILD, false)
    expect('prepare' in off).toBe(false)
    const app = discordMatchVoiceInput(lobby(P), GUILD, true)
    expect('prepare' in app || 'ready' in app).toBe(false)
    const ffa = [...P, Q[0]!, Q[1]!, null, null]
    expect(discordMatchVoiceInput(lobby(ffa, { mode: 'ffa' }), GUILD, false).prepare).toBe(true)
    expect(
      'prepare' in
        discordMatchVoiceInput(lobby(ffa.slice(0, 5).concat([null, null, null]), { mode: 'ffa' }), GUILD, false),
    ).toBe(false)
  })

  test('an untracked lobby that could start is sent, and the release after it too', async () => {
    discord.addPool(1, 2)
    connectTeams()
    const delivered: { phase: string; prepare?: boolean }[] = []
    const runner = new DiscordMatchVoiceRunner(
      memoryStorage(),
      { ALLOWED_DISCORD_GUILD_ID: GUILD },
      () => {},
      async () => {},
      async (guildId, event) => {
        delivered.push({ phase: event.input.phase, prepare: event.input.prepare })
        return coordinator(env, guildId).handle(event) as Promise<MatchVoiceSyncResult>
      },
    )
    runner.observe(lobby([P[0]!, P[1]!, P[2]!, null]), false)
    await runner.settled()
    expect(delivered).toEqual([])
    runner.observe(lobby(P), false)
    runner.observe(lobby(P), false)
    await runner.settled()
    expect(delivered).toEqual([{ phase: 'open', prepare: true }])
    expect(Object.keys(held())).toHaveLength(2)
    runner.observe(lobby([P[0]!, P[1]!, P[2]!, null]), false)
    await runner.settled()
    expect(delivered.at(-1)).toEqual({ phase: 'open', prepare: undefined })
    expect(held()).toEqual({})
  })

  test('a draft observed before and after it is saved sends one event', async () => {
    const delivered: string[] = []
    const runner = new DiscordMatchVoiceRunner(
      memoryStorage(),
      { ALLOWED_DISCORD_GUILD_ID: GUILD },
      () => {},
      async () => {},
      async (guildId, event) => {
        delivered.push(event.input.phase)
        return coordinator(env, guildId).handle(event) as Promise<MatchVoiceSyncResult>
      },
    )
    const draft = lobby(P, { phase: 'draft', matchId: 'lobby-1', frozenAt: T0, version: 2 })
    runner.observe(draft, false)
    const { readyPlayerIds: _ready, ...saved } = draft as SessionRecord & { readyPlayerIds?: string[] }
    runner.observe({ ...saved, readyVersion: 3 } as SessionRecord, false)
    await runner.settled()
    expect(delivered).toEqual(['draft'])
  })

  const held = () =>
    Object.fromEntries(
      (
        sqlite
          .query(
            "SELECT room, channel_id FROM match_voice_channels WHERE session_id = 'lobby-1' AND deleted_at IS NULL",
          )
          .all() as { room: string; channel_id: string }[]
      ).map(row => [row.room, row.channel_id]),
    )
})

describe('gateway connection', () => {
  function fakeSocket() {
    const listeners = new Map<string, ((event: any) => void)[]>()
    const sent: { op: number; d: unknown }[] = []
    const state = { closed: false }
    return {
      sent,
      state,
      emit(payload: unknown) {
        const data = typeof payload === 'string' ? payload : JSON.stringify(payload)
        for (const listener of listeners.get('message') ?? []) listener({ data })
      },
      send: (data: string) => {
        sent.push(JSON.parse(data))
      },
      close: () => {
        state.closed = true
      },
      addEventListener: (type: string, listener: (event: any) => void) => {
        listeners.set(type, [...(listeners.get(type) ?? []), listener])
      },
    }
  }

  test('sends heartbeats with the last sequence while waiting for server data', async () => {
    const socket = fakeSocket()
    const result = collectGuildVoiceStates(socket, 'token', GUILD, 500)
    socket.emit({ op: 10, d: { heartbeat_interval: 10 } })
    await Bun.sleep(1)
    socket.emit({ op: 0, s: 1, t: 'READY', d: { guilds: [{ id: GUILD }] } })
    await Bun.sleep(40)
    socket.emit({
      op: 0,
      s: 2,
      t: 'GUILD_CREATE',
      d: { id: GUILD, voice_states: [{ user_id: P[0], channel_id: GENERAL_VOICE }] },
    })
    expect((await result).states).toEqual([[P[0]!, GENERAL_VOICE]])
    expect(socket.sent.some(payload => payload.op === 2)).toBe(true)
    expect(socket.sent.filter(payload => payload.op === 1).map(payload => payload.d)).toContain(1)
  })

  test('drops server data larger than the limit', async () => {
    const socket = fakeSocket()
    const result = collectGuildVoiceStates(socket, 'token', GUILD, 500)
    socket.emit({ op: 10, d: { heartbeat_interval: 41250 } })
    await Bun.sleep(1)
    socket.emit(
      JSON.stringify({
        op: 0,
        t: 'GUILD_CREATE',
        d: { id: GUILD, voice_states: [], padding: 'x'.repeat(VOICE_SNAPSHOT_MAX_PAYLOAD) },
      }),
    )
    await expect(result).rejects.toThrow('too large')
    expect(socket.state.closed).toBe(true)
  })

  test('gives up on a gateway upgrade that never answers', async () => {
    const original = globalThis.fetch
    globalThis.fetch = ((_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
      )) as typeof fetch
    try {
      await expect(openWorkerGatewaySocket('wss://gateway.test', 20)).rejects.toThrow('longer than 20 ms')
    } finally {
      globalThis.fetch = original
    }
  })
})

describe('planning War channels', () => {
  const players = matchVoicePlayers('2v2', P)
  const pool = [
    { id: 'c9', number: 9 },
    { id: 'c1', number: 1 },
    { id: 'c2', number: 2 },
  ]
  const plan = (rooms: string[], voice: [string, string][]) =>
    planMatchVoiceRooms({ rooms, players, pool, voice: new Map(voice) })

  test('prefers the channel with the most teammates, then the lowest number', () => {
    expect(
      plan(
        ['team:0'],
        [
          [P[0]!, 'c2'],
          [P[1]!, 'c9'],
          [STRANGERS[0]!, 'c9'],
        ],
      ).get('team:0'),
    ).toEqual(['c2', 'c1'])
    expect(
      plan(
        ['team:0'],
        [
          [P[0]!, 'c9'],
          [P[1]!, 'c9'],
          [STRANGERS[0]!, 'c9'],
          [STRANGERS[1]!, 'c2'],
        ],
      ).get('team:0'),
    ).toEqual(['c9', 'c1'])
  })
})
describe('session record to match voice input', () => {
  const record = {
    id: 'lobby-1',
    phase: 'swap',
    hostId: P[0],
    guildId: null,
    mode: '3v3',
    matchId: 'match-1',
    frozenAt: 1234,
    roster: {
      participants: [{ playerId: P[0], displayName: 'Host' }],
      slots: [P[0], null, P[1], P[2], 'bot-1', P[3]],
    },
    projectionState: { channelId: LOBBY_CHANNEL, messageId: LOBBY_MESSAGE },
    config: { matchVoice: true },
  } as unknown as SessionRecord

  test('a restarted runner keeps its event order, and the coordinator polls and reopens the lobby', async () => {
    const values = new Map<string, unknown>()
    const storage = {
      async get(key: string) {
        return values.get(key)
      },
      async put(key: string, value: unknown) {
        values.set(key, value)
      },
      async delete(key: string) {
        return values.delete(key)
      },
    } as unknown as DurableObjectStorage
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    let unreachable = false
    const runner = () =>
      new DiscordMatchVoiceRunner(
        storage,
        { ALLOWED_DISCORD_GUILD_ID: GUILD },
        () => {},
        async () => {},
        async (guildId, event) => {
          if (unreachable) throw new Error('coordinator unavailable')
          return coordinator(env, guildId).handle(event) as Promise<MatchVoiceSyncResult>
        },
      )
    const draft = { ...record, phase: 'draft' } as SessionRecord
    connect(P[0]!)
    const first = runner()
    first.observe(draft, false)
    await first.settled()
    expect(await first.nextAlarm()).toBeNull()
    const due = alarms.get(GUILD)
    expect(due).toBe(T0 + MATCH_VOICE_POLL_INTERVAL_MS)
    connect(P[0]!)
    connect(P[1]!)
    await alarm(due!)
    expect(discord.voice.get(P[1]!)?.channel_id).toBe(discord.matchChannels()[0]!.id)
    expect(discord.voice.get(P[0]!)?.channel_id).toBe(GENERAL_VOICE)

    const second = runner()
    unreachable = true
    second.observe({ ...record, phase: 'open' } as SessionRecord, false)
    await second.settled()
    const resend = await second.nextAlarm()
    expect(resend).not.toBeNull()
    expect(sqlite.query('SELECT * FROM match_voice_grants').all()).toHaveLength(2)
    unreachable = false
    await second.runDue(record.id, resend!)
    expect(await second.nextAlarm()).toBeNull()
    expect(sqlite.query('SELECT * FROM match_voice_grants').all()).toEqual([])
    const seq = () => (sqlite.query('SELECT seq FROM match_voice_events').get() as { seq: number }).seq
    const reopened = seq()
    expect(reopened).toBe(values.get('discord-match-voice:seq') as number)

    const third = runner()
    third.observe({ ...draft, frozenAt: 5678 } as SessionRecord, false)
    await third.settled()
    expect(discord.matchChannels()).toHaveLength(1)
    expect(sqlite.query('SELECT * FROM match_voice_grants').all()).toHaveLength(2)
    expect(seq()).toBeGreaterThan(reopened)
    errors.mockRestore()
  })
  test('a draft that could not be delivered is still sent, in order, before a later event', async () => {
    const values = new Map<string, unknown>()
    const storage = {
      async get(key: string) {
        return structuredClone(values.get(key))
      },
      async put(key: string, value: unknown) {
        values.set(key, structuredClone(value))
      },
      async delete(key: string) {
        return values.delete(key)
      },
    } as unknown as DurableObjectStorage
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    let unreachable = true
    const delivered: string[] = []
    const runner = new DiscordMatchVoiceRunner(
      storage,
      { ALLOWED_DISCORD_GUILD_ID: GUILD },
      () => {},
      async () => {},
      async (guildId, event) => {
        if (unreachable) throw new Error('coordinator unavailable')
        delivered.push(event.input.phase)
        return coordinator(env, guildId).handle(event) as Promise<MatchVoiceSyncResult>
      },
    )
    discord.addPool(1, 2)
    connect(P[0]!)
    runner.observe({ ...record, phase: 'draft' } as SessionRecord, false)
    await runner.settled()
    expect(await runner.nextAlarm()).not.toBeNull()
    unreachable = false
    runner.observe({ ...record, phase: 'swap' } as SessionRecord, false)
    await runner.settled()
    expect(delivered).toEqual(['draft', 'swap'])
    expect(await runner.nextAlarm()).toBeNull()
    expect(sqlite.query('SELECT * FROM match_voice_grants').all()).not.toEqual([])
    errors.mockRestore()
  })
  describe('when the coordinator cannot take an update', () => {
    const memory = () => {
      const values = new Map<string, unknown>()
      return {
        values,
        storage: {
          async get(key: string) {
            return structuredClone(values.get(key))
          },
          async put(key: string, value: unknown) {
            values.set(key, structuredClone(value))
          },
          async delete(key: string) {
            return values.delete(key)
          },
        } as unknown as DurableObjectStorage,
      }
    }

    test('waits longer after each failed send, up to ten minutes, and drops the update after ten tries', async () => {
      const { storage } = memory()
      const errors = spyOn(console, 'error').mockImplementation(() => {})
      let clock = T0
      const dateNow = spyOn(Date, 'now').mockImplementation(() => clock)
      let sends = 0
      const runner = new DiscordMatchVoiceRunner(
        storage,
        { ALLOWED_DISCORD_GUILD_ID: GUILD },
        () => {},
        async () => {},
        async () => {
          sends++
          throw new Error('coordinator unavailable')
        },
      )
      runner.observe({ ...record, phase: 'draft' } as SessionRecord, false)
      await runner.settled()
      const waits: number[] = []
      for (;;) {
        const due = await runner.nextAlarm()
        if (due == null) break
        waits.push(due - clock)
        clock = due
        await runner.runDue(record.id, clock)
      }
      expect(sends).toBe(10)
      expect(waits).toEqual([20_000, 40_000, 80_000, 160_000, 320_000, 600_000, 600_000, 600_000, 600_000])
      expect(errors.mock.calls.some(call => String(call[0]).includes('dropped match voice updates'))).toBe(true)
      dateNow.mockRestore()
      errors.mockRestore()
    })

    test('drops an update the coordinator refuses and sends the next one', async () => {
      const { storage } = memory()
      const errors = spyOn(console, 'error').mockImplementation(() => {})
      const delivered: string[] = []
      const runner = new DiscordMatchVoiceRunner(
        storage,
        { ALLOWED_DISCORD_GUILD_ID: GUILD },
        () => {},
        async () => {},
        async (guildId, event) => {
          if (event.input.phase === 'draft') throw new MatchVoiceCoordinatorError(409)
          delivered.push(event.input.phase)
          return coordinator(env, guildId).handle(event) as Promise<MatchVoiceSyncResult>
        },
      )
      runner.observe({ ...record, phase: 'draft' } as SessionRecord, false)
      await runner.settled()
      expect(await runner.nextAlarm()).toBeNull()
      runner.observe({ ...record, phase: 'swap' } as SessionRecord, false)
      await runner.settled()
      expect(delivered).toEqual(['swap'])
      expect(await runner.nextAlarm()).toBeNull()
      errors.mockRestore()
    })

    test('after the session ends, only its final update is tried and then the outbox is cleared', async () => {
      const { storage, values } = memory()
      const errors = spyOn(console, 'error').mockImplementation(() => {})
      const tried: string[] = []
      const runner = new DiscordMatchVoiceRunner(
        storage,
        { ALLOWED_DISCORD_GUILD_ID: GUILD },
        () => {},
        async () => {},
        async (_guildId, event) => {
          tried.push(event.input.phase)
          throw new Error('coordinator unavailable')
        },
      )
      runner.observe({ ...record, phase: 'draft' } as SessionRecord, false)
      await runner.settled()
      runner.observe({ ...record, phase: 'cancelled', closedAt: T0 } as SessionRecord, false)
      await runner.settled()
      expect(tried).toEqual(['draft', 'draft', 'cancelled'])
      expect(await runner.nextAlarm()).toBeNull()
      expect((values.get('discord-match-voice:outbox') as { events: unknown[] }).events).toEqual([])
      errors.mockRestore()
    })

    test('the coordinator still cleans up a match whose final update never arrived', async () => {
      const errors = spyOn(console, 'error').mockImplementation(() => {})
      discord.addPool(1, 2)
      connect(P[0]!)
      await coordinator().handle({
        type: 'sync',
        seq: 1,
        input: discordMatchVoiceInput({ ...record, phase: 'draft' } as SessionRecord, GUILD, false),
      })
      expect(sqlite.query('SELECT * FROM match_voice_grants').all()).not.toEqual([])
      now = T0 + 11 * 60_000
      await coordinator().handle({ type: 'maintain' })
      expect(sqlite.query('SELECT * FROM match_voice_grants').all()).toEqual([])
      expect(sqlite.query('SELECT * FROM match_voice_channels WHERE deleted_at IS NULL').all()).toEqual([])
      errors.mockRestore()
    })
  })

  test('uses the configured server for app lobbies posted in Discord and teams for team modes', () => {
    const input = discordMatchVoiceInput(record, GUILD, false)
    expect(input.guildId).toBe(GUILD)
    expect(input.epoch).toBe('match-1:1234')
    expect(input.players).toEqual([
      { playerId: P[0]!, room: 'team:0' },
      { playerId: P[1]!, room: 'team:0' },
      { playerId: P[2]!, room: 'team:1' },
      { playerId: 'bot-1', room: 'team:1' },
      { playerId: P[3]!, room: 'team:1' },
    ])
    expect(discordMatchVoiceInput({ ...record, phase: 'open' } as SessionRecord, GUILD, false).epoch).toBeNull()
    const unposted = { ...record, projectionState: { channelId: null, messageId: null } } as unknown as SessionRecord
    expect(discordMatchVoiceInput(unposted, GUILD, false).guildId).toBeNull()
    expect(input.matchVoice).toBe(true)
    const off = { ...record, config: { matchVoice: false } } as unknown as SessionRecord
    expect(discordMatchVoiceInput(off, GUILD, false).matchVoice).toBe(false)
    const unset = { ...record, config: {} } as unknown as SessionRecord
    expect(discordMatchVoiceInput(unset, GUILD, false).matchVoice).toBe(false)
  })
})

describe('match voice setting', () => {
  test('a lobby or preset without a saved voice setting has voice off, and one switched on keeps it', () => {
    expect(normalizeDraftConfig({}).matchVoice).toBe(false)
    expect(normalizeDraftConfig(null).matchVoice).toBe(false)
    expect(normalizeDraftConfig({ matchVoice: true }).matchVoice).toBe(true)
    expect(normalizeDraftConfigForMode('2v2', { matchVoice: true }).matchVoice).toBe(true)
    expect(normalizeDraftConfigForMode('2v2', {}).matchVoice).toBe(false)
  })
})

describe('match voice links on the lobby embed', () => {
  const A = '300000000000000001'
  const B = '300000000000000002'
  const teams = {
    guildId: GUILD,
    rooms: [
      { room: 'team:1', channelId: B },
      { room: 'team:0', channelId: A },
    ],
  }
  const fields = (embeds: unknown[]) => (embeds[0] as { fields: { name: string; value: string }[] }).fields

  test('adds each team channel to its field once and removes it when voice is gone', () => {
    const embed = {
      title: 'Draft',
      fields: [
        { name: 'Map', value: 'Pangaea' },
        { name: 'Team A', value: '1. <@1>' },
        { name: 'Team B', value: '1. <@2>' },
      ],
      toJSON() {
        return { title: this.title, fields: this.fields }
      },
    }
    const once = withMatchVoiceLinks([embed], teams)
    expect(fields(once).map(field => field.value)).toEqual(['Pangaea', `1. <@1>\n<#${A}>`, `1. <@2>\n<#${B}>`])
    expect(withMatchVoiceLinks(once, teams)).toEqual(once)
    expect(fields(withMatchVoiceLinks(once, null)).map(field => field.value)).toEqual(['Pangaea', '1. <@1>', '1. <@2>'])
  })

  test('puts a shared room under the first player column', () => {
    const shared = { guildId: GUILD, rooms: [{ room: 'all', channelId: A }] }
    const ffa = withMatchVoiceLinks(
      [
        {
          fields: [
            { name: 'Note', value: 'x' },
            { name: 'Players', value: '1. <@1>\n2. <@2>' },
          ],
        },
      ],
      shared,
    )
    expect(fields(ffa).map(field => field.value)).toEqual(['x', `1. <@1>\n2. <@2>\n<#${A}>`])
    const duel = withMatchVoiceLinks(
      [
        {
          fields: [
            { name: 'Team A', value: '1. <@1>' },
            { name: 'Team B', value: '1. <@2>' },
          ],
        },
      ],
      shared,
    )
    expect(fields(duel).map(field => field.value)).toEqual([`1. <@1>\n<#${A}>`, '1. <@2>'])
  })
})
