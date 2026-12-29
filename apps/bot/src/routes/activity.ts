import type { Env } from '../env.ts'
import type { ActivityTargetSelection } from '../services/activity/launch-target.ts'
import type { ActivitySessionDirectoryEntry, LobbySnapshot } from '../services/activity/session-state.ts'
import type { LeaderboardModeSnapshot } from '../services/leaderboard/snapshot.ts'
import type { SessionRecord } from '../session-runtime/session-record.ts'
import type { GameMode } from '@civup/game'
import type { Hono } from 'hono'
import { and, desc, eq, inArray } from 'drizzle-orm'
import { createDb, matches, matchParticipants } from '@civup/db'
import { formatModeLabel, toBalanceLeaderboardMode } from '@civup/game'
import { createSessionAccessToken } from '@civup/utils'
import { getBrowserAccessState, normalizePublicOrigin } from '../services/activity/browser-access.ts'
import {
  clearActivityFollowTargetSelection,
  clearActivityLaunchTargetSelection,
  readActivityFollowTargetSelection,
  readActivityLaunchTargetSelection,
  storeActivityFollowTargetSelection,
} from '../services/activity/launch-target.ts'
import {
  attachTournamentLobbySnapshot,
  buildActivityOverviewOptions,
  buildActivityOverviewOptionsFromSessionRecord,
  buildLobbySnapshotFromDirectoryEntry,
  buildLobbySnapshotFromSessionRecord,
  getActivitySessionById,
  getActivitySessionByStableId,
  getActivitySessionsByChannel,
  getOpenActivitySessionsForUser,
  lobbyPlacement,
} from '../services/activity/session-state.ts'
import { getKvStore } from '../services/kv/batch.ts'
import { getSharedLeaderboardModeSnapshot } from '../services/leaderboard/snapshot.ts'
import { getSessionRecord, getSessionRepeatDraftAvailability } from '../session-runtime/session-do-client.ts'
import { rejectMismatchedActivityParam, requireAuthenticatedActivity } from './auth.ts'

export interface LobbyJoinEligibility {
  canJoin: boolean
  blockedReason: string | null
  pendingSlot: number | null
}

interface ActivityTargetOption {
  kind: 'lobby' | 'match'
  id: string
  lobbyId: string
  matchId: string | null
  channelId: string | null
  mode: GameMode
  status: 'open' | 'closed' | 'drafting' | 'completed'
  reported?: boolean
  participantCount: number
  targetSize: number
  redDeath: boolean
  civBlitz: boolean
  isMember: boolean
  isHost: boolean
  players?: {
    playerId: string
    displayName: string
    avatarUrl?: string | null
  }[]
  updatedAt: number
}

type ActivityLaunchSelection =
  | {
      kind: 'lobby'
      option: ActivityTargetOption
      pendingJoin: boolean
      joinEligibility: LobbyJoinEligibility
      lobby: LobbySnapshot
    }
  | {
      kind: 'match'
      option: ActivityTargetOption
      matchId: string
      steamLobbyLink: string | null
      sessionAccessToken: string | null
      lobbyId: string | null
      mode: GameMode | null
    }

interface ActivityLaunchSnapshot {
  selection: ActivityLaunchSelection | null
  options: ActivityTargetOption[]
}

interface ChannelActivityTarget {
  option: ActivityTargetOption
  session: ActivitySessionDirectoryEntry
  /** Absent when the record still has to be read. */
  record?: SessionRecord | null
  balanceSnapshot?: LeaderboardModeSnapshot | null
}

interface ResolvedActivitySelection {
  target: ChannelActivityTarget
  pendingJoin: boolean
}

interface ActivityLaunchContext {
  targets: ChannelActivityTarget[]
}

interface ActivityLaunchState {
  balanceSnapshots: Map<string, LeaderboardModeSnapshot>
}

interface ActivityRuntimeOptions {
  db?: D1Database | null
  sessionNamespace?: DurableObjectNamespace | null
  activityNamespace?: DurableObjectNamespace | null
  internalSecret?: string | null
}

export function registerActivityRoutes(app: Hono<Env>) {
  app.get('/api/activity/session/:sessionId', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response
    const configError = c.get('accountIdentity') ? null : await getBrowserContextConfigurationError(c.env)
    if (configError) return c.json({ error: configError }, 503)

    const sessionId = c.req.param('sessionId')
    const db = createDb(c.env.DB)
    const directory = await getActivitySessionByStableId(db, sessionId)
    if (!directory) return c.json({ error: 'Session not found' }, 404)

    const record = await resolveAuthoritativeSessionRecord(c.env.SessionDO, directory).catch(() => undefined)
    if (c.get('accountIdentity') && !record)
      return c.json({ error: 'Could not load the lobby. Try again shortly.' }, 503)
    const session = record ? buildDirectoryEntryFromRecord(record) : directory
    if (!c.get('accountIdentity') && session.guildId && session.guildId !== c.env.ALLOWED_DISCORD_GUILD_ID?.trim()) {
      return c.json({ error: 'This lobby belongs to another Discord server.' }, 403)
    }

    if (session.phase === 'cancelled') {
      return c.json({
        status: 'ended',
        sessionId: session.sessionId,
        matchId: session.matchId,
        phase: 'cancelled',
      })
    }

    const kv = getKvStore(c.env)
    const launchState = await loadActivityLaunchState(kv, [session])
    const option = record
      ? buildActivityOverviewOptionsFromSessionRecord(record)[0]
      : buildActivityOverviewOptions(session)[0]
    if (!option) return c.json({ error: 'Session is unavailable' }, 404)
    const target: ChannelActivityTarget = {
      session,
      record,
      balanceSnapshot: resolveSessionBalanceSnapshot(launchState.balanceSnapshots, session),
      option: {
        ...option,
        isMember: option.memberPlayerIds.includes(auth.identity.userId),
        isHost: option.hostId === auth.identity.userId,
      },
    }
    const selection = await serializeActivityLaunchSelection(
      c.env.CIVUP_SECRET,
      kv,
      auth.identity.userId,
      { targets: [target] },
      { target, pendingJoin: false },
      c.env.DB,
      c.env.SessionDO,
    )

    return c.json({
      status: 'available',
      sessionId: session.sessionId,
      matchId: session.matchId,
      phase: session.phase,
      selection,
    })
  })

  app.get('/api/activity/channel/:channelId', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response
    const configError = c.get('accountIdentity') ? null : await getBrowserContextConfigurationError(c.env)
    if (configError) return c.json({ error: configError }, 503)

    const channelId = c.req.param('channelId')
    // Channel feeds remain scoped to the configured Discord guild. Shared,
    // guildless sessions use direct session links and the shared lobby list.
    const guildId = c.env.ALLOWED_DISCORD_GUILD_ID?.trim()
    const context = guildId
      ? await loadActivityLaunchContext(
          getKvStore(c.env),
          channelId,
          auth.identity.userId,
          c.env.DB,
          c.env.SessionDO,
          guildId,
        )
      : { targets: [] }
    return c.json({
      status: 'available',
      channelId,
      snapshot: {
        selection: null,
        options: context.targets.map(target => target.option),
      },
    })
  })

  app.get('/api/match/:channelId', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response

    const channelId = c.req.param('channelId')
    const channelSessions = await getActivitySessionsByChannel(createDb(c.env.DB), channelId)
    const liveMatchIds = [
      ...new Set(
        channelSessions.flatMap(session =>
          session.phase === 'draft' || session.phase === 'swap' || session.phase === 'active'
            ? [session.matchId ?? session.sessionId]
            : [],
        ),
      ),
    ]
    const matchId = liveMatchIds.length === 1 ? liveMatchIds[0] : null

    if (!matchId) {
      return c.json({ error: 'No active match for this channel' }, 404)
    }

    return c.json({ matchId })
  })

  app.get('/api/match/user/:userId', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response

    const mismatch = rejectMismatchedActivityParam(c, auth.identity.userId)
    if (mismatch) return mismatch

    const userId = auth.identity.userId

    const db = createDb(c.env.DB)
    const [active] = await db
      .select({
        matchId: matchParticipants.matchId,
      })
      .from(matchParticipants)
      .innerJoin(matches, eq(matchParticipants.matchId, matches.id))
      .where(and(eq(matchParticipants.playerId, userId), inArray(matches.status, ['drafting', 'active'])))
      .orderBy(desc(matches.createdAt))
      .limit(1)

    if (active?.matchId) {
      return c.json({ matchId: active.matchId })
    }

    const liveMatchId =
      (await getOpenActivitySessionsForUser(db, userId)).find(
        session => session.phase === 'draft' || session.phase === 'swap',
      )?.sessionId ?? null
    if (liveMatchId) return c.json({ matchId: liveMatchId })

    return c.json({ error: 'No active match for this user' }, 404)
  })

  app.get('/api/lobby/:channelId', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response

    const channelId = c.req.param('channelId')
    const kv = getKvStore(c.env)
    const db = createDb(c.env.DB)
    const sessions = (await getActivitySessionsByChannel(db, channelId)).filter(session => session.phase === 'open')

    if (sessions.length === 1) {
      const session = sessions[0]!
      const record = await resolveAuthoritativeSessionRecord(c.env.SessionDO, session)
      const snapshot = record
        ? buildLobbySnapshotFromSessionRecord(db, kv, record)
        : buildLobbySnapshotFromDirectoryEntry(db, kv, session)
      const lobby = await attachRepeatDraftSnapshot(
        await attachTournamentLobbySnapshot(db, session.sessionId, (record ?? session).roster, snapshot),
        c.env.SessionDO,
        session.sessionId,
      )
      return c.json(lobby)
    }

    return c.json({ error: 'No open lobby for this channel' }, 404)
  })

  app.get('/api/lobby/user/:userId', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response

    const mismatch = rejectMismatchedActivityParam(c, auth.identity.userId)
    if (mismatch) return mismatch

    const userId = auth.identity.userId
    const kv = getKvStore(c.env)
    const db = createDb(c.env.DB)
    const session =
      (await getOpenActivitySessionsForUser(db, userId)).find(candidate => candidate.phase === 'open') ?? null
    if (session) {
      const record = await resolveAuthoritativeSessionRecord(c.env.SessionDO, session)
      const snapshot = record
        ? buildLobbySnapshotFromSessionRecord(db, kv, record)
        : buildLobbySnapshotFromDirectoryEntry(db, kv, session)
      const lobby = await attachRepeatDraftSnapshot(
        await attachTournamentLobbySnapshot(db, session.sessionId, (record ?? session).roster, snapshot),
        c.env.SessionDO,
        session.sessionId,
      )
      return c.json(lobby)
    }

    return c.json({ error: 'No open lobby for this user' }, 404)
  })

  app.get('/api/activity/launch/:channelId/:userId', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response

    const mismatch = rejectMismatchedActivityParam(c, auth.identity.userId)
    if (mismatch) return mismatch

    const channelId = c.req.param('channelId')
    const userId = auth.identity.userId
    const kv = getKvStore(c.env)

    return c.json(
      await buildActivityLaunchSnapshot(c.env.CIVUP_SECRET, kv, channelId, userId, {
        db: c.env.DB,
        sessionNamespace: c.env.SessionDO,
        activityNamespace: c.env.Activity,
        internalSecret: c.env.CIVUP_SECRET,
      }),
    )
  })

  app.post('/api/activity/target', async c => {
    const auth = requireAuthenticatedActivity(c)
    if (!auth.ok) return auth.response

    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: 'Invalid JSON payload' }, 400)
    }

    if (!body || typeof body !== 'object') {
      return c.json({ error: 'Invalid request body' }, 400)
    }

    const { channelId, userId, kind, id } = body as {
      channelId?: unknown
      userId?: unknown
      kind?: unknown
      id?: unknown
    }

    if (typeof channelId !== 'string' || channelId.length === 0) {
      return c.json({ error: 'channelId is required' }, 400)
    }

    if (typeof userId !== 'string' || userId.length === 0) {
      return c.json({ error: 'userId is required' }, 400)
    }

    if (userId !== auth.identity.userId) {
      return c.json({ error: 'Authenticated activity user mismatch' }, 403)
    }

    if ((kind !== 'lobby' && kind !== 'match') || typeof id !== 'string' || id.length === 0) {
      return c.json({ error: 'A valid target kind and id are required' }, 400)
    }

    const kv = getKvStore(c.env)
    const result = await selectActivityTargetForUser(
      c.env.CIVUP_SECRET,
      kv,
      channelId,
      auth.identity.userId,
      {
        kind,
        id,
      },
      {
        db: c.env.DB,
        sessionNamespace: c.env.SessionDO,
        activityNamespace: c.env.Activity,
        internalSecret: c.env.CIVUP_SECRET,
      },
    )
    if (!result.ok) {
      return c.json({ error: result.error }, result.status)
    }

    return c.json({ ok: true, snapshot: result.snapshot })
  })
}

export async function selectActivityTargetForUser(
  activitySecret: string | undefined,
  kv: KVNamespace,
  channelId: string,
  userId: string,
  target: {
    kind: 'lobby' | 'match'
    id: string
  },
  options?: ActivityRuntimeOptions,
): Promise<{ ok: true; snapshot: ActivityLaunchSnapshot } | { ok: false; error: string; status: 409 }> {
  const context = await loadActivityLaunchContext(kv, channelId, userId, options?.db, options?.sessionNamespace)
  const selection = pickActivityLaunchSelectionForTarget(context.targets, target)
  if (!selection) return { ok: false, error: 'That target is no longer available.', status: 409 }

  await storeActivityFollowTargetSelection(
    options?.activityNamespace,
    options?.internalSecret ?? undefined,
    channelId,
    userId,
    target,
  )

  const snapshot = await buildActivityLaunchSnapshotFromTargets(
    activitySecret,
    kv,
    userId,
    context,
    selection,
    options?.db,
    options?.sessionNamespace,
  )
  return { ok: true, snapshot }
}

export async function buildActivityLaunchSnapshot(
  activitySecret: string | undefined,
  kv: KVNamespace,
  channelId: string,
  userId: string,
  options?: {
    db?: D1Database | null
    sessionNamespace?: DurableObjectNamespace | null
    activityNamespace?: DurableObjectNamespace | null
    internalSecret?: string | null
  },
): Promise<ActivityLaunchSnapshot> {
  const [context, storedFollowTarget] = await Promise.all([
    loadActivityLaunchContext(kv, channelId, userId, options?.db, options?.sessionNamespace),
    readActivityFollowTargetSelection(
      options?.activityNamespace,
      options?.internalSecret ?? undefined,
      channelId,
      userId,
    ),
  ])
  // Read after the sessions: using it clears it, which must not drop a newer button click.
  const launchTarget = await readActivityLaunchTargetSelection(
    options?.activityNamespace,
    options?.internalSecret ?? undefined,
    userId,
  )
  if (launchTarget?.kind === 'overview') {
    await clearActivityLaunchTargetSelection(options?.activityNamespace, options?.internalSecret ?? undefined, userId)
    await clearActivityFollowTargetSelection(
      options?.activityNamespace,
      options?.internalSecret ?? undefined,
      channelId,
      userId,
    )
    return buildActivityLaunchSnapshotFromTargets(
      activitySecret,
      kv,
      userId,
      context,
      null,
      options?.db,
      options?.sessionNamespace,
    )
  }
  await addRequestedReportedActivityTarget(context, launchTarget, userId, options?.db)
  const requestedSelection = pickActivityLaunchSelectionForTarget(context.targets, launchTarget)
  if (launchTarget && requestedSelection) {
    await clearActivityLaunchTargetSelection(options?.activityNamespace, options?.internalSecret ?? undefined, userId)
    await storeActivityFollowTargetSelection(
      options?.activityNamespace,
      options?.internalSecret ?? undefined,
      channelId,
      userId,
      launchTarget,
    )
  }
  const followTarget = requestedSelection ? null : storedFollowTarget
  let followedSelection = pickActivityLaunchSelectionForTarget(context.targets, followTarget)
  if (followTarget && !followedSelection) {
    // It was read while the sessions loaded, so the viewer may have picked another since.
    const latest = await readActivityFollowTargetSelection(
      options?.activityNamespace,
      options?.internalSecret ?? undefined,
      channelId,
      userId,
    )
    if (latest?.kind === followTarget.kind && latest.id === followTarget.id) {
      await clearActivityFollowTargetSelection(
        options?.activityNamespace,
        options?.internalSecret ?? undefined,
        channelId,
        userId,
      )
    } else {
      followedSelection = pickActivityLaunchSelectionForTarget(context.targets, latest)
    }
  }
  const selection = requestedSelection ?? followedSelection ?? pickDefaultActivityLaunchSelection(context.targets)
  return buildActivityLaunchSnapshotFromTargets(
    activitySecret,
    kv,
    userId,
    context,
    selection,
    options?.db,
    options?.sessionNamespace,
  )
}

async function addRequestedReportedActivityTarget(
  context: ActivityLaunchContext,
  launchTarget: ActivityTargetSelection | null,
  userId: string,
  d1: D1Database | null | undefined,
): Promise<void> {
  if (!d1 || launchTarget?.kind !== 'match') return
  if (context.targets.some(candidate => candidate.option.kind === 'match' && candidate.option.id === launchTarget.id))
    return

  const session = await getActivitySessionById(createDb(d1), launchTarget.id)
  if (session?.phase !== 'reported') return

  const option = buildActivityOverviewOptions(session)[0]
  if (!option) return

  context.targets.unshift({
    session,
    option: {
      ...option,
      isMember: option.memberPlayerIds.includes(userId),
      isHost: option.hostId === userId,
    },
  })
}

async function buildActivityLaunchSnapshotFromTargets(
  activitySecret: string | undefined,
  kv: KVNamespace,
  userId: string,
  context: ActivityLaunchContext,
  selection: ResolvedActivitySelection | null,
  db: D1Database | null | undefined,
  sessionNamespace: DurableObjectNamespace | null | undefined,
): Promise<ActivityLaunchSnapshot> {
  return {
    selection: selection
      ? await serializeActivityLaunchSelection(activitySecret, kv, userId, context, selection, db, sessionNamespace)
      : null,
    options: context.targets.filter(target => target.session.phase !== 'reported').map(target => target.option),
  }
}

async function serializeActivityLaunchSelection(
  activitySecret: string | undefined,
  kv: KVNamespace,
  userId: string,
  context: ActivityLaunchContext,
  selection: ResolvedActivitySelection,
  db: D1Database | null | undefined,
  sessionNamespace: DurableObjectNamespace | null | undefined,
): Promise<ActivityLaunchSelection> {
  if (selection.target.option.kind === 'lobby') {
    const record =
      selection.target.record !== undefined
        ? selection.target.record
        : await resolveAuthoritativeSessionRecord(sessionNamespace, selection.target.session)
    const database = db ? createDb(db) : null
    const pendingSnapshot = record
      ? buildLobbySnapshotFromSessionRecord(database, kv, record, selection.target.balanceSnapshot)
      : buildLobbySnapshotFromDirectoryEntry(database, kv, selection.target.session, selection.target.balanceSnapshot)
    const tournamentLobby = database
      ? await attachTournamentLobbySnapshot(
          database,
          selection.target.session.sessionId,
          (record ?? selection.target.session).roster,
          pendingSnapshot,
        )
      : await pendingSnapshot
    const placement = selection.target.balanceSnapshot?.placement
    if (placement && tournamentLobby.placement && tournamentLobby.mode !== 'ffa')
      tournamentLobby.placement = lobbyPlacement(placement, tournamentLobby.entries, userId)
    const lobby = await attachRepeatDraftSnapshot(tournamentLobby, sessionNamespace, selection.target.session.sessionId)
    return {
      kind: 'lobby',
      option: selection.target.option,
      pendingJoin: selection.pendingJoin,
      joinEligibility: await resolveSessionJoinEligibility(
        userId,
        selection.target.session,
        lobby,
        context.targets,
        db,
      ),
      lobby,
    }
  }

  return {
    kind: 'match',
    option: selection.target.option,
    matchId: selection.target.option.id,
    steamLobbyLink: selection.target.session.steamLobbyLink,
    sessionAccessToken: await issueSessionAccessToken(
      activitySecret,
      userId,
      selection.target.session.sessionId,
      selection.target.option.channelId,
    ),
    lobbyId: selection.target.session.sessionId,
    mode: selection.target.session.mode,
  }
}

async function attachRepeatDraftSnapshot(
  snapshot: LobbySnapshot,
  sessionNamespace: DurableObjectNamespace | null | undefined,
  sessionId: string,
): Promise<LobbySnapshot> {
  const repeatDraft = await getSessionRepeatDraftAvailability(sessionNamespace, sessionId).catch(error => {
    console.warn('[activity] failed to attach repeat draft snapshot', { sessionId }, error)
    return null
  })
  return repeatDraft ? { ...snapshot, repeatDraft } : snapshot
}

async function resolveSessionJoinEligibility(
  userId: string,
  session: ActivitySessionDirectoryEntry,
  lobbySnapshot: LobbySnapshot,
  targets: readonly ChannelActivityTarget[],
  db: D1Database | null | undefined,
): Promise<LobbyJoinEligibility> {
  const memberIds = session.roster.participants.map(member => member.playerId)
  if (memberIds.includes(userId) || lobbySnapshot.entries.some(entry => entry?.playerId === userId)) {
    return {
      canJoin: true,
      blockedReason: null,
      pendingSlot: null,
    }
  }

  if (session.phase !== 'open') {
    return {
      canJoin: false,
      blockedReason: 'This lobby is no longer open.',
      pendingSlot: null,
    }
  }

  const liveSessions = db ? await getOpenActivitySessionsForUser(createDb(db), userId) : []
  const blockingDraft = liveSessions.find(
    candidate =>
      candidate.sessionId !== session.sessionId && (candidate.phase === 'draft' || candidate.phase === 'swap'),
  )
  if (
    blockingDraft ||
    targets.some(
      target =>
        target.option.kind === 'match' &&
        target.session.phase !== 'active' &&
        target.option.id !== session.sessionId &&
        (target.option.isHost || target.option.isMember),
    )
  ) {
    return {
      canJoin: false,
      blockedReason: 'You are already in a live match.',
      pendingSlot: null,
    }
  }

  const blockingLobby =
    liveSessions.find(candidate => candidate.sessionId !== session.sessionId && candidate.phase === 'open') ?? null
  if (blockingLobby) {
    const hasOtherMembers = blockingLobby.roster.participants.some(member => member.playerId !== userId)
    if (!(blockingLobby.hostId === userId && hasOtherMembers)) {
      const pendingSlot = lobbySnapshot.entries.findIndex(entry => entry == null)
      if (pendingSlot >= 0) {
        return {
          canJoin: true,
          blockedReason: null,
          pendingSlot,
        }
      }
    }

    return {
      canJoin: false,
      blockedReason:
        blockingLobby.hostId === userId && blockingLobby.roster.participants.some(member => member.playerId !== userId)
          ? 'You are hosting another open lobby with other players. Cancel it first.'
          : blockingLobby.mode === session.mode
            ? 'You are already in another open lobby.'
            : `You're already in a ${formatModeLabel(blockingLobby.mode, blockingLobby.mode, { redDeath: blockingLobby.config.redDeath, civBlitz: blockingLobby.config.civBlitz })} lobby.`,
      pendingSlot: null,
    }
  }

  const pendingSlot = lobbySnapshot.entries.findIndex(entry => entry == null)
  if (pendingSlot < 0) {
    return {
      canJoin: false,
      blockedReason: 'This lobby is full.',
      pendingSlot: null,
    }
  }

  return {
    canJoin: true,
    blockedReason: null,
    pendingSlot,
  }
}

async function resolveAuthoritativeSessionRecord(
  namespace: DurableObjectNamespace | null | undefined,
  session: ActivitySessionDirectoryEntry,
): Promise<SessionRecord | null> {
  if (!namespace) return null
  const record = await getSessionRecord(namespace, session.sessionId)
  if (!record) return null
  if (record.id !== session.sessionId) return null
  return record
}

async function loadActivityLaunchContext(
  kv: KVNamespace,
  channelId: string,
  userId: string,
  db: D1Database | null | undefined,
  sessionNamespace: DurableObjectNamespace | null | undefined,
  guildId?: string | null,
): Promise<ActivityLaunchContext> {
  if (!db) return { targets: [] }

  const channelSessions = await getActivitySessionsByChannel(createDb(db), channelId, { guildId })
  const [launchState, records] = await Promise.all([
    loadActivityLaunchState(kv, channelSessions),
    Promise.all(
      channelSessions.map(async session =>
        session.phase === 'open'
          ? await resolveAuthoritativeSessionRecord(sessionNamespace, session).catch(() => undefined)
          : undefined,
      ),
    ),
  ])
  const targets: ChannelActivityTarget[] = []

  for (const [index, session] of channelSessions.entries()) {
    const record = records[index]
    const authoritativeOpenRecord = record?.phase === 'open' ? record : null
    const option = authoritativeOpenRecord
      ? buildActivityOverviewOptionsFromSessionRecord(authoritativeOpenRecord)[0]
      : buildActivityOverviewOptions(session)[0]
    if (!option) continue

    targets.push({
      session,
      record,
      balanceSnapshot: resolveSessionBalanceSnapshot(launchState.balanceSnapshots, session),
      option: {
        ...option,
        isMember: option.memberPlayerIds.includes(userId),
        isHost: option.hostId === userId,
      },
    })
  }

  return {
    targets: targets.sort(compareActivityTargets),
  }
}

async function getBrowserContextConfigurationError(env: Env['Bindings']): Promise<string | null> {
  const state = await getBrowserAccessState(env.KV)
  if (!state.enabled) return 'Playing in a web browser is turned off on this server.'
  if (!normalizePublicOrigin(env.ACTIVITY_PUBLIC_ORIGIN) || !env.ALLOWED_DISCORD_GUILD_ID?.trim())
    return 'Playing in a web browser is not set up on this server.'
  return null
}

function buildDirectoryEntryFromRecord(record: SessionRecord): ActivitySessionDirectoryEntry {
  return {
    sessionId: record.id,
    phase: record.phase,
    mode: record.mode,
    guildId: record.guildId,
    channelId: record.projectionState.channelId,
    hostId: record.hostId,
    messageId: record.projectionState.messageId,
    matchId: record.matchId,
    steamLobbyLink: record.projectionState.steamLobbyLink,
    version: record.version,
    roster: record.roster,
    config: record.config,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    lastActivityAt: record.lastActivityAt,
    closedAt: record.closedAt,
  }
}

async function loadActivityLaunchState(
  kv: KVNamespace,
  channelSessions: ActivitySessionDirectoryEntry[],
): Promise<ActivityLaunchState> {
  const requestedBalanceModes = [
    ...new Set(
      channelSessions
        .filter(session => session.phase === 'open')
        .map(session =>
          toBalanceLeaderboardMode(session.mode, {
            redDeath: session.config.redDeath,
            civBlitz: session.config.civBlitz,
          }),
        )
        .filter((mode): mode is NonNullable<ReturnType<typeof toBalanceLeaderboardMode>> => mode != null),
    ),
  ]
  if (requestedBalanceModes.length === 0) return { balanceSnapshots: new Map() }

  const balanceSnapshots = new Map<string, LeaderboardModeSnapshot>()
  await Promise.all(
    requestedBalanceModes.map(async mode => {
      const snapshot = await getSharedLeaderboardModeSnapshot(kv, mode)
      if (snapshot) balanceSnapshots.set(mode, snapshot)
    }),
  )

  return { balanceSnapshots }
}

function resolveSessionBalanceSnapshot(
  balanceSnapshots: ReadonlyMap<string, LeaderboardModeSnapshot>,
  session: ActivitySessionDirectoryEntry,
): LeaderboardModeSnapshot | null {
  const mode = toBalanceLeaderboardMode(session.mode, {
    redDeath: session.config.redDeath,
    civBlitz: session.config.civBlitz,
  })
  if (!mode) return null
  return balanceSnapshots.get(mode) ?? null
}

function compareActivityTargets(left: ChannelActivityTarget, right: ChannelActivityTarget): number {
  const leftPriority = activityTargetPriority(left.option)
  const rightPriority = activityTargetPriority(right.option)
  if (leftPriority !== rightPriority) return leftPriority - rightPriority

  if (left.option.updatedAt !== right.option.updatedAt) return right.option.updatedAt - left.option.updatedAt
  if (left.option.mode !== right.option.mode) return left.option.mode.localeCompare(right.option.mode)
  return left.option.id.localeCompare(right.option.id)
}

function activityTargetPriority(option: ActivityTargetOption): number {
  if (option.isHost) return 0
  if (option.isMember) return 1
  if (option.kind === 'lobby') return 2
  return option.status === 'drafting' ? 3 : 4
}

function pickDefaultActivityLaunchSelection(targets: ChannelActivityTarget[]): ResolvedActivitySelection | null {
  const preferredTarget = pickCurrentActivityMembershipTarget(targets) ?? null
  if (!preferredTarget) return null

  return {
    target: preferredTarget,
    pendingJoin: false,
  }
}

function pickActivityLaunchSelectionForTarget(
  targets: ChannelActivityTarget[],
  requestedTarget: ActivityTargetSelection | null,
): ResolvedActivitySelection | null {
  if (!requestedTarget) return null
  const target =
    targets.find(
      candidate => candidate.option.kind === requestedTarget.kind && candidate.option.id === requestedTarget.id,
    ) ??
    findLifecycleSuccessorTarget(targets, requestedTarget) ??
    null
  return target ? { target, pendingJoin: false } : null
}

function findLifecycleSuccessorTarget(
  targets: ChannelActivityTarget[],
  requestedTarget: ActivityTargetSelection,
): ChannelActivityTarget | null {
  if (requestedTarget.kind === 'lobby') {
    return (
      targets.find(candidate => candidate.option.kind === 'match' && candidate.option.lobbyId === requestedTarget.id) ??
      null
    )
  }

  return (
    targets.find(
      candidate =>
        candidate.option.kind === 'lobby' &&
        (candidate.option.id === requestedTarget.id ||
          candidate.option.lobbyId === requestedTarget.id ||
          candidate.option.matchId === requestedTarget.id),
    ) ?? null
  )
}

function pickCurrentActivityMembershipTarget(targets: ChannelActivityTarget[]): ChannelActivityTarget | null {
  return (
    targets.find(
      target =>
        (target.option.isHost || target.option.isMember) &&
        target.option.kind === 'match' &&
        (target.session.phase === 'draft' || target.session.phase === 'swap'),
    ) ??
    targets.find(target => (target.option.isHost || target.option.isMember) && target.option.kind === 'lobby') ??
    null
  )
}

async function issueSessionAccessToken(
  activitySecret: string | undefined,
  userId: string,
  sessionId: string,
  channelId: string | null,
): Promise<string | null> {
  const secret = activitySecret?.trim() ?? ''
  if (secret.length === 0 || !channelId) return null
  return createSessionAccessToken(secret, {
    userId,
    sessionId,
    channelId,
  })
}
