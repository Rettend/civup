import type { Env } from '../../src/env.ts'
import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import {
  accountPlayers,
  authAccounts,
  authUsers,
  createDb,
  playerTrophies,
  playerTrophyAudit,
  players,
} from '@civup/db'
import { registerTrophyRoutes } from '../../src/routes/trophies.ts'
import { TROPHIES_PER_PLAYER } from '../../src/services/player/trophies.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const day = 24 * 60 * 60 * 1000
const valid = { event: 'Autumn Cup', placement: 2, awardedAt: Date.now() - 3 * day }

async function setup() {
  const { sqlite } = await createTestDatabase()
  const env = { DB: createSqliteD1Database(sqlite), KV: createTestKv(), CIVUP_SECRET: 'secret' } as Env['Bindings']
  const db = createDb(env.DB)
  await db.insert(players).values(['101', '800', '900'].map(id => ({ id, displayName: `Player ${id}`, createdAt: 1 })))
  for (const [accountId, playerId, role] of [
    ['account-moderator', '900', 'moderator'],
    ['account-player', '800', 'user'],
  ] as const) {
    await db.insert(authUsers).values({ id: accountId, name: playerId, role, createdAt: 1 })
    await db.insert(authAccounts).values({ userId: accountId, provider: 'discord', providerAccountId: playerId })
    await db.insert(accountPlayers).values({ accountId, playerId, discordId: playerId })
  }
  const app = new Hono<Env>()
  app.use('*', async (c, next) => {
    const player = c.req.header('test-player')
    if (player)
      c.set('accountIdentity', {
        accountId: '',
        userId: player,
        displayName: player,
        avatarUrl: null,
        guildId: null,
        guildPermissions: null,
      })
    await next()
  })
  registerTrophyRoutes(app)
  const request = (actor: string, method: 'POST' | 'DELETE', path: string, body: unknown) =>
    app.fetch(
      new Request(`https://test.invalid/api/moderation/players/101/trophies${path}`, {
        method,
        headers: { 'test-player': actor },
        body: JSON.stringify(body),
      }),
      env,
    )
  return { db, sqlite, request }
}

test('only moderators can give or remove trophies, and each change is audited', async () => {
  const { db, sqlite, request } = await setup()
  try {
    expect((await request('800', 'POST', '', valid)).status).toBe(403)
    expect(await db.select().from(playerTrophies)).toEqual([])

    const added = await request('900', 'POST', '', valid)
    expect(added.status).toBe(201)
    const { trophy } = (await added.json()) as { trophy: { id: string } }
    expect(trophy).toMatchObject({ event: 'Autumn Cup', placement: 2, source: 'moderator', url: null })
    expect(await db.select().from(playerTrophies)).toMatchObject([
      { id: trophy.id, playerId: '101', createdBy: 'account-moderator' },
    ])

    expect((await request('800', 'DELETE', `/${trophy.id}`, { reason: 'Wrong player.' })).status).toBe(403)
    expect(await db.select().from(playerTrophies)).toHaveLength(1)
    const noReason = await request('900', 'DELETE', `/${trophy.id}`, {})
    expect(noReason.status).toBe(400)
    expect(await noReason.json()).toEqual({ error: 'Give a reason of up to 1,000 characters.' })
    expect((await request('900', 'DELETE', `/${trophy.id}`, { reason: 'Wrong player.' })).status).toBe(200)
    expect(await db.select().from(playerTrophies)).toEqual([])

    const audit = await db.select().from(playerTrophyAudit)
    const byAction = (action: string) => audit.find(row => row.action === action)
    expect(audit).toHaveLength(2)
    expect(byAction('add')).toMatchObject({ trophyId: trophy.id, actorAccountId: 'account-moderator', reason: null })
    // The audit keeps what was removed.
    expect(byAction('remove')).toMatchObject({
      trophyId: trophy.id,
      actorAccountId: 'account-moderator',
      reason: 'Wrong player.',
      event: 'Autumn Cup',
      placement: 2,
      playerId: '101',
    })
  } finally {
    sqlite.close()
  }
})

test('trophies with an unusable placement, date, link or event name are refused with a clear message', async () => {
  const { db, sqlite, request } = await setup()
  try {
    for (const [input, error] of [
      [{ ...valid, placement: 0 }, 'Choose a placement from 1 to 64.'],
      [{ ...valid, placement: 65 }, 'Choose a placement from 1 to 64.'],
      [{ ...valid, placement: 1.5 }, 'Choose a placement from 1 to 64.'],
      [{ ...valid, event: '  ' }, 'Give the event a name of up to 80 characters.'],
      [{ ...valid, event: 'x'.repeat(81) }, 'Give the event a name of up to 80 characters.'],
      [{ ...valid, awardedAt: Date.now() + 3 * day }, 'Choose the date the event ended, from 2016 until today.'],
      [{ ...valid, awardedAt: Date.UTC(2015, 0, 1) }, 'Choose the date the event ended, from 2016 until today.'],
      [{ ...valid, url: 'javascript:alert(1)' }, 'Use a link that starts with https:// and is up to 500 characters.'],
    ] as const) {
      const response = await request('900', 'POST', '', input)
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error })
    }
    expect((await request('900', 'POST', '', { ...valid, event: 'x'.repeat(80), placement: 64 })).status).toBe(201)

    await db.insert(playerTrophies).values(
      Array.from({ length: TROPHIES_PER_PLAYER - 1 }, (_, index) => ({
        id: `filler-${index}`,
        playerId: '101',
        event: 'Filler',
        placement: 1,
        awardedAt: 1_500_000_000_000,
        source: 'import' as const,
        createdBy: 'account-moderator',
        createdAt: 1,
      })),
    )
    const full = await request('900', 'POST', '', valid)
    expect(full.status).toBe(409)
    expect(await full.json()).toEqual({ error: 'A player can have up to 50 trophies. Remove one first.' })
  } finally {
    sqlite.close()
  }
})
