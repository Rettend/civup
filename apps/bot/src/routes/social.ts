import type { Env } from '../env.ts'
import type { SocialDatabase } from '../services/social/common.ts'
import type { AuthenticatedActivityIdentity } from './auth.ts'
import type { Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { CIVUP_ACTIVITY_USER_ID_HEADER, CIVUP_INTERNAL_SECRET_HEADER } from '@civup/utils'
import { SocialError, playerId, textId } from '../services/social/common.ts'
import { getPreferences, inboxCounts, markInboxRead, readInbox, savePreferences } from '../services/social/inbox.ts'
import {
  getSocialPlayer,
  readPresence,
  registerSocialActor,
  searchPlayers,
  setPresenceVisibility,
  touchSocialPresence,
} from '../services/social/profiles.ts'
import {
  acceptFriend,
  friendshipView,
  dismissFriendRequest,
  getInvite,
  expireTerminalInvite,
  listFriends,
  listSocialControls,
  readInvite,
  removeFriend,
  requestFriend,
  respondInvite,
  sendInvite,
  setSocialControl,
} from '../services/social/relationships.ts'
import { getSessionRecord } from '../session-runtime/session-do-client.ts'
import { requireAuthenticatedActivity } from './auth.ts'

interface ActorContext {
  c: Context<Env>
  db: SocialDatabase
  id: string
  identity: AuthenticatedActivityIdentity
}
function authenticated(action: (context: ActorContext) => Promise<Response>) {
  return async (c: Context<Env>) => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response
    try {
      const id = playerId(auth.identity.userId)
      const db = c.env.DB.withSession?.('first-primary') ?? c.env.DB
      await registerSocialActor(db, auth.identity, c.env.DISCORD_TOKEN)
      c.header('Cache-Control', 'no-store')
      return await action({ c, db, id, identity: auth.identity })
    } catch (error) {
      if (error instanceof SocialError) return c.json({ error: error.message }, error.status)
      console.error('[social:request]', c.req.method, new URL(c.req.url).pathname, error)
      const path = new URL(c.req.url).pathname
      const message = path.includes('/chat')
        ? 'Could not update match chat.'
        : path.includes('/friends')
          ? 'Could not update the friend list.'
          : path.includes('/invites')
            ? 'Could not update this invite.'
            : path.includes('/inbox')
              ? 'Could not load your notifications.'
              : path.includes('/preferences')
                ? 'Could not update notification settings.'
                : path.includes('/presence') || path.includes('/privacy')
                  ? 'Could not update your activity.'
                  : 'Could not load these player details.'
      return c.json({ error: message }, 503)
    }
  }
}
async function body(c: Context<Env>): Promise<Record<string, unknown>> {
  const value = await c.req.json<unknown>().catch(() => null)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SocialError('Send a valid request.')
  return value as Record<string, unknown>
}
async function requireInvitableSession(c: Context<Env>, id: string, sessionId: string) {
  if (!c.env.SessionDO) throw new SocialError('This match is unavailable.', 404)
  const record = await getSessionRecord(c.env.SessionDO, sessionId)
  if (!record || ['reported', 'cancelled'].includes(record.phase))
    throw new SocialError('This match is no longer accepting invites.', 409)
  if (record.hostId !== id && !record.roster.participants.some(member => member.playerId === id))
    throw new SocialError('Join this match before inviting another player.', 403)
  return record
}
async function requirePresenceSession(c: Context<Env>, id: string, sessionId: string) {
  const record = c.env.SessionDO ? await getSessionRecord(c.env.SessionDO, sessionId) : null
  if (!record || ['reported', 'cancelled'].includes(record.phase))
    throw new SocialError('This match has ended. Your activity cannot show it as a current match.', 409)
  if (record.hostId !== id && !record.roster.participants.some(member => member.playerId === id))
    throw new SocialError('You are not playing in this match.', 403)
  return record
}
async function forwardChat(c: Context<Env>, id: string, command: unknown) {
  if (!c.env.SessionDO || !c.env.CIVUP_SECRET) return c.json({ error: 'Match chat is unavailable right now.' }, 503)
  const sessionId = textId(c.req.param('sessionId'))
  const response = await c.env.SessionDO.get(c.env.SessionDO.idFromName(sessionId)).fetch(
    new Request('https://session.internal/social/chat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [CIVUP_INTERNAL_SECRET_HEADER]: c.env.CIVUP_SECRET,
        [CIVUP_ACTIVITY_USER_ID_HEADER]: id,
      },
      body: JSON.stringify(command),
    }),
  )
  return new Response(response.body, {
    status: response.status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

export function registerSocialRoutes(app: Hono<Env>) {
  app.use(
    '/api/social/*',
    bodyLimit({ maxSize: 8192, onError: c => c.json({ error: 'Send a shorter request.' }, 413) }),
  )
  app.get(
    '/api/social/me',
    authenticated(async ({ c, db, id }) =>
      c.json({
        player: await getSocialPlayer(db, id),
        privacy: await db
          .prepare('SELECT presence_visibility AS presence FROM social_profiles WHERE player_id=?')
          .bind(id)
          .first(),
      }),
    ),
  )
  app.get(
    '/api/social/players',
    authenticated(async ({ c, db, id }) =>
      c.json({ items: await searchPlayers(db, id, c.req.query('q') ?? '', Number(c.req.query('limit') ?? 20)) }),
    ),
  )
  app.get(
    '/api/social/friends',
    authenticated(async ({ c, db, id }) =>
      c.json(
        await listFriends(
          db,
          id,
          c.req.query('state') ?? 'accepted',
          c.req.query('limit') ?? 20,
          c.req.query('cursor'),
        ),
      ),
    ),
  )
  app.post(
    '/api/social/friends/requests',
    authenticated(async ({ c, db, id }) =>
      c.json(await friendshipView(db, id, await requestFriend(db, id, playerId((await body(c)).recipientId)))),
    ),
  )
  app.post(
    '/api/social/friends/requests/:id/accept',
    authenticated(async ({ c, db, id }) =>
      c.json(await friendshipView(db, id, await acceptFriend(db, id, textId(c.req.param('id'))))),
    ),
  )
  app.delete(
    '/api/social/friends/requests/:id',
    authenticated(async ({ c, db, id }) => {
      await dismissFriendRequest(db, id, textId(c.req.param('id')))
      return c.json({ ok: true })
    }),
  )
  app.delete(
    '/api/social/friends/:playerId',
    authenticated(async ({ c, db, id }) => {
      await removeFriend(db, id, playerId(c.req.param('playerId')))
      return c.json({ ok: true })
    }),
  )
  app.get(
    '/api/social/controls',
    authenticated(async ({ c, db, id }) => c.json({ items: await listSocialControls(db, id) })),
  )
  app.put(
    '/api/social/controls/:playerId',
    authenticated(async ({ c, db, id }) => {
      await setSocialControl(db, id, playerId(c.req.param('playerId')), await body(c))
      return c.json({ ok: true })
    }),
  )
  app.put(
    '/api/social/privacy',
    authenticated(async ({ c, db, id }) =>
      c.json({ presence: await setPresenceVisibility(db, id, (await body(c)).presence) }),
    ),
  )
  app.get(
    '/api/social/presence',
    authenticated(async ({ c, db, id }) => {
      const ids = [...new Set((c.req.query('playerIds') ?? '').split(',').filter(Boolean).map(playerId))]
      return c.json({ items: await readPresence(db, id, ids) })
    }),
  )
  app.post(
    '/api/social/presence',
    authenticated(async ({ c, db, id }) => {
      const input = await body(c)
      if (typeof input.foreground !== 'boolean') throw new SocialError('Choose whether CivUp is open.')
      let state: 'online' | 'in_lobby' | 'drafting' | 'in_game' = 'online',
        sessionId: string | null = null
      if (input.sessionId && input.foreground) {
        const record = await requirePresenceSession(c, id, textId(input.sessionId))
        state = record.phase === 'open' ? 'in_lobby' : record.phase === 'active' ? 'in_game' : 'drafting'
        sessionId = record.id
      }
      await touchSocialPresence(db, id, state, sessionId, input.foreground, Date.now(), sessionId !== null)
      return c.json({ ok: true, heartbeatAfterSeconds: 60, expiresAfterSeconds: 180 })
    }),
  )
  app.get(
    '/api/social/preferences',
    authenticated(async ({ c, db, id }) => c.json(await getPreferences(db, id))),
  )
  app.put(
    '/api/social/preferences',
    authenticated(async ({ c, db, id }) => c.json(await savePreferences(db, id, await body(c)))),
  )
  app.get(
    '/api/social/inbox',
    authenticated(async ({ c, db, id }) =>
      c.json(
        await readInbox(db, id, c.req.query('filter') ?? 'all', c.req.query('limit') ?? 20, c.req.query('cursor')),
      ),
    ),
  )
  app.get(
    '/api/social/inbox/counts',
    authenticated(async ({ c, db, id }) => c.json(await inboxCounts(db, id))),
  )
  app.post(
    '/api/social/inbox/read',
    authenticated(async ({ c, db, id }) => {
      await markInboxRead(db, id, (await body(c)).ids)
      return c.json({ ok: true })
    }),
  )
  app.post(
    '/api/social/invites',
    authenticated(async ({ c, db, id }) => {
      const input = await body(c),
        sessionId = textId(input.sessionId)
      await requireInvitableSession(c, id, sessionId)
      return c.json(await sendInvite(db, id, playerId(input.recipientId), sessionId, textId(input.requestId)))
    }),
  )
  app.get(
    '/api/social/invites/:id',
    authenticated(async ({ c, db, id }) => c.json(await readInvite(db, id, textId(c.req.param('id'))))),
  )
  app.post(
    '/api/social/invites/:id/respond',
    authenticated(async ({ c, db, id }) => {
      const input = await body(c)
      if (!['accept', 'decline'].includes(input.response as string))
        throw new SocialError('Accept or decline this invite.')
      const inviteId = textId(c.req.param('id'))
      if (input.response === 'accept') {
        const invite = await getInvite(db, id, inviteId)
        if (invite.recipientId !== id) throw new SocialError('You cannot change this invite.', 403)
        if (!c.env.SessionDO) return c.json({ error: 'This match is unavailable right now.' }, 503)
        const record = await getSessionRecord(c.env.SessionDO, invite.sessionId)
        if (!record || ['reported', 'cancelled'].includes(record.phase)) {
          await expireTerminalInvite(db, id, inviteId)
          throw new SocialError('This match is no longer accepting invites.', 409)
        }
      }
      return c.json(await respondInvite(db, id, inviteId, input.response === 'accept' ? 'accepted' : 'declined'))
    }),
  )
  app.delete(
    '/api/social/invites/:id',
    authenticated(async ({ c, db, id }) => c.json(await respondInvite(db, id, textId(c.req.param('id')), 'withdrawn'))),
  )
  app.get(
    '/api/social/sessions/:sessionId/chat',
    authenticated(async ({ c, id }) =>
      forwardChat(c, id, {
        type: 'chat-read',
        before: c.req.query('before') ? Number(c.req.query('before')) : undefined,
        limit: Number(c.req.query('limit') ?? 40),
      }),
    ),
  )
  app.get(
    '/api/social/sessions/:sessionId/chat/audit',
    authenticated(async ({ c, id }) =>
      forwardChat(c, id, {
        type: 'chat-audit',
        before: c.req.query('before') ? Number(c.req.query('before')) : undefined,
      }),
    ),
  )
  app.post(
    '/api/social/sessions/:sessionId/chat',
    authenticated(async ({ c, id }) => forwardChat(c, id, { ...(await body(c)), type: 'chat-send' })),
  )
  app.post(
    '/api/social/sessions/:sessionId/chat/moderation',
    authenticated(async ({ c, id }) => forwardChat(c, id, { ...(await body(c)), type: 'chat-moderate' })),
  )
}
