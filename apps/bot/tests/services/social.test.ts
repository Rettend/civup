import type { Env } from '../../src/env.ts'
import { afterEach, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { CIVUP_ACTIVITY_USER_ID_HEADER, CIVUP_INTERNAL_SECRET_HEADER } from '@civup/utils'
import { registerSocialRoutes } from '../../src/routes/social.ts'
import { chatActor, hiddenChatAuthors, hiddenChatViewers } from '../../src/services/social/chat.ts'
import {
  defaultPreferences,
  deliveryChannels,
  enqueueResultNotifications,
  inboxCounts,
  inboxInsert,
  markInboxRead,
  readInbox,
  savePreferences,
  resolveExpiredInboxActions,
  SOCIAL_INBOX_EXPIRY_BATCH_SIZE,
} from '../../src/services/social/inbox.ts'
import {
  syncSocialProfile,
  searchPlayers,
  touchSocialPresence,
  readPresence,
  setPresenceVisibility,
  registerSocialActor,
} from '../../src/services/social/profiles.ts'
import {
  acceptFriend,
  requestFriend,
  removeFriend,
  setSocialControl,
  sendInvite,
  readInvite,
  respondInvite,
  getInvite,
} from '../../src/services/social/relationships.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const ids = Array.from({ length: 60 }, (_, index) => String(100000000000000001n + BigInt(index)))
const a = ids[0]!,
  b = ids[1]!,
  c = ids[2]!
const disposals: (() => void)[] = []
const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
  for (const dispose of disposals.splice(0)) dispose()
})
async function setup(count = 3) {
  const { sqlite } = await createTestDatabase()
  disposals.push(() => sqlite.close())
  const raw = createSqliteD1Database(sqlite)
  // D1 executes each batch transaction atomically, including when callers race.
  let queue: Promise<unknown> = Promise.resolve()
  const db = {
    ...raw,
    batch(statements: D1PreparedStatement[]) {
      const operation = queue.then(() => raw.batch(statements))
      queue = operation.catch(() => {})
      return operation
    },
  } as D1Database
  for (let i = 0; i < count; i++) {
    sqlite.run('INSERT INTO players(id,display_name,created_at) VALUES (?,?,0)', [ids[i]!, `Old nickname ${i}`])
    await syncSocialProfile(db, {
      playerId: ids[i]!,
      username: `player_${String(i).padStart(2, '0')}`,
      displayName: `Player ${i}`,
      avatarUrl: null,
    })
  }
  for (const sessionId of ['session', 'canonical-session', 'closed-session']) {
    sqlite.run(
      "INSERT INTO session_directory(session_id,phase,mode,host_id,version,roster_json,config_json,created_at,updated_at,last_activity_at) VALUES (?,'open','1v1',?,1,?,'{}',0,0,0)",
      [sessionId, a, JSON.stringify({ participants: [{ playerId: a }] })],
    )
  }
  return { db, sqlite }
}

test('global indexed username search includes known users without matches and refreshes current Discord presentation', async () => {
  const { db, sqlite } = await setup(60)
  await syncSocialProfile(db, {
    playerId: ids[59]!,
    username: 'current_name',
    displayName: 'Current display',
    avatarUrl: null,
  })
  expect(await searchPlayers(db, a, 'current')).toEqual([
    { playerId: ids[59]!, username: 'current_name', displayName: 'Current display', avatarUrl: null },
  ])
  expect(await searchPlayers(db, a, 'Old')).toEqual([])
  expect((await searchPlayers(db, a, 'player_', 20)).length).toBe(20)
  const plan = sqlite
    .query(
      'EXPLAIN QUERY PLAN SELECT player_id FROM social_profiles WHERE username COLLATE NOCASE>=? AND username COLLATE NOCASE<? ORDER BY username COLLATE NOCASE,player_id LIMIT 20',
    )
    .all('cu', 'cu\uffff') as { detail: string }[]
  expect(plan.map(row => row.detail).join(' ')).toMatch(/SEARCH.*INDEX/i)
  expect(sqlite.query('SELECT count(*) AS count FROM matches').get()).toEqual({ count: 0 })
})

test('embedded actor usernames refresh from Discord proof sparsely, not supplied nicknames or each UI request', async () => {
  const { db, sqlite } = await setup()
  sqlite.run('UPDATE social_profiles SET profile_checked_at=0 WHERE player_id=?', [a])
  let requests = 0
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requests++
    expect(String(input)).toBe(`https://discord.com/api/v10/users/${a}`)
    return Response.json({ id: a, username: 'fresh_name', global_name: 'Fresh display', avatar: null })
  }) as typeof fetch
  const actor = { userId: a, displayName: 'Untrusted as a username', avatarUrl: null }
  expect(await registerSocialActor(db, actor, 'synthetic-bot-token')).toMatchObject({
    username: 'fresh_name',
    displayName: 'Fresh display',
  })
  await registerSocialActor(db, actor, 'synthetic-bot-token')
  expect(requests).toBe(1)
  expect(sqlite.query('SELECT display_name,avatar_url FROM players WHERE id=?').get(a)).toEqual({
    display_name: 'Fresh display',
    avatar_url: null,
  })
  expect(await searchPlayers(db, b, 'fresh_')).toEqual([
    { playerId: a, username: 'fresh_name', displayName: 'Fresh display', avatarUrl: null },
  ])
})

test('chat profile and current app moderator authority share one read and do not retain a removed role', async () => {
  const { db, sqlite } = await setup()
  sqlite.run("INSERT INTO auth_users(id,role,created_at) VALUES ('account','moderator',0)")
  sqlite.run("INSERT INTO auth_accounts(user_id,provider,provider_account_id) VALUES ('account','discord',?)", [a])
  sqlite.run("INSERT INTO account_players(account_id,player_id,discord_id) VALUES ('account',?,?)", [a, a])
  let reads = 0
  const counted = {
    ...db,
    prepare(query: string) {
      reads++
      return db.prepare(query)
    },
  }
  expect(await chatActor(counted, a)).toMatchObject({ player: { playerId: a }, moderator: true })
  expect(reads).toBe(1)
  sqlite.run("UPDATE auth_users SET role='user' WHERE id='account'")
  expect(await chatActor(counted, a)).toMatchObject({ moderator: false })
  expect(reads).toBe(2)
})

test('blocking resolves only outstanding actions, without rewriting resolved invitation history', async () => {
  const { db, sqlite } = await setup()
  const finished = await sendInvite(db, a, b, 'session', 'finished')
  await respondInvite(db, b, finished.id, 'declined')
  const pending = await sendInvite(db, a, b, 'session', 'pending')
  sqlite.exec(
    'CREATE TABLE inbox_updates(id TEXT); CREATE TRIGGER record_inbox_update AFTER UPDATE ON social_inbox BEGIN INSERT INTO inbox_updates VALUES(NEW.id); END;',
  )
  await setSocialControl(db, b, a, { blocked: true })
  expect(sqlite.query('SELECT action_id FROM social_inbox WHERE id IN (SELECT id FROM inbox_updates)').all()).toEqual([
    { action_id: pending.id },
  ])
  expect((await getInvite(db, b, finished.id)).state).toBe('declined')
})

test('friend acceptance races create one friendship/notification while unread and pending actions resolve independently', async () => {
  const { db, sqlite } = await setup()
  const request = await requestFriend(db, a, b)
  await expect(acceptFriend(db, a, request.id)).rejects.toMatchObject({ status: 404 })
  const inbox = await readInbox(db, b, 'all')
  await markInboxRead(db, b, [inbox.items[0]!.id])
  expect(await inboxCounts(db, b)).toMatchObject({ unread: 0, actionable: 1 })
  const accepted = await Promise.all([acceptFriend(db, b, request.id), acceptFriend(db, b, request.id)])
  expect(accepted.every(row => row.state === 'accepted')).toBe(true)
  expect(await inboxCounts(db, b)).toMatchObject({ unread: 0, actionable: 0 })
  expect(sqlite.query("SELECT count(*) AS count FROM social_inbox WHERE event='friend_accepted'").get()).toEqual({
    count: 1,
  })
  await removeFriend(db, a, b)
  expect(sqlite.query('SELECT count(*) AS count FROM social_friends').get()).toEqual({ count: 0 })
})

test('mutual blocks withdraw requests/invites, hide presence/search and cannot be bypassed by accepting stale requests', async () => {
  const { db } = await setup()
  const friend = await requestFriend(db, a, b)
  const invite = await sendInvite(db, a, b, 'session', 'request-1')
  await setSocialControl(db, b, a, { blocked: true })
  await expect(acceptFriend(db, b, friend.id)).rejects.toMatchObject({ status: 404 })
  await expect(requestFriend(db, a, b)).rejects.toMatchObject({ status: 403 })
  await expect(sendInvite(db, a, b, 'session', 'request-2')).rejects.toMatchObject({ status: 403 })
  expect((await getInvite(db, a, invite.id)).state).toBe('withdrawn')
  await setPresenceVisibility(db, a, 'everyone')
  await touchSocialPresence(db, a, 'online', null)
  expect(await readPresence(db, b, [a])).toEqual([])
  expect(await searchPlayers(db, b, 'player_00')).toEqual([])
  expect((await inboxCounts(db, b)).actionable).toBe(0)
})

test('presence is private by default, expires, and sparse updates do not continuously write or expose hidden last-seen data', async () => {
  const { db, sqlite } = await setup()
  const now = Date.now()
  sqlite.run("UPDATE session_directory SET phase='active' WHERE session_id='session'")
  await touchSocialPresence(db, a, 'in_game', 'session', true, now, true)
  expect(await readPresence(db, b, [a], now)).toEqual([])
  const friend = await requestFriend(db, a, b)
  await acceptFriend(db, b, friend.id)
  expect(await readPresence(db, b, [a], now)).toEqual([{ playerId: a, state: 'in_game', sessionId: 'session' }])
  expect(await readPresence(db, c, [a], now)).toEqual([])
  await touchSocialPresence(db, a, 'in_game', 'session', true, now + 1000, true)
  expect(sqlite.query('SELECT last_seen_at FROM social_profiles WHERE player_id=?').get(a)).toEqual({
    last_seen_at: now,
  })
  expect(await readPresence(db, b, [a], now + 180001)).toEqual([])
  sqlite.run("UPDATE session_directory SET config_json='{\"closed\":true}' WHERE session_id='session'")
  expect(await readPresence(db, b, [a], now + 1500)).toEqual([{ playerId: a, state: 'in_game', sessionId: 'session' }])
  await touchSocialPresence(db, a, 'in_lobby', 'closed-session', true, now + 2000, false)
  expect(await readPresence(db, b, [a], now + 2000)).toEqual([{ playerId: a, state: 'in_lobby', sessionId: null }])
  await setPresenceVisibility(db, a, 'nobody')
  expect(await readPresence(db, b, [a], now)).toEqual([])
})

test('same-session presence phase changes are immediate and links require the canonical roster, not admission locks', async () => {
  const { db, sqlite } = await setup()
  const now = Date.now()
  await setPresenceVisibility(db, a, 'everyone')
  sqlite.run("UPDATE session_directory SET phase='draft' WHERE session_id='session'")
  await touchSocialPresence(db, a, 'drafting', 'session', true, now, true)
  sqlite.run("UPDATE session_directory SET phase='active' WHERE session_id='session'")
  expect(await readPresence(db, b, [a], now + 1000)).toEqual([{ playerId: a, state: 'in_game', sessionId: 'session' }])
  await touchSocialPresence(db, a, 'in_game', 'session', true, now + 1000, true)
  expect(sqlite.query('SELECT presence_state,last_seen_at FROM social_profiles WHERE player_id=?').get(a)).toEqual({
    presence_state: 'in_game',
    last_seen_at: now + 1000,
  })
  expect(sqlite.query('SELECT count(*) AS count FROM session_directory_members').get()).toEqual({ count: 0 })
  expect(await readPresence(db, b, [a], now + 1000)).toEqual([{ playerId: a, state: 'in_game', sessionId: 'session' }])
  await touchSocialPresence(db, a, 'in_game', 'session', true, now + 2000, true)
  expect(sqlite.query('SELECT last_seen_at FROM social_profiles WHERE player_id=?').get(a)).toEqual({
    last_seen_at: now + 1000,
  })
  sqlite.run("UPDATE session_directory SET roster_json='{\"participants\":[]}' WHERE session_id='session'")
  expect(await readPresence(db, b, [a], now + 2001)).toEqual([{ playerId: a, state: 'online', sessionId: null }])
  expect(await readPresence(db, a, [a], now + 2001)).toEqual([{ playerId: a, state: 'online', sessionId: null }])
  expect(await readPresence(db, b, [a], now + 181001)).toEqual([])
  await setPresenceVisibility(db, a, 'nobody')
  expect(await readPresence(db, b, [a], now + 2001)).toEqual([])
})

test('terminal match invites stop being actionable in list, counts, reads and responses while history remains', async () => {
  const { db, sqlite } = await setup()
  let phase = 'open'
  const app = new Hono<Env>()
  registerSocialRoutes(app)
  const env = {
    DB: db,
    CIVUP_SECRET: 'synthetic-secret',
    DISCORD_TOKEN: '',
    SessionDO: {
      idFromName: (id: string) => id,
      get: () => ({ fetch: async () => Response.json({ record: { id: 'session', phase } }) }),
    },
  } as unknown as Env['Bindings']
  const headers = {
    'Content-Type': 'application/json',
    [CIVUP_INTERNAL_SECRET_HEADER]: 'synthetic-secret',
    [CIVUP_ACTIVITY_USER_ID_HEADER]: b,
  }
  for (const terminal of ['reported', 'cancelled']) {
    const sessionId = terminal === 'reported' ? 'session' : 'canonical-session'
    phase = 'open'
    const invite = await sendInvite(db, a, b, sessionId, `terminal-${terminal}`)
    expect((await inboxCounts(db, b)).actionable).toBe(1)
    phase = terminal
    sqlite.run('UPDATE session_directory SET phase=? WHERE session_id=?', [phase, sessionId])
    expect((await readInbox(db, b, 'actionable')).items).toEqual([])
    expect((await inboxCounts(db, b)).actionable).toBe(0)
    const response = await app.request(
      `/api/social/invites/${invite.id}/respond`,
      { method: 'POST', headers, body: JSON.stringify({ response: 'accept' }) },
      env,
    )
    expect(response.status).toBe(409)
    const read = await app.request(`/api/social/invites/${invite.id}`, { headers }, env)
    expect(await read.json()).toMatchObject({ id: invite.id, state: 'expired', readAt: expect.any(Number) })
    expect((await readInbox(db, b, 'all')).items.find(item => item.actionId === invite.id)).toMatchObject({
      actionable: false,
    })
    await expect(respondInvite(db, b, invite.id, 'accepted')).rejects.toMatchObject({ status: 409 })
  }
  expect((await readInbox(db, b, 'all')).items).toHaveLength(2)
  // A durable terminal projection may still be retrying when the canonical DO rejects acceptance.
  const delayed = await sendInvite(db, a, b, 'closed-session', 'terminal-projection-pending')
  const response = await app.request(
    `/api/social/invites/${delayed.id}/respond`,
    { method: 'POST', headers, body: JSON.stringify({ response: 'accept' }) },
    env,
  )
  expect(response.status).toBe(409)
  expect((await inboxCounts(db, b)).actionable).toBe(0)
  expect((await getInvite(db, b, delayed.id)).state).toBe('expired')
  expect(sqlite.query('SELECT resolved_at FROM social_inbox WHERE action_id=?').get(delayed.id)).toMatchObject({
    resolved_at: expect.any(Number),
  })
})

test('expiry maintenance advances bounded oldest-expiry batches without scanning or deleting inbox history', async () => {
  const { db, sqlite } = await setup()
  const now = 100000,
    expired = SOCIAL_INBOX_EXPIRY_BATCH_SIZE * 2 + 7
  const insert = sqlite.prepare(
    "INSERT INTO social_inbox(id,recipient_id,event,dedupe_key,payload_json,action_id,expires_at,created_at) VALUES (?,?,'reminder',?,'{}','action',?,?)",
  )
  sqlite.transaction(() => {
    for (let index = 0; index < expired; index++)
      insert.run(`expired-${index}`, b, `expired:${index}`, index, expired - index)
    insert.run('future', b, 'future', now + 1, now)
    insert.run('no-expiry', b, 'no-expiry', null, now)
  })()
  const plan = sqlite
    .query(
      'EXPLAIN QUERY PLAN SELECT id FROM social_inbox WHERE action_id IS NOT NULL AND resolved_at IS NULL AND expires_at IS NOT NULL AND expires_at<=? ORDER BY expires_at,id LIMIT ?',
    )
    .all(now, SOCIAL_INBOX_EXPIRY_BATCH_SIZE) as { detail: string }[]
  const details = plan.map(row => row.detail).join(' ')
  expect(details).toMatch(/SEARCH.*INDEX social_inbox_expiry.*expires_at/)
  expect(details).not.toMatch(/TEMP B-TREE|SCAN social_inbox/)
  const remaining = () =>
    sqlite
      .query(
        'SELECT count(*) AS count,min(expires_at) AS oldest FROM social_inbox WHERE resolved_at IS NULL AND expires_at<=?',
      )
      .get(now)
  expect(await resolveExpiredInboxActions(db, now)).toBe(SOCIAL_INBOX_EXPIRY_BATCH_SIZE)
  expect(remaining()).toEqual({
    count: expired - SOCIAL_INBOX_EXPIRY_BATCH_SIZE,
    oldest: SOCIAL_INBOX_EXPIRY_BATCH_SIZE,
  })
  expect(await resolveExpiredInboxActions(db, now)).toBe(SOCIAL_INBOX_EXPIRY_BATCH_SIZE)
  expect(remaining()).toEqual({ count: 7, oldest: SOCIAL_INBOX_EXPIRY_BATCH_SIZE * 2 })
  expect(await resolveExpiredInboxActions(db, now)).toBe(7)
  expect(await resolveExpiredInboxActions(db, now)).toBe(0)
  expect(sqlite.query('SELECT count(*) AS count FROM social_inbox').get()).toEqual({ count: expired + 2 })
  expect(sqlite.query('SELECT id FROM social_inbox WHERE resolved_at IS NULL ORDER BY id').all()).toEqual([
    { id: 'future' },
    { id: 'no-expiry' },
  ])
  expect(sqlite.query('SELECT count(*) AS count FROM social_inbox WHERE read_at IS NOT NULL').get()).toEqual({
    count: 0,
  })
})

test('personal mute filters the listener but never changes friendship, session moderation or mandatory result inbox', async () => {
  const { db } = await setup()
  const friend = await requestFriend(db, a, b)
  await acceptFriend(db, b, friend.id)
  await setSocialControl(db, b, a, { muted: true })
  expect(await hiddenChatAuthors(db, b, [a, c])).toEqual(new Set([a]))
  expect(await hiddenChatViewers(db, a, [b, c])).toEqual(new Set([b]))
  expect(await hiddenChatAuthors(db, a, [b, c])).toEqual(new Set())
  expect((await requestFriend(db, a, b)).state).toBe('accepted')
  const prefs = defaultPreferences()
  prefs.channels.invite = ['sound', 'system']
  await savePreferences(db, b, prefs)
  const invite = await sendInvite(db, a, b, 'session', 'request-1')
  const inbox = await readInbox(db, b, 'actionable')
  expect(inbox.items.find(item => item.actionId === invite.id)?.channels).toEqual([])
  expect(inbox.items.some(item => item.actionId === invite.id)).toBe(true)
})

test('invites are actor scoped, retry-safe, expiring links with read state separate from acceptance', async () => {
  const { db, sqlite } = await setup()
  const invite = await sendInvite(db, a, b, 'canonical-session', 'request-1')
  expect(await sendInvite(db, a, b, 'canonical-session', 'request-1')).toEqual(invite)
  expect(invite.url).toBe('/web/session/canonical-session')
  await expect(sendInvite(db, a, c, 'different-session', 'request-1')).rejects.toMatchObject({ status: 409 })
  await expect(readInvite(db, c, invite.id)).rejects.toMatchObject({ status: 404 })
  expect((await readInvite(db, b, invite.id)).readAt).toBeNumber()
  expect(await inboxCounts(db, b)).toMatchObject({ unread: 0, actionable: 1 })
  expect((await respondInvite(db, b, invite.id, 'accepted')).state).toBe('accepted')
  expect(await inboxCounts(db, b)).toMatchObject({ unread: 0, actionable: 0 })
  const expired = await sendInvite(db, a, b, 'session', 'request-2')
  sqlite.run('UPDATE social_invites SET expires_at=0 WHERE id=?', [expired.id])
  await expect(respondInvite(db, b, expired.id, 'accepted')).rejects.toMatchObject({ status: 409 })
})

test('initial result revision zero survives idempotent retries and remains distinct from accepted correction revision one', async () => {
  const { db, sqlite } = await setup()
  sqlite.run("INSERT INTO matches(id,game_mode,status,created_at) VALUES ('match','1v1','completed',1)")
  sqlite.run("INSERT INTO match_participants(match_id,player_id,team) VALUES ('match',?,0),('match',?,1)", [a, b])
  const initial = { matchId: 'match', sessionId: 'session', revision: 0, event: 'result_reported' as const }
  await Promise.all([enqueueResultNotifications(db, initial), enqueueResultNotifications(db, initial)])
  for (const id of [a, b]) {
    const first = await readInbox(db, id, 'all')
    expect(first.items).toHaveLength(1)
    expect(first.items[0]).toMatchObject({ event: 'result_reported', payload: { revision: 0 } })
    await markInboxRead(db, id, [first.items[0]!.id])
  }
  await enqueueResultNotifications(db, initial)
  const correction = { ...initial, revision: 1, event: 'result_revised' as const }
  await Promise.all([enqueueResultNotifications(db, correction), enqueueResultNotifications(db, correction)])
  for (const id of [a, b]) {
    const page = await readInbox(db, id, 'all')
    expect(page.items).toHaveLength(2)
    expect(page.items.find(item => item.event === 'result_reported')).toMatchObject({
      readAt: expect.any(Number),
      payload: { revision: 0 },
    })
    expect(page.items.find(item => item.event === 'result_revised')).toMatchObject({ payload: { revision: 1 } })
    expect(
      sqlite.query('SELECT dedupe_key FROM social_inbox WHERE recipient_id=? ORDER BY dedupe_key').all(id),
    ).toEqual([{ dedupe_key: 'result:match:0' }, { dedupe_key: 'result:match:1' }])
  }
  for (const revision of [-1, 0.5]) {
    await expect(enqueueResultNotifications(db, { ...initial, revision })).rejects.toThrow(
      'Invalid accepted result revision',
    )
  }
  expect(sqlite.query('SELECT count(*) AS count FROM player_rating_events').get()).toEqual({ count: 0 })
})

test('result revisions notify every current/affected outgoing player once even with optional alerts disabled', async () => {
  const { db, sqlite } = await setup()
  sqlite.run("INSERT INTO matches(id,game_mode,status,created_at) VALUES ('match','1v1','completed',1)")
  sqlite.run("INSERT INTO match_participants(match_id,player_id,team) VALUES ('match',?,0),('match',?,1)", [a, b])
  const input = {
    matchId: 'match',
    sessionId: 'session',
    revision: 2,
    event: 'result_revised' as const,
    affectedPlayerIds: [c, a],
  }
  await Promise.all([enqueueResultNotifications(db, input), enqueueResultNotifications(db, input)])
  for (const id of [a, b, c]) {
    const page = await readInbox(db, id, 'all')
    expect(page.items).toHaveLength(1)
    expect(page.items[0]).toMatchObject({
      event: 'result_revised',
      actionable: false,
      channels: [],
      payload: { revision: 2 },
    })
  }
  expect(sqlite.query('SELECT count(*) AS count FROM player_rating_events').get()).toEqual({ count: 0 })
})

test('concurrent reuse of an invite request ID for different recipients cannot send two invites or pretend both requests succeeded', async () => {
  const { db, sqlite } = await setup()
  const outcomes = await Promise.allSettled([
    sendInvite(db, a, b, 'session', 'same-request'),
    sendInvite(db, a, c, 'session', 'same-request'),
  ])
  expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1)
  expect(outcomes.filter(outcome => outcome.status === 'rejected')).toHaveLength(1)
  expect(sqlite.query('SELECT count(*) AS count FROM social_invites').get()).toEqual({ count: 1 })
  expect(sqlite.query("SELECT count(*) AS count FROM social_inbox WHERE event='invite'").get()).toEqual({ count: 1 })
})

test('inbox keyset pagination uses indexed bounded pages, does not mix recipients, and counts are capped', async () => {
  const { db, sqlite } = await setup()
  for (let i = 0; i < 120; i++)
    await inboxInsert(db, b, 'reminder', `item:${i}`, { revision: i }, null, null, 123).run()
  const first = await readInbox(db, b, 'unread', 7)
  const second = await readInbox(db, b, 'unread', 7, first.nextCursor!)
  expect(first.items).toHaveLength(7)
  expect(second.items).toHaveLength(7)
  expect(new Set([...first.items, ...second.items].map(item => item.id)).size).toBe(14)
  expect((await readInbox(db, a, 'all')).items).toEqual([])
  await markInboxRead(db, a, [first.items[0]!.id])
  expect(await inboxCounts(db, b)).toMatchObject({ unread: 100, moreUnread: true })
  const plan = sqlite
    .query(
      'EXPLAIN QUERY PLAN SELECT * FROM social_inbox WHERE recipient_id=? AND read_at IS NULL AND (created_at,id)<(?,?) ORDER BY created_at DESC,id DESC LIMIT ?',
    )
    .all(b, 123, first.items[6]!.id, 8) as { detail: string }[]
  expect(plan.map(row => row.detail).join(' ')).toMatch(/SEARCH.*INDEX.*\(created_at,id\)</i)
})

test('quiet hours span midnight and active games defer optional channels without discarding inbox', () => {
  const prefs = defaultPreferences()
  prefs.channels.result_reported = ['system', 'sound']
  prefs.quietHours = { enabled: true, startMinute: 1320, endMinute: 420, timeZone: 'UTC' }
  expect(deliveryChannels(prefs, 'result_reported', Date.parse('2026-01-01T23:00:00Z'))).toEqual([])
  expect(deliveryChannels(prefs, 'result_reported', Date.parse('2026-01-02T06:00:00Z'))).toEqual([])
  expect(deliveryChannels(prefs, 'result_reported', Date.parse('2026-01-02T08:00:00Z'))).toEqual(['system', 'sound'])
  expect(deliveryChannels(prefs, 'result_reported', Date.parse('2026-01-02T08:00:00Z'), true)).toEqual([])
})

test('social routes require verified actors, ignore forged actor IDs, and derive presence from the canonical roster', async () => {
  const { db } = await setup()
  const env: Env['Bindings'] = {
    DB: db,
    KV: createTestKv(),
    CIVUP_SECRET: 'synthetic-secret',
    DISCORD_APPLICATION_ID: 'app',
    DISCORD_PUBLIC_KEY: 'key',
    DISCORD_TOKEN: '',
    SessionDO: {
      idFromName: (id: string) => id,
      get: () => ({
        fetch: async () =>
          Response.json({
            record: { id: 'session', hostId: a, phase: 'active', roster: { participants: [{ playerId: a }] } },
          }),
      }),
    } as unknown as DurableObjectNamespace,
  }
  const app = new Hono<Env>()
  registerSocialRoutes(app)
  const headers = {
    [CIVUP_INTERNAL_SECRET_HEADER]: 'synthetic-secret',
    [CIVUP_ACTIVITY_USER_ID_HEADER]: b,
    'Content-Type': 'application/json',
  }
  expect((await app.request('/api/social/me', {}, env)).status).toBe(401)
  expect(
    (
      await app.request(
        '/api/social/presence',
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ foreground: true, sessionId: 'session', playerId: a, state: 'in_game' }),
        },
        env,
      )
    ).status,
  ).toBe(403)
  const response = await app.request(
    '/api/social/friends/requests',
    { method: 'POST', headers, body: JSON.stringify({ recipientId: c, playerId: a }) },
    env,
  )
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ state: 'outgoing', player: { playerId: c } })
  expect(
    await db.prepare('SELECT requested_by FROM social_friends WHERE low_id=? AND high_id=?').bind(b, c).first(),
  ).toEqual({ requested_by: b })
})
