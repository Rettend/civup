import type { Env } from '../../src/env.ts'
import { afterEach, expect, spyOn, test } from 'bun:test'
import { SESSION_COOKIE_NAME } from '@rttnd/gau/core'
import { CIVUP_ACTIVITY_USER_ID_HEADER, CIVUP_INTERNAL_SECRET_HEADER } from '@civup/utils'
import { createAccountAdapter } from '../../src/services/account/adapter.ts'
import { createAccountAuth } from '../../src/services/account/auth.ts'
import { createBotTestApp } from '../helpers/app-harness.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase } from '../helpers/test-env.ts'

const path = '/api/match/game/votes'
const reported = Date.now()
const close: (() => void)[] = []
afterEach(() => {
  for (const dispose of close.splice(0)) dispose()
})

async function setup(mode = '3v3', teams = 2) {
  const { sqlite } = await createTestDatabase()
  close.push(() => sqlite.close())
  const stored = new Map<string, string>()
  const env = {
    DB: createSqliteD1Database(sqlite),
    AUTOSAVE_UPLOADS: {
      async get(key: string) {
        const body = stored.get(key)
        return body ? new Response(body) : null
      },
      async put(key: string, body: string, options: R2PutOptions) {
        expect(options.customMetadata?.vote).toBe(body)
        stored.set(key, body)
      },
      async delete(key: string) {
        stored.delete(key)
      },
    },
    ALLOWED_DISCORD_GUILD_ID: 'home',
    ACCOUNT_PUBLIC_ORIGIN: 'https://app.example',
    ACCOUNT_DESKTOP_CALLBACK: 'civup://oauth/callback',
    ACCOUNT_AUTH_SECRET: 'synthetic-account-secret-used-only-for-tests',
    ACCOUNT_APP_ONLY: 'false',
    APP_UPLOADS_DISABLED: 'true',
    DISCORD_APPLICATION_ID: 'application',
    DISCORD_CLIENT_SECRET: 'synthetic-provider-secret',
    CIVUP_SECRET: 'internal',
  } as unknown as Env['Bindings']
  const app = createBotTestApp()
  const token = async (id: string) => {
    const adapter = createAccountAdapter(env.DB)
    const user = await adapter.createUser({ name: 'Player' })
    await adapter.linkAccount({ userId: user.id, provider: 'discord', providerAccountId: id })
    return createAccountAuth(env)!.auth.createSession(user.id)
  }
  const auth = await token('100')
  sqlite.run(
    `INSERT INTO matches (id, game_mode, status, created_at, completed_at) VALUES ('game',?,'completed',1,?)`,
    [mode, reported],
  )
  sqlite.run(
    `INSERT INTO session_directory (session_id,match_id,phase,mode,host_id,guild_id,version,roster_json,config_json,created_at,updated_at,last_activity_at)
    VALUES ('game','game','reported',?,'100','home',1,'{}','{}',1,1,1)`,
    [mode],
  )
  const size = Number(mode[0]) || 2
  for (let i = 0; i < teams * size; i++) {
    const id = `10${i}`
    sqlite.run('INSERT OR IGNORE INTO players(id,display_name,created_at) VALUES (?,?,1)', [id, id])
    const team = Math.floor(i / size)
    sqlite.run(`INSERT INTO match_participants(match_id,player_id,team,placement) VALUES ('game',?,?,?)`, [
      id,
      team,
      team + 1,
    ])
  }
  const send = (body?: unknown, headers: Record<string, string> = { Authorization: `Bearer ${auth}` }) =>
    app.request(
      path,
      {
        method: body === undefined ? 'GET' : 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      env,
    )
  const pick = (team: number, playerId: string | null) => send({ team, playerId })
  const read = async (id?: string) => {
    const response = await send(undefined, id ? { Authorization: `Bearer ${await token(id)}` } : undefined)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('no-store')
    return response.json()
  }
  return { sqlite, stored, auth, token, send, pick, read, env }
}

test('only signed-in app players in the match can vote or read', async () => {
  const { send, auth, token, stored, sqlite } = await setup()
  for (const headers of [
    {},
    { Cookie: `${SESSION_COOKIE_NAME}=${auth}` },
    { [CIVUP_INTERNAL_SECRET_HEADER]: 'internal', [CIVUP_ACTIVITY_USER_ID_HEADER]: '100' },
    { Authorization: `Bearer ${auth}`, Origin: 'https://app.example' },
  ]) {
    expect((await send(undefined, headers)).status).toBe(401)
    expect((await send({ team: 1, playerId: '104' }, headers)).status).toBe('Cookie' in headers ? 403 : 401)
  }
  const other = { Authorization: `Bearer ${await token('999')}` }
  expect((await send(undefined, other)).status).toBe(403)
  expect((await send({ team: 1, playerId: '103' }, other)).status).toBe(403)
  sqlite.run(`UPDATE session_directory SET guild_id='elsewhere'`)
  expect((await send()).status).toBe(403)
  expect(stored.size).toBe(0)
})

test('a server without storage has no vote route for the app to use', async () => {
  const { env, send, pick } = await setup()
  delete env.AUTOSAVE_UPLOADS
  expect((await send()).status).toBe(404)
  expect((await pick(1, '103')).status).toBe(404)
})

test('refuses self, wrong or unknown teams, unknown players and a supplied voter', async () => {
  const { pick, send, stored } = await setup()
  for (const [team, id] of [
    [0, '100'],
    [1, '102'],
    [3, '103'],
    [0, 'unknown'],
  ] as const)
    expect((await pick(team, id)).status).toBe(400)
  expect((await send({ team: 0, playerId: '101', voterId: '104' })).status).toBe(400)
  expect((await send({ team: 1 })).status).toBe(400)
  expect(stored.size).toBe(0)
})

test('independent picks can be edited and cleared, and only the caller sees them', async () => {
  const { pick, read, stored, sqlite } = await setup()
  sqlite.run('UPDATE session_directory SET guild_id=NULL')
  expect(await read()).toEqual({ open: true, picks: { 0: null, 1: null } })
  expect((await Promise.all([pick(0, '101'), pick(1, '104')])).map(r => r.status)).toEqual([204, 204])
  expect((await pick(0, '102')).status).toBe(204)
  expect(stored.size).toBe(2)
  expect(await read()).toEqual({ open: true, picks: { 0: '102', 1: '104' } })
  expect(await read('101')).toEqual({ open: true, picks: { 0: null, 1: null } })
  expect((await pick(1, null)).status).toBe(204)
  expect(await read()).toEqual({ open: true, picks: { 0: '102', 1: null } })
})

test('pairs skip their own team, including in a four-team game', async () => {
  for (const count of [2, 4]) {
    const { pick, read } = await setup('2v2', count)
    expect((await pick(0, '101')).status).toBe(400)
    expect((await pick(1, '102')).status).toBe(204)
    expect(await read()).toEqual({ open: true, picks: count === 2 ? { 1: '102' } : { 1: '102', 2: null, 3: null } })
  }
})

test('duels, FFA and unreported matches do not accept votes', async () => {
  const { sqlite, pick, send } = await setup()
  for (const mode of ['1v1', 'ffa', '3v3']) {
    sqlite.run('UPDATE matches SET game_mode=?,status=?', [mode, mode === '3v3' ? 'active' : 'completed'])
    expect((await send()).status).toBe(409)
    expect((await pick(1, '103')).status).toBe(409)
  }
})

test('voting closes exactly 48 hours after reporting; existing choices remain private and readable', async () => {
  const { sqlite, pick, read } = await setup()
  const now = Date.now()
  const clock = spyOn(Date, 'now').mockReturnValue(now)
  try {
    sqlite.run('UPDATE matches SET completed_at=?', [now - 48 * 3600_000 + 1])
    expect((await pick(1, '103')).status).toBe(204)
    clock.mockReturnValue(now + 1)
    expect((await pick(1, '104')).status).toBe(409)
    expect((await pick(1, null)).status).toBe(409)
    expect(await read()).toEqual({ open: false, picks: { 0: null, 1: '103' } })
  } finally {
    clock.mockRestore()
  }
})

test('corrections, substitutions and cancellation preserve earlier votes separately', async () => {
  const { sqlite, stored, token, send, pick, read } = await setup()
  expect((await pick(1, '103')).status).toBe(204)
  const first = [...stored.values()][0]!
  sqlite.run(`INSERT INTO match_change_audit(match_id,revision,request_id,authority,action,reason,accepted_at,before_json,after_json)
    VALUES ('game',1,'change','host','result','Updated',1,'{}','{}')`)
  expect((await pick(1, '104')).status).toBe(409)
  sqlite.run('UPDATE match_participants SET placement=3-placement')
  sqlite.run('UPDATE match_change_audit SET applied_at=2')
  expect(await read()).toEqual({ open: true, picks: { 0: null, 1: null } })
  expect((await pick(1, '104')).status).toBe(204)
  const old = await token('104')
  sqlite.run(`INSERT INTO players(id,display_name,created_at) VALUES ('sub','Sub',1)`)
  sqlite.run(`UPDATE match_participants SET player_id='sub' WHERE player_id='104'`)
  expect((await send(undefined, { Authorization: `Bearer ${old}` })).status).toBe(403)
  expect((await pick(1, '104')).status).toBe(400)
  expect((await pick(1, 'sub')).status).toBe(204)
  sqlite.run(`UPDATE matches SET status='cancelled'`)
  expect((await send()).status).toBe(409)
  expect((await pick(1, '105')).status).toBe(409)
  expect([...stored.values()]).toContain(first)
  expect([...stored.values()].map(s => JSON.parse(s).revision)).toEqual([0, 1, 1])
  expect(new Set([...stored.values()].map(s => JSON.parse(s).result)).size).toBe(3)
})
