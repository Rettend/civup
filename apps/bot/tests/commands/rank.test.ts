import { expect, spyOn, test } from 'bun:test'
import { MessageFlags } from 'discord-api-types/v10'
import { matches, playerRatingEvents, players, seasons } from '@civup/db'
import { command_rank } from '../../src/commands/rank.ts'
import { ephemeralResponseEmbed } from '../../src/embeds/response.ts'
import { setSystemChannel } from '../../src/services/system/channels.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const modes = ['duel', 'duo', 'squad', 'ffa']
interface RankScenario {
  delivery: 'private' | 'public' | 'redirected'
  fails?: boolean
  options?: { player?: string; mode?: string; games?: string; season?: string }
  expectedModes?: string[]
  gameCount?: number | Record<string, number>
  expectedContent?: string
  inCommandsChannel?: boolean
}

const playerId = '100010000000000099'
const scenarios: RankScenario[] = (['private', 'public', 'redirected'] as const).flatMap(delivery =>
  [false, true].map(fails => ({ delivery, fails })),
)
scenarios.push(
  { delivery: 'private', options: { mode: 'duel' }, expectedModes: ['duel'] },
  { delivery: 'private', options: { mode: 'all' }, inCommandsChannel: true },
  { delivery: 'private', options: { mode: 'overall' } },
  { delivery: 'private', options: { games: '50' } },
  { delivery: 'private', options: { season: '7' } },
  { delivery: 'private', options: { player: playerId } },
  {
    delivery: 'private',
    fails: true,
    options: { player: playerId, mode: 'all', games: '50', season: '7' },
  },
  {
    delivery: 'redirected',
    options: { mode: 'duo', games: '50', season: '7' },
    expectedModes: ['duo'],
  },
  {
    delivery: 'public',
    options: { mode: 'all' },
    gameCount: { duel: 4, duo: 5, squad: 6, ffa: 4 },
    expectedModes: ['duo', 'squad'],
  },
  {
    delivery: 'private',
    options: { mode: 'all' },
    gameCount: 4,
    expectedContent: 'Not enough games in this season.',
  },
  {
    delivery: 'public',
    options: { mode: 'duel' },
    gameCount: 4,
    expectedModes: ['duel'],
  },
  ...['all', 'duel'].map(mode => ({
    delivery: 'private' as const,
    options: { player: playerId, mode, games: '50', season: '7' },
    gameCount: 0,
    expectedContent: mode === 'all' ? 'Not enough games in this season.' : 'No ranked games found for this view.',
  })),
  {
    delivery: 'private',
    options: { player: playerId, season: '8' },
    expectedContent: 'Season 8 was not found.',
  },
)

test.each(scenarios)(
  'rank delivers one ordered gallery or a short response: %j',
  async ({
    delivery,
    fails = false,
    options,
    expectedModes = modes,
    gameCount = 5,
    expectedContent,
    inCommandsChannel,
  }) => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    const requests: Request[] = []
    const feedback: any[] = []
    const originalEdits: any[] = []
    const log = spyOn(console, 'error').mockImplementation(() => {})
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      if (new URL(request.url).hostname === 'cdn.discordapp.com') return new Response(null, { status: 404 })
      if (request.headers.get('content-type')?.includes('application/json')) {
        feedback.push(await request.json())
        return Response.json({ id: 'feedback' })
      }
      requests.push(request)
      if (fails) return Response.json({ message: 'Synthetic upload failure' }, { status: 403 })
      return Response.json({ id: `message-${requests.length}` })
    }) as typeof fetch

    try {
      await db.insert(players).values({ id: playerId, displayName: 'Graph Player', createdAt: 0 })
      if (options?.season === '7') {
        await db
          .insert(seasons)
          .values({ id: 'season-7', seasonNumber: 7, name: 'Season 7', startsAt: 0, active: true })
      }
      for (const [mode, gameMode] of [
        ['duel', '1v1'],
        ['duo', '2v2'],
        ['squad', '4v4'],
        ['ffa', 'ffa'],
      ] as const) {
        const modeGameCount = typeof gameCount === 'number' ? gameCount : (gameCount[mode] ?? 0)
        for (let index = 0; index < modeGameCount; index++) {
          const matchId = `${mode}-${index}`
          await db.insert(matches).values({
            id: matchId,
            gameMode,
            status: 'completed',
            createdAt: index,
            completedAt: index,
            seasonId: options?.season === '7' ? 'season-7' : undefined,
          })
          await db.insert(playerRatingEvents).values({
            matchId,
            playerId,
            mode,
            gameMode,
            ratingBeforeMu: 25 + index,
            ratingBeforeSigma: 6,
            ratingAfterMu: 26 + index,
            ratingAfterSigma: 6,
            matchCreatedAt: index,
            matchCompletedAt: index,
            seasonId: options?.season === '7' ? 'season-7' : undefined,
          })
        }
      }
      await setSystemChannel(kv, 'commands', 'commands-channel')
      let ephemeral = false
      const context = {
        env: {
          DB: createSqliteD1Database(sqlite),
          KV: kv,
          DISCORD_TOKEN: 'bot-token',
          DISCORD_APPLICATION_ID: 'application',
        },
        var: { ...(delivery === 'private' ? {} : { player: playerId }), ...options },
        interaction: {
          guild_id: 'guild',
          channel_id: delivery === 'public' || inCommandsChannel ? 'commands-channel' : 'other-channel',
          token: 'interaction',
          member: {
            user: {
              id: delivery === 'private' ? playerId : '100010000000000098',
              username: delivery === 'private' ? 'Graph Player' : 'Other Player',
            },
          },
        },
        executionCtx: { waitUntil() {} },
        async followup(payload?: unknown) {
          originalEdits.push(payload == null ? null : JSON.parse(JSON.stringify(payload)))
        },
        flags(flag: string) {
          expect(flag).toBe('EPHEMERAL')
          ephemeral = true
          return context
        },
        async resDefer(callback: (value: unknown) => Promise<void>) {
          expect(ephemeral).toBe(delivery !== 'public')
          await callback(context)
          return new Response(null)
        },
      }
      await command_rank.handler(context as unknown as Parameters<typeof command_rank.handler>[0])

      expect(ephemeral).toBe(delivery !== 'public')
      if (expectedContent) {
        expect(requests).toEqual([])
        expect(feedback).toEqual([])
        expect(originalEdits).toEqual([{ content: expectedContent, allowed_mentions: { parse: [] } }])
        expect(log).not.toHaveBeenCalled()
        return
      }
      expect(requests).toHaveLength(1)
      const request = requests[0]!
      const form = await request.formData()
      const payload = JSON.parse(form.get('payload_json') as string)
      expect(payload.attachments).toEqual(
        expectedModes.map((mode, index) => ({ id: index, filename: `rank-${mode}-${options?.games ?? '20'}.png` })),
      )
      expect([...form.keys()]).toEqual(['payload_json', ...expectedModes.map((_, index) => `files[${index}]`)])
      for (const [index, mode] of expectedModes.entries()) {
        const file = form.get(`files[${index}]`) as File
        expect(file.name).toBe(`rank-${mode}-${options?.games ?? '20'}.png`)
        expect(file.type).toBe('image/png')
        const bytes = new Uint8Array(await file.arrayBuffer())
        expect(bytes.length).toBeGreaterThan(100)
        expect(bytes.slice(0, 8)).toEqual(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]))
        expect(new TextDecoder().decode(bytes.slice(12, 16))).toBe('IHDR')
        expect(new TextDecoder().decode(bytes.slice(-8, -4))).toBe('IEND')
      }
      expect(payload.content ?? null).toBeNull()
      expect(payload.embeds ?? []).toEqual([])
      expect(payload.components ?? []).toEqual([])
      expect(payload.allowed_mentions).toEqual({ parse: [] })
      expect(payload.flags).toBeUndefined()
      expect(request.method).toBe(delivery === 'redirected' ? 'POST' : 'PATCH')
      expect(new URL(request.url).pathname).toBe(
        delivery === 'redirected'
          ? '/api/v10/channels/commands-channel/messages'
          : '/api/v10/webhooks/application/interaction/messages/@original',
      )
      if (fails) {
        const expectedEmbed = ephemeralResponseEmbed('Couldn’t send rank graphs.', 'error').toJSON()
        if (delivery !== 'public') {
          expect(originalEdits).toEqual([{ embeds: [expectedEmbed], allowed_mentions: { parse: [] } }])
          expect(feedback).toEqual([])
        } else {
          expect(originalEdits).toEqual([null])
          expect(feedback).toEqual([
            {
              embeds: [expectedEmbed],
              allowed_mentions: { parse: [] },
              flags: MessageFlags.Ephemeral,
            },
          ])
        }
        expect(log).toHaveBeenCalledTimes(1)
      } else {
        expect(feedback).toEqual([])
        expect(originalEdits).toEqual(
          delivery === 'redirected'
            ? [{ embeds: [ephemeralResponseEmbed('Posted in <#commands-channel>.', 'info').toJSON()] }]
            : [],
        )
        expect(log).not.toHaveBeenCalled()
      }
    } finally {
      globalThis.fetch = originalFetch
      log.mockRestore()
      sqlite.close()
    }
  },
)
