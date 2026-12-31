import type { Env } from '../../src/env.ts'
import type { ActiveSessionRecord } from '../../src/session-runtime/session-record.ts'
import type { CivupPostgameReport } from '@civup/analyzer/postgame'
import { afterEach, expect, test } from 'bun:test'
import { unlink } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { Hono } from 'hono'
import { civHash, crc32 } from '@civup/analyzer'
import { CIVUP_ANALYSIS_METRICS, CIVUP_REPORT_IMPORT_LIMITS, compactPostgameReport } from '@civup/analyzer/postgame'
import { parseCiv6SaveMetadata } from '@civup/civ6-save-metadata'
import { createDb, authUsers, accountPlayers, authAccounts } from '@civup/db'
import { expandPublicExternalGameAnalysis, expandPublicGameAnalysis } from '@civup/session/game-archive'
import { CIVUP_ACTIVITY_USER_ID_HEADER, CIVUP_INTERNAL_SECRET_HEADER } from '@civup/utils'
import { backfillBenchmarks } from '../../scripts/benchmarks.ts'
import { runGameAnalysisWorker, watchGameAnalysisWorker } from '../../scripts/game-analysis-worker.ts'
import { registerExternalGameArchiveRoutes } from '../../src/routes/external-game-archive.ts'
import {
  registerGameArchivePublicCors,
  registerGameArchiveRoutes,
  archiveResponse,
} from '../../src/routes/game-archive.ts'
import { registerUploadRoutes } from '../../src/routes/uploads.ts'
import { cleanAnalyzedArchives } from '../../src/services/archive-retention.ts'
import { registerExternalGameUpload } from '../../src/services/external-game-archive.ts'
import {
  ARCHIVE_LEASE_MS,
  CAPTURE_CONTEXT_TTL_MS,
  archiveHash,
  boundedPostgameReport,
  claimArchiveJob,
  gameArchiveCommand,
  leasedArchiveJob,
  MAX_ARCHIVE_REPORT_BYTES,
} from '../../src/services/game-archive.ts'
import { DEFAULT_DRAFT_CONFIG } from '../../src/services/lobby/normalize.ts'
import { drainPlayerSummaryQueue } from '../../src/services/player-summary/projection.ts'
import { getPublicMatch } from '../../src/services/public-statistics/matches.ts'
import { SessionDO } from '../../src/session-runtime/session-do.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createFakeDurableObjectState } from '../helpers/session-runtime.ts'
import { createTestDatabase } from '../helpers/test-env.ts'

const SECRET = 'synthetic-archive-secret'
const PROCESSOR_SECRET = 'synthetic-processing-secret'
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
})

test('lobby setup requires a current participant and never creates a recording', async () => {
  const h = await harness()
  h.record.mode = '1v1'
  h.sqlite.run("UPDATE match_participants SET civ_id='rome-trajan' WHERE player_id='host'")
  const steam = '76561190000000001'
  h.sqlite.run("INSERT INTO auth_users (id,created_at) VALUES ('account-host',0)")
  h.sqlite.run(
    "INSERT INTO auth_accounts (user_id,provider,provider_account_id) VALUES ('account-host','discord','host')",
  )
  h.sqlite.run("INSERT INTO account_players (account_id,player_id,discord_id) VALUES ('account-host','host','host')")
  h.sqlite.run("INSERT INTO auth_accounts (user_id,provider,provider_account_id) VALUES ('account-host','steam',?)", [
    steam,
  ])
  const path = '/api/games/session/lobby-context'
  h.useAccount('account-host', 'host')
  const response = await h.request(path)
  expect(response.status).toBe(200)
  expect(response.headers.get('Cache-Control')).toContain('no-store')
  const setup = await response.json<any>()
  expect(setup).toMatchObject({ playerId: 'host', host: true, sessionVersion: 7, settingsRevision: 1 })
  expect(setup.seats[0]).toMatchObject({ leaderType: 'LEADER_TRAJAN', lobbySlot: 0, draftSeat: 0 })
  expect(setup.seats[0].steamHash).toBe(await archiveHash(`session:${steam}`))
  expect(JSON.stringify(setup)).not.toContain(steam)
  expect(setup.importId).toStartWith('lobby-')
  expect((await (await h.request(path)).json<any>()).importId).toBe(setup.importId)
  h.sqlite.run("UPDATE match_participants SET civ_id='gaul-vercingetorix' WHERE player_id='host'")
  expect((await (await h.request(path)).json<any>()).importId).not.toBe(setup.importId)
  expect(setup.attemptId).toBeUndefined()
  expect(h.count('game_attempts')).toBe(0)
  h.useAccount('account-outside', 'replacement')
  expect((await h.request(path, {}, 'replacement')).status).toBe(403)
})

test('the Civ lobby keeps its places and tells the match when they change', async () => {
  const h = await harness()
  h.record.mode = '1v1'
  const state = createFakeDurableObjectState()
  await state.storage.put('session-record', h.record)
  const room = new SessionDO(state, { DB: h.db, CIVUP_SECRET: SECRET } as any)
  const sent: any[] = []
  ;(room as any).getConnections = () => [
    { id: 'a', readyState: 1, state: { playerId: 'guest' }, send: (text: string) => sent.push(JSON.parse(text)) },
  ]
  const run = (actor: string, command: Record<string, unknown>) =>
    room.onRequest(
      new Request('https://session/commands/game-archive', {
        method: 'POST',
        headers: { [CIVUP_INTERNAL_SECRET_HEADER]: SECRET },
        body: JSON.stringify({ actor, command: { accountId: 'account', ...command } }),
      }),
    )
  const before = await (await run('host', { type: 'lobby-context' })).json<any>()
  expect(before.civLobby).toEqual({ version: 0, revision: 0, applied: false, lobby: null, hostId: 'host' })
  expect(before.seats.map((seat: any) => [seat.civSlot, seat.team])).toEqual([
    [1, 1],
    [0, 0],
  ])
  const swap = { type: 'lobby-change', change: 'swap', a: 'host', b: 'guest', version: 0 }
  expect((await run('guest', swap)).status).toBe(403)
  const after = await (await run('host', swap)).json<any>()
  expect(after.seats.map((seat: any) => [seat.lobbySlot, seat.civSlot, seat.team])).toEqual([
    [0, 0, 1],
    [1, 1, 0],
  ])
  // The recording link depends on the import, so moving places must not change it.
  expect(after.importId).toBe(before.importId)
  expect(sent).toEqual([{ type: 'civ-lobby', sessionId: 'session', revision: 1 }])
  expect((await run('host', swap)).status).toBe(409)
  expect((await (await run('guest', { type: 'lobby-context' })).json<any>()).civLobby.version).toBe(1)
  // Discord Activity sign-ins have no account, and they can still read the seats and swap.
  const activity = await room.onRequest(
    new Request('https://session/commands/game-archive', {
      method: 'POST',
      headers: { [CIVUP_INTERNAL_SECRET_HEADER]: SECRET },
      body: JSON.stringify({ actor: 'host', command: { ...swap, version: 1, accountId: null } }),
    }),
  )
  expect(activity.status).toBe(200)
  expect(await activity.json<any>()).toMatchObject({ accountId: null, playerId: 'host', civLobby: { version: 2 } })
  h.record.phase = 'reported'
  await state.storage.put('session-record', h.record)
  expect((await run('host', { ...swap, version: 2 })).status).toBe(403)
})

test('a participant can link the first recording by exact leaders without the host', async () => {
  const h = await harness()
  const draftCompletedAt = Date.now() - 20 * 60_000
  const savedAt = draftCompletedAt + 1_000
  h.sqlite.run("UPDATE matches SET draft_data=? WHERE id='match'", [JSON.stringify({ completedAt: draftCompletedAt })])
  h.sqlite.run("UPDATE match_participants SET civ_id='rome-trajan' WHERE player_id='host'")
  h.sqlite.run("UPDATE match_participants SET civ_id='gaul-vercingetorix' WHERE player_id='guest'")
  h.sqlite.run(`INSERT INTO session_directory
    (session_id,phase,mode,host_id,match_id,version,roster_json,config_json,created_at,updated_at,last_activity_at)
    VALUES ('session','active','1v1','host','match',7,'{}','{}',0,0,0)`)
  const current = '/api/games/current-capture-context'
  const getContext = async (player: string) => (await h.request(current, {}, player)).json<any>()
  expect(await getContext('replacement')).toBeNull()
  expect(await getContext('guest')).toMatchObject({
    status: 'awaiting-host',
    sessionId: 'session',
    saveWindow: { after: draftCompletedAt, before: null },
  })

  const slots = [
    { slot: 2, leader: 'LEADER_TRAJAN' },
    { slot: 0, leader: 'LEADER_SUK_VERCINGETORIX' },
  ]
  const observe = (actor = 'guest', overrides: Record<string, unknown> = {}) =>
    h.request(
      '/api/games/session/automatic-attempt',
      {
        method: 'POST',
        body: JSON.stringify({ expectedVersion: 7, savedAt, slots, ...overrides }),
      },
      actor,
    )
  expect((await observe('replacement')).status).toBe(403)
  for (const overrides of [
    { savedAt: draftCompletedAt },
    { expectedVersion: 6 },
    {
      slots: [
        { slot: 2, leader: 'LEADER_TRAJAN' },
        { slot: 0, leader: 'LEADER_TRAJAN' },
      ],
    },
    {
      slots: [
        { slot: 2, leader: 'LEADER_TRAJAN' },
        { slot: 2, leader: 'LEADER_SUK_VERCINGETORIX' },
      ],
    },
    {
      slots: [
        { slot: 2, leader: 'LEADER_TRAJAN' },
        { slot: 0, leader: 'LEADER_UNKNOWN' },
      ],
    },
  ])
    expect(await (await observe('guest', overrides)).json<any>()).toMatchObject({ status: 'awaiting-host' })
  h.sqlite.run("UPDATE match_participants SET civ_id='rome-trajan' WHERE player_id='guest'")
  expect(await (await observe()).json<any>()).toMatchObject({ status: 'awaiting-host' })
  expect(h.count('game_attempts')).toBe(0)
  h.sqlite.run("UPDATE match_participants SET civ_id='gaul-vercingetorix' WHERE player_id='guest'")
  const [first, retry] = await Promise.all([observe(), observe('host')])
  const context = await first.json<any>()
  expect(context).toMatchObject({
    status: 'associated',
    playerId: 'guest',
    slots: [
      { slot: 0, playerId: 'guest', team: 1, leader: 'LEADER_SUK_VERCINGETORIX' },
      { slot: 2, playerId: 'host', team: 0, leader: 'LEADER_TRAJAN' },
    ],
  })
  expect(await retry.json<any>()).toMatchObject({
    status: 'associated',
    attemptId: context.attemptId,
    playerId: 'host',
  })
  expect(h.count('game_attempts')).toBe(1)
  expect(await getContext('guest')).toMatchObject({ status: 'associated', attemptId: context.attemptId })

  // A rehost seats the same leaders elsewhere.
  const rehosted = [
    { slot: 1, leader: 'LEADER_TRAJAN' },
    { slot: 3, leader: 'LEADER_SUK_VERCINGETORIX' },
  ]
  const linkedAt = Date.now() - 5_000
  h.sqlite.run('UPDATE game_attempts SET created_at=?', [linkedAt])
  for (const overrides of [{ savedAt, slots: rehosted }, { savedAt: linkedAt + 1_000 }])
    expect(await (await observe('guest', overrides)).json<any>()).toMatchObject({ attemptId: context.attemptId })
  const moved = await (await observe('guest', { savedAt: linkedAt + 2_000, slots: rehosted })).json<any>()
  expect(moved).toMatchObject({
    status: 'associated',
    slots: [
      { slot: 1, playerId: 'host', team: 0, leader: 'LEADER_TRAJAN' },
      { slot: 3, playerId: 'guest', team: 1, leader: 'LEADER_SUK_VERCINGETORIX' },
    ],
    // Never earlier than the link before it.
    saveWindow: { after: linkedAt },
  })
  expect(moved.attemptId).not.toBe(context.attemptId)
  expect(h.count('game_attempts')).toBe(2)

  // Another player's first save of the new game may be a little earlier than the proposer's.
  h.sqlite.run('UPDATE game_attempts SET created_at=? WHERE current=1', [Date.now() - 10 * 60_000])
  const later = Date.now() - 1_000
  const again = await (await observe('guest', { savedAt: later })).json<any>()
  expect(again.saveWindow.after).toBe(later - 5 * 60_000)
  expect(h.count('game_attempts')).toBe(3)
  // A player who still only has the game before it cannot switch the link back.
  const stale = await (await observe('guest', { savedAt: later - 60_000, slots: rehosted })).json<any>()
  expect(stale).toMatchObject({ attemptId: again.attemptId })
  expect(h.count('game_attempts')).toBe(3)

  // Players the host confirmed stay as they are.
  h.sqlite.run("UPDATE game_attempts SET command_key='confirmed' WHERE current=1")
  expect(await (await observe('guest', { savedAt: Date.now(), slots: rehosted })).json<any>()).toMatchObject({
    attemptId: again.attemptId,
  })
  expect(h.count('game_attempts')).toBe(3)
})

test('a host confirmation records the leaders the host saw, with the turns before it', async () => {
  const h = await harness()
  const draftCompletedAt = Date.now() - 20 * 60_000
  h.sqlite.run("UPDATE matches SET draft_data=? WHERE id='match'", [JSON.stringify({ completedAt: draftCompletedAt })])
  h.sqlite.run("UPDATE match_participants SET civ_id='rome-trajan' WHERE player_id='host'")
  h.sqlite.run("UPDATE match_participants SET civ_id='gaul-vercingetorix' WHERE player_id='guest'")
  const context = async () => (await h.request('/api/games/session/capture-context')).json<any>()
  const automatic = (slots: unknown) =>
    h.request('/api/games/session/automatic-attempt', {
      method: 'POST',
      body: JSON.stringify({ expectedVersion: 7, savedAt: Date.now() - 1_000, slots }),
    })
  const drafted = [
    { slot: 0, leader: 'LEADER_TRAJAN' },
    { slot: 1, leader: 'LEADER_SUK_VERCINGETORIX' },
  ]
  const linked = await (await automatic(drafted)).json<any>()
  const seats = (host?: string, guest?: string, swapped = false) => [
    { slot: swapped ? 1 : 0, playerId: 'host', ...(host && { leader: host }) },
    { slot: swapped ? 0 : 1, playerId: 'guest', ...(guest && { leader: guest }) },
  ]
  const confirm = async (commandKey: string, slots: unknown) => {
    const previousAttemptId = (await context()).attemptId
    return h.approve({ commandKey, previousAttemptId, slots })
  }

  // The two players traded leaders.
  const traded = seats('LEADER_SUK_VERCINGETORIX', 'LEADER_TRAJAN')
  const body = { commandKey: 'traded', previousAttemptId: linked.attemptId, slots: traded }
  expect((await h.approve(body)).status).toBe(200)
  expect((await h.approve(body)).status).toBe(200)
  expect((await h.approve({ ...body, slots: seats('LEADER_TRAJAN', 'LEADER_SUK_VERCINGETORIX') })).status).toBe(409)
  expect(h.count('game_attempts')).toBe(2)
  expect(await context()).toMatchObject({
    slots: [{ leader: 'LEADER_SUK_VERCINGETORIX' }, { leader: 'LEADER_TRAJAN' }],
    saveWindow: { after: draftCompletedAt },
  })

  // A rehost does not replace what the host confirmed, only the host does.
  const confirmed = (await context()).attemptId
  const rehosted = [
    { slot: 1, leader: 'LEADER_TRAJAN' },
    { slot: 0, leader: 'LEADER_SUK_VERCINGETORIX' },
  ]
  expect(await (await automatic(rehosted)).json<any>()).toMatchObject({ attemptId: confirmed })
  expect((await confirm('again', seats('LEADER_TRAJAN', 'LEADER_SUK_VERCINGETORIX', true))).status).toBe(200)
  expect(await context()).toMatchObject({
    slots: [{ playerId: 'guest' }, { playerId: 'host' }],
    saveWindow: { after: draftCompletedAt },
  })

  expect((await confirm('wrong', seats('Trajan', 'LEADER_TRAJAN'))).status).toBe(400)

  // Without a leader for every seat, as from an older app, the recording starts at the confirmation.
  for (const [commandKey, slots] of [
    ['older', seats()],
    ['partial', seats('LEADER_TRAJAN')],
  ] as const) {
    expect((await confirm(commandKey, slots)).status).toBe(200)
    const after = await context()
    expect(after.slots.map((slot: any) => slot.leader)).toEqual([undefined, undefined])
    expect(after.saveWindow.after).toBeGreaterThan(draftCompletedAt)
  }
})

test('the real serialized runtime fences mapping approval during an accepted report claim', async () => {
  const h = await harness()
  const state = createFakeDurableObjectState()
  await state.storage.put('session-record', h.record)
  await state.storage.put('report-claim', { matchId: 'match', claimId: 'reporting', expiresAt: Date.now() + 60_000 })
  const room = new SessionDO(state, { DB: h.db, CIVUP_SECRET: SECRET } as any)
  const command = {
    actor: 'host',
    command: {
      type: 'approve-attempt',
      expectedVersion: 7,
      commandKey: 'runtime',
      slots: [
        { slot: 0, playerId: 'host' },
        { slot: 1, playerId: 'guest' },
      ],
    },
  }
  const request = () =>
    new Request('https://session/commands/game-archive', {
      method: 'POST',
      headers: { [CIVUP_INTERNAL_SECRET_HEADER]: SECRET },
      body: JSON.stringify(command),
    })
  expect((await room.onRequest(request())).status).toBe(409)
  expect(h.count('game_attempts')).toBe(0)
  await state.storage.delete('report-claim')
  expect((await room.onRequest(request())).status).toBe(200)
  expect(h.count('game_attempts')).toBe(1)
  const context = await room.onRequest(
    new Request('https://session/commands/game-archive', {
      method: 'POST',
      headers: { [CIVUP_INTERNAL_SECRET_HEADER]: SECRET },
      body: JSON.stringify({ actor: 'host', command: { type: 'capture-context', accountId: 'verified-account' } }),
    }),
  )
  expect(await context.json<any>()).toMatchObject({
    status: 'associated',
    playerId: 'host',
    accountId: 'verified-account',
    sessionId: 'session',
  })
})

test('host pins canonical roster/settings, rejects forged slots, stale revision and local attempt identity', async () => {
  const h = await harness()
  expect(
    (
      await h.approve({
        slots: [
          { slot: 0, playerId: 'host' },
          { slot: 1, playerId: 'stranger' },
        ],
      })
    ).status,
  ).toBe(400)
  expect((await h.approve({}, 'guest')).status).toBe(403)
  expect((await h.approve({ expectedVersion: 6 })).status).toBe(409)
  const approved = await h.approve()
  expect(approved.status).toBe(200)
  const { attempt } = await approved.json<any>()
  expect(attempt.settings_revision).toBe(1)
  expect((await h.approve()).status).toBe(200)
  expect(h.count('game_attempts')).toBe(1)
  const upload = await h.init()
  expect((await h.register(upload.id, 'local-unverified-attempt')).status).toBe(409)
  expect((await h.register(upload.id, attempt.id, 'guest')).status).toBe(403)
  h.record.version++
  expect((await h.register(upload.id, attempt.id, 'host', 7)).status).toBe(409)
  h.record.config.gameSettings!.revision++
  expect((await h.register(upload.id, attempt.id, 'host', 8)).status).toBe(409)
  // A correction cannot mutate an existing approved mapping through a reused command.
  expect((await h.approve({ expectedVersion: 8 })).status).toBe(409)
  expect(h.count('game_artifacts')).toBe(0)
})

test('authenticated capture context discovers the current attempt without guilds or client identity grants', async () => {
  const h = await harness()
  const path = '/api/games/session/capture-context'
  expect((await h.request(path, undefined, null)).status).toBe(401)
  expect((await h.request(path, undefined, 'stranger')).status).toBe(403)
  expect(await (await h.request(path, undefined, 'guest')).json<any>()).toMatchObject({
    status: 'awaiting-host',
    reason: 'not-confirmed',
    playerId: 'guest',
    accountId: null,
  })
  const { attempt } = await (await h.approve()).json<any>()
  h.useAccount('verified-account', 'guest')
  const response = await h.request(`${path}?playerId=host&accountId=forged`, undefined, 'host')
  expect(response.status).toBe(200)
  expect(response.headers.get('Cache-Control')).toBe('private, no-store')
  const context = await response.json<any>()
  expect(context).toMatchObject({
    status: 'associated',
    playerId: 'guest',
    accountId: 'verified-account',
    sessionId: 'session',
    matchId: 'match',
    attemptId: attempt.id,
    revision: 7,
    sessionVersion: 7,
    settingsRevision: 1,
    phase: 'active',
    slots: [
      { slot: 0, playerId: 'host', team: 0 },
      { slot: 1, playerId: 'guest', team: 1 },
    ],
  })
  expect(context.expiresAt).toBeGreaterThan(Date.now())
  expect(context.expiresAt).toBeLessThanOrEqual(Date.now() + CAPTURE_CONTEXT_TTL_MS)
  for (const privateField of ['roster_hash', 'settings_hash', 'command_key', 'command_hash', 'approved_by'])
    expect(JSON.stringify(context)).not.toContain(privateField)
  h.record.version++
  expect(await (await h.request(path)).json<any>()).toMatchObject({ revision: 7, sessionVersion: 8 })
  h.record.config.gameSettings!.revision++
  expect(await (await h.request(path)).json<any>()).toMatchObject({
    status: 'awaiting-host',
    reason: 'settings-changed',
  })
  h.record.config.gameSettings!.revision--
  h.sqlite.run("UPDATE match_participants SET team=2 WHERE player_id='guest'")
  expect(await (await h.request(path)).json<any>()).toMatchObject({
    status: 'awaiting-host',
    reason: 'players-changed',
  })
  h.sqlite.run("UPDATE match_participants SET team=1 WHERE player_id='guest'")
  h.sqlite.run("UPDATE matches SET status='completed' WHERE id='match'")
  expect(await (await h.request(path)).json<any>()).toMatchObject({
    status: 'associated',
    phase: 'reported',
    revision: 7,
    sessionVersion: 8,
  })
  h.sqlite.run("UPDATE match_participants SET player_id='replacement' WHERE player_id='guest'")
  expect((await h.request(path)).status).toBe(403)
  const upload = await h.init('guest')
  expect((await h.register(upload.id, attempt.id, 'guest', 8)).status).toBe(403)
})

test.each(['activity', 'account'])(
  'initial %s host confirmation uses explicit game slots and exact retry receipts',
  async auth => {
    const h = await harness()
    if (auth === 'account') h.useAccount('account-a', 'host')
    const contextPath = '/api/games/session/capture-context'
    const before = await (await h.request(contextPath)).json<any>()
    expect(before).toMatchObject({ status: 'awaiting-host', currentAttemptId: null, sessionVersion: 7 })
    expect(h.count('game_attempts')).toBe(0)
    const slots = [
      { slot: 4, playerId: 'host' },
      { slot: 61, playerId: 'guest' },
    ]
    const body = { commandKey: 'reviewed-slots', expectedVersion: before.sessionVersion, slots }
    // The first response is deliberately discarded, as if delivery to the client was lost.
    expect((await h.approve(body)).status).toBe(200)
    h.record.version++
    const retry = await h.approve(body)
    expect(retry.status).toBe(200)
    const receipt = await retry.json<any>()
    expect(receipt.idempotent).toBe(true)
    expect(h.count('game_attempts')).toBe(1)
    expect(await (await h.request(contextPath)).json<any>()).toMatchObject({
      status: 'associated',
      attemptId: receipt.attempt.id,
      revision: 7,
      sessionVersion: 8,
      slots: [
        { slot: 4, playerId: 'host', team: 0 },
        { slot: 61, playerId: 'guest', team: 1 },
      ],
    })
    // Exact keys cannot be used to change reviewed slots or mint another attempt.
    expect((await h.approve({ ...body, slots: [{ slot: 5, playerId: 'host' }, slots[1]] })).status).toBe(409)
    expect(h.count('game_attempts')).toBe(1)
  },
)

test('a reloaded client gets the exact current predecessor after settings and roster changes without another attempt query', async () => {
  const h = await harness()
  const original = await (await h.approve()).json<any>()
  const contextPath = '/api/games/session/capture-context'
  h.record.version++
  h.record.config.gameSettings!.revision++
  h.queries.length = 0
  const settingsContext = await (await h.request(contextPath)).json<any>()
  expect(settingsContext).toMatchObject({
    status: 'awaiting-host',
    reason: 'settings-changed',
    currentAttemptId: original.attempt.id,
  })
  expect(h.queries.filter(query => query.sql.includes('FROM game_attempts'))).toHaveLength(1)
  expect(settingsContext.attemptId).toBeUndefined()
  // The original lost-response retry remains a conflict; no automatic replacement occurs.
  expect((await h.approve()).status).toBe(409)
  expect((await h.approve({ expectedVersion: 8, commandKey: 'missing-predecessor' })).status).toBe(409)
  const replacementBody = {
    expectedVersion: 8,
    commandKey: 'reviewed-settings',
    previousAttemptId: settingsContext.currentAttemptId,
  }
  const next = await (await h.approve(replacementBody)).json<any>()
  expect(next.attempt.previous_attempt_id).toBe(original.attempt.id)
  expect(next.attempt.id).not.toBe(original.attempt.id)
  expect((await h.approve(replacementBody)).status).toBe(200)
  expect(h.count('game_attempts')).toBe(2)
  h.record.roster.slots = ['host', 'replacement']
  h.record.version++
  h.sqlite.run("UPDATE match_participants SET player_id='replacement',team=2 WHERE player_id='guest'")
  const rosterContext = await (await h.request(contextPath)).json<any>()
  expect(rosterContext).toMatchObject({
    status: 'awaiting-host',
    reason: 'players-changed',
    currentAttemptId: next.attempt.id,
    sessionVersion: 9,
  })
  const approved = await h.approve({
    expectedVersion: 9,
    commandKey: 'reviewed-roster',
    previousAttemptId: rosterContext.currentAttemptId,
    slots: [
      { slot: 3, playerId: 'host' },
      { slot: 9, playerId: 'replacement' },
    ],
  })
  expect(approved.status).toBe(200)
  expect(await (await h.request(contextPath)).json<any>()).toMatchObject({
    status: 'associated',
    slots: [
      { slot: 3, playerId: 'host', team: 0 },
      { slot: 9, playerId: 'replacement', team: 2 },
    ],
  })
  expect(h.count('game_attempts')).toBe(3)
})

test('predecessor hints do not authorize nonhosts, forged actors, incomplete mappings or stale versions', async () => {
  const h = await harness()
  const original = await (await h.approve()).json<any>()
  h.record.version++
  h.record.config.gameSettings!.revision++
  const hint = await (await h.request('/api/games/session/capture-context', undefined, 'guest')).json<any>()
  const body = { commandKey: 'new-confirmation', expectedVersion: 8, previousAttemptId: hint.currentAttemptId }
  expect(hint.currentAttemptId).toBe(original.attempt.id)
  expect((await h.approve({ ...body, actor: 'host', userId: 'host', hostId: 'guest' }, 'guest')).status).toBe(403)
  h.useAccount('account-guest', 'guest')
  expect((await h.approve({ ...body, playerId: 'host', accountId: 'account-host' })).status).toBe(403)
  h.useAccount('account-host', 'host')
  expect((await h.approve({ ...body, expectedVersion: 7 })).status).toBe(409)
  expect((await h.approve({ ...body, slots: [{ slot: 4, playerId: 'host' }] })).status).toBe(400)
  expect(
    (
      await h.approve({
        ...body,
        slots: [
          { slot: 4, playerId: 'host' },
          { slot: 4, playerId: 'guest' },
        ],
      })
    ).status,
  ).toBe(400)
  expect(h.count('game_attempts')).toBe(1)
  expect(h.record.phase).toBe('active')
  expect(h.count('player_rating_events')).toBe(0)
})

test('capture context denies cancelled games and invalidated attempts rather than issuing a local association', async () => {
  const h = await harness()
  await h.approve()
  h.record.roster.slots.reverse()
  expect(await (await h.request('/api/games/session/capture-context')).json<any>()).toMatchObject({
    status: 'awaiting-host',
    reason: 'players-changed',
  })
  h.sqlite.run("UPDATE matches SET status='completed' WHERE id='match'")
  expect(await (await h.request('/api/games/session/capture-context')).json<any>()).toMatchObject({
    status: 'unavailable',
    reason: 'mapping-changed',
  })
  h.sqlite.run("UPDATE matches SET status='cancelled' WHERE id='match'")
  expect(await (await h.request('/api/games/session/capture-context')).json<any>()).toMatchObject({
    status: 'unavailable',
    reason: 'closed',
  })
})

test('a report analysed before acceptance can backfill pace from private R2 without exposing rows', async () => {
  const h = await harness()
  await h.contribute()
  const job = await h.claim()
  const report = fixtureReport(h.hash, h.bytes.length)
  report.contexts = [
    {
      gameSpeed: 'GAMESPEED_ONLINE',
      sourceIndexes: [0, 1],
      gameRandomSeed: null,
      mapRandomSeed: null,
      gameMode: null,
      mapFile: null,
      mapSize: null,
      mods: [],
      bbgVersion: null,
    },
  ]
  report.players[0]!.identities[0]!.leader = 'LEADER_TRAJAN'
  h.sqlite.run("UPDATE match_participants SET civ_id='rome-trajan' WHERE player_id='host'")
  h.sqlite.run("INSERT OR REPLACE INTO pace_start_ranks VALUES('match','host','tier3')")
  report.pace = {
    speed: 'GAMESPEED_ONLINE',
    mode: 'duel',
    players: [
      {
        slot: 0,
        leader: 'LEADER_TRAJAN',
        isHuman: true,
        log: [{ turn: 1, metrics: { cities: 2 } }],
        turns: [],
        timings: {},
      },
    ],
  }
  const result = await h.internal(`${job.id}/complete`, {
    leaseToken: job.lease_token,
    generation: job.generation,
    verifiedSha256: h.hash,
    report,
    pace: [{ slot: 0, turn: 1, metrics: { cities: 2 } }],
  })
  expect(result.status).toBe(200)
  expect(h.count('pace_samples')).toBe(0)
  h.sqlite.exec(`INSERT INTO seasons(id,season_number,name,starts_at) VALUES('s',1,'Season',1);
  UPDATE matches SET status='completed',season_id='s',completed_at=100;
  INSERT INTO season_match_reports(match_id,season_id,accepted_at,opponent_tiers) VALUES('match','s',100,'{"host":"tier2"}')`)
  const read = async (key: string) => h.bucket.objects.get(key)!
  expect(await backfillBenchmarks(h.db, read)).toEqual({ reports: 1, available: 1, stored: 0, failed: 0 })
  expect(h.count('pace_samples')).toBe(0)
  expect((await backfillBenchmarks(h.db, read, true)).stored).toBe(1)
  expect(h.sqlite.query('SELECT rank_band,metrics FROM pace_samples').get()).toEqual({
    rank_band: 'gladiator',
    metrics: '{"cities":2}',
  })
  const analysis = await publicAnalysis(h, '/api/public/games/match/analysis')
  expect(analysis).not.toHaveProperty('paceSamples')
  expect(analysis.players[0].rankBand).toBe('gladiator')
  expect(analysis.pace.players[0].log[0].metrics.cities).toBe(2)
  const stored = [...h.bucket.objects.values()]
    .map(bytes => new TextDecoder().decode(bytes))
    .find(text => text.includes('"paceSamples"'))
  expect(JSON.parse(stored!).pace.players[0].slot).toBe(0)
})

const starts: CivupPostgameReport['starts'] = [
  {
    seat: 0,
    from: 'start',
    water: 'river',
    hills: true,
    food: 45,
    production: 33,
    goodTiles: 8,
    chops: 6,
    resources: [{ type: 'RESOURCE_IRON', kind: 'strategic', distance: 2 }],
    nearestAlly: null,
    nearestEnemy: 16,
    naturalWonder: null,
  },
]

test('actual completed match gates anonymous analysis and files, legacy catalog remains private', async () => {
  const h = await harness()
  const { artifactId, attemptId, uploadId } = await h.contribute()
  const active = await h.request('/api/public/games/match/analysis', undefined, null)
  expect(active.status).toBe(404)
  expect(active.headers.get('Access-Control-Allow-Origin')).toBe('*')
  expect((await h.request(`/api/public/games/match/files/${artifactId}`, undefined, null)).status).toBe(404)
  const claim = await h.claim()
  expect(claim.match_status).toBe('active')
  const report = fixtureReport(h.hash, h.bytes.length)
  report.starts = starts
  report.logs.deals = {
    ...report.logs.deals,
    status: 'recorded',
    sha256: 'd'.repeat(64),
    rows: 2,
    firstTurn: 1,
    lastTurn: 1,
  }
  report.goldTransfers = [
    { turn: 1, from: 0, to: 1, amount: 25, duration: 0 },
    // Slot 5 is not a match player, so this one stays private.
    { turn: 1, from: 5, to: 0, amount: 9, duration: 30 },
  ]
  const response = await h.complete(claim, report)
  expect(response.status).toBe(200)
  expect((await h.complete(claim, report)).status).toBe(200)
  expect(h.count('game_analysis_sources')).toBe(1)
  // Submitted/local status and finished analysis do not publish an active match.
  expect((await h.request('/api/public/games/match/analysis', undefined, null)).status).toBe(404)
  expect((await h.request('/api/public/games/match/analysis')).status).toBe(404)
  const own = await h.request(`/api/game-artifacts/${artifactId}`)
  expect(own.status).toBe(200)
  expect(await own.text()).not.toContain('"starts"')
  h.sqlite.run("UPDATE matches SET status='cancelled' WHERE id='match'")
  expect((await h.request('/api/public/games/match/analysis')).status).toBe(404)
  expect((await h.request(`/api/public/games/match/files/${artifactId}`)).status).toBe(404)
  h.sqlite.run("UPDATE matches SET status='completed',completed_at=100 WHERE id='match'")
  // The runtime's terminal synchronization can lag D1; this must not reopen mapping approval.
  expect((await h.approve({ commandKey: 'late-remap', previousAttemptId: attemptId })).status).toBe(409)
  const publicResponse = await h.request('/api/public/games/match/analysis', undefined, null)
  expect(publicResponse.status).toBe(200)
  expect(publicResponse.headers.get('Access-Control-Allow-Origin')).toBe('*')
  const stored = await publicResponse.json<any>()
  expect(stored.schemaVersion).toBe(2)
  const publicReport = expandPublicGameAnalysis(stored) as any
  expect(publicReport.starts).toEqual(report.starts)
  expect(publicReport).toMatchObject({
    matchId: 'match',
    attemptId,
    players: [
      { playerId: 'host', slot: 0, team: 0 },
      { playerId: 'guest', slot: 1, team: 1 },
    ],
  })
  expect(publicReport.players[0].turns[0].values.science).toBe(12)
  expect(publicReport.events[0]).toMatchObject({ type: 'techCompleted', playerId: 'host', details: { hash: 42 } })
  expect(publicReport.goldTransfers).toEqual([
    { turn: 1, fromPlayerId: 'host', toPlayerId: 'guest', amount: 25, duration: 0 },
  ])
  const serialized = JSON.stringify(publicReport)
  for (const privateValue of [
    'untrusted-name',
    'untrusted-steam',
    'synthetic/private',
    'observedSteamId',
    'sourceIndex',
    'local-unverified',
  ])
    expect(serialized).not.toContain(privateValue)
  const files = await (await h.request('/api/public/games/match/files', undefined, null)).json<any>()
  expect(files.files).toEqual([
    { id: artifactId, fileName: `recording-${artifactId}.zip`, byteLength: h.bytes.length, available: true },
  ])
  const download = await h.request(`/api/public/games/match/files/${artifactId}`, undefined, null)
  expect(download.headers.get('Access-Control-Allow-Origin')).toBe('*')
  expect(download.headers.get('Access-Control-Expose-Headers')).toContain('Content-Disposition')
  expect(new Uint8Array(await download.arrayBuffer())).toEqual(h.bytes)
  expect((await h.request(`/api/uploads/autosaves/${uploadId}/download`, undefined, null)).status).toBe(401)
  expect((await h.request('/api/uploads/autosaves')).status).toBe(403)
  expect((await h.request('/api/uploads/autosaves')).headers.has('Access-Control-Allow-Origin')).toBe(false)
  // Retention can remove the legacy catalog object without erasing analysis provenance.
  h.sqlite.run('DELETE FROM autosave_uploads WHERE id=?', [uploadId])
  expect((await h.request(`/api/public/games/match/files/${artifactId}`, undefined, null)).status).toBe(404)
  expect(
    (await (await h.request('/api/public/games/match/files', undefined, null)).json<any>()).files[0].available,
  ).toBe(false)
  expect((await h.request('/api/public/games/match/analysis', undefined, null)).status).toBe(200)
  // Even a client-provided matching matchId in the old catalog grants no authority.
  const old = await h.init('guest')
  await h.transfer(old.id, 'guest')
  expect((await h.register(old.id, attemptId, 'guest')).status).toBe(409)
  expect((await h.request(`/api/public/games/match/files/${old.id}`, undefined, null)).status).toBe(404)
  h.sqlite.run("UPDATE match_participants SET player_id='replacement' WHERE match_id='match' AND player_id='guest'")
  expect((await h.request(`/api/public/games/match/files/${artifactId}`, undefined, null)).status).toBe(404)
  expect((await h.request('/api/public/games/match/analysis', undefined, null)).status).toBe(404)
  expect(h.count('player_rating_events')).toBe(0)
})

test('a completed analysis gives each match player a build on the match rows', async () => {
  const h = await harness()
  await h.contribute()
  h.sqlite.run("UPDATE matches SET status='completed',completed_at=100 WHERE id='match'")
  const db = createDb(h.db)
  while ((await drainPlayerSummaryQueue(db)).more);
  const before = await getPublicMatch(db, 'match')
  expect(before.analysis).toEqual({ status: 'unavailable' })
  expect(before.participants.map(player => player.build)).toEqual([null, null])

  const report = fixtureReport(h.hash, h.bytes.length)
  const event = (slot: number, type: 'districtBuilt' | 'governorAssigned', details: Record<string, number>) => ({
    id: `${slot}:${type}:${report.events.length}:${details.districtType ?? details.governorType}`,
    type,
    turn: 2,
    previousTurn: 1,
    slot,
    sourceIndex: 1,
    evidence: 'snapshot-difference' as const,
    parserType: type,
    details,
  })
  report.events.push(
    event(0, 'districtBuilt', { districtType: civHash('DISTRICT_CAMPUS') }),
    event(0, 'districtBuilt', { districtType: civHash('DISTRICT_MODDED_PLAZA') }),
    event(1, 'governorAssigned', { governorType: civHash('GOVERNOR_THE_EDUCATOR'), governorId: 1 }),
  )
  for (const player of report.players) player.turns[1]!.values.cities = player.slot + 1
  const claim = await h.claim()
  expect(claim.match_status).toBe('completed')
  expect((await h.complete(claim, report)).status).toBe(200)

  const { summary_json } = h.sqlite.query('SELECT summary_json FROM game_analysis_jobs').get() as {
    summary_json: string
  }
  const summary = JSON.parse(summary_json)
  expect(summary).toMatchObject({ version: 2, playerIds: ['host', 'guest'] })
  expect(Object.keys(summary.participants)).toEqual(['host', 'guest'])
  // Equal science on both turns; on turn 2 the host also has fewer cities.
  expect(summary.participants.host.standing).toEqual({ turns: [1, 2], values: [0.5, 0.25], citiesLost: [] })
  // Completion refreshes the match right away; the build reaches the match rows without the curve.
  const after = await getPublicMatch(db, 'match')
  expect(after.analysis).toEqual({ status: 'available' })
  expect(Object.fromEntries(after.participants.map(player => [player.playerId, player.build]))).toEqual({
    host: { districts: ['DISTRICT_CAMPUS'], maxCities: 1, governors: [] },
    guest: { districts: [], maxCities: 2, governors: ['GOVERNOR_THE_EDUCATOR'] },
  })
  const stored = h.sqlite.query("SELECT analysis_json FROM player_match_results WHERE player_id='host'").get() as {
    analysis_json: string
  }
  expect(Object.keys(JSON.parse(stored.analysis_json))).toEqual(['v', 'build', 'style'])

  // A recording made for another player list is not shown, as on the analysis page.
  h.sqlite.run("UPDATE match_participants SET player_id='replacement' WHERE match_id='match' AND player_id='guest'")
  while ((await drainPlayerSummaryQueue(db)).more);
  const replaced = await getPublicMatch(db, 'match')
  expect(replaced.analysis).toEqual({ status: 'unavailable' })
  expect(replaced.participants.map(player => player.build)).toEqual([null, null])
})

test('duplicate recorders are one source, retries and reparse replace rather than add contributions', async () => {
  const h = await harness()
  const first = await h.contribute()
  const firstJob = await h.claim()
  expect(await h.claim()).toBeNull()
  expect((await h.complete(firstJob, fixtureReport(h.hash, h.bytes.length))).status).toBe(200)
  const otherUpload = await h.init('guest')
  const registered = await h.register(otherUpload.id, first.attemptId, 'guest')
  const other = await registered.json<any>()
  await h.transfer(otherUpload.id, 'guest')
  await h.request(`/api/game-artifacts/${other.artifactId}/analyze`, { method: 'POST', body: '{}' }, 'guest')
  const duplicateJob = await h.claim()
  expect((await h.complete(duplicateJob, fixtureReport(h.hash, h.bytes.length))).status).toBe(200)
  expect(h.count('game_analysis_sources')).toBe(1)
  h.sqlite.run("UPDATE matches SET status='completed' WHERE id='match'")
  expect((await publicAnalysis(h, '/api/public/games/match/analysis')).players[0].turns[0].values.science).toBe(12)
  const reparse = await h.request(`/api/game-artifacts/${first.artifactId}/analyze`, {
    method: 'POST',
    body: '{"reparse":true}',
  })
  expect(reparse.status).toBe(200)
  const reparsing = await h.claim()
  expect(reparsing.generation).toBe(2)
  expect((await h.complete(firstJob, fixtureReport(h.hash, h.bytes.length))).status).toBe(409)
  const changed = fixtureReport(h.hash, h.bytes.length)
  changed.players[0]!.turns[0]!.values.science = 15
  expect((await h.complete(reparsing, changed)).status).toBe(200)
  expect(h.count('game_analysis_sources')).toBe(1)
  expect((await publicAnalysis(h, '/api/public/games/match/analysis')).players[0].turns[0].values.science).toBe(15)
  expect(h.count('player_rating_events')).toBe(0)
})

test('expired lease is fenced, durable parse failures can retry without rating writes', async () => {
  const h = await harness()
  const { artifactId } = await h.contribute()
  const initial = await claimArchiveJob(h.db, 100)
  expect(initial).not.toBeNull()
  const reclaimed = await claimArchiveJob(h.db, 100 + ARCHIVE_LEASE_MS)
  expect(reclaimed!.lease_token).not.toBe(initial!.lease_token)
  await expect(leasedArchiveJob(h.db, initial!.id, initial!.lease_token, 1, 101)).rejects.toThrow('changed')
  // Replace synthetic lease time with real time for HTTP completion.
  h.sqlite.run('UPDATE game_analysis_jobs SET lease_until=? WHERE id=?', [Date.now() + ARCHIVE_LEASE_MS, reclaimed!.id])
  const failed = await h.internal(`${reclaimed!.id}/fail`, {
    leaseToken: reclaimed!.lease_token,
    generation: 1,
    retry: false,
  })
  expect(failed.status).toBe(200)
  expect((await h.request(`/api/game-artifacts/${artifactId}`)).status).toBe(200)
  expect(h.sqlite.query('SELECT state,failure_code FROM game_analysis_jobs').get()).toEqual({
    state: 'failed',
    failure_code: 'parse-failed',
  })
  expect(
    (await h.request(`/api/game-artifacts/${artifactId}/analyze`, { method: 'POST', body: '{"reparse":true}' })).status,
  ).toBe(200)
  expect((await h.claim()).generation).toBe(2)
  expect(h.count('player_rating_events')).toBe(0)
  expect(h.sqlite.query('SELECT status FROM matches').get()).toEqual({ status: 'active' })
})

test('three expired processor claims fail durably and only explicit reparse opens another generation', async () => {
  const h = await harness()
  const { artifactId } = await h.contribute()
  const start = Date.now()
  const claims = []
  for (let attempt = 0; attempt < 3; attempt++)
    claims.push(await claimArchiveJob(h.db, start + attempt * ARCHIVE_LEASE_MS))
  expect(claims.map(job => job?.attempts)).toEqual([1, 2, 3])
  expect(await claimArchiveJob(h.db, start + 3 * ARCHIVE_LEASE_MS)).toBeNull()
  expect(h.sqlite.query('SELECT state,attempts,failure_code FROM game_analysis_jobs').get()).toEqual({
    state: 'failed',
    attempts: 3,
    failure_code: 'processing-interrupted',
  })
  await expect(leasedArchiveJob(h.db, claims[2]!.id, claims[2]!.lease_token, 1)).rejects.toThrow('changed')
  expect(
    (await h.request(`/api/game-artifacts/${artifactId}/analyze`, { method: 'POST', body: '{"reparse":true}' })).status,
  ).toBe(200)
  expect(await claimArchiveJob(h.db)).toMatchObject({ generation: 2, attempts: 1 })
  expect(h.count('player_rating_events')).toBe(0)
})

test('a verified raw recording remains downloadable after completed-game parsing fails', async () => {
  const h = await harness()
  const { artifactId } = await h.contribute()
  const job = await h.claim()
  expect(
    (
      await h.internal(`${job.id}/fail`, {
        leaseToken: job.lease_token,
        generation: job.generation,
        retry: false,
        verifiedSha256: h.hash,
      })
    ).status,
  ).toBe(200)
  expect((await h.request(`/api/public/games/match/files/${artifactId}`, undefined, null)).status).toBe(404)
  h.sqlite.run("UPDATE matches SET status='completed' WHERE id='match'")
  expect((await (await h.request('/api/public/games/match/analysis', undefined, null)).json<any>()).status).toBe(
    'failed',
  )
  expect((await h.request(`/api/public/games/match/files/${artifactId}`, undefined, null)).status).toBe(200)
  expect(h.count('player_rating_events')).toBe(0)
})

test('processing source rejects invalid metadata before R2 and cancels mismatched R2 bodies', async () => {
  const h = await harness()
  await h.contribute()
  const job = await h.claim()
  const get = h.bucket.get.bind(h.bucket)
  let reads = 0
  let cancelled = false
  h.bucket.get = async () => {
    reads++
    return {
      size: h.bytes.length + 1,
      body: new ReadableStream({
        cancel() {
          cancelled = true
        },
      }),
    } as any
  }
  for (const length of [0, -1, 1.5, 512 * 1024 * 1024 + 1]) {
    h.sqlite.run('UPDATE game_artifacts SET byte_length=? WHERE id=?', [length, job.artifact_id])
    expect(
      (await h.internal(`${job.id}/source`, { leaseToken: job.lease_token, generation: job.generation })).status,
    ).toBe(409)
  }
  expect(reads).toBe(0)
  h.sqlite.run('UPDATE game_artifacts SET byte_length=? WHERE id=?', [h.bytes.length, job.artifact_id])
  expect(
    (await h.internal(`${job.id}/source`, { leaseToken: job.lease_token, generation: job.generation })).status,
  ).toBe(409)
  expect(cancelled).toBe(true)
  h.bucket.get = get
  const valid = await h.internal(`${job.id}/source`, { leaseToken: job.lease_token, generation: job.generation })
  expect(valid.status).toBe(200)
  expect(Number(valid.headers.get('Content-Length'))).toBe(h.bytes.length)
  expect(new Uint8Array(await valid.arrayBuffer())).toEqual(h.bytes)
})

test('unreported-match retention preserves a private recording audit without blocking cleanup', async () => {
  const h = await harness()
  await h.contribute()
  h.sqlite.run("DELETE FROM match_participants WHERE match_id='match'")
  h.sqlite.run("DELETE FROM matches WHERE id='match'")
  expect(h.count('game_attempts')).toBe(1)
  expect(await h.claim()).toBeNull()
  expect((await h.request('/api/public/games/match/analysis', undefined, null)).status).toBe(404)
  expect(h.count('player_rating_events')).toBe(0)
})

test('superseded attempt cannot complete, stale source hash cannot publish, report bytes/counts are bounded', async () => {
  const h = await harness()
  const { attemptId } = await h.contribute()
  const job = await h.claim()
  expect((await h.complete(job, fixtureReport('b'.repeat(64), h.bytes.length))).status).toBe(409)
  expect(
    (
      await h.complete(job, {
        ...fixtureReport(h.hash, h.bytes.length),
        contexts: [{ mods: [], mapFile: 'x'.repeat(MAX_ARCHIVE_REPORT_BYTES) }],
      } as any)
    ).status,
  ).toBe(413)
  const largest = fixtureReport(h.hash, h.bytes.length)
  const event = largest.events[0]!
  largest.events = Array.from({ length: CIVUP_REPORT_IMPORT_LIMITS.events }, (_, index) => ({
    ...event,
    id: `${event.sourceIndex}:${index}`,
  }))
  expect(boundedPostgameReport(compactPostgameReport(largest)).events).toHaveLength(CIVUP_REPORT_IMPORT_LIMITS.events)
  largest.events.push({ ...event, id: `${event.sourceIndex}:${largest.events.length}` })
  // The compact form keeps an over-limit report below the byte limit, so the event-count guard decides.
  const oversize = compactPostgameReport(largest)
  expect(new TextEncoder().encode(JSON.stringify(oversize)).byteLength).toBeLessThan(MAX_ARCHIVE_REPORT_BYTES)
  expect(() => boundedPostgameReport(oversize)).toThrow('too large')
  expect(() => boundedPostgameReport(largest)).toThrow('too large')
  const beforeJobs = h.sqlite.query('SELECT * FROM game_analysis_jobs').all()
  const beforeArtifacts = h.sqlite.query('SELECT * FROM game_artifacts').all()
  const rejected = await h.complete(job, oversize)
  expect(rejected.status).toBe(413)
  expect(await rejected.json()).toEqual({ error: 'This analysis report is too large.' })
  expect(h.sqlite.query('SELECT * FROM game_analysis_jobs').all()).toEqual(beforeJobs)
  expect(h.sqlite.query('SELECT * FROM game_artifacts').all()).toEqual(beforeArtifacts)
  expect(h.count('game_analysis_sources')).toBe(0)
  expect(h.count('player_rating_events')).toBe(0)
  expect((await h.approve({ commandKey: 'remap', previousAttemptId: attemptId })).status).toBe(200)
  expect((await h.complete(job, fixtureReport(h.hash, h.bytes.length))).status).toBe(409)
  expect((await h.request('/api/internal/game-analysis/claim', { method: 'POST', body: '{}' }, null)).status).toBe(403)
  // The Activity proxy's shared key is not a processing credential.
  expect((await h.request('/api/internal/game-analysis/claim', { method: 'POST', body: '{}' })).status).toBe(403)
})

test('local Bun processor uploads, parses and stores synthetic save analysis for anonymous download', async () => {
  const h = await harness()
  const contribution = await h.contribute()
  const result = await runGameAnalysisWorker({
    url: 'http://localhost:8787',
    secret: PROCESSOR_SECRET,
    fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
      h.request(new URL(String(input)).pathname, init, null)) as typeof fetch,
  })
  expect(result.processed).toBe(true)
  // The intentionally tiny save is unsupported; missing metrics are unavailable, not invented.
  h.sqlite.run("UPDATE matches SET status='completed' WHERE id='match'")
  const report = await publicAnalysis(h, '/api/public/games/match/analysis')
  expect(report.coverage.state).toBe('unavailable')
  expect(report.coverage.failedCaptures).toBe(1)
  expect((await h.request(`/api/public/games/match/files/${contribution.artifactId}`, undefined, null)).status).toBe(
    200,
  )
  expect(h.count('player_rating_events')).toBe(0)
})

test('the watch processor drains more than one job after a network error and a failed recording', async () => {
  const h = await harness()
  await h.contributeExternal()
  const external = await (await h.createExternal({ commandKey: 'second-game' }, 'guest')).json<any>()
  const upload = await h.init('guest')
  expect((await h.registerExternal(external.gameId, upload.id, 'guest')).status).toBe(200)
  await h.transfer(upload.id, 'guest')

  const shutdown = new AbortController()
  let claims = 0
  let sources = 0
  await watchGameAnalysisWorker(
    {
      url: 'http://localhost:8787',
      secret: PROCESSOR_SECRET,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input)).pathname
        if (path.endsWith('/claim') && ++claims === 1) throw new TypeError('Synthetic network error')
        if (path.endsWith('/source') && ++sources === 1) return new Response('Synthetic invalid save')
        const response = await h.request(path, init, null)
        if (path.endsWith('/claim') && (await response.clone().json<any>()).job === null) shutdown.abort()
        return response
      }) as typeof fetch,
    },
    60_000,
    shutdown.signal,
  )
  expect(claims).toBe(4)
  expect(h.sqlite.query('SELECT state, attempts FROM game_analysis_jobs ORDER BY state').all()).toEqual([
    { state: 'completed', attempts: 1 },
    { state: 'pending', attempts: 1 },
  ])
})

test('local report processing stores canonical chart metrics without trusting observed identities', async () => {
  const h = await harness()
  await h.contribute()
  const path = fileURLToPath(
    new URL(`../../../../.local/archive-test-report-${crypto.randomUUID()}.json`, import.meta.url),
  )
  await Bun.write(path, JSON.stringify(fixtureReport(h.hash, h.bytes.length)))
  cleanup.push(async () => {
    await unlink(path)
  })
  expect(
    (
      await runGameAnalysisWorker({
        url: 'http://localhost:8787',
        secret: PROCESSOR_SECRET,
        reportPath: path,
        fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
          h.request(new URL(String(input)).pathname, init, null)) as typeof fetch,
      })
    ).processed,
  ).toBe(true)
  h.sqlite.run("UPDATE matches SET status='completed' WHERE id='match'")
  const report = await publicAnalysis(h, '/api/public/games/match/analysis')
  expect(report.players[0].playerId).toBe('host')
  expect(report.players[0].turns[0].values.science).toBe(12)
  expect(JSON.stringify(report)).not.toContain('untrusted-steam')
  expect(h.count('player_rating_events')).toBe(0)
})

test('external creation requires the explicit manual action and registration belongs only to its uploader', async () => {
  const h = await harness()
  const baseline = [h.count('players'), h.count('matches'), h.count('player_rating_events')]
  expect((await h.request('/api/external-games', { method: 'POST', body: '{"status":"completed"}' })).status).toBe(400)
  expect((await h.createExternal({}, null)).status).toBe(401)
  expect((await h.createExternal({ status: 'completed' })).status).toBe(400)
  expect((await h.createExternal({ matchId: 'match' })).status).toBe(400)
  const created = await h.createExternal()
  expect(created.status).toBe(200)
  const intent = await created.json<any>()
  expect(intent).toMatchObject({
    archiveKind: 'external',
    completion: 'uploader-attested',
    uploadMode: 'manual-only',
    publication: 'public-after-verification',
    playerId: 'host',
  })
  expect(intent).not.toHaveProperty('attemptId')
  expect(intent).not.toHaveProperty('sessionId')
  expect((await (await h.createExternal()).json<any>()).gameId).toBe(intent.gameId)
  expect(h.count('external_games')).toBe(1)
  const other = await h.init('guest')
  expect((await h.registerExternal(intent.gameId, other.id, 'guest')).status).toBe(403)
  expect((await h.registerExternal(intent.gameId, other.id)).status).toBe(403)
  const upload = await h.init()
  const registrations = await Promise.all([
    h.registerExternal(intent.gameId, upload.id),
    h.registerExternal(intent.gameId, upload.id),
  ])
  expect(registrations.map(response => response.status)).toEqual([200, 200])
  const registered = await registrations[0]!.json<any>()
  expect((await registrations[1]!.json<any>()).artifactId).toBe(registered.artifactId)
  expect([h.count('players'), h.count('matches'), h.count('player_rating_events')]).toEqual(baseline)
  expect(h.count('game_attempts')).toBe(0)
})

test('a manually contributed external game exposes unverified slots and public files without competitive identities', async () => {
  const h = await harness()
  const { gameId, artifactId, uploadId } = await h.contributeExternal()
  const job = await h.claim()
  expect(job.attempt_id).toBeNull()
  expect(job.external_game_id).toBe(gameId)
  expect((await h.complete(job, { ...fixtureReport(h.hash, h.bytes.length), starts })).status).toBe(200)
  const response = await h.request(`/api/public/external-games/${gameId}/analysis`, undefined, null)
  expect(response.status).toBe(200)
  expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
  const stored = await response.json<any>()
  expect(stored.schemaVersion).toBe(2)
  expect(stored).not.toHaveProperty('starts')
  const report = expandPublicExternalGameAnalysis(stored) as any
  expect(report).not.toHaveProperty('starts')
  expect(report).toMatchObject({
    archiveKind: 'external',
    gameId,
    completion: 'uploader-attested',
    status: 'completed',
    slots: [
      { slot: 0, team: null, identity: 'unverified' },
      { slot: 1, team: null, identity: 'unverified' },
    ],
  })
  expect(report.slots[0].turns[0].values.science).toBe(12)
  expect(report.events[0]).toMatchObject({ type: 'techCompleted', slot: 0, details: { hash: 42 } })
  for (const forbidden of [
    'playerId',
    'accountId',
    'observedSteamId',
    'untrusted-steam',
    'untrusted-name',
    'synthetic/private',
    'matchId',
    'attemptId',
  ])
    expect(JSON.stringify(report)).not.toContain(forbidden)
  const files = await (await h.request(`/api/public/external-games/${gameId}/files`, undefined, null)).json<any>()
  expect(files.files).toEqual([
    { id: artifactId, fileName: `recording-${artifactId}.zip`, byteLength: h.bytes.length, available: true },
  ])
  const download = await h.request(`/api/public/external-games/${gameId}/files/${artifactId}`, undefined, null)
  expect(download.headers.get('Access-Control-Allow-Origin')).toBe('*')
  expect(new Uint8Array(await download.arrayBuffer())).toEqual(h.bytes)
  expect((await h.request(`/api/uploads/autosaves/${uploadId}/download`, undefined, null)).status).toBe(401)
  expect((await h.request('/api/public/games/match/analysis', undefined, null)).status).toBe(404)
  expect(h.sqlite.query("SELECT status FROM matches WHERE id='match'").get()).toEqual({ status: 'active' })
  expect(h.count('players')).toBe(3)
  expect(h.count('matches')).toBe(1)
  expect(h.count('player_rating_events')).toBe(0)
})

test('external verified raw files remain public after parser failure while bad hashes stay unavailable', async () => {
  const h = await harness()
  const { gameId, artifactId } = await h.contributeExternal()
  const job = await h.claim()
  expect(
    (
      await h.internal(`${job.id}/fail`, {
        leaseToken: job.lease_token,
        generation: job.generation,
        retry: false,
        verifiedSha256: h.hash,
      })
    ).status,
  ).toBe(200)
  expect(
    (await (await h.request(`/api/public/external-games/${gameId}/analysis`, undefined, null)).json<any>()).status,
  ).toBe('failed')
  expect((await h.request(`/api/public/external-games/${gameId}/files/${artifactId}`, undefined, null)).status).toBe(
    200,
  )
  const second = await (await h.createExternal({ commandKey: 'bad-source' })).json<any>()
  const upload = await h.init()
  const artifact = await (
    await h.registerExternal(second.gameId, upload.id, 'host', { sha256: 'b'.repeat(64) })
  ).json<any>()
  await h.transfer(upload.id)
  const wrong = await h.claim()
  expect((await h.complete(wrong, fixtureReport(h.hash, h.bytes.length))).status).toBe(409)
  await h.internal(`${wrong.id}/fail`, {
    leaseToken: wrong.lease_token,
    generation: wrong.generation,
    retry: false,
    verifiedSha256: h.hash,
  })
  expect(
    (await h.request(`/api/public/external-games/${second.gameId}/files/${artifact.artifactId}`, undefined, null))
      .status,
  ).toBe(404)
  expect(h.count('player_rating_events')).toBe(0)
})

test('the local processor handles external source groups without creating a competitive match', async () => {
  const h = await harness()
  const external = await h.contributeExternal()
  const result = await runGameAnalysisWorker({
    url: 'http://localhost:8787',
    secret: PROCESSOR_SECRET,
    fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
      h.request(new URL(String(input)).pathname, init, null)) as typeof fetch,
  })
  expect(result.processed).toBe(true)
  const report = await publicAnalysis(h, `/api/public/external-games/${external.gameId}/analysis`)
  expect(report).toMatchObject({
    archiveKind: 'external',
    completion: 'uploader-attested',
    coverage: { state: 'unavailable', failedCaptures: 1 },
    slots: [],
  })
  expect(
    (await h.request(`/api/public/external-games/${external.gameId}/files/${external.artifactId}`, undefined, null))
      .status,
  ).toBe(200)
  expect(h.count('matches')).toBe(1)
  expect(h.count('game_attempts')).toBe(0)
  expect(h.count('player_rating_events')).toBe(0)
})

test('external endpoints cannot rebind canonical artifacts or a new copy with the same bound source hash', async () => {
  const h = await harness()
  const canonical = await h.contribute()
  const external = await (await h.createExternal()).json<any>()
  const bound = await h.registerExternal(external.gameId, canonical.uploadId)
  expect(bound.status).toBe(409)
  expect(await bound.json<any>()).toEqual({ error: 'This recording is already linked to a CivUp match.' })
  const copy = await h.init()
  expect((await h.registerExternal(external.gameId, copy.id)).status).toBe(409)
  expect(h.count('game_artifacts')).toBe(1)
  expect(
    (await h.request(`/api/public/external-games/${external.gameId}/files/${canonical.artifactId}`, undefined, null))
      .status,
  ).toBe(404)
  expect((await h.request(`/api/public/games/match/files/${canonical.artifactId}`, undefined, null)).status).toBe(404)
  expect((await h.request(`/api/public/external-games/match/analysis`, undefined, null)).status).toBe(404)
})

test('a later canonical binding fences already queued external sources from publication and processing', async () => {
  const h = await harness()
  const external = await h.contributeExternal()
  const { attempt } = await (await h.approve()).json<any>()
  const copy = await h.init()
  expect((await h.register(copy.id, attempt.id)).status).toBe(200)
  expect(await h.claim()).toBeNull()
  expect(h.sqlite.query('SELECT state,failure_code FROM game_analysis_jobs').get()).toEqual({
    state: 'failed',
    failure_code: 'canonical-recording',
  })
  expect(
    (await h.request(`/api/public/external-games/${external.gameId}/files/${external.artifactId}`, undefined, null))
      .status,
  ).toBe(404)
})

test('another uploader hash claim is not identity proof, but verified canonical bytes cannot be republished', async () => {
  const h = await harness()
  await h.contribute()
  const external = await (await h.createExternal({}, 'guest')).json<any>()
  const upload = await h.init('guest')
  const registered = await h.registerExternal(external.gameId, upload.id, 'guest')
  expect(registered.status).toBe(200)
  const { artifactId } = await registered.json<any>()
  // Only the canonical source is ready for processing at this point.
  const canonical = await h.claim()
  expect(canonical.attempt_id).toBeString()
  await h.complete(canonical, fixtureReport(h.hash, h.bytes.length))
  await h.transfer(upload.id, 'guest')
  expect(await h.claim()).toBeNull()
  expect((await h.registerExternal(external.gameId, upload.id, 'guest')).status).toBe(409)
  expect(
    (await h.request(`/api/public/external-games/${external.gameId}/files/${artifactId}`, undefined, null)).status,
  ).toBe(404)
  expect(h.count('player_rating_events')).toBe(0)
})

test('external duplicate sources select one analysis, and crashed jobs retain the same three-claim limit', async () => {
  const h = await harness()
  const external = await h.contributeExternal()
  const first = await h.claim()
  await h.complete(first, fixtureReport(h.hash, h.bytes.length))
  const copy = await h.init()
  expect((await h.registerExternal(external.gameId, copy.id)).status).toBe(200)
  await h.transfer(copy.id)
  const duplicate = await h.claim()
  await h.complete(duplicate, fixtureReport(h.hash, h.bytes.length))
  expect(h.count('game_analysis_sources')).toBe(1)
  const report = await publicAnalysis(h, `/api/public/external-games/${external.gameId}/analysis`)
  expect(report.slots[0].turns[0].values.science).toBe(12)
  await h.request(`/api/game-artifacts/${external.artifactId}/analyze`, { method: 'POST', body: '{"reparse":true}' })
  const now = Date.now()
  for (let attempt = 0; attempt < 3; attempt++)
    expect((await claimArchiveJob(h.db, now + attempt * ARCHIVE_LEASE_MS))?.attempts).toBe(attempt + 1)
  expect(await claimArchiveJob(h.db, now + 3 * ARCHIVE_LEASE_MS)).toBeNull()
  expect(h.sqlite.query('SELECT state FROM game_analysis_jobs WHERE id=?').get(first.id)).toEqual({ state: 'failed' })
  expect(h.count('player_rating_events')).toBe(0)
})

test('external manual publication cannot opt legacy uploads in or create an ambiguous archive relationship', async () => {
  const h = await harness()
  const old = await h.init()
  await h.transfer(old.id)
  const external = await (await h.createExternal()).json<any>()
  expect((await h.registerExternal(external.gameId, old.id)).status).toBe(409)
  const { attempt } = await (await h.approve()).json<any>()
  const fresh = await h.init()
  expect(() =>
    h.sqlite.run(
      `INSERT INTO game_artifacts (id,attempt_id,external_game_id,upload_id,contributed_by,expected_sha256,byte_length,source_kind,capture_version,created_at) VALUES ('ambiguous',?,?,?,'host',?,1,'autosave-zip','synthetic',0)`,
      [attempt.id, external.gameId, fresh.id, h.hash],
    ),
  ).toThrow(/check constraint/i)
  expect(h.count('game_artifacts')).toBe(0)
})

for (const kind of ['canonical', 'external'] as const) {
  test(`${kind} registration rejects completion between preflight and its atomic insert`, async () => {
    const h = await harness()
    const target = await registrationTarget(h, kind)
    h.beforeNextQuery(
      sql => sql.startsWith('INSERT INTO game_artifacts'),
      () => h.transfer(target.uploadId),
    )
    expect((await target.register()).status).toBe(409)
    expect(h.count('game_artifacts')).toBe(0)
    expect(h.count('game_analysis_jobs')).toBe(0)
    expect(h.sqlite.query('SELECT status FROM autosave_uploads WHERE id=?').get(target.uploadId)).toEqual({
      status: 'uploaded',
    })
    expect((await h.request(`/api/uploads/autosaves/${target.uploadId}/download`, undefined, null)).status).toBe(401)
  })

  test(`${kind} registration rechecks upload ownership, pending status and freshness inside the insert`, async () => {
    for (const change of [
      "status='uploaded'",
      "status='completing'",
      "status='cleanup_pending'",
      "status='cleaning'",
      "uploader_user_id='guest'",
      'uploaded_at=0',
      'deleted',
    ]) {
      const h = await harness()
      const target = await registrationTarget(h, kind)
      h.beforeNextQuery(
        sql => sql.startsWith('INSERT INTO game_artifacts'),
        () => {
          h.sqlite.run(
            change === 'deleted'
              ? 'DELETE FROM autosave_uploads WHERE id=?'
              : `UPDATE autosave_uploads SET ${change} WHERE id=?`,
            [target.uploadId],
          )
        },
      )
      expect((await target.register()).status).toBe(409)
      expect(h.queries.filter(query => query.sql.startsWith('INSERT INTO game_artifacts'))).toHaveLength(1)
      expect(h.count('game_artifacts')).toBe(0)
      expect(h.count('game_analysis_jobs')).toBe(0)
    }
  })

  test(`${kind} concurrent exact registration keeps one artifact and completion queues one job`, async () => {
    const h = await harness()
    const target = await registrationTarget(h, kind)
    // Direct commands deliberately bypass the harness's SessionDO serialization.
    const responses = await interleaveRegistrationInserts(
      h,
      () => target.register(),
      () => target.register(),
    )
    expect(responses.map(response => response.status)).toEqual([200, 200])
    expect(h.queries.filter(query => query.sql.startsWith('INSERT INTO game_artifacts'))).toHaveLength(2)
    const receipts = await Promise.all(responses.map(response => response.json<any>()))
    expect(receipts[0].artifactId).toBe(receipts[1].artifactId)
    expect(h.count('game_artifacts')).toBe(1)
    expect(h.count('game_analysis_jobs')).toBe(0)
    await h.transfer(target.uploadId)
    expect((await h.request(`/api/uploads/autosaves/${target.uploadId}/complete`, { method: 'POST' })).status).toBe(200)
    expect(h.count('game_analysis_jobs')).toBe(1)
    expect((await (await target.register()).json<any>()).artifactId).toBe(receipts[0].artifactId)
  })

  test(`${kind} completes uploads even when queueing fails and recovers the missed job`, async () => {
    const h = await harness()
    const target = await registrationTarget(h, kind)
    expect((await target.register()).status).toBe(200)
    h.sqlite.exec(`CREATE TRIGGER reject_job BEFORE INSERT ON game_analysis_jobs
      BEGIN SELECT RAISE(ABORT, 'Synthetic queue write failure'); END`)
    await h.transfer(target.uploadId)
    expect(h.sqlite.query('SELECT status FROM autosave_uploads').get()).toEqual({ status: 'uploaded' })
    expect(h.count('game_analysis_jobs')).toBe(0)
    h.sqlite.exec('DROP TRIGGER reject_job')
    expect((await h.claim()).upload_id).toBe(target.uploadId)
    expect(await h.claim()).toBeNull()
    expect(h.count('game_analysis_jobs')).toBe(1)
  })

  test(`${kind} exact retries reject a changed capture version even after upload completion`, async () => {
    const h = await harness()
    const target = await registrationTarget(h, kind)
    expect((await target.register()).status).toBe(200)
    expect((await target.register('recorder-v2')).status).toBe(409)
    await h.transfer(target.uploadId)
    expect((await target.register('recorder-v2')).status).toBe(409)
    expect(h.sqlite.query('SELECT capture_version FROM game_artifacts').get()).toEqual({
      capture_version: 'recorder-v1',
    })
    expect(h.count('game_analysis_jobs')).toBe(1)
  })

  test(`${kind} concurrent capture-version conflicts validate the row that won the insert`, async () => {
    const h = await harness()
    const target = await registrationTarget(h, kind)
    const responses = await interleaveRegistrationInserts(
      h,
      () => target.register(),
      () => target.register('recorder-v2'),
    )
    expect(responses.map(response => response.status).sort()).toEqual([200, 409])
    expect(h.queries.filter(query => query.sql.startsWith('INSERT INTO game_artifacts'))).toHaveLength(2)
    expect(h.count('game_artifacts')).toBe(1)
    const winner = responses[0]!.status === 200 ? 'recorder-v1' : 'recorder-v2'
    expect(h.sqlite.query('SELECT capture_version FROM game_artifacts').get()).toEqual({ capture_version: winner })
  })
}

test('late canonical binding also fences an external completion transaction and verified failure receipt', async () => {
  for (const finish of ['complete', 'fail'] as const) {
    const h = await harness()
    const external = await h.contributeExternal()
    const job = await h.claim()
    const { attempt } = await (await h.approve()).json<any>()
    const copy = await h.init()
    h.beforeNextQuery(
      sql =>
        sql.startsWith(
          finish === 'complete'
            ? "UPDATE game_analysis_jobs SET state='completed'"
            : 'UPDATE game_artifacts SET state=CASE',
        ),
      async () => {
        expect((await h.register(copy.id, attempt.id)).status).toBe(200)
      },
    )
    if (finish === 'complete') {
      expect((await h.complete(job, fixtureReport(h.hash, h.bytes.length))).status).toBe(409)
    } else {
      expect(
        (
          await h.internal(`${job.id}/fail`, {
            leaseToken: job.lease_token,
            generation: job.generation,
            retry: false,
            verifiedSha256: h.hash,
          })
        ).status,
      ).toBe(200)
    }
    expect(h.sqlite.query('SELECT verified_sha256 FROM game_artifacts WHERE id=?').get(external.artifactId)).toEqual({
      verified_sha256: null,
    })
    expect(h.count('game_analysis_sources')).toBe(0)
    expect(
      (await h.request(`/api/public/external-games/${external.gameId}/files/${external.artifactId}`, undefined, null))
        .status,
    ).toBe(404)
  }
})

test('actual archive SQL uses independent source indexes and cursor ranges with many canonical artifacts', async () => {
  const h = await harness()
  const { attempt } = await (await h.approve()).json<any>()
  const { gameId } = await (await h.createExternal()).json<any>()
  // Synthetic populations exercise planner choices after ANALYZE, without upload quotas or real data.
  h.sqlite.run(
    `WITH RECURSIVE n(value) AS (VALUES(1) UNION ALL SELECT value+1 FROM n WHERE value<6000)
    INSERT INTO game_artifacts (id,attempt_id,upload_id,contributed_by,expected_sha256,verified_sha256,byte_length,source_kind,capture_version,state,created_at)
    SELECT printf('plan-canonical-%05d',value),?,printf('plan-source-%05d',value),'guest',printf('%064x',value),CASE WHEN value%2=0 THEN printf('%064x',value) END,4,'autosave-zip','synthetic','verified',0 FROM n`,
    [attempt.id],
  )
  h.sqlite.run(
    `WITH RECURSIVE n(value) AS (VALUES(1) UNION ALL SELECT value+1 FROM n WHERE value<1000)
    INSERT INTO game_artifacts (id,external_game_id,upload_id,contributed_by,expected_sha256,verified_sha256,byte_length,source_kind,capture_version,state,created_at)
    SELECT printf('plan-external-%05d',value),?,printf('plan-external-source-%05d',value),'host',printf('%064x',value+10000),printf('%064x',value+10000),4,'autosave-zip','synthetic','verified',0 FROM n`,
    [gameId],
  )
  h.sqlite.exec('ANALYZE')
  h.queries.length = 0
  const external = await h.contributeExternal()
  await h.request(`/api/public/external-games/${gameId}/analysis`, undefined, null)
  const job = await h.claim()
  expect((await h.complete(job, fixtureReport(h.hash, h.bytes.length))).status).toBe(200)
  await h.request(`/api/public/external-games/${gameId}/analysis`, undefined, null)
  const files = await (
    await h.request(`/api/public/external-games/${gameId}/files?after=plan-external-00500`, undefined, null)
  ).json<any>()
  expect(files.files[0].id).toBe('plan-external-00501')
  expect(files.files).toHaveLength(20)
  expect(files.nextCursor).toBe('plan-external-00520')
  await h.request(`/api/public/external-games/${gameId}/files/${external.artifactId}`, undefined, null)
  await h.request(`/api/game-artifacts/${external.artifactId}/analyze`, { method: 'POST', body: '{"reparse":true}' })
  const retry = await h.claim()
  await h.internal(`${retry.id}/fail`, {
    leaseToken: retry.lease_token,
    generation: retry.generation,
    retry: false,
    verifiedSha256: h.hash,
  })
  h.sqlite.run("UPDATE matches SET status='completed' WHERE id='match'")
  await h.request('/api/public/games/match/files?after=plan-canonical-03000', undefined, null)
  const sourceQueries = h.queries.filter(query => query.sql.includes('game_artifacts canonical'))
  expect(sourceQueries.some(query => query.sql.startsWith('INSERT INTO game_artifacts'))).toBe(true)
  expect(sourceQueries.some(query => query.sql.startsWith("UPDATE game_analysis_jobs SET state='completed'"))).toBe(
    true,
  )
  expect(sourceQueries.some(query => query.sql.startsWith('UPDATE game_artifacts SET state=CASE'))).toBe(true)
  expect(sourceQueries.some(query => query.sql.includes("failure_code='canonical-recording'"))).toBe(true)
  expect(sourceQueries.some(query => query.sql.includes('attempts=attempts+1'))).toBe(true)
  expect(sourceQueries.some(query => query.sql.startsWith('SELECT j.public_key'))).toBe(true)
  expect(sourceQueries.some(query => query.sql.startsWith('SELECT j.state'))).toBe(true)
  expect(sourceQueries.some(query => query.sql.startsWith('SELECT a.id,u.r2_key'))).toBe(true)
  expect(sourceQueries.some(query => query.sql.startsWith('SELECT a.*, u.status'))).toBe(true)
  expect(sourceQueries.some(query => query.sql.startsWith('SELECT 1 WHERE EXISTS'))).toBe(true)
  for (const query of sourceQueries) {
    const details = h.sqlite
      .query(`EXPLAIN QUERY PLAN ${query.sql}`)
      .all(...(query.values as any[]))
      .map((row: any) => row.detail as string)
    const canonical = details.filter(detail => /\bcanonical\b/.test(detail))
    expect(canonical.length).toBeGreaterThanOrEqual(2)
    for (const detail of canonical) {
      expect(detail).toMatch(/SEARCH canonical USING INDEX game_artifacts_(verified_source|canonical_source)_idx/)
      if (detail.includes('game_artifacts_canonical_source_idx')) expect(detail).toContain('contributed_by=?')
    }
    if (query.sql.startsWith('SELECT 1 WHERE EXISTS')) {
      const uploadLookup = details.some(detail => /SEARCH game_artifacts USING INDEX .*\(upload_id=\?\)/.test(detail))
      expect(uploadLookup).toBe(true)
    }
  }
  for (const kind of ['external', 'attempt']) {
    const query = h.queries.find(
      candidate =>
        candidate.sql.startsWith('SELECT a.id,a.byte_length,u.r2_key') &&
        candidate.sql.includes(kind === 'external' ? 'a.external_game_id=?' : 'a.attempt_id=?'),
    )!
    expect(query).toBeDefined()
    const details = h.sqlite
      .query(`EXPLAIN QUERY PLAN ${query.sql}`)
      .all(...(query.values as any[]))
      .map((row: any) => row.detail as string)
    expect(
      details.some(
        detail => detail.includes(`SEARCH a USING INDEX game_artifacts_${kind}_idx`) && detail.includes('id>?'),
      ),
    ).toBe(true)
    expect(details.some(detail => /TEMP B-TREE/.test(detail))).toBe(false)
  }
})

async function interleaveRegistrationInserts(
  h: Awaited<ReturnType<typeof harness>>,
  first: () => Promise<Response>,
  second: () => Promise<Response>,
) {
  let entered!: () => void
  let release!: () => void
  const waiting = new Promise<void>(resolve => {
    entered = resolve
  })
  const held = new Promise<void>(resolve => {
    release = resolve
  })
  // Pause after the first preflight, so the second request really inserts first.
  h.beforeNextQuery(
    sql => sql.startsWith('INSERT INTO game_artifacts'),
    async () => {
      entered()
      await held
    },
  )
  const pending = first()
  await waiting
  let response: Response
  try {
    response = await second()
  } finally {
    release()
  }
  return [await pending, response]
}

async function registrationTarget(h: Awaited<ReturnType<typeof harness>>, kind: 'canonical' | 'external') {
  const id =
    kind === 'canonical'
      ? (await (await h.approve()).json<any>()).attempt.id
      : (await (await h.createExternal()).json<any>()).gameId
  const upload = await h.init()
  return {
    uploadId: upload.id as string,
    register: (captureVersion = 'recorder-v1') =>
      archiveResponse(async () =>
        Response.json(
          kind === 'canonical'
            ? await gameArchiveCommand(h.db, h.record, 'host', {
                type: 'register-upload',
                expectedVersion: 7,
                attemptId: id,
                uploadId: upload.id,
                sha256: h.hash,
                captureVersion,
              })
            : await registerExternalGameUpload(h.db, 'host', id, {
                uploadId: upload.id,
                sha256: h.hash,
                captureVersion,
              }),
        ),
      ),
  }
}

/** Reads a public analysis the way the match page does, expanding the stored compact form. */
async function publicAnalysis(h: Awaited<ReturnType<typeof harness>>, path: string): Promise<any> {
  const value = await (await h.request(path, undefined, null)).json<any>()
  return 'slots' in value ? expandPublicExternalGameAnalysis(value) : expandPublicGameAnalysis(value)
}

interface RecordingOptions {
  wrong?: boolean
  extraAI?: boolean
  gap?: number
  actor?: string
  ending?: string
  science?: number
}

function boundarySave(turn: number, { wrong, extraAI }: RecordingOptions = {}) {
  function words(...values: number[]) {
    const bytes = Buffer.alloc(values.length * 4)
    values.forEach((value, i) => bytes.writeUInt32LE(value, i * 4))
    return bytes
  }
  const text = (key: number, value: string) =>
    Buffer.concat([words(key, 5, 0x21000000 + value.length + 1, 0), Buffer.from(`${value}\0`)])
  return Buffer.concat([
    Buffer.from('CIV6'),
    text(0x05d9b099, 'GAMESPEED_ONLINE'),
    text(0x0b835c40, 'MAPSIZE_SMALL'),
    words(0xbde62c9d, 2, 0, 0, turn),
    ...(extraAI ? [0x655f9bc8, 0x1258ab5e, 0x8b51fae4] : [0x655f9bc8, 0x1258ab5e]).flatMap((marker, slot) => [
      words(marker, 2, 0, 0, slot),
      words(0xce42b995, 2, 0, 0, slot === 2 ? 1 : 3),
      text(0xca55abbe, 'CIVILIZATION_LEVEL_FULL_CIV'),
      text(0x9d5e5c2f, 'CIVILIZATION_TEST'),
      text(0xe8cd5e5f, wrong || slot === 2 ? 'LEADER_OTHER' : slot ? 'LEADER_SUK_VERCINGETORIX' : 'LEADER_TRAJAN'),
    ]),
    words(0x00010000, 0),
  ])
}

async function gameDetails(
  h: Awaited<ReturnType<typeof harness>>,
  start: number,
  end: number,
  options: RecordingOptions = {},
) {
  const report = fixtureReport(h.hash, h.bytes.length)
  const turns = Array.from({ length: end - start + 1 }, (_, i) => start + i).filter(turn => turn !== options.gap)
  if (options.gap) report.coverage.gaps = [{ fromTurn: options.gap, toTurn: options.gap }]
  report.coverage.turns = turns
  report.captures = await Promise.all(
    turns.map(async (turn, sourceIndex) => ({
      ...report.captures[0]!,
      turn,
      sourceIndex,
      sha256: await archiveHash(boundarySave(turn, options)),
    })),
  )
  report.contexts = [
    {
      sourceIndexes: turns.map((_, i) => i),
      gameRandomSeed: null,
      mapRandomSeed: null,
      gameSpeed: 'GAMESPEED_ONLINE',
      gameMode: null,
      mapSize: 'MAPSIZE_SMALL',
      mapFile: null,
      mods: [],
      bbgVersion: null,
    },
  ]
  for (const p of report.players) {
    Object.assign(p.identities[0]!, {
      team: p.slot,
      leader: p.slot ? 'LEADER_SUK_VERCINGETORIX' : 'LEADER_TRAJAN',
      playerName: null,
      observedSteamId: null,
    })
    p.turns = turns.map((turn, sourceIndex) => Object.assign({}, p.turns[0]!, { turn, sourceIndex }))
  }
  report.events = [{ ...report.events[0]!, turn: start + 1, previousTurn: start }]
  return report
}

async function detailsFixture() {
  const h = await harness()
  h.sqlite.exec(
    `UPDATE match_participants SET civ_id=CASE team WHEN 0 THEN 'rome-trajan' ELSE 'gaul-vercingetorix' END`,
  )
  const { attempt } = await (await h.approve()).json<any>()
  const submit = async (start: number, end: number, options: RecordingOptions = {}) => {
    const { actor = 'guest', ending, science = end } = options
    const report = await gameDetails(h, start, end, options)
    const samples = (options.extraAI ? [0, 1, 2] : [0, 1]).flatMap(slot =>
      report.coverage.turns.map(turn => ({ slot, turn, metrics: { science } })),
    )
    return h.request(
      `/api/games/session/attempts/${attempt.id}/analysis${ending ? `?ending=${ending}` : ''}`,
      {
        method: 'POST',
        body: Bun.gzipSync(
          JSON.stringify({
            version: 1,
            report: { ...compactPostgameReport(report), futureField: 42 },
            samples,
            logs: [],
            first: boundarySave(start, options).toString('base64'),
          }),
        ),
      },
      actor,
    )
  }
  const read = () => publicAnalysis(h, '/api/public/games/match/analysis')
  return { h, attempt, submit, read }
}

async function completedDetails() {
  const { h, submit, read } = await detailsFixture()
  h.sqlite.exec(`INSERT INTO seasons(id,season_number,name,starts_at) VALUES('s',1,'Season',1);
    UPDATE matches SET status='completed',season_id='s';
    INSERT INTO season_match_reports(match_id,season_id,accepted_at,opponent_tiers) VALUES('match','s',3,'{}')`)
  return { h, submit, read }
}

for (const longerFirst of [true, false]) {
  test(`94 recorded turns with a gap beat 30 consecutive turns, longer recording ${longerFirst ? 'first' : 'last'}`, async () => {
    const { h, submit, read } = await completedDetails()
    const longer = () => submit(1, 95, { gap: 37 })
    const shorter = () => submit(1, 30)
    expect((await (longerFirst ? longer() : shorter())).status).toBe(200)
    expect(await (await (longerFirst ? shorter() : longer())).json()).toMatchObject({
      status: longerFirst ? 'retained' : 'stored',
    })
    const { turns, gaps } = (await read()).coverage
    expect(turns).toHaveLength(94)
    expect(turns.at(-1)).toBe(95)
    expect(gaps).toEqual([{ fromTurn: 37, toTurn: 37 }])
    expect(h.count('analysis_confirmations')).toBe(0)
    expect(h.count('pace_samples')).toBe(188)
    expect(h.sqlite.query('SELECT 1 FROM pace_samples WHERE turn=37').get()).toBeNull()
  })
}

test('different lobby settings keep game details public and exclude the recording from pace averages', async () => {
  const { h, submit, read } = await completedDetails()
  const flags = () => h.sqlite.query('SELECT settings_mismatch, pace_processed FROM local_game_analysis').get()
  expect((await submit(1, 2)).status).toBe(200)
  h.sqlite.run(`INSERT INTO session_directory
    (session_id,phase,mode,host_id,match_id,version,roster_json,config_json,created_at,updated_at,last_activity_at)
    VALUES ('session','active','1v1','host','match',7,'{}','{"gameSettings":{"values":{"mapSize":"large"}}}',0,0,0)`)
  expect((await submit(1, 3)).status).toBe(200)
  expect((await read()).coverage.turns).toEqual([1, 2, 3])
  expect(flags()).toEqual({ settings_mismatch: 1, pace_processed: 1 })
  expect(h.count('pace_samples')).toBe(0)
  h.sqlite.exec(`UPDATE session_directory SET config_json='{"gameSettings":{"values":{"speed":"standard"}}}'`)
  expect((await submit(1, 4)).status).toBe(200)
  expect(flags()).toEqual({ settings_mismatch: 1, pace_processed: 1 })
  h.sqlite.exec(
    `UPDATE session_directory SET config_json='{"gameSettings":{"values":{"speed":"online","mapSize":"small"}}}'`,
  )
  expect((await submit(1, 5)).status).toBe(200)
  expect(flags()).toEqual({ settings_mismatch: 0, pace_processed: 1 })
  expect(h.count('pace_samples')).toBe(10)
})

test('an extra AI seat is allowed while every mapped leader must still match', async () => {
  const { h, submit, read } = await completedDetails()
  expect(parseCiv6SaveMetadata(boundarySave(1, { extraAI: true })).players[2]).toMatchObject({
    slot: 2,
    isHuman: false,
  })
  expect((await submit(1, 3, { extraAI: true, wrong: true })).status).toBe(400)
  expect((await submit(1, 3, { extraAI: true })).status).toBe(200)
  expect((await read()).players).toHaveLength(2)
  expect(h.count('pace_samples')).toBe(6)
})

for (const status of ['retained', 'mismatch']) {
  test(`a ${status} submission can supply a missing victory only once`, async () => {
    const { h, submit, read } = await completedDetails()
    expect((await submit(1, 4, { ending: 'concession' })).status).toBe(200)
    const result = await submit(1, status === 'retained' ? 3 : 4, { actor: 'host', ending: 'science-0', science: 10 })
    expect(await result.json()).toMatchObject({ status })
    expect((await submit(1, 5, { ending: 'culture-1' })).status).toBe(200)
    const row = h.sqlite
      .query<{ outcome: string }, []>(
        "SELECT json_extract(draft_data, '$.outcome') outcome FROM matches WHERE id='match'",
      )
      .get()!
    expect(JSON.parse(row.outcome)).toEqual({ type: 'victory', victoryType: 'science', winners: ['host'] })
    expect((await read()).coverage.turns).toHaveLength(5)
  })
}

test('the first recording wins ties even with a late start; only matching turns can disagree', async () => {
  const { h, submit, read } = await completedDetails()
  expect((await submit(3, 4, { wrong: true })).status).toBe(400)
  expect((await submit(3, 4)).status).toBe(200)
  expect((await read()).coverage.turns).toEqual([3, 4])
  expect(await (await submit(1, 2)).json()).toMatchObject({ status: 'retained' })
  expect((await read()).coverage.turns).toEqual([3, 4])
  expect(h.count('pace_samples')).toBe(0)
  expect((await submit(1, 3)).status).toBe(200)
  expect(h.count('pace_samples')).toBe(6)
  expect(await (await submit(1, 2)).json()).toMatchObject({ status: 'retained' })
  expect((await submit(1, 3, { actor: 'host' })).status).toBe(200)
  expect(h.count('analysis_confirmations')).toBe(1)
  const responses = await Promise.all([submit(1, 4), submit(1, 6, { actor: 'host' }), submit(1, 5)])
  expect(responses.map(r => r.status)).toEqual([200, 200, 200])
  expect(h.count('analysis_confirmations')).toBe(0)
  expect((await read()).coverage.turns).toEqual([1, 2, 3, 4, 5, 6])
  expect(h.bucket.objects.size).toBe(2)
  expect(h.count('pace_samples')).toBe(12)
  expect(
    h.sqlite.query(`SELECT DISTINCT json_extract(metrics,'$.science') AS science FROM pace_samples`).all(),
  ).toEqual([{ science: 6 }])
  h.sqlite.exec(
    "CREATE TRIGGER reject_sample BEFORE INSERT ON pace_samples BEGIN SELECT RAISE(ABORT,'test failure'); END",
  )
  expect((await submit(1, 7)).status).toBe(503)
  expect((await read()).coverage.turns).toHaveLength(6)
  expect(h.count('pace_samples')).toBe(12)
  expect(h.bucket.objects.size).toBe(2)
})

test('a failed public write leaves the previous game details readable', async () => {
  const { h, submit, read } = await detailsFixture()
  h.sqlite.exec("UPDATE matches SET status='completed'")
  expect((await submit(1, 2)).status).toBe(200)
  const put = h.bucket.put.bind(h.bucket)
  h.bucket.put = async (key, body) => {
    if (key.endsWith('/public.json')) throw Error('test failure')
    return put(key, body)
  }
  expect((await submit(1, 3)).status).toBe(503)
  expect((await read()).coverage.turns).toEqual([1, 2])
  expect(h.bucket.objects.size).toBe(2)
})

test('the public game details preserve the finished game fields while excluding private and unknown data', async () => {
  const { h, attempt, read } = await detailsFixture()
  const report = await gameDetails(h, 1, 2)
  report.starts = starts
  report.military = {
    players: report.players.map(({ slot }) => ({
      slot,
      healed: null,
      units: [],
      opponents: [],
      bestUnit: null,
      army: null,
      pillaged: null,
    })),
  }
  report.frontContacts = [{ turn: 1, slot: 0, enemy: 1, outgoing: true, incoming: false, units: 2 }]
  report.logs.deals = { ...report.logs.deals, status: 'recorded', sha256: h.hash, rows: 1, firstTurn: 1, lastTurn: 1 }
  report.goldTransfers = [{ turn: 1, from: 0, to: 1, amount: 17, duration: 30 }]
  report.pace = {
    speed: 'GAMESPEED_ONLINE',
    mode: 'duel',
    players: report.players.map(({ slot, identities }) => ({
      slot,
      leader: identities[0]!.leader,
      isHuman: true,
      log: [{ turn: 2, metrics: { science: 18, faith: 6 } }],
      turns: [],
      timings: { campus: 2 },
      districts: [{ type: 17, city: 2, placed: 1, built: 2, discounted: true }],
    })),
  }
  const event = report.events[0]!
  report.events.push(
    ...(
      [
        ['cityOwnerChanged', { name: 'Riverside', previousOwner: 1 }],
        ['civicCompleted', { hash: 15, boosted: true }],
        ['districtPlaced', { districtType: 17 }],
        ['pantheonChanged', { currentPantheon: 88 }],
        ['governmentChanged', { previousGovernment: 1, currentGovernment: 3 }],
        ['ageChanged', { currentHasGoldenAge: true, previousHasGoldenAge: false }],
        ['governorAssigned', { governorType: 7 }],
        ['cityBuiltItemCompleted', { itemHash: 10 }],
      ] as const
    ).map(([type, details]) => Object.assign({}, event, { id: type, type, details })),
  )
  const payload = {
    version: 1,
    report: { ...structuredClone(compactPostgameReport(report)), votes: ['private'], future: true },
    samples: [],
    first: boundarySave(1).toString('base64'),
    last: boundarySave(2).toString('base64'),
    logs: [
      'DiplomacyDeals.log',
      'CombatLog.csv',
      'AI_MayhemTracker.csv',
      'City_BuildQueue.csv',
      'Player_Stats.csv',
      'other.log',
    ].map(name => ({ name, text: 'log' })),
  }
  const send = () =>
    h.request(`/api/games/session/attempts/${attempt.id}/analysis`, {
      method: 'POST',
      body: Bun.gzipSync(JSON.stringify(payload)),
    })
  Object.assign(payload.report.military!, { future: true })
  Object.assign(payload.report.starts![0]!, { future: true })
  Object.assign(payload.report.players[0]!.values, { future: [1, 2] })
  const last = payload.last
  payload.last = payload.first
  expect((await send()).status).toBe(400)
  payload.last = last
  expect((await send()).status).toBe(200)
  const json = new TextDecoder().decode(Bun.gunzipSync([...h.bucket.objects.values()][0]!))
  expect(json).toBe(
    JSON.stringify({
      version: 1,
      report: compactPostgameReport(boundedPostgameReport(JSON.parse(JSON.stringify(payload.report)))),
      samples: payload.samples,
      logs: payload.logs.slice(0, 4),
      first: payload.first,
    }),
  )
  const stored = JSON.parse(json)
  expect(stored.logs).toEqual(payload.logs.slice(0, 4))
  expect(stored).not.toHaveProperty('last')
  expect(stored.report).not.toHaveProperty('votes')
  h.sqlite.exec("UPDATE matches SET status='completed'")
  const result = await read()
  expect(result).toMatchObject({
    starts: report.starts,
    pace: report.pace,
    military: report.military,
    frontContacts: report.frontContacts,
    goldTransfers: [{ turn: 1, fromPlayerId: 'host', toPlayerId: 'guest', amount: 17, duration: 30 }],
  })
  expect(result.players[0].turns[1].values).toMatchObject({ science: 18, faithIncome: 6 })
  expect(result.events.map((e: { details: unknown }) => e.details)).toEqual([
    { hash: 42 },
    ...report.events.slice(1).map(e => e.details),
  ])
  expect(JSON.stringify(result)).not.toMatch(/votes|private|future|untrusted/)
})

test('local reports are private until completion, deduplicated and checked against independent submissions', async () => {
  const { h, attempt } = await detailsFixture()
  const first = boundarySave(1)
  const last = boundarySave(2)
  const report = await gameDetails(h, 1, 2)
  report.starts = starts
  const submit = (actor: string, science = 4, size = 0, ending = '') =>
    h.request(
      `/api/games/session/attempts/${attempt.id}/analysis${ending}`,
      {
        method: 'POST',
        headers: { 'Content-Length': String(size) },
        body: Bun.gzipSync(
          JSON.stringify({
            version: 1,
            report: compactPostgameReport(report),
            first: first.toString('base64'),
            last: last.toString('base64'),
            logs: [],
            samples: [{ slot: 0, turn: 2, metrics: { science } }],
          }),
        ),
      },
      actor,
    )
  expect((await submit('replacement')).status).toBe(403)
  expect((await submit('host', 4, 13 * 1024 * 1024)).status).toBe(413)
  expect((await submit('host', 1e10)).status).toBe(400)
  expect(await (await submit('host')).json()).toEqual({ artifactId: attempt.id, status: 'stored' })
  const result = report.players.map(({ slot, turns }) => {
    const point = turns.at(-1)!
    return [
      slot,
      point.coverage,
      Object.entries({ ...point.values, militaryStrength: null }).sort(([a], [b]) => a.localeCompare(b)),
    ]
  })
  const digest = await archiveHash(JSON.stringify([2, result, [{ turn: 2, slot: 0, metrics: { science: 4 } }]]))
  expect(h.sqlite.query('SELECT digest FROM local_game_analysis').get()).toEqual({ digest })
  delete report.starts
  expect(await (await submit('guest')).json()).toEqual({ artifactId: attempt.id, status: 'confirmed' })
  expect(await (await submit('guest', 9)).json()).toMatchObject({ status: 'mismatch' })
  const outcome = () =>
    JSON.parse(
      h.sqlite
        .query<{ value: string }, []>("SELECT coalesce(draft_data,'{}') value FROM matches WHERE id='match'")
        .get()!.value,
    ).outcome
  await submit('guest', 4, 0, '?ending=other')
  expect(outcome()).toBeUndefined()
  await submit('guest', 4, 0, '?ending=concession')
  expect(outcome()).toEqual({ type: 'concession' })
  await submit('host', 4, 0, '?ending=science-0')
  const science = { type: 'victory', victoryType: 'science', winners: [expect.any(String)] }
  expect(outcome()).toEqual(science)
  await submit('guest', 4, 0, '?ending=concession')
  expect(outcome()).toEqual(science)
  expect(h.count('local_game_analysis')).toBe(1)
  expect(h.bucket.objects.size).toBe(2)
  expect(h.sqlite.query('SELECT mismatch FROM analysis_confirmations').get()).toEqual({ mismatch: 1 })
  expect((await h.request('/api/public/games/match/analysis')).status).toBe(404)
  h.sqlite.run("UPDATE matches SET status='completed' WHERE id='match'")
  expect(await (await h.request('/api/public/games/match/analysis')).json()).toMatchObject({
    status: 'completed',
    starts,
  })
  h.sqlite.run("UPDATE matches SET status='cancelled' WHERE id='match'")
  expect((await h.request('/api/public/games/match/analysis')).status).toBe(404)
  expect((await h.request('/api/public/games/match/analysis', undefined, null)).status).toBe(404)
  h.sqlite.run("UPDATE matches SET status='completed' WHERE id='match'")
  const request = () => h.request('/api/games/match/save-requests/2', { method: 'POST' })
  expect((await request()).status).toBe(403)
  const db = createDb(h.db)
  await db.insert(authUsers).values({ id: 'moderator', name: 'Moderator', role: 'moderator', createdAt: 1 })
  await db.insert(authAccounts).values({ userId: 'moderator', provider: 'discord', providerAccountId: 'host' })
  await db.insert(accountPlayers).values({ accountId: 'moderator', playerId: 'host', discordId: 'host' })
  const { id } = await (await request()).json<any>()
  expect(id).toBeString()
  const list = async (actor: string) => (await h.request('/api/games/save-requests', {}, actor)).json<any>()
  expect((await list('replacement')).requests).toHaveLength(0)
  expect((await list('guest')).requests).toHaveLength(1)
  const send = (turn: number) =>
    h.request(`/api/games/save-requests/${id}`, { method: 'POST', body: boundarySave(turn) }, 'guest')
  expect((await send(1)).status).toBe(400)
  expect((await send(2)).status).toBe(200)
  expect((await list('guest')).requests).toHaveLength(0)
  expect((await h.request(`/api/games/save-requests/${id}/guest`, {}, 'guest')).status).toBe(403)
  expect((await h.request(`/api/games/save-requests/${id}/guest`)).status).toBe(200)
})

test('retention previews verified old archives only when both reports exist', async () => {
  const h = await harness()
  const { attempt } = await (await h.approve()).json<any>()
  const upload = await h.init()
  await h.register(upload.id, attempt.id)
  await h.transfer(upload.id)
  h.sqlite.run("UPDATE game_artifacts SET state='verified'")
  h.sqlite.run("UPDATE game_analysis_jobs SET state='completed',report_key='source',public_key='public'")
  const bucket = h.bucket as unknown as R2Bucket
  const run = (apply = false) => cleanAnalyzedArchives(h.db, bucket, { apply })
  await h.bucket.put('source', '{}')
  await h.bucket.put('public', '{}')
  expect((await run()).eligible).toEqual([])
  h.sqlite.run('UPDATE autosave_uploads SET uploaded_at=0')
  const before = h.bucket.objects.size
  expect(await run()).toEqual({ dryRun: true, eligible: [upload.id] })
  expect(h.bucket.objects.size).toBe(before)
  await run(true)
  expect(h.bucket.objects.size).toBe(before - 1)
  expect((await run()).eligible).toEqual([])
})
async function harness() {
  const { sqlite } = await createTestDatabase()
  const base = createSqliteD1Database(sqlite)
  const queries: { sql: string; values: unknown[] }[] = []
  let intercept: { matches: (sql: string) => boolean; run: () => void | Promise<void> } | undefined
  const db = {
    ...base,
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          const statement = base.prepare(sql).bind(...values)
          const before = async () => {
            queries.push({ sql, values })
            if (intercept?.matches(sql)) {
              const callback = intercept.run
              intercept = undefined
              await callback()
            }
          }
          return {
            ...statement,
            async first<T>(columnName?: string) {
              await before()
              return statement.first<T>(columnName)
            },
            async run() {
              await before()
              return statement.run()
            },
            async all<T>() {
              await before()
              return statement.all<T>()
            },
          }
        },
      } as D1PreparedStatement
    },
  } as D1Database
  const tasks: Promise<unknown>[] = []
  cleanup.push(async () => {
    await Promise.allSettled(tasks)
    sqlite.close()
  })
  for (const id of ['host', 'guest', 'replacement'])
    sqlite.run('INSERT INTO players (id,display_name,created_at) VALUES (?,?,0)', [id, id])
  sqlite.run("INSERT INTO matches (id,game_mode,status,created_at) VALUES ('match','1v1','active',0)")
  sqlite.run("INSERT INTO match_participants (match_id,player_id,team) VALUES ('match','host',0),('match','guest',1)")
  const record = {
    id: 'session',
    matchId: 'match',
    phase: 'active',
    version: 7,
    hostId: 'host',
    roster: { slots: ['host', 'guest'], participants: [] },
    config: {
      ...DEFAULT_DRAFT_CONFIG,
      minRole: null,
      maxRole: null,
      gameSettings: {
        schemaVersion: 1,
        policyVersion: 1,
        revision: 1,
        playType: 'normal',
        ruleset: 'standard',
        values: {},
      },
    },
  } as unknown as ActiveSessionRecord
  const bucket = new MemoryBucket()
  const bytes = storedZip()
  const hash = await archiveHash(bytes)
  const app = new Hono<Env>()
  registerGameArchivePublicCors(app)
  let account: Env['Variables']['accountIdentity']
  app.use('/api/*', async (c, next) => {
    if (account) c.set('accountIdentity', account)
    await next()
  })
  let serial = Promise.resolve()
  const namespace = {
    idFromName: (id: string) => id,
    get: (id: string) => ({
      fetch: async (request: Request) => {
        const previous = serial
        let release!: () => void
        serial = new Promise<void>(resolve => {
          release = resolve
        })
        await previous
        try {
          if (id !== record.id) return Response.json({ error: 'Match not found.' }, { status: 404 })
          const body = await request.json<any>()
          return archiveResponse(async () =>
            Response.json(await gameArchiveCommand(db, record, body.actor, body.command)),
          )
        } finally {
          release()
        }
      },
    }),
  }
  const env = {
    DB: db,
    CIVUP_SECRET: SECRET,
    GAME_ANALYSIS_SECRET: PROCESSOR_SECRET,
    AUTOSAVE_UPLOADS: bucket,
    SessionDO: namespace,
  } as unknown as Env['Bindings']
  registerGameArchiveRoutes(app)
  registerExternalGameArchiveRoutes(app)
  registerUploadRoutes(app)
  const request = (path: string, init: RequestInit = {}, actor: string | null = 'host') => {
    const headers = new Headers(init.headers)
    if (actor) {
      headers.set(CIVUP_INTERNAL_SECRET_HEADER, SECRET)
      headers.set(CIVUP_ACTIVITY_USER_ID_HEADER, actor)
    }
    if (init.body) headers.set('Content-Type', 'application/json')
    return app.request(`http://localhost:8787${path}`, { ...init, headers }, env, {
      waitUntil: task => tasks.push(task),
      passThroughOnException() {},
      props: {},
    } as ExecutionContext)
  }
  const init = async (actor = 'host') =>
    (
      await request(
        '/api/uploads/autosaves/init',
        {
          method: 'POST',
          body: JSON.stringify({ fileName: 'synthetic.zip', fileSizeBytes: bytes.length, matchId: 'match' }),
        },
        actor,
      )
    ).json<any>()
  const transfer = async (id: string, actor = 'host') => {
    const part = await request(
      `/api/uploads/autosaves/${id}/parts/1`,
      { method: 'PUT', body: bytes, headers: { 'Content-Length': String(bytes.length) } },
      actor,
    )
    expect(part.status).toBe(200)
    const body = await part.json<any>()
    expect(
      (
        await request(
          `/api/uploads/autosaves/${id}/complete`,
          { method: 'POST', body: JSON.stringify({ parts: [{ partNumber: body.partNumber, etag: body.etag }] }) },
          actor,
        )
      ).status,
    ).toBe(200)
  }
  const approve = (overrides: Record<string, unknown> = {}, actor = 'host') =>
    request(
      '/api/games/session/attempts',
      {
        method: 'POST',
        body: JSON.stringify({
          expectedVersion: 7,
          commandKey: 'start',
          slots: [
            { slot: 0, playerId: 'host' },
            { slot: 1, playerId: 'guest' },
          ],
          ...overrides,
        }),
      },
      actor,
    )
  const register = (uploadId: string, attemptId: string, actor = 'host', version = 7) =>
    request(
      `/api/games/session/attempts/${attemptId}/uploads`,
      {
        method: 'POST',
        body: JSON.stringify({
          uploadId,
          expectedVersion: version,
          sha256: hash,
          captureVersion: 'recorder-v1',
          matchId: 'spoofed-match',
        }),
      },
      actor,
    )
  const internal = (path: string, body: unknown) =>
    request(
      `/api/internal/game-analysis/${path}`,
      { method: 'POST', headers: { [CIVUP_INTERNAL_SECRET_HEADER]: PROCESSOR_SECRET }, body: JSON.stringify(body) },
      null,
    )
  const claim = async () => (await (await internal('claim', {})).json<any>()).job
  const complete = (job: any, report: CivupPostgameReport) =>
    internal(`${job.id}/complete`, {
      leaseToken: job.lease_token,
      generation: job.generation,
      verifiedSha256: hash,
      report,
    })
  const contribute = async () => {
    const { attempt } = await (await approve()).json<any>()
    const upload = await init()
    const { artifactId } = await (await register(upload.id, attempt.id)).json<any>()
    expect(artifactId).toBeString()
    await transfer(upload.id)
    // Upload completion itself persists work, before the recorder can send another request.
    expect((sqlite.query('SELECT COUNT(*) AS n FROM game_analysis_jobs').get() as { n: number }).n).toBe(1)
    return { artifactId, attemptId: attempt.id, uploadId: upload.id }
  }
  const createExternal = (overrides: Record<string, unknown> = {}, actor: string | null = 'host') =>
    request(
      '/api/external-games',
      {
        method: 'POST',
        body: JSON.stringify({ action: 'upload-finished-game', commandKey: 'external-start', ...overrides }),
      },
      actor,
    )
  const registerExternal = (
    gameId: string,
    uploadId: string,
    actor = 'host',
    overrides: Record<string, unknown> = {},
  ) =>
    request(
      `/api/external-games/${gameId}/uploads`,
      { method: 'POST', body: JSON.stringify({ uploadId, sha256: hash, captureVersion: 'recorder-v1', ...overrides }) },
      actor,
    )
  const contributeExternal = async () => {
    const { gameId } = await (await createExternal()).json<any>()
    const upload = await init()
    const registered = await registerExternal(gameId, upload.id)
    expect(registered.status).toBe(200)
    const { artifactId } = await registered.json<any>()
    await transfer(upload.id)
    return { gameId, artifactId, uploadId: upload.id }
  }
  return {
    record,
    bytes,
    hash,
    sqlite,
    db,
    bucket,
    queries,
    beforeNextQuery: (matches: (sql: string) => boolean, run: () => void | Promise<void>) => {
      intercept = { matches, run }
    },
    request,
    init,
    transfer,
    approve,
    register,
    internal,
    claim,
    complete,
    contribute,
    createExternal,
    registerExternal,
    contributeExternal,
    count: (table: string) => Number((sqlite.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n),
    useAccount: (accountId: string, userId: string) => {
      account = {
        accountId,
        userId,
        displayName: null,
        avatarUrl: null,
        guildId: null,
        guildPermissions: null,
        appModerator: false,
      }
    },
  }
}

function fixtureReport(sha256: string, byteLength: number): CivupPostgameReport {
  const values = Object.fromEntries(
    Object.keys(CIVUP_ANALYSIS_METRICS).map(key => [key, key === 'science' ? 12 : null]),
  ) as CivupPostgameReport['players'][number]['turns'][number]['values']
  return {
    tool: 'civup-analyzer',
    kind: 'postgame-analysis',
    schemaVersion: 1,
    analysisVersion: 1,
    generatedAt: '2026-01-01T00:00:00Z',
    attempt: { id: 'not-a-server-attempt', authority: 'local-unverified' },
    source: { kind: 'autosave-zip', sha256, byteLength, parserVersion: 'synthetic-v1', inputSchemaVersion: null },
    contexts: [],
    metrics: CIVUP_ANALYSIS_METRICS,
    coverage: {
      state: 'partial',
      wholeMatch: 'unknown',
      turns: [1, 2],
      gaps: [],
      failed: [],
      unnumberedSourceIndexes: [],
      duplicateSnapshots: 0,
      excludedSlots: [],
    },
    captures: [
      { sourceIndex: 0, sha256, hashBasis: 'save-bytes', turn: 1, turnBasis: 'save-metadata', duplicateOf: null },
      {
        sourceIndex: 1,
        sha256: 'c'.repeat(64),
        hashBasis: 'save-bytes',
        turn: 2,
        turnBasis: 'save-metadata',
        duplicateOf: null,
      },
    ],
    players: [0, 1].map(slot => ({
      slot,
      classification: 'major',
      identities: [
        {
          slot,
          team: null,
          playerName: 'untrusted-name',
          leader: 'synthetic/private',
          civilization: null,
          isHuman: true,
          alive: true,
          observedSteamId: 'untrusted-steam',
          verification: 'unverified',
        },
      ],
      turns: [1, 2].map((turn, sourceIndex) => ({
        turn,
        sourceIndex,
        identity: 0,
        coverage: 'observed' as const,
        values: { ...values },
      })),
    })),
    teams: [],
    events: [
      {
        id: 'untrusted-name',
        type: 'techCompleted',
        turn: 2,
        previousTurn: 1,
        slot: 0,
        sourceIndex: 1,
        evidence: 'snapshot-difference',
        parserType: 'untrusted-name',
        details: { hash: 42, name: 'untrusted-name', path: 'synthetic/private' },
      },
    ],
    logs: {
      combat: {
        status: 'unavailable',
        sha256: null,
        rows: 0,
        skippedRows: 0,
        reloads: 0,
        supersededRows: 0,
        excessRemoved: 0,
        firstTurn: null,
        lastTurn: null,
      },
      mayhem: {
        status: 'unavailable',
        sha256: null,
        rows: 0,
        skippedRows: 0,
        reloads: 0,
        supersededRows: 0,
        firstTurn: null,
        lastTurn: null,
      },
      deals: {
        status: 'unavailable',
        sha256: null,
        rows: 0,
        skippedRows: 0,
        reloads: 0,
        supersededRows: 0,
        firstTurn: null,
        lastTurn: null,
      },
    },
    goldTransfers: null,
    performance: { status: 'unavailable', reason: 'not-calibrated' },
  }
}

class MemoryBucket {
  readonly objects = new Map<string, Uint8Array>()
  private uploads = new Map<string, Map<number, Uint8Array>>()
  async put(key: string, body: string | Uint8Array | ReadableStream<Uint8Array>) {
    this.objects.set(
      key,
      typeof body === 'string'
        ? new TextEncoder().encode(body)
        : body instanceof Uint8Array
          ? body
          : new Uint8Array(await new Response(body).arrayBuffer()),
    )
    return this.head(key)
  }
  async head(key: string) {
    const bytes = this.objects.get(key)
    return bytes ? { size: bytes.length, etag: 'synthetic-etag', httpEtag: '"synthetic-etag"', key } : null
  }
  async get(key: string) {
    const bytes = this.objects.get(key)
    return bytes
      ? {
          ...(await this.head(key)),
          body: new Blob([bytes as BlobPart]).stream(),
          arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
          writeHttpMetadata() {},
        }
      : null
  }
  async delete(keys: string | string[]) {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key)
  }
  async createMultipartUpload(key: string) {
    const id = crypto.randomUUID()
    this.uploads.set(id, new Map())
    return this.resumeMultipartUpload(key, id)
  }
  resumeMultipartUpload(key: string, id: string) {
    return {
      uploadId: id,
      key,
      uploadPart: async (partNumber: number, body: ReadableStream<Uint8Array>) => {
        this.uploads.get(id)!.set(partNumber, new Uint8Array(await new Response(body).arrayBuffer()))
        return { partNumber, etag: 'synthetic-part' }
      },
      complete: async (parts: R2UploadedPart[]) => {
        this.objects.set(
          key,
          new Uint8Array(Buffer.concat(parts.map(part => Buffer.from(this.uploads.get(id)!.get(part.partNumber)!)))),
        )
        return this.head(key)
      },
      abort: async () => {
        this.uploads.delete(id)
      },
    }
  }
}

function storedZip() {
  const name = Buffer.from('AutoSave_1.Civ6Save')
  const data = Buffer.from('CIV6')
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt32LE(crc32(data), 14)
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(data.length, 22)
  local.writeUInt16LE(name.length, 26)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt32LE(crc32(data), 16)
  central.writeUInt32LE(data.length, 20)
  central.writeUInt32LE(data.length, 24)
  central.writeUInt16LE(name.length, 28)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(central.length + name.length, 12)
  end.writeUInt32LE(local.length + name.length + data.length, 16)
  return new Uint8Array(Buffer.concat([local, name, data, central, name, end]))
}
