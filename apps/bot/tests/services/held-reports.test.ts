import type { Env } from '../../src/env.ts'
import { afterEach, expect, spyOn, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import {
  createDb,
  heldMatchReports,
  matches,
  matchBans,
  matchCivStatContributions,
  matchPlayerCivStatContributions,
  matchParticipants,
  playerRatingEvents,
  playerRatings,
  players,
  publicRatingCalibrations,
  seasonMatchReports,
  seasonRatingConfigurations,
  seasons,
} from '@civup/db'
import { getLeaderIds, toLeaderboardMode } from '@civup/game'
import { calibratePublicRatings, PUBLIC_RATING_FORMULA_VERSION } from '@civup/rating'
import { CIVUP_ACTIVITY_USER_ID_HEADER, CIVUP_INTERNAL_SECRET_HEADER } from '@civup/utils'
import { resolveReportableMatchIdForPlayer } from '../../src/commands/match/shared.ts'
import { registerMatchRoutes } from '../../src/routes/match.ts'
import { drainHeldReports } from '../../src/services/match/held.ts'
import {
  cancelMatchByModerator,
  correctMatchLeadersByModerator,
  resolveMatchByModerator,
  substituteMatchPlayerByModerator,
  pruneAbandonedMatches,
  reportMatch,
  sendOverdueHostReportReminders,
} from '../../src/services/match/index.ts'
import { storeMatchMessageMapping } from '../../src/services/match/message.ts'
import { publishReportedMatch } from '../../src/services/match/report-projection.ts'
import { changeRatingMaintenanceState } from '../../src/services/season/maintenance.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestSessionNamespace } from '../helpers/session-runtime.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const originalFetch = globalThis.fetch
const direct = { allowDirectTerminalWriteForTests: true }
const ids = ['p1', 'p2', 'p3', 'p4']
const leaders = Object.fromEntries(ids.map((id, i) => [id, getLeaderIds()[i]!]))
const close: Array<() => void> = []
afterEach(() => {
  globalThis.fetch = originalFetch
  for (const cleanup of close.splice(0)) cleanup()
})

async function setup(mode: '2v2' | 'ffa' = '2v2', hiddenDraft = false) {
  const { sqlite } = await createTestDatabase()
  close.push(() => sqlite.close())
  const env: Env['Bindings'] = {
    DB: createSqliteD1Database(sqlite),
    KV: createTestKv(),
    DISCORD_TOKEN: 'token',
    DISCORD_APPLICATION_ID: 'app',
    DISCORD_PUBLIC_KEY: 'key',
  }
  const db = createDb(env.DB)
  await db.insert(players).values(ids.map(id => ({ id, displayName: id, createdAt: 1 })))
  await db.insert(seasons).values({
    id: 's',
    seasonNumber: 1,
    name: 'Season',
    startsAt: 1,
    active: true,
    ratingSystem: 'rp',
    isolatedRatingsEnabled: true,
    publicReadsEnabled: true,
  })
  for (const scope of ['global', toLeaderboardMode(mode)!]) {
    const calibration = calibratePublicRatings({
      scope,
      version: `test-${scope}`,
      sourceDigest: 'fixture',
      qualifiedHiddenScores: Array.from({ length: 101 }, (_, i) => i),
    })
    await db.insert(publicRatingCalibrations).values({ ...calibration, calibration, createdAt: 1 })
    await db.insert(seasonRatingConfigurations).values({
      ratingPolicy: 'rp-v3',
      seasonId: 's',
      mode: scope,
      formulaVersion: PUBLIC_RATING_FORMULA_VERSION,
      calibrationVersion: calibration.version,
    })
  }
  async function seed(matchId: string) {
    await db.insert(matches).values({
      id: matchId,
      gameMode: mode,
      status: 'active',
      seasonId: 's',
      createdAt: 10,
      draftData: JSON.stringify({ completedAt: 11, hostId: 'p1', hiddenDraft }),
    })
    await db.insert(matchParticipants).values(
      ids.map((playerId, i) => ({
        matchId,
        playerId,
        team: mode === 'ffa' ? null : i % 2,
        civId: hiddenDraft ? null : leaders[playerId],
      })),
    )
    return {
      matchId,
      reporterId: 'p1',
      placements: mode === 'ffa' ? 'p2,p1,p4,p3' : 'B',
      leaderAssignments: hiddenDraft ? leaders : undefined,
    }
  }
  const input = await seed('first')
  return {
    env,
    db,
    sqlite,
    input,
    seed,
    pause: () => changeRatingMaintenanceState(db, 0, 'paused'),
    open: () => changeRatingMaintenanceState(db, 1, 'open'),
    drain: () => drainHeldReports(env, direct),
    report: (data = input) => reportMatch(db, env.KV, data, direct),
  }
}

test.each([
  ['2v2', false],
  ['ffa', false],
  ['2v2', true],
] as const)('held %s hidden=%s matches a live report at apply time', async (mode, hidden) => {
  const clock = spyOn(Date, 'now').mockReturnValue(1000)
  close.push(() => clock.mockRestore())
  const held = await setup(mode, hidden)
  const live = await setup(mode, hidden)
  await held.pause()
  const changed = () => held.sqlite.query('SELECT total_changes()').values()[0]![0] as number
  const before = changed()
  const result = await held.report()
  expect(result).toMatchObject({ held: true, match: { status: 'active' } })
  expect(await held.drain()).toEqual({ applied: 0, dropped: 0, remaining: 1 })
  expect(changed() - before).toBe(1)
  await held.open()
  clock.mockReturnValue(5000)
  expect(await held.drain()).toEqual({ applied: 1, dropped: 0, remaining: 0 })
  expect(await live.report()).toMatchObject({ match: { status: 'completed' } })
  expect(await held.drain()).toEqual({ applied: 0, dropped: 0, remaining: 0 })
  expect(await held.db.select().from(seasonMatchReports)).toMatchObject([{ acceptedAt: 5000 }])
  expect(await held.db.select().from(playerRatingEvents)).toHaveLength(8)
  for (const table of [playerRatings, playerRatingEvents, matchParticipants, seasonMatchReports])
    expect(await held.db.select().from(table)).toEqual(await live.db.select().from(table))
})

test('a result held before the reporting deadline still counts when ratings reopen after it, rated at the save time', async () => {
  const clock = spyOn(Date, 'now').mockReturnValue(1000)
  close.push(() => clock.mockRestore())
  const held = await setup()
  await held.pause()
  expect(await held.report()).toMatchObject({ held: true })
  await held.db.update(seasons).set({ active: false, endsAt: 2000, reportingDeadline: 3000 }).where(eq(seasons.id, 's'))
  await held.open()
  clock.mockReturnValue(5000)
  expect(await held.drain()).toEqual({ applied: 1, dropped: 0, remaining: 0 })
  expect(await held.db.select().from(seasonMatchReports)).toMatchObject([{ matchId: 'first', acceptedAt: 5000 }])
})

test('paused validation, first writer wins, retries compare actual outcomes, cleanup skips pending matches', async () => {
  const { db, env, pause, open, input, report } = await setup()
  await pause()
  expect(await report({ ...input, reporterId: 'other' })).toEqual({
    error: 'Only match participants can report results.',
  })
  expect(await report({ ...input, placements: 'bad' })).toMatchObject({ error: expect.stringContaining('not part') })
  expect(await db.select().from(heldMatchReports)).toHaveLength(0)
  const results = await Promise.all([report(), report({ ...input, placements: 'A' })])
  expect(results.filter(r => 'held' in r)).toHaveLength(1)
  expect(results).toContainEqual({ error: 'A different result was already reported for this match.' })
  const [saved] = await db.select().from(heldMatchReports)
  const retry = { ...input, reporterId: 'p3', placements: saved!.placements === 'B' ? '<@p2>' : '<@p1>' }
  expect(await report(retry)).toMatchObject({ held: true, idempotent: true })
  expect((await resolveReportableMatchIdForPlayer(db, 'p1')).matchId).toBeNull()
  expect((await pruneAbandonedMatches(db, env.KV, direct)).scrubbedMatchIds).toEqual([])
  expect((await sendOverdueHostReportReminders(db, env.KV, 'token')).attemptedCount).toBe(0)
  await open()
  expect(await report(retry)).toMatchObject({ held: true, idempotent: true })
  expect(await db.select().from(heldMatchReports)).toEqual([saved!])
})

test('a participant can report a team letter even when the roster has no player on that team', async () => {
  const { db, pause, report } = await setup()
  await db.update(matchParticipants).set({ team: 0 })
  await pause()
  expect(await report()).toMatchObject({ held: true, participants: ids.map(() => ({ placement: 2 })) })
})

test('invalid hidden leaders and repeated FFA players fail immediately', async () => {
  const { pause, report, input, db } = await setup('ffa', true)
  await pause()
  expect(await report({ ...input, leaderAssignments: undefined })).toMatchObject({
    error: expect.stringContaining('every player'),
  })
  expect(await report({ ...input, placements: 'p1,p1' })).toMatchObject({
    error: expect.stringContaining('multiple times'),
  })
  expect(await db.select().from(heldMatchReports)).toHaveLength(0)
})

test('cancelled and invalid rows are dropped, a transient failure does not block the next result', async () => {
  const { pause, open, drain, report, seed, db, sqlite } = await setup()
  await pause()
  await report()
  for (const id of ['invalid', 'retry', 'last']) await report(await seed(id))
  await open()
  await db.update(matches).set({ status: 'cancelled' }).where(eq(matches.id, 'first'))
  await db.update(heldMatchReports).set({ placements: 'invalid' }).where(eq(heldMatchReports.matchId, 'invalid'))
  sqlite.exec(
    "CREATE TRIGGER fail_once BEFORE UPDATE ON held_match_reports WHEN old.match_id='retry' AND new.attempts>0 BEGIN SELECT RAISE(FAIL,'busy'); END",
  )
  expect(await drain()).toEqual({ applied: 1, dropped: 2, remaining: 1 })
  expect(await db.select().from(heldMatchReports)).toMatchObject([{ matchId: 'retry' }])
  sqlite.exec('DROP TRIGGER fail_once')
  expect(await drain()).toEqual({ applied: 1, dropped: 0, remaining: 0 })
})

async function discordFixture(failPending = false) {
  const fixture = await setup('2v2', true)
  const { env, db, pause, report } = fixture
  await storeMatchMessageMapping(db, 'draft-message', 'first')
  await env.KV.put('system:channel:draft', 'draft-channel')
  await env.KV.put('system:channel:archive', 'archive-channel')
  const calls: Array<{ method: string; url: string; embed: { title: string; color: number; description: string } }> = []
  globalThis.fetch = (async (input, init) => {
    const req = new Request(input, init)
    if (req.method === 'DELETE') {
      calls.push({ method: req.method, url: req.url, embed: calls[1]!.embed })
      return new Response(null, { status: 204 })
    }
    const { embeds } = (await req.json()) as { embeds: Array<(typeof calls)[number]['embed']> }
    calls.push({ method: req.method, url: req.url, embed: embeds[0]! })
    if (failPending && calls.length <= 2) return new Response('forbidden', { status: 403 })
    return Response.json({ id: req.method === 'POST' ? 'archive-message' : 'draft-message' })
  }) as typeof fetch
  await pause()
  const held = await report()
  if ('error' in held) throw new Error(held.error)
  await publishReportedMatch(env, db, env.KV, held, null, { userId: 'p1' })
  expect(await db.select().from(heldMatchReports)).toHaveLength(1)
  await fixture.open()
  return { ...fixture, calls }
}

test.each([false, true])('edits the draft result in place, including after a failed pending edit: %s', async failed => {
  const { calls, drain } = await discordFixture(failed)
  expect(calls).toHaveLength(2)
  const pending = calls[0]!
  expect(pending.method).toBe('PATCH')
  expect(pending.embed.description.match(/Pending/g)).toHaveLength(4)
  expect(pending.embed.description).toContain('<@p2>')
  expect(pending.embed.description.indexOf('Team B')).toBeLessThan(pending.embed.description.indexOf('Team A'))
  expect(pending.embed.description).not.toMatch(/[+-]\d|\(\s*\d+\)/)
  expect(await drain()).toEqual({ applied: 1, dropped: 0, remaining: 0 })
  expect(calls[2]).toMatchObject({
    method: 'PATCH',
    url: pending.url,
    embed: { color: pending.embed.color, title: pending.embed.title },
  })
  expect(calls[2]!.embed.description).not.toContain('Pending')
  expect(calls[2]!.embed.description).toMatch(/\(\s*\d+\)/)
  expect(calls[1]!.embed.description).toBe(pending.embed.description)
  expect(calls[1]!.method).toBe('POST')
  expect(calls[3]!.embed.description).toBe(calls[2]!.embed.description)
  expect(calls[3]!.method).toBe(failed ? 'POST' : 'PATCH')
  expect(calls[3]!.url).toBe(`${calls[1]!.url}${failed ? '' : '/archive-message'}`)
  expect(await drain()).toEqual({ applied: 0, dropped: 0, remaining: 0 })
  expect(calls).toHaveLength(4)
})

test('retries after rating commit and after Discord delivery without rating or archiving twice', async () => {
  const { db, env, input, drain, calls, sqlite } = await discordFixture()
  const [row] = await db.update(heldMatchReports).set({ attempts: 1 }).returning()
  const saved = await reportMatch(db, env.KV, input, { ...direct, heldReportId: row!.id })
  expect(saved).toMatchObject({ match: { status: 'completed' } })
  const events = await db.select().from(playerRatingEvents)
  expect(events).toHaveLength(8)
  expect(calls).toHaveLength(2)
  sqlite.exec("CREATE TRIGGER lost_ack BEFORE DELETE ON held_match_reports BEGIN SELECT RAISE(FAIL,'busy'); END")
  expect(await drain()).toEqual({ applied: 0, dropped: 0, remaining: 1 })
  expect(calls[2]!.embed.description).not.toContain('Pending')
  expect(calls[2]!.url).toBe(calls[0]!.url)
  sqlite.exec('DROP TRIGGER lost_ack')
  expect(await drain()).toEqual({ applied: 0, dropped: 0, remaining: 1 })
  expect((await db.select().from(heldMatchReports))[0]!.attempts).toBe(2)
  await db.update(heldMatchReports).set({ lastAttemptAt: Date.now() - 120_000 })
  expect(await drain()).toEqual({ applied: 1, dropped: 0, remaining: 0 })
  expect(calls.filter(call => call.method === 'POST')).toHaveLength(1)
  expect(await db.select().from(playerRatingEvents)).toEqual(events)
  expect(await db.select().from(seasonMatchReports)).toHaveLength(1)
})

test('Activity returns the held result to other participants and never claims the session while paused', async () => {
  const { db, env, input, pause } = await setup('2v2', true)
  const ns = createTestSessionNamespace({ DB: env.DB, KV: env.KV })
  env.SessionDO = ns
  const room = ns.__getRoom(input.matchId)
  const storage = (room as unknown as { ctx: DurableObjectState }).ctx.storage
  const record = {
    id: input.matchId,
    matchId: input.matchId,
    roster: { participants: ids.map(playerId => ({ playerId })) },
  }
  await pause()
  expect(await reportMatch(db, env.KV, input, { sessionNamespace: ns })).toEqual({
    error: "This match can't be reported right now.",
  })
  await storage.put('session-record', { ...record, phase: 'swap' })
  expect(await reportMatch(db, env.KV, input, { sessionNamespace: ns })).toMatchObject({
    error: expect.stringContaining('swaps'),
  })
  await storage.put('session-record', { ...record, phase: 'active' })
  const app = new Hono<Env>()
  registerMatchRoutes(app)
  const tasks: Promise<unknown>[] = []
  const request = (userId: string, post = false) =>
    app.fetch(
      new Request(`https://bot.test/api/match/${post ? 'first/report' : 'state/first'}`, {
        method: post ? 'POST' : 'GET',
        headers: { [CIVUP_INTERNAL_SECRET_HEADER]: 'secret', [CIVUP_ACTIVITY_USER_ID_HEADER]: userId },
        body: post ? JSON.stringify(input) : undefined,
      }),
      { ...env, CIVUP_SECRET: 'secret' },
      {
        waitUntil(task: Promise<unknown>) {
          tasks.push(task)
        },
        passThroughOnException() {},
      } as ExecutionContext,
    )
  const response = await request('p1', true)
  expect(response.status).toBe(200)
  const result = (await response.json()) as { held: boolean; participants: Array<{ placement: number; civId: string }> }
  expect(result.held).toBe(true)
  expect(result.participants[0]).toMatchObject({ placement: 2, civId: leaders.p1 })
  expect(await (await request('p2')).json()).toMatchObject({ held: true, participants: result.participants })
  expect((await request('other')).status).toBe(403)
  await Promise.all(tasks)
  expect(await storage.get('report-claim')).toBeUndefined()
  expect((await db.select().from(matchParticipants)).every(row => row.civId === null && row.placement === null)).toBe(
    true,
  )
})

test('a cancelled match clears the pending archive and draft without applying the report', async () => {
  const { db, calls, drain } = await discordFixture()
  await db.update(matches).set({ status: 'cancelled' })
  expect(await drain()).toEqual({ applied: 0, dropped: 1, remaining: 0 })
  expect(calls[2]).toMatchObject({ method: 'DELETE', url: `${calls[1]!.url}/archive-message` })
  expect(calls[3]!.embed.title).toContain('SCRUBBED')
  expect(await db.select().from(playerRatingEvents)).toHaveLength(0)
})

test('reopening between validation and insert retries normal admission', async () => {
  const { db, env, pause, open, input } = await setup()
  const ns = createTestSessionNamespace({ DB: env.DB, KV: env.KV })
  const room = ns.__getRoom(input.matchId)
  const storage = (room as unknown as { ctx: DurableObjectState }).ctx.storage
  await storage.put('session-record', {
    id: input.matchId,
    matchId: input.matchId,
    phase: 'active',
    roster: { participants: ids.map(playerId => ({ playerId })) },
  })
  await pause()
  const options = { ...direct, sessionNamespace: ns as DurableObjectNamespace | undefined }
  const original = room.fetch.bind(room)
  spyOn(room, 'fetch').mockImplementation(async request => {
    const response = await original(request)
    await open()
    options.sessionNamespace = undefined
    return response
  })
  expect(await reportMatch(db, env.KV, input, options)).toMatchObject({ match: { status: 'completed' } })
  expect(await db.select().from(heldMatchReports)).toHaveLength(0)
  expect(await db.select().from(playerRatingEvents)).toHaveLength(8)
})

test('pending results block changes before cancellation can read an active match and race the drain', async () => {
  const { db, env, input, pause, open, report, drain } = await setup()
  const clock = spyOn(Date, 'now').mockReturnValue(100)
  close.push(() => clock.mockRestore())
  const { matchId } = input
  const pending = { error: 'This result is still pending. Try again in a few minutes.' }
  await pause()
  await report()
  const cancel = (database = db) => cancelMatchByModerator(database, env.KV, { matchId, cancelledAt: 100 }, direct)
  expect(await cancel()).toEqual(pending)
  await open()
  expect(await resolveMatchByModerator(db, env.KV, { matchId, placements: 'A', resolvedAt: 100 }, direct)).toEqual(
    pending,
  )
  expect(
    await correctMatchLeadersByModerator(
      db,
      { matchId, playerId: 'p1', leaderId: leaders.p2, correctedAt: 100 },
      direct,
    ),
  ).toEqual(pending)
  expect(
    await substituteMatchPlayerByModerator(
      db,
      env.KV,
      {
        matchId,
        playerId: 'p1',
        subPlayer: { playerId: 'sub', displayName: 'Sub' },
        correctedAt: 100,
      },
      direct,
    ),
  ).toEqual(pending)

  // Finish the drain between cancellation's last safety check and its use of that snapshot.
  const prepare = env.DB.prepare.bind(env.DB)
  let firstRead: string | undefined
  const cancellationDb = createDb({
    ...env.DB,
    prepare(query: string) {
      const statement = prepare(query)
      if (/from "(held_match_reports|matches)"/.test(query)) firstRead ??= query
      if (!/from "(held_match_reports|player_rating_events)"/.test(query)) return statement
      const bind = statement.bind.bind(statement)
      statement.bind = (...args) => {
        const bound = bind(...args)
        const raw = bound.raw.bind(bound)
        bound.raw = async () => {
          const rows = await raw()
          expect(await drain()).toEqual({ applied: 1, dropped: 0, remaining: 0 })
          return rows
        }
        return bound
      }
      return statement
    },
  })
  expect(await cancel(cancellationDb)).toEqual(pending)
  expect(firstRead).toContain('held_match_reports')
  expect(await db.select().from(matches)).toMatchObject([{ status: 'completed' }])
  expect(await db.select().from(playerRatingEvents)).toHaveLength(8)
  expect(await db.select().from(heldMatchReports)).toHaveLength(0)
})

test.each([false, true])(
  'repairs a completed match from persisted results before any attempt (CivBlitz: %s)',
  async civBlitz => {
    const { db, calls, drain } = await discordFixture()
    await db.update(matches).set({
      status: 'completed',
      completedAt: 123,
      draftData: JSON.stringify({
        completedAt: 11,
        civBlitz,
        reportedById: 'p2',
        state: { seats: [{ playerId: 'p2', displayName: 'Actual reporter' }] },
      }),
    })
    for (const [i, id] of ids.entries()) {
      await db
        .update(matchParticipants)
        .set({ placement: (i % 2) + 1, civId: leaders[id] })
        .where(eq(matchParticipants.playerId, id))
    }
    await db.insert(matchBans).values({ matchId: 'first', civId: 'ban', bannedBy: 'p1', phase: 1 })
    await db.update(heldMatchReports).set({ placements: 'invalid' })
    expect(await drain()).toEqual({ applied: 1, dropped: 0, remaining: 0 })
    expect(await db.select().from(matchBans)).toHaveLength(0)
    expect(await db.select().from(playerRatingEvents)).toHaveLength(0)
    expect(await db.select().from(seasonMatchReports)).toHaveLength(0)
    expect(await db.select().from(matches)).toMatchObject([{ completedAt: 123 }])
    if (!civBlitz) {
      expect(await db.select().from(matchPlayerCivStatContributions)).toHaveLength(1)
      expect(await db.select().from(matchCivStatContributions)).toHaveLength(1)
    }
    expect(calls.slice(2).map(call => call.method)).toEqual(['PATCH', 'PATCH'])
    expect(calls[3]!.url).toBe(`${calls[1]!.url}/archive-message`)
    for (const { embed } of calls.slice(2)) {
      expect(embed.description).not.toContain('Pending')
      expect(embed.description.indexOf('Team A')).toBeLessThan(embed.description.indexOf('Team B'))
      expect(embed).toMatchObject({ footer: { text: expect.stringContaining('Actual reporter') } })
    }
  },
)

test('five failed attempts two minutes apart release an unreported match', async () => {
  const { db, env, calls, drain, report } = await discordFixture()
  const clock = spyOn(Date, 'now').mockReturnValue(1000)
  close.push(() => clock.mockRestore())
  env.SessionDO = createTestSessionNamespace(env)
  for (let attempt = 1; attempt < 5; attempt++) {
    clock.mockReturnValue(1000 + (attempt - 1) * 120_000)
    expect(await drain()).toEqual({ applied: 0, dropped: 0, remaining: 1 })
    clock.mockReturnValue(999 + attempt * 120_000)
    expect(await drain()).toEqual({ applied: 0, dropped: 0, remaining: 1 })
    expect(await db.select().from(heldMatchReports)).toMatchObject([
      { attempts: attempt, lastError: expect.any(String) },
    ])
  }
  clock.mockReturnValue(1000 + 4 * 120_000)
  expect(await drain()).toEqual({ applied: 0, dropped: 1, remaining: 0 })
  expect(calls[2]!.method).toBe('DELETE')
  expect(await report()).toMatchObject({ match: { status: 'completed' } })
})

test('a result whose ratings are saved is kept after five failed attempts', async () => {
  const { db, env, calls, drain } = await discordFixture()
  const clock = spyOn(Date, 'now').mockReturnValue(1000)
  close.push(() => clock.mockRestore())
  env.SessionDO = createTestSessionNamespace(env)
  // Ratings were committed by an earlier attempt, but finishing the match keeps failing.
  await db.insert(seasonMatchReports).values({ matchId: 'first', seasonId: 's', acceptedAt: 500 })
  for (let attempt = 1; attempt <= 7; attempt++) {
    clock.mockReturnValue(1000 + (attempt - 1) * 120_000)
    expect(await drain()).toEqual({ applied: 0, dropped: 0, remaining: 1 })
    expect(await db.select().from(heldMatchReports)).toMatchObject([
      { attempts: attempt, lastError: expect.any(String) },
    ])
  }
  expect(calls.slice(2).some(call => call.method === 'DELETE')).toBe(false)
  expect(await db.select().from(matches)).toMatchObject([{ status: 'active' }])
})

test('the fifth attempt commits ratings then hands both messages to session repair if the archive edit fails', async () => {
  const { db, env, calls, drain } = await discordFixture()
  await db.update(heldMatchReports).set({ attempts: 4 })
  const ns = createTestSessionNamespace(env)
  const room = ns.__getRoom('first')
  const storage = (room as unknown as { ctx: DurableObjectState }).ctx.storage
  await storage.put('session-record', {
    id: 'first',
    matchId: 'first',
    phase: 'reported',
    mode: '2v2',
    config: { leaderDataVersion: 'live' },
    projectionState: { channelId: 'draft-channel', messageId: 'draft-message' },
  })
  const fetchMessage = globalThis.fetch
  let failed = false
  globalThis.fetch = (async (input, init) => {
    const req = new Request(input, init)
    if (!failed && req.url.endsWith('/archive-message')) {
      failed = true
      env.SessionDO = ns
      return new Response('forbidden', { status: 403 })
    }
    return fetchMessage(req)
  }) as typeof fetch
  expect(await drain()).toEqual({ applied: 1, dropped: 0, remaining: 0 })
  expect(failed).toBe(true)
  expect(await db.select().from(playerRatingEvents)).toHaveLength(8)
  expect(calls.filter(call => call.method === 'POST')).toHaveLength(1)
  expect(calls.slice(-2).map(call => call.url)).toEqual([calls[0]!.url, `${calls[1]!.url}/archive-message`])
  expect(calls.at(-1)!.embed.description).not.toContain('Pending')
  expect(await storage.get('reported-discord-sync')).toBeUndefined()
})

test.each([true, false])(
  'a superseded attempt cannot delete or update the newer attempt (edit failed: %s)',
  async failed => {
    const { db, drain } = await discordFixture(true)
    const fetchMessage = globalThis.fetch
    globalThis.fetch = (async (input, init) => {
      const req = new Request(input, init)
      if (req.method === 'POST') {
        await db.update(heldMatchReports).set({ attempts: 2, lastError: 'newer attempt' })
        if (failed) return new Response('forbidden', { status: 403 })
      }
      return fetchMessage(req)
    }) as typeof fetch
    expect(await drain()).toEqual({ applied: 0, dropped: 0, remaining: 1 })
    expect(await db.select().from(heldMatchReports)).toMatchObject([
      { attempts: 2, lastError: 'newer attempt', archiveId: null },
    ])
  },
)
