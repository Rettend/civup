import type { ClientSocket } from '../platform/native-transport'
import type {
  CivBlitzPartialKit,
  CompetitiveTier,
  DraftAction,
  DraftState,
  GameSettingsAgreement,
  LeaderDataVersion,
  MapVoteSelection,
  MapVoteSnapshot,
  ModCheckItem,
  ModCheckReport,
} from '@civup/game'
import type { PlacementForecast, PublicRatingCalibration, RatingPolicy, RatingSkill } from '@civup/rating'
import type {
  ChatClientMessage,
  ChatServerMessage,
  SessionClientMessage,
  SessionServerMessage,
  SessionSummary,
  VoiceServerMessage,
} from '@civup/session'
import PartySocket from 'partysocket'
import { createSignal, latest } from 'solid-js'
import { ApiError, CIVUP_ACTIVITY_SESSION_QUERY_PARAM } from '@civup/utils'
import { t } from '../client/i18n'
import {
  activityApiGet,
  activityApiPost,
  activityFetch,
  ensureActivitySession,
  refreshActivitySession,
} from '../lib/activity-request'
import { getActivitySessionToken } from '../lib/activity-session'
import { relayDevLog } from '../lib/dev-log'
import { createStaleSocketGuard } from '../lib/socket-staleness'
import { getReconnectWatchdogTimerEndsAt, shouldForceReconnectForStaleDraft } from '../lib/stale-draft'
import { isDesktop } from '../platform/desktop-platform'
import { NativeSocket } from '../platform/native-transport'
import { getAuthTransport } from '../platform/runtime'
import {
  draftNow,
  draftStore,
  getScheduledDraftNow,
  initDraft,
  setOptimisticSeatPick,
  syncDraftServerTime,
  updateDraft,
  updateDraftPreviews,
  updateDraftSteamLobbyLink,
} from './draft-store'
import { clearSelections } from './ui-store'

// ── Types ──────────────────────────────────────────────────

export type ConnectionStatus = 'disconnected' | 'connecting' | 'reconnecting' | 'connected' | 'error'
export type ReportMatchResult =
  | { ok: true; held?: boolean }
  | { ok: false; error: string; reason?: 'processing' | 'finalizing' }

export interface MatchStateSnapshot {
  match: {
    id: string
    gameMode: string
    status: string
    createdAt: number
    completedAt: number | null
  }
  participants: {
    matchId: string
    playerId: string
    team: number | null
    civId: string | null
    placement: number | null
  }[]
}

export interface LobbySnapshot {
  id: string
  revision: number
  mode: string
  hostId: string
  status: string
  steamLobbyLink: string | null
  minRole: CompetitiveTier | null
  maxRole: CompetitiveTier | null
  lobbyRank?: {
    tier: CompetitiveTier
    leaderPoolSize: number | null
  } | null
  lastArrange?: {
    strategy: LobbyArrangeStrategy
    at: number
  } | null
  memberPlayerIds?: string[]
  entries: ({
    playerId: string
    displayName: string
    avatarUrl?: string | null
    balanceRating?: {
      mu: number
      sigma: number
      gamesPlayed: number
      wins?: number
      rank?: number | null
      ratingSystem?: 'rp'
      publicRating?: number | null
      /** Skill in this mode for win chance. Missing for new players. */
      skill?: RatingSkill
      seasonGames?: number
      seasonWins?: number
      seasonNumber?: number
      pastRanks?: Array<{ seasonNumber: number; tier: CompetitiveTier; label?: string; division?: number }>
      /** The role this mode's rating alone gives. Null when it gives none yet; absent when unknown. */
      modeRank?: { tier: CompetitiveTier; division?: number } | null
    }
    rankedRole?: {
      label?: string
      division?: number
      overallRating?: number | null
      tier: CompetitiveTier
      sourceMode: string | null
    } | null
  } | null)[]
  placement?: PlacementForecast
  /** The lobby ladder's rating rules. The RP part is left out while RP is hidden. */
  ratingRules?: {
    ratingPolicy: RatingPolicy
    publicRating?: { formulaVersion: string; offset: number; calibration: PublicRatingCalibration }
  }
  minPlayers: number
  targetSize: number
  draftConfig: {
    gameSettings?: GameSettingsAgreement
    banTimerSeconds: number | null
    pickTimerSeconds: number | null
    leaderPoolSize: number | null
    leaderDataVersion: LeaderDataVersion
    mapVoteEnabled: boolean
    banCount?: number
    blindBans: boolean
    blindPicks: boolean
    simultaneousPick: boolean
    permanentAlly: boolean
    redDeath: boolean
    dealOptionsSize: number | null
    civBlitz: boolean
    civBlitzOptionCount: number | null
    civBlitzExcludeBbgExpanded: boolean
    randomDraft: boolean
    hiddenDraft: boolean
    duplicateFactions: boolean
    closed?: boolean
    matchVoice?: boolean
  }
  tournament?: {
    id: string
    name: string
    rematchPolicy: 'allow' | 'warn' | 'block'
    rematchWarning: string | null
    configLocked: true
  } | null
  /** False between seasons, when lobbies can only be normal games. */
  rankedAvailable?: boolean
  repeatDraft?: {
    kind: 'resume' | 'complete'
    matchId: string
  } | null
  serverDefaults: {
    banTimerSeconds: number | null
    pickTimerSeconds: number | null
  }
}

interface LobbyPlacementResponse {
  lobby: LobbySnapshot
  transferNotice: string | null
}

export interface RankedRoleDivisionSnapshot {
  division: number
  minimum: number
  roleId: string
  label: string
  /** The Discord role's current color; null when it has none or it is unknown. */
  color: string | null
}

export interface RankedRoleOptionSnapshot {
  tier: CompetitiveTier
  rank: number
  roleId: string | null
  label: string
  /** The Discord role's current color; null when it has none or it is unknown. */
  color: string | null
  /** The tier's division roles, when the server uses divisions. */
  divisions?: RankedRoleDivisionSnapshot[]
}

export interface LobbyRankedRolesSnapshot {
  options: RankedRoleOptionSnapshot[]
}

export type LobbyArrangeStrategy = 'randomize' | 'balance' | 'shuffle-teams'

export type ActivityStateChange =
  | { type: 'overview'; snapshot: ActivityOverviewSnapshot | null }
  | { type: 'lobby'; lobbyId: string; snapshot: LobbySnapshot | null }

export type SelectedSessionStateChange =
  | Extract<SessionServerMessage, { type: 'session-state' }>
  | VoiceServerMessage
  | { type: 'lobby'; lobbyId: string; snapshot: LobbySnapshot | null }
  | {
      type: 'session-started'
      lobbyId: string
      matchId: string
      steamLobbyLink: string | null
      sessionAccessToken: string | null
      mode: string | null
    }

interface SessionConnectionOptions {
  onStateChanged?: (change: SelectedSessionStateChange) => void
  forceReconnect?: boolean
  keepAfterDraft?: boolean
}

/**
 * What reconnecting a socket that is down found: `none` means there is no connection, `stopped` that the connection
 * gave up and needs a new one, `open` that it is connected, and `reconnecting` that a socket is on its way.
 */
export type SocketReconnectResult = 'none' | 'stopped' | 'open' | 'reconnecting'

export interface LobbyStateWatch {
  close: (reason?: string) => void
  /** Reconnects at once, with a fresh retry budget, when the feed is closed or waiting to retry. */
  reconnectIfDown: () => SocketReconnectResult
}

export interface LobbyStateWatchOptions {
  channelId: string
  userId: string
  onConnected?: () => void
  onStateChanged: (change: ActivityStateChange) => void
  onDisconnected?: () => void
  onError?: (message: string) => void
  /** The feed stopped reconnecting. A new watch is needed to receive updates again. */
  onStopped?: () => void
}

export interface ActivityTargetOption {
  kind: 'lobby' | 'match'
  id: string
  lobbyId: string
  matchId: string | null
  channelId: string
  mode: string
  status: 'open' | 'closed' | 'drafting' | 'active' | 'completed'
  reported?: boolean
  participantCount: number
  targetSize: number
  redDeath: boolean
  civBlitz: boolean
  isMember: boolean
  isHost: boolean
  players?: ActivityOverviewPlayerSnapshot[]
  updatedAt: number
}

export interface ActivityOverviewPlayerSnapshot {
  playerId: string
  displayName: string
  avatarUrl?: string | null
  team?: number | null
}

export interface ActivityOverviewOptionSnapshot {
  kind: 'lobby' | 'match'
  id: string
  lobbyId: string
  matchId: string | null
  channelId: string
  mode: string
  status: 'open' | 'closed' | 'drafting' | 'active' | 'completed'
  reported?: boolean
  participantCount: number
  targetSize: number
  redDeath: boolean
  civBlitz: boolean
  hostId: string
  memberPlayerIds: string[]
  players?: ActivityOverviewPlayerSnapshot[]
  updatedAt: number
}

export interface ActivityOverviewSnapshot {
  channelId: string
  options: ActivityOverviewOptionSnapshot[]
}

export interface LobbyJoinEligibilitySnapshot {
  canJoin: boolean
  blockedReason: string | null
  pendingSlot: number | null
}

export type ActivityLaunchSelection =
  | {
      kind: 'lobby'
      option: ActivityTargetOption
      pendingJoin: boolean
      joinEligibility: LobbyJoinEligibilitySnapshot
      lobby: LobbySnapshot
    }
  | {
      kind: 'match'
      option: ActivityTargetOption
      matchId: string
      steamLobbyLink: string | null
      sessionAccessToken: string | null
      lobbyId?: string | null
      mode?: string | null
    }

export interface ActivityLaunchSnapshot {
  selection: ActivityLaunchSelection | null
  options: ActivityTargetOption[]
}

export interface SessionSocketTarget {
  host: string
  prefix?: string
  label?: string
}

// ── State ──────────────────────────────────────────────────

export const [connectionStatus, setConnectionStatus] = createSignal<ConnectionStatus>('disconnected')
export const [connectionError, setConnectionError] = createSignal<string | null>(null)
export const [connectionCloseReason, setConnectionCloseReason] = createSignal<string | null>(null)
/** Ready changes have their own order, independent of the roster revision. */
export const [lobbyReady, setLobbyReady] = createSignal<{ lobbyId: string; playerIds: readonly string[] } | null>(null)
let readyVersion = -1

function acceptLobbyReady(lobbyId: string, playerIds: readonly string[], version?: number) {
  if (currentSessionConnection?.sessionId !== lobbyId) return
  if (version != null && version < readyVersion) return
  if (version != null) readyVersion = version
  const current = lobbyReady()
  if (
    current?.lobbyId === lobbyId &&
    current.playerIds.length === playerIds.length &&
    current.playerIds.every(id => playerIds.includes(id))
  )
    return
  setLobbyReady({ lobbyId, playerIds })
}

/** Seated players' desktop mod checks for the open lobby. */
export const [lobbyModChecks, setLobbyModChecks] = createSignal<{
  lobbyId: string
  checks: Readonly<Record<string, ModCheckReport>>
} | null>(null)

function acceptModChecks(lobbyId: string, checks: Record<string, ModCheckReport> | undefined) {
  if (currentSessionConnection?.sessionId !== lobbyId || !checks || typeof checks !== 'object') return
  setLobbyModChecks({ lobbyId, checks })
}

/** Sends only the item ids of this player's check, never the mod list. */
export function sendModCheck(lobbyId: string, items: readonly ModCheckItem[] | null): boolean {
  if (currentSessionConnection?.sessionId !== lobbyId) return false
  try {
    return sendMessage({ type: 'mod-check', report: items ? { items: [...items] } : null })
  } catch (error) {
    console.error('Failed to send mod check', error)
    return false
  }
}

type ReadyResult = boolean | { retryAfterMs: number }
let readySequence = 0
let pendingReady: { requestId: number; finish: (result: ReadyResult) => void } | null = null

export function sendLobbyReady(lobbyId: string, mode: string, ready: boolean): Promise<ReadyResult> {
  if (pendingReady || currentSessionConnection?.sessionId !== lobbyId) return Promise.resolve(false)
  const requestId = ++readySequence
  return new Promise(resolve => {
    const finish = (result: ReadyResult) => {
      clearTimeout(timeout)
      pendingReady = null
      resolve(result)
    }
    const timeout = setTimeout(() => finish(false), 8000)
    pendingReady = { requestId, finish }
    try {
      if (!sendMessage({ type: 'lobby-ready', mode, ready, requestId })) finish(false)
    } catch (error) {
      console.error('Failed to send lobby ready change', error)
      finish(false)
    }
  })
}

const SOCKET_FATAL_CLOSE_MIN = 4000
const SOCKET_FATAL_CLOSE_MAX = 5000
const STALE_DRAFT_RECONNECT_CHECK_MS = 1_000
const SESSION_SOCKET_MAX_RETRIES = 12
/** Clients dropped together, as by a deploy, shouldn't all come back at once. The default is a fixed 3 seconds. */
const jitteredReconnectDelay = () => 2_000 + Math.random() * 2_000
const SOCKET_AUTH_PROBE_TIMEOUT_MS = 5_000
function socketAuthError(): string {
  return getAuthTransport() === 'cookie' ? 'Reload the page to sign in again.' : 'Reopen the activity to sign in again.'
}
const SESSION_SOCKET_ERROR = 'Lost connection to the server.'

// ── Socket ─────────────────────────────────────────────────

let socket: ClientSocket | null = null
let socketAuthRecovery: ReturnType<typeof createSocketAuthRecovery> | null = null

/** How far a session has moved on. Only goes forward, so a lower rank from HTTP never counts as news. */
const SESSION_PHASE_RANK: Record<SessionSummary['phase'], number> = {
  open: 0,
  draft: 1,
  swap: 2,
  active: 2,
  reported: 3,
  cancelled: 3,
}

// The newest lobby revision (the session version) and phase the current session socket delivered.
let sessionDelivered: { revision: number | null; phaseRank: number | null } = { revision: null, phaseRank: null }
let giveUpSessionSocket: (() => void) | null = null
// An HTTP answer newer than anything the open session socket delivered means the socket missed updates.
const sessionStaleGuard = createStaleSocketGuard({
  replace: () => {
    relayDevLog('warn', 'Session socket missed updates; replacing it', {
      sessionId: currentSessionConnection?.sessionId ?? null,
      delivered: sessionDelivered,
    })
    replaceSessionSocket()
  },
  giveUp: () => giveUpSessionSocket?.(),
})
const feedStaleReports = new Set<(lobbyId: string, revision: number) => void>()

/**
 * Compares a lobby from an HTTP answer with what the open sockets delivered. A socket that has been open for a moment
 * and still has an older revision missed updates and is replaced.
 */
export function noteServerLobby(lobby: Pick<LobbySnapshot, 'id' | 'revision'>) {
  reportSessionEvidence([lobby.id], lobby.revision, null)
  for (const report of feedStaleReports) report(lobby.id, lobby.revision)
}

/** Compares a session phase from an HTTP answer with what the selected session's socket delivered. */
export function noteServerSessionPhase(sessionIds: readonly string[], phase: SessionSummary['phase']) {
  reportSessionEvidence(sessionIds, null, SESSION_PHASE_RANK[phase])
}

function reportSessionEvidence(sessionIds: readonly string[], revision: number | null, phaseRank: number | null) {
  const connection = currentSessionConnection
  if (!connection || !sessionIds.includes(connection.sessionId)) return
  sessionStaleGuard.report(() => {
    const current = currentSessionConnection
    if (!current || !sessionIds.includes(current.sessionId)) return false
    if (revision != null && (sessionDelivered.revision ?? -1) < revision) return true
    return phaseRank != null && (sessionDelivered.phaseRank ?? -1) < phaseRank
  })
}

function raiseSessionDelivered(revision: number | null, phaseRank: number | null) {
  sessionDelivered = {
    revision: revision == null ? sessionDelivered.revision : Math.max(sessionDelivered.revision ?? revision, revision),
    phaseRank:
      phaseRank == null ? sessionDelivered.phaseRank : Math.max(sessionDelivered.phaseRank ?? phaseRank, phaseRank),
  }
}

function trackSessionDelivered(msg: SessionServerMessage) {
  switch (msg.type) {
    case 'lobby':
      if (isLobbySnapshot(msg.snapshot)) raiseSessionDelivered(msg.snapshot.revision, SESSION_PHASE_RANK.open)
      else raiseSessionDelivered(null, SESSION_PHASE_RANK.cancelled)
      return
    case 'session-state':
      raiseSessionDelivered(msg.snapshot.session.version, SESSION_PHASE_RANK[msg.snapshot.session.phase])
      return
    case 'session-started':
      raiseSessionDelivered(null, SESSION_PHASE_RANK.draft)
      return
    case 'init':
    case 'update':
      raiseSessionDelivered(
        null,
        msg.state.status === 'complete'
          ? SESSION_PHASE_RANK.active
          : msg.state.status === 'cancelled'
            ? SESSION_PHASE_RANK.cancelled
            : SESSION_PHASE_RANK.draft,
      )
  }
}
let currentSessionConnection: {
  target: SessionSocketTarget
  sessionId: string
  sessionAccessToken: string | null
  onStateChanged?: (change: SelectedSessionStateChange) => void
  keepAfterDraft?: boolean
} | null = null
const chatSubscribers = new Set<{ sessionId: string; accept: (message: ChatServerMessage) => void }>()
const notificationSubscribers = new Set<{ sessionId: string; accept: (message: SessionServerMessage) => void }>()

/** Observes this connection only; init/reconnect snapshots are not live draft events. */
export function subscribeSelectedNotifications(sessionId: string, accept: (message: SessionServerMessage) => void) {
  const subscription = { sessionId, accept }
  notificationSubscribers.add(subscription)
  return () => {
    notificationSubscribers.delete(subscription)
  }
}

/** Observes only the existing selected-session connection; never opens another socket. */
export function subscribeSelectedChat(sessionId: string, accept: (message: ChatServerMessage) => void) {
  const subscription = { sessionId, accept }
  chatSubscribers.add(subscription)
  return () => {
    chatSubscribers.delete(subscription)
  }
}

export function sendSelectedChat(sessionId: string, message: ChatClientMessage): boolean {
  if (currentSessionConnection?.sessionId !== sessionId || !socket || socket.readyState !== WebSocket.OPEN) return false
  socket.send(JSON.stringify(message))
  return true
}
let staleDraftReconnectInterval: ReturnType<typeof setInterval> | null = null
let lastSocketActivityAt = 0
// Transport callbacks can run before the reactive clock offset commits.
let socketServerTimeOffsetMs = 0
let lastForcedReconnectTimerEndsAt: number | null = null
let lastServerErrorMessage: { message: string; at: number } | null = null
let pendingConfigAck: {
  resolve: () => void
  reject: (error: Error) => void
  timeout: ReturnType<typeof setTimeout>
} | null = null
let lastSentPreviewKeys: Partial<Record<DraftAction, string>> = {}
// Keep protocol bookkeeping independent of the UI store's queued commits.
let previewSeatIndex: number | null = null

/** Connect to the selected session runtime socket. */
export function connectToSession(
  target: SessionSocketTarget,
  sessionId: string,
  sessionAccessToken: string | null,
  options: SessionConnectionOptions = {},
) {
  if (
    !options.forceReconnect &&
    socket &&
    currentSessionConnection?.sessionId === sessionId &&
    currentSessionConnection.sessionAccessToken === sessionAccessToken &&
    currentSessionConnection.target.host === target.host &&
    currentSessionConnection.target.prefix === target.prefix
  ) {
    currentSessionConnection = {
      ...currentSessionConnection,
      target,
      onStateChanged: options.onStateChanged,
      keepAfterDraft: options.keepAfterDraft,
    }
    return
  }

  stopStaleDraftReconnectWatchdog()
  const previousSocket = socket
  socket = null
  socketAuthRecovery?.stop()
  socketAuthRecovery = null
  pendingReady?.finish(false)
  pendingMapVote?.finish()
  previousSocket?.close()
  rejectPendingConfigAck()
  sessionStaleGuard.closed()
  // A replacement keeps counting toward the limit; a connection opened on purpose starts over.
  if (!options.forceReconnect) sessionStaleGuard.reset()
  if (sessionId !== currentSessionConnection?.sessionId) {
    readyVersion = -1
    setLobbyReady(null)
  }
  sessionDelivered = { revision: null, phaseRank: null }
  lastSentPreviewKeys = {}
  previewSeatIndex = null
  lastSocketActivityAt = 0
  const connectionStartedAt = Date.now()
  socketServerTimeOffsetMs = getScheduledDraftNow(connectionStartedAt) - connectionStartedAt
  if (!options.forceReconnect) lastForcedReconnectTimerEndsAt = null
  lastServerErrorMessage = null
  currentSessionConnection = null

  setConnectionStatus('connecting')
  setConnectionError(null)
  setConnectionCloseReason(null)

  currentSessionConnection = {
    target,
    sessionId,
    sessionAccessToken,
    onStateChanged: options.onStateChanged,
    keepAfterDraft: options.keepAfterDraft,
  }
  startStaleDraftReconnectWatchdog()

  const authRecovery = createSocketAuthRecovery(
    () => nextSocket,
    () => socket === nextSocket,
    () => abandonSocket('error', socketAuthError(), null),
    sessionAccessToken,
  )
  const nextSocket: ClientSocket = isDesktop()
    ? new NativeSocket('session', sessionId)
    : new PartySocket({
        host: target.host,
        party: 'session',
        prefix: target.prefix ?? 'api/parties',
        room: sessionId,
        query: authRecovery.query,
        maxRetries: SESSION_SOCKET_MAX_RETRIES,
        minReconnectionDelay: jitteredReconnectDelay(),
      })
  socket = nextSocket
  socketAuthRecovery = authRecovery
  giveUpSessionSocket = () => abandonSocket('error', SESSION_SOCKET_ERROR, null)

  function abandonSocket(status: 'disconnected' | 'error', error: string | null, closeReason: string | null) {
    if (socket !== nextSocket) return
    socket = null
    socketAuthRecovery = null
    giveUpSessionSocket = null
    sessionStaleGuard.closed()
    pendingReady?.finish(false)
    pendingMapVote?.finish()
    authRecovery.stop()
    stopSocketReconnects(nextSocket, 'connection stopped')
    stopStaleDraftReconnectWatchdog()
    rejectPendingConfigAck()
    currentSessionConnection = null
    lastSocketActivityAt = 0
    setConnectionStatus(status)
    setConnectionError(error)
    setConnectionCloseReason(closeReason)
  }

  nextSocket.addEventListener('open', () => {
    if (socket !== nextSocket) return
    authRecovery.opened()
    sessionStaleGuard.opened()
    lastSocketActivityAt = Date.now() + socketServerTimeOffsetMs
    lastServerErrorMessage = null
    setConnectionStatus('connected')
    setConnectionError(null)
    setConnectionCloseReason(null)
  })

  nextSocket.addEventListener('message', event => {
    if (socket !== nextSocket) return
    const receivedAt = Date.now()
    try {
      const msg = JSON.parse(event.data as string) as SessionServerMessage
      if (msg.type.startsWith('chat-')) {
        authRecovery.authenticated()
        lastSocketActivityAt = receivedAt + socketServerTimeOffsetMs
        for (const subscriber of chatSubscribers)
          if (subscriber.sessionId === sessionId) subscriber.accept(msg as ChatServerMessage)
        return
      }
      if (msg.type !== 'error') authRecovery.authenticated()
      if (msg.type === 'init' || msg.type === 'update') {
        syncDraftServerTime(msg.serverNow, receivedAt)
        if (typeof msg.serverNow === 'number' && Number.isFinite(msg.serverNow))
          socketServerTimeOffsetMs = msg.serverNow - receivedAt
      }
      lastSocketActivityAt = receivedAt + socketServerTimeOffsetMs
      trackSessionDelivered(msg)
      sessionStaleGuard.delivered()
      for (const subscriber of notificationSubscribers) {
        if (subscriber.sessionId !== sessionId) continue
        try {
          subscriber.accept(msg)
        } catch (error) {
          console.error('Selected-session observer failed', error)
        }
      }
      handleServerMessage(msg)
    } catch (err) {
      lastSocketActivityAt = receivedAt + socketServerTimeOffsetMs
      relayDevLog('error', 'Failed to parse server message', err)
      console.error('Failed to parse server message:', err)
    }
  })

  nextSocket.addEventListener('close', event => {
    if (socket !== nextSocket) return
    sessionStaleGuard.closed()
    pendingReady?.finish(false)
    pendingMapVote?.finish()

    const code = typeof event.code === 'number' ? event.code : -1
    const closeReason = typeof event.reason === 'string' && event.reason.length > 0 ? event.reason : null
    const reason = closeReason ?? (typeof event.type === 'string' ? event.type : '-')

    if (code === 4401 && authRecovery.refresh()) {
      rejectPendingConfigAck()
      setConnectionStatus('reconnecting')
      setConnectionError(null)
      setConnectionCloseReason(null)
      return
    }

    if (code === 1000 && !nextSocket.shouldReconnect) {
      abandonSocket('disconnected', null, closeReason)
      return
    }

    relayDevLog('warn', 'Session socket closed unexpectedly', {
      code,
      reason,
      sessionId,
      retryCount: nextSocket.retryCount,
      target: describeSessionSocketTarget(target),
    })

    // PartySocket emits a synthetic 1000 close before its error event. It also
    // retries remote clean closes, so neither one ends this wrapper's lifetime.
    if (!isFatalSocketClose(code) && authRecovery.shouldRetry()) {
      setConnectionStatus('reconnecting')
      setConnectionError(null)
      return
    }

    abandonSocket('error', formatSessionSocketCloseError(code, lastServerErrorMessage), closeReason)
  })

  nextSocket.addEventListener('error', () => {
    if (socket !== nextSocket) return

    if (authRecovery.shouldRetry()) {
      authRecovery.probe()
      relayDevLog('warn', 'Session socket connection interrupted', {
        sessionId,
        retryCount: nextSocket.retryCount,
        target: describeSessionSocketTarget(target),
      })
      setConnectionStatus('reconnecting')
      setConnectionError(null)
      return
    }

    relayDevLog('error', 'Session socket connection failed', {
      sessionId,
      target: describeSessionSocketTarget(target),
    })
    abandonSocket('error', SESSION_SOCKET_ERROR, null)
  })
}

export function disconnect() {
  stopStaleDraftReconnectWatchdog()
  const previousSocket = socket
  socket = null
  socketAuthRecovery?.stop()
  socketAuthRecovery = null
  giveUpSessionSocket = null
  sessionStaleGuard.closed()
  sessionDelivered = { revision: null, phaseRank: null }
  pendingReady?.finish(false)
  pendingMapVote?.finish()
  previousSocket?.close()
  currentSessionConnection = null
  lastSocketActivityAt = 0
  lastForcedReconnectTimerEndsAt = null
  lastServerErrorMessage = null
  lastSentPreviewKeys = {}
  previewSeatIndex = null
  rejectPendingConfigAck()
  setConnectionStatus('disconnected')
  setConnectionError(null)
  setConnectionCloseReason(null)
}

/** Opens a new socket for the selected session, keeping its callbacks. */
function replaceSessionSocket() {
  const current = currentSessionConnection
  if (!current) return
  connectToSession(current.target, current.sessionId, current.sessionAccessToken, {
    onStateChanged: current.onStateChanged,
    keepAfterDraft: current.keepAfterDraft,
    forceReconnect: true,
  })
}

/**
 * Reconnects the selected session's socket at once when it is closed or waiting between retries, for example when the
 * Activity is shown or focused again. The new socket gets a fresh retry budget. An open socket is left alone.
 */
export function reconnectSelectedSessionIfDown(): SocketReconnectResult {
  const current = socket
  if (!current || !currentSessionConnection) return 'none'
  // The desktop app's native transport reconnects by itself.
  if (isDesktop() || current.readyState === WebSocket.OPEN) return 'open'
  if (current.readyState === WebSocket.CONNECTING) return 'reconnecting'
  relayDevLog('info', 'Reconnecting the session socket now instead of waiting for its next retry', {
    sessionId: currentSessionConnection.sessionId,
    retryCount: current.retryCount,
  })
  replaceSessionSocket()
  return 'reconnecting'
}

function rejectPendingConfigAck() {
  if (!pendingConfigAck) return
  clearTimeout(pendingConfigAck.timeout)
  pendingConfigAck.reject(new Error('The lobby disconnected before the change was confirmed.'))
  pendingConfigAck = null
}

function startStaleDraftReconnectWatchdog() {
  stopStaleDraftReconnectWatchdog()
  staleDraftReconnectInterval = setInterval(() => {
    if (
      !latest(() =>
        shouldForceReconnectForStaleDraft({
          connectionStatus: connectionStatus(),
          state: draftStore.state,
          timerEndsAt: draftStore.timerEndsAt,
          mapVote: draftStore.mapVote,
          lastSocketActivityAt,
          lastForcedReconnectTimerEndsAt,
          nowMs: draftNow(),
        }),
      )
    ) {
      return
    }

    const currentSession = currentSessionConnection
    if (!currentSession) return
    lastForcedReconnectTimerEndsAt = latest(() =>
      getReconnectWatchdogTimerEndsAt({
        state: draftStore.state,
        timerEndsAt: draftStore.timerEndsAt,
        mapVote: draftStore.mapVote,
      }),
    )

    relayDevLog('warn', 'Forcing session socket reconnect after stale timer', {
      sessionId: currentSession.sessionId,
      timerEndsAt: draftStore.timerEndsAt,
      mapVotePhase: draftStore.mapVote.phase,
      mapVoteEndsAt: draftStore.mapVote.endsAt,
      currentStepIndex: draftStore.state?.currentStepIndex ?? null,
      lastSocketActivityAt,
      target: describeSessionSocketTarget(currentSession.target),
    })
    connectToSession(currentSession.target, currentSession.sessionId, currentSession.sessionAccessToken, {
      onStateChanged: currentSession.onStateChanged,
      keepAfterDraft: currentSession.keepAfterDraft,
      forceReconnect: true,
    })
  }, STALE_DRAFT_RECONNECT_CHECK_MS)
}

function stopStaleDraftReconnectWatchdog() {
  if (!staleDraftReconnectInterval) return
  clearInterval(staleDraftReconnectInterval)
  staleDraftReconnectInterval = null
}

/** Directory/session-owned push drives overview updates. */
export function watchLobbyState(target: SessionSocketTarget, options: LobbyStateWatchOptions): LobbyStateWatch {
  let closed = false
  let reconnectRequested = false
  let startedAt = Date.now()
  let activitySocket: ClientSocket | null = null
  // The newest revision this connection delivered for each lobby. Empty again after every reconnect, since the feed
  // only sends lobbies when they change.
  const deliveredLobbyRevisions = new Map<string, number>()
  const authRecovery = createSocketAuthRecovery(
    () => nextSocket,
    () => !closed && activitySocket === nextSocket,
    () => abandonSocket(socketAuthError()),
  )
  const nextSocket: ClientSocket = isDesktop()
    ? new NativeSocket('activity', options.channelId)
    : new PartySocket({
        host: target.host,
        party: 'activity',
        prefix: target.prefix ?? 'api/parties',
        room: options.channelId,
        query: authRecovery.query,
        maxRetries: SESSION_SOCKET_MAX_RETRIES,
        minReconnectionDelay: jitteredReconnectDelay(),
      })
  activitySocket = nextSocket
  const staleGuard = createStaleSocketGuard({
    replace: () => reconnectNow('stale'),
    giveUp: () => abandonSocket(SESSION_SOCKET_ERROR),
  })
  const reportStale = (lobbyId: string, revision: number) => {
    if (closed) return
    staleGuard.report(() => !closed && (deliveredLobbyRevisions.get(lobbyId) ?? Number.POSITIVE_INFINITY) < revision)
  }
  feedStaleReports.add(reportStale)

  function traceFeed(reason: string) {
    // eslint-disable-next-line no-console -- Keep socket diagnostics in the local client.
    console.debug('[activity-feed]', {
      reason,
      visibility: globalThis.document?.visibilityState,
      ageMs: Date.now() - startedAt,
      readyState: nextSocket.readyState,
      retry: nextSocket.retryCount,
    })
  }

  function reconnectNow(reason: 'stale' | 'down') {
    if (closed || isDesktop() || reconnectRequested) return
    reconnectRequested = true
    traceFeed(reason)
    staleGuard.closed()
    ;(nextSocket as PartySocket).reconnect()
  }

  function close(reason = 'stopped') {
    if (closed) return
    traceFeed(reason)
    closed = true
    const previousSocket = activitySocket
    activitySocket = null
    authRecovery.stop()
    staleGuard.stop()
    feedStaleReports.delete(reportStale)
    previousSocket?.close()
  }

  function abandonSocket(message: string) {
    if (closed) return
    close()
    options.onError?.(message)
    options.onStopped?.()
  }

  function reconnectIfDown(): SocketReconnectResult {
    if (closed) return 'stopped'
    // The desktop app's native transport reconnects by itself.
    if (isDesktop() || nextSocket.readyState === WebSocket.OPEN) return 'open'
    if (nextSocket.readyState === WebSocket.CONNECTING) return 'reconnecting'
    reconnectNow('down')
    return 'reconnecting'
  }

  nextSocket.addEventListener('open', () => {
    if (closed) return
    reconnectRequested = false
    startedAt = Date.now()
    authRecovery.opened()
    deliveredLobbyRevisions.clear()
    staleGuard.opened()
    options.onConnected?.()
  })

  nextSocket.addEventListener('message', event => {
    if (closed) return
    try {
      const message = JSON.parse(event.data as string) as Record<string, unknown>
      if (message.type === 'overview') {
        authRecovery.authenticated()
        staleGuard.delivered()
        options.onStateChanged({
          type: 'overview',
          snapshot: isActivityOverviewSnapshot(message.snapshot) ? message.snapshot : null,
        })
        return
      }
      if (message.type === 'lobby' && typeof message.lobbyId === 'string') {
        authRecovery.authenticated()
        // A removed lobby has no newer revision to miss.
        deliveredLobbyRevisions.set(
          message.lobbyId,
          isLobbySnapshot(message.snapshot)
            ? Math.max(deliveredLobbyRevisions.get(message.lobbyId) ?? 0, message.snapshot.revision)
            : Number.POSITIVE_INFINITY,
        )
        staleGuard.delivered()
        options.onStateChanged({
          type: 'lobby',
          lobbyId: message.lobbyId,
          snapshot: isLobbySnapshot(message.snapshot) ? message.snapshot : null,
        })
        return
      }
      if (message.type === 'error' && typeof message.message === 'string') {
        options.onError?.(message.message)
      }
    } catch (err) {
      relayDevLog('error', 'Failed to parse activity feed message', err)
      console.error('Failed to parse activity feed message:', err)
    }
  })

  nextSocket.addEventListener('close', event => {
    if (closed) return
    traceFeed(`close:${event.code}`)
    staleGuard.closed()
    options.onDisconnected?.()
    if (closed) return
    if (event.code === 4401 && authRecovery.refresh()) return
    if (!isFatalSocketClose(event.code) && authRecovery.shouldRetry()) return
    abandonSocket(formatSessionSocketCloseError(event.code, null))
  })

  nextSocket.addEventListener('error', () => {
    if (closed) return
    if (authRecovery.shouldRetry()) {
      authRecovery.probe()
      return
    }
    abandonSocket(SESSION_SOCKET_ERROR)
  })

  return { close, reconnectIfDown }
}

function isActivityOverviewSnapshot(value: unknown): value is ActivityOverviewSnapshot {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as Partial<ActivityOverviewSnapshot>).channelId === 'string' &&
    Array.isArray((value as Partial<ActivityOverviewSnapshot>).options)
  )
}

function isLobbySnapshot(value: unknown): value is LobbySnapshot {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as Partial<LobbySnapshot>).id === 'string' &&
    typeof (value as Partial<LobbySnapshot>).revision === 'number' &&
    Array.isArray((value as Partial<LobbySnapshot>).entries)
  )
}

// ── Send Messages ──────────────────────────────────────────

export function sendMessage(msg: SessionClientMessage): boolean {
  // The socket is an imperative boundary. Its live state changes before the
  // UI status signal commits, including open/close callbacks in the same tick.
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    console.warn('Cannot send message: not connected')
    return false
  }
  socket.send(JSON.stringify(msg))
  return true
}

export function sendStart() {
  return sendMessage({ type: 'start' })
}

let mapVoteSequence = 0
let lastMapVoteReply = 0
let pendingMapVote: { requestId: number; finish: () => void } | null = null

export function requestMapVoteSelection(selection: MapVoteSelection): Promise<void> | null {
  const requestId = ++mapVoteSequence
  try {
    if (!sendMessage({ type: 'map-vote-selection', selection, requestId })) return null
  } catch (error) {
    console.error('Failed to send map vote', error)
    return null
  }
  pendingMapVote?.finish()
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timeout)
      pendingMapVote = null
      resolve()
    }
    const timeout = setTimeout(finish, 8000)
    pendingMapVote = { requestId, finish }
  })
}

export function sendMapVoteConfirm() {
  return sendMessage({ type: 'map-vote-confirm' })
}

export function sendBan(civIds: string[]) {
  sendMessage({ type: 'ban', civIds })
}

export function sendPick(civId: string) {
  const sent = sendMessage({ type: 'pick', civId })
  if (sent) {
    setOptimisticSeatPick(civId)
  }
}

export function sendCivBlitzSubmit(kit: CivBlitzPartialKit) {
  return sendMessage({ type: 'civ-blitz-submit', kit })
}

export function sendPreview(action: DraftAction, civIds: string[]) {
  const key = `${action}:${civIds.join(',')}`
  if (lastSentPreviewKeys[action] === key) return true

  const sent = sendMessage({ type: 'preview', action, civIds })
  if (sent) lastSentPreviewKeys[action] = key
  return sent
}

export function sendCancel(reason: 'cancel' | 'scrub' | 'revert') {
  return sendMessage({ type: 'cancel', reason })
}

export function sendScrub() {
  return sendCancel('scrub')
}

export function sendRevert() {
  return sendCancel('revert')
}

export function sendLeaderSwap(toSeat: number) {
  return sendMessage({ type: 'leader-swap', toSeat })
}

export function sendConfig(banTimerSeconds: number | null, pickTimerSeconds: number | null): Promise<void> {
  if (pendingConfigAck) {
    clearTimeout(pendingConfigAck.timeout)
    pendingConfigAck.reject(new Error('Previous config update still pending.'))
    pendingConfigAck = null
  }

  return new Promise<void>((resolve, reject) => {
    const sent = sendMessage({ type: 'config', banTimerSeconds, pickTimerSeconds })
    if (!sent) {
      reject(new Error('Not connected to session.'))
      return
    }

    const timeout = setTimeout(() => {
      if (!pendingConfigAck || pendingConfigAck.timeout !== timeout) return
      pendingConfigAck = null
      reject(new Error('Config update was not acknowledged by the server.'))
    }, 4000)

    pendingConfigAck = {
      resolve,
      reject,
      timeout,
    }
  })
}

// ── Bot API ────────────────────────────────────────────────

/** How long a seat or setting change may take before the page undoes it and says so. */
export const LOBBY_CHANGE_TIMEOUT_MS = 15_000

class LobbyChangeTimeoutError extends Error {}

/**
 * Post a lobby change, giving up once the bot has not answered within `LOBBY_CHANGE_TIMEOUT_MS`. The answer's lobby
 * also shows whether the open sockets missed an update.
 */
async function postLobbyChange<T>(url: string, body: unknown, lobbyOf: (answer: T) => LobbySnapshot): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new LobbyChangeTimeoutError(t('draft_setup_lobby_timeout')))
      controller.abort()
    }, LOBBY_CHANGE_TIMEOUT_MS)
  })
  try {
    const answer = await Promise.race([activityApiPost<T>(url, body, { signal: controller.signal }), timedOut])
    const lobby = lobbyOf(answer)
    if (isLobbySnapshot(lobby)) noteServerLobby(lobby)
    return answer
  } finally {
    clearTimeout(timer)
  }
}

const answerIsLobby = (answer: LobbySnapshot) => answer

function lobbyChangeError(error: unknown, fallback: string): string {
  if (error instanceof LobbyChangeTimeoutError || error instanceof ApiError) return error.message
  return fallback
}

/** Update host draft config for an open lobby */
export async function updateLobbyConfig(
  mode: string,
  lobbyId: string,
  userId: string,
  draftConfig: {
    banTimerSeconds?: number | null
    pickTimerSeconds?: number | null
    leaderPoolSize?: number | null
    leaderDataVersion?: LeaderDataVersion
    mapVoteEnabled?: boolean
    banCount?: number
    blindBans?: boolean
    blindPicks?: boolean
    simultaneousPick?: boolean
    permanentAlly?: boolean
    redDeath?: boolean
    dealOptionsSize?: number | null
    civBlitz?: boolean
    civBlitzOptionCount?: number | null
    civBlitzExcludeBbgExpanded?: boolean
    randomDraft?: boolean
    hiddenDraft?: boolean
    duplicateFactions?: boolean
    closed?: boolean
    matchVoice?: boolean
    targetSize?: number
    steamLobbyLink?: string | null
    minRole?: CompetitiveTier | null
    maxRole?: CompetitiveTier | null
    gameSettings?: GameSettingsAgreement
  },
): Promise<{ ok: true; lobby: LobbySnapshot } | { ok: false; error: string }> {
  try {
    const lobby = await postLobbyChange<LobbySnapshot>(
      `/api/lobby/${mode}/config`,
      {
        lobbyId,
        userId,
        banTimerSeconds: draftConfig.banTimerSeconds,
        pickTimerSeconds: draftConfig.pickTimerSeconds,
        leaderPoolSize: draftConfig.leaderPoolSize,
        leaderDataVersion: draftConfig.leaderDataVersion,
        mapVoteEnabled: draftConfig.mapVoteEnabled,
        banCount: draftConfig.banCount,
        blindBans: draftConfig.blindBans,
        blindPicks: draftConfig.blindPicks,
        simultaneousPick: draftConfig.simultaneousPick,
        permanentAlly: draftConfig.permanentAlly,
        redDeath: draftConfig.redDeath,
        dealOptionsSize: draftConfig.dealOptionsSize,
        civBlitz: draftConfig.civBlitz,
        civBlitzOptionCount: draftConfig.civBlitzOptionCount,
        civBlitzExcludeBbgExpanded: draftConfig.civBlitzExcludeBbgExpanded,
        randomDraft: draftConfig.randomDraft,
        hiddenDraft: draftConfig.hiddenDraft,
        duplicateFactions: draftConfig.duplicateFactions,
        closed: draftConfig.closed,
        matchVoice: draftConfig.matchVoice,
        targetSize: draftConfig.targetSize,
        steamLobbyLink: draftConfig.steamLobbyLink,
        minRole: draftConfig.minRole,
        maxRole: draftConfig.maxRole,
        gameSettings: draftConfig.gameSettings,
      },
      answerIsLobby,
    )
    return { ok: true, lobby }
  } catch (err) {
    console.error('Failed to update lobby config:', err)
    return { ok: false, error: lobbyChangeError(err, 'Network error while updating lobby config') }
  }
}

/** Fetch ranked-role option labels/colors for one open lobby. */
export async function fetchLobbyRankedRoles(mode: string, lobbyId: string): Promise<LobbyRankedRolesSnapshot | null> {
  try {
    return await activityApiGet<LobbyRankedRolesSnapshot>(`/api/lobby-ranks/${mode}/${lobbyId}`)
  } catch (err) {
    console.error('Failed to fetch lobby ranked roles:', err)
    return null
  }
}

/** Update open lobby game mode (host-only). */
export async function updateLobbyMode(
  mode: string,
  lobbyId: string,
  userId: string,
  nextMode: string,
): Promise<{ ok: true; lobby: LobbySnapshot } | { ok: false; error: string }> {
  try {
    const lobby = await postLobbyChange<LobbySnapshot>(
      `/api/lobby/${mode}/mode`,
      { lobbyId, userId, nextMode },
      answerIsLobby,
    )
    return { ok: true, lobby }
  } catch (err) {
    console.error('Failed to update lobby mode:', err)
    return { ok: false, error: lobbyChangeError(err, 'Network error while updating lobby mode') }
  }
}

/** Place a player into a target lobby slot (join/move/swap). */
export async function placeLobbySlot(
  mode: string,
  payload: {
    lobbyId: string
    userId: string
    targetSlot: number
    playerId?: string
    displayName?: string
    avatarUrl?: string | null
  },
): Promise<{ ok: true; lobby: LobbySnapshot; transferNotice: string | null } | { ok: false; error: string }> {
  try {
    const result = await postLobbyChange<LobbyPlacementResponse>(
      `/api/lobby/${mode}/place`,
      payload,
      answer => answer.lobby,
    )
    return { ok: true, lobby: result.lobby, transferNotice: result.transferNotice }
  } catch (err) {
    console.error('Failed to place lobby slot:', err)
    return { ok: false, error: lobbyChangeError(err, 'Network error while updating lobby slot') }
  }
}

/** Remove a player from a lobby slot (self-leave or host kick). */
export async function removeLobbySlot(
  mode: string,
  payload: {
    lobbyId: string
    userId: string
    slot: number
  },
): Promise<{ ok: true; lobby: LobbySnapshot } | { ok: false; error: string }> {
  try {
    const lobby = await postLobbyChange<LobbySnapshot>(`/api/lobby/${mode}/remove`, payload, answerIsLobby)
    return { ok: true, lobby }
  } catch (err) {
    console.error('Failed to remove lobby slot:', err)
    return { ok: false, error: lobbyChangeError(err, 'Network error while removing lobby slot') }
  }
}

/** Transfer open lobby host ownership to another slotted player (host-only). */
export async function transferLobbyHost(
  mode: string,
  payload: {
    lobbyId: string
    userId: string
    targetPlayerId: string
  },
): Promise<{ ok: true; lobby: LobbySnapshot } | { ok: false; error: string }> {
  try {
    const lobby = await postLobbyChange<LobbySnapshot>(`/api/lobby/${mode}/transfer-host`, payload, answerIsLobby)
    return { ok: true, lobby }
  } catch (err) {
    console.error('Failed to transfer lobby host:', err)
    return { ok: false, error: lobbyChangeError(err, 'Network error while transferring host') }
  }
}

/** Arrange lobby slots for team or seat-order drafts (host-only). */
export async function arrangeLobbySlots(
  mode: string,
  lobbyId: string,
  userId: string,
  strategy: LobbyArrangeStrategy,
): Promise<{ ok: true; lobby: LobbySnapshot } | { ok: false; error: string }> {
  try {
    const lobby = await postLobbyChange<LobbySnapshot>(
      `/api/lobby/${mode}/arrange`,
      { lobbyId, userId, strategy },
      answerIsLobby,
    )
    return { ok: true, lobby }
  } catch (err) {
    console.error('Failed to arrange lobby slots:', err)
    return { ok: false, error: lobbyChangeError(err, 'Network error while arranging lobby slots') }
  }
}

/** Start a draft from an open lobby (host-only). */
export async function startLobbyDraft(
  mode: string,
  lobbyId: string,
  userId: string,
): Promise<{ ok: true; matchId: string; sessionAccessToken: string | null } | { ok: false; error: string }> {
  try {
    const data = await activityApiPost<{ matchId?: string; sessionAccessToken?: string | null }>(
      `/api/lobby/${mode}/start`,
      { lobbyId, userId },
    )
    if (!data.matchId) return { ok: false, error: 'Draft started but no match ID was returned' }
    return { ok: true, matchId: data.matchId, sessionAccessToken: data.sessionAccessToken ?? null }
  } catch (err) {
    console.error('Failed to start lobby draft:', err)
    if (err instanceof ApiError) return { ok: false, error: err.message }
    return { ok: false, error: 'Network error while starting lobby draft' }
  }
}

/** Repeat or resume the previous matching draft from an open lobby (host-only). */
export async function repeatLobbyDraft(
  mode: string,
  lobbyId: string,
  userId: string,
): Promise<
  | { ok: true; kind: 'resume' | 'complete'; matchId: string; sessionAccessToken: string | null }
  | { ok: false; error: string }
> {
  try {
    const data = await activityApiPost<{
      kind?: 'resume' | 'complete'
      matchId?: string
      sessionAccessToken?: string | null
    }>(`/api/lobby/${mode}/repeat-draft`, { lobbyId, userId })
    if (!data.matchId) return { ok: false, error: 'Draft repeated but no match ID was returned' }
    return {
      ok: true,
      kind: data.kind ?? 'complete',
      matchId: data.matchId,
      sessionAccessToken: data.sessionAccessToken ?? null,
    }
  } catch (err) {
    console.error('Failed to repeat lobby draft:', err)
    if (err instanceof ApiError) return { ok: false, error: err.message }
    return { ok: false, error: 'Network error while repeating draft' }
  }
}

/** Cancel an open lobby before draft creation. */
export async function cancelLobby(
  mode: string,
  lobbyId: string,
  userId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await activityApiPost(`/api/lobby/${mode}/cancel`, { lobbyId, userId })
    return { ok: true }
  } catch (err) {
    console.error('Failed to cancel lobby:', err)
    if (err instanceof ApiError) return { ok: false, error: err.message }
    return { ok: false, error: 'Network error while cancelling lobby' }
  }
}

/** Resolve the current activity target plus available options for one channel/user pair. */
export async function fetchActivityLaunchSnapshot(
  channelId: string,
  userId: string,
  signal?: AbortSignal,
): Promise<ActivityLaunchSnapshot | null> {
  try {
    return await activityApiGet<ActivityLaunchSnapshot>(`/api/activity/launch/${channelId}/${userId}`, { signal })
  } catch (err) {
    console.error('Failed to fetch activity launch snapshot:', err)
    return null
  }
}

/** Persist a new activity target selection for this channel. */
export async function selectActivityTarget(
  channelId: string,
  userId: string,
  target: Pick<ActivityTargetOption, 'kind' | 'id'>,
): Promise<{ ok: true; snapshot: ActivityLaunchSnapshot } | { ok: false; error: string; status?: number }> {
  try {
    const data = await activityApiPost<{ snapshot?: ActivityLaunchSnapshot }>('/api/activity/target', {
      channelId,
      userId,
      kind: target.kind,
      id: target.id,
    })
    if (!data.snapshot) return { ok: false, error: 'Activity target response was missing a snapshot' }
    return { ok: true, snapshot: data.snapshot }
  } catch (err) {
    console.error('Failed to select activity target:', err)
    if (err instanceof ApiError) return { ok: false, error: err.message, status: err.status }
    return { ok: false, error: 'Network error while switching activity target' }
  }
}

/** Report result from the activity (team games use "A" or "B") */
export async function reportMatchResult(
  matchId: string,
  reporterId: string,
  placements: string,
  leaderAssignments?: Record<string, string>,
): Promise<ReportMatchResult> {
  try {
    const data = await activityApiPost<{
      ok?: boolean
      held?: boolean
      reportProcessing?: boolean
      reportFinalizing?: boolean
      error?: string
    }>(`/api/match/${matchId}/report`, { reporterId, placements, leaderAssignments })
    if (data.reportProcessing) {
      const reason = data.reportFinalizing ? 'finalizing' : 'processing'
      return {
        ok: false,
        reason,
        error: data.reportFinalizing
          ? 'Match is finalizing leader swaps. Try again in a moment.'
          : 'Another player is already reporting this result. Finalizing the report...',
      }
    }
    if (data.ok === false) return { ok: false, error: data.error ?? 'Failed to report result' }
    return { ok: true, held: data.held }
  } catch (err) {
    console.error('Failed to report match result:', err)
    if (err instanceof ApiError) return { ok: false, error: err.message }
    return { ok: false, error: 'Network error while reporting result' }
  }
}

/** Scrub an already completed draft match (host-only). */
export async function scrubMatchResult(
  matchId: string,
  reporterId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await activityApiPost(`/api/match/${matchId}/scrub`, { reporterId })
    return { ok: true }
  } catch (err) {
    console.error('Failed to scrub match result:', err)
    if (err instanceof ApiError) return { ok: false, error: err.message }
    return { ok: false, error: 'Network error while scrubbing match' }
  }
}

/** Check signed-in access to test-player fill, gated by ENABLE_DEBUG_LOBBY_FILL on the server. */
export async function canFillLobbyWithTestPlayers(mode: string): Promise<boolean> {
  try {
    const res = await activityFetch(`/api/lobby/${mode}/fill-test`, {
      method: 'GET',
      cache: 'no-store',
    })
    return res.ok
  } catch (err) {
    console.error('Failed to check test-player fill availability:', err)
    return false
  }
}

/** Fill empty lobby slots with active test players (host-only, ENABLE_DEBUG_LOBBY_FILL required). */
export async function fillLobbyWithTestPlayers(
  mode: string,
  lobbyId: string,
  userId: string,
): Promise<{ ok: true; lobby: LobbySnapshot; addedCount: number } | { ok: false; error: string }> {
  try {
    const res = await activityFetch(`/api/lobby/${mode}/fill-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lobbyId, userId }),
    })

    const data = await res.json<LobbySnapshot & { error?: string; addedCount?: unknown }>()
    if (!res.ok) return { ok: false, error: data.error ?? 'Failed to fill lobby slots' }
    if (isLobbySnapshot(data)) noteServerLobby(data)
    return {
      ok: true,
      lobby: data,
      addedCount: typeof data.addedCount === 'number' ? data.addedCount : 0,
    }
  } catch (err) {
    console.error('Failed to fill lobby slots with test players:', err)
    return { ok: false, error: 'Network error while filling lobby slots' }
  }
}

// ── Handle Messages ────────────────────────────────────────

function handleServerMessage(msg: SessionServerMessage) {
  switch (msg.type) {
    case 'voice-state':
      currentSessionConnection?.onStateChanged?.(msg)
      break
    case 'session-state':
      currentSessionConnection?.onStateChanged?.(msg)
      break
    case 'lobby-ready':
      if (!msg.rejected || msg.readyVersion != null) acceptLobbyReady(msg.lobbyId, msg.readyPlayerIds, msg.readyVersion)
      if (
        currentSessionConnection?.sessionId === msg.lobbyId &&
        pendingReady &&
        msg.requestId === pendingReady.requestId
      )
        pendingReady.finish(msg.retryAfterMs ? { retryAfterMs: msg.retryAfterMs } : !msg.rejected)
      break
    case 'mod-checks':
      acceptModChecks(msg.lobbyId, msg.checks)
      break
    case 'lobby':
      if (Array.isArray(msg.readyPlayerIds)) acceptLobbyReady(msg.lobbyId, msg.readyPlayerIds, msg.readyVersion)
      acceptModChecks(msg.lobbyId, msg.modChecks)
      currentSessionConnection?.onStateChanged?.({
        type: 'lobby',
        lobbyId: msg.lobbyId,
        snapshot: isLobbySnapshot(msg.snapshot) ? msg.snapshot : null,
      })
      break
    case 'session-started':
      currentSessionConnection?.onStateChanged?.({
        type: 'session-started',
        lobbyId: msg.lobbyId,
        matchId: msg.matchId,
        steamLobbyLink: msg.steamLobbyLink,
        sessionAccessToken: msg.sessionAccessToken,
        mode: msg.mode,
      })
      break
    case 'init':
      lastMapVoteReply = mapVoteSequence
      pendingMapVote?.finish()
      clearSelections()
      syncForcedReconnectTimer(msg.state, msg.timerEndsAt, msg.mapVote)
      syncPreviewCache(msg.previews, msg.seatIndex)
      initDraft(
        msg.state,
        msg.leaderDataVersion ?? 'live',
        msg.hostId ?? msg.state.seats[0]?.playerId ?? '',
        msg.seatIndex,
        msg.timerEndsAt,
        msg.completedAt,
        msg.previews,
        msg.swapState ?? null,
        msg.mapVote,
        msg.steamLobbyLink ?? null,
        msg.permanentAlly === true,
        msg.hiddenDraft === true,
      )
      if (shouldDisconnectAfterState(msg.state.status, msg.swapState ?? null)) {
        disconnect()
      }
      break
    case 'update':
      if (msg.mapVoteRequestId != null) {
        if (msg.mapVoteRequestId <= lastMapVoteReply) return
        lastMapVoteReply = msg.mapVoteRequestId
      }
      if (
        msg.mapVote?.phase !== 'voting' ||
        msg.mapVote.hasConfirmed ||
        msg.mapVote.endsAt !== draftStore.mapVote.endsAt
      ) {
        lastMapVoteReply = mapVoteSequence
      }
      syncForcedReconnectTimer(msg.state, msg.timerEndsAt, msg.mapVote)
      syncPreviewCache(msg.previews)
      updateDraft(
        msg.state,
        msg.leaderDataVersion ?? 'live',
        msg.hostId ?? msg.state.seats[0]?.playerId ?? '',
        msg.events,
        msg.timerEndsAt,
        msg.completedAt,
        msg.previews,
        msg.swapState ?? null,
        msg.mapVote,
        msg.steamLobbyLink ?? null,
        msg.permanentAlly === true,
        msg.hiddenDraft === true,
      )
      if (pendingMapVote && lastMapVoteReply >= pendingMapVote.requestId) pendingMapVote.finish()
      if (pendingConfigAck) {
        clearTimeout(pendingConfigAck.timeout)
        pendingConfigAck.resolve()
        pendingConfigAck = null
      }
      if (shouldDisconnectAfterState(msg.state.status, msg.swapState ?? null)) {
        clearSelections()
        disconnect()
      }
      break
    case 'preview':
      syncPreviewCache(msg.previews)
      updateDraftPreviews(msg.previews)
      break
    case 'projection-update':
      updateDraftSteamLobbyLink(msg.steamLobbyLink)
      break
    case 'error':
      if (pendingMapVote && msg.mapVoteRequestId === pendingMapVote.requestId) pendingMapVote.finish()
      lastServerErrorMessage = {
        message: msg.message,
        at: Date.now(),
      }
      if (pendingConfigAck) {
        clearTimeout(pendingConfigAck.timeout)
        pendingConfigAck.reject(formatConfigAckError(msg.message))
        pendingConfigAck = null
      }
      console.error('Server error:', msg.message)
      break
  }
}

function shouldDisconnectAfterState(status: string, swapState: unknown): boolean {
  if (status === 'cancelled') return true
  if (status !== 'complete') return false
  if (currentSessionConnection?.keepAfterDraft) return false
  return swapState == null
}

function formatSessionSocketCloseError(code: number, serverError: { message: string; at: number } | null): string {
  if (code === 4401) return socketAuthError()

  if (code === 4403) {
    const recentServerError = serverError && Date.now() - serverError.at <= 2_000 ? serverError.message.trim() : ''
    if (recentServerError === 'Session access token is invalid or expired') return SESSION_SOCKET_ERROR
    if (recentServerError.length > 0) return recentServerError
    return 'Could not open this activity.'
  }

  return SESSION_SOCKET_ERROR
}

function formatConfigAckError(message: string): Error {
  if (message === 'Unknown message type') {
    return new Error('Session server is outdated (missing config support). Redeploy/restart and create a new lobby.')
  }
  return new Error(message)
}

function syncPreviewCache(
  previews: { bans: Record<number, string[]>; picks: Record<number, string[]> },
  seatIndex: number | null = previewSeatIndex,
) {
  previewSeatIndex = seatIndex
  if (seatIndex == null) {
    lastSentPreviewKeys = {}
    return
  }

  lastSentPreviewKeys = {
    ban: `ban:${(previews.bans[seatIndex] ?? []).join(',')}`,
    pick: `pick:${(previews.picks[seatIndex] ?? []).join(',')}`,
  }
}

function syncForcedReconnectTimer(state: DraftState, timerEndsAt: number | null, mapVote?: MapVoteSnapshot) {
  const watchdogEndsAt = getReconnectWatchdogTimerEndsAt({ state, timerEndsAt, mapVote })
  if (watchdogEndsAt == null || watchdogEndsAt !== lastForcedReconnectTimerEndsAt) {
    lastForcedReconnectTimerEndsAt = null
  }
}

function describeSessionSocketTarget(target: SessionSocketTarget): string {
  return `${target.label ?? 'socket'}:${target.host}/${target.prefix ?? 'api/parties'}`
}

/** One auth check/renewal per interruption, shared by every automatic retry. */
function createSocketAuthRecovery(
  getSocket: () => ClientSocket,
  isCurrent: () => boolean,
  onAuthError: () => void,
  sessionAccessToken: string | null = null,
) {
  let stopped = false
  let episode = 0
  let lastAttemptRetryCount = -1
  let lastActivitySessionToken: string | null = null
  let renewalAttempted = false
  let probeAttempted = false
  let recoveryInFlight: Promise<void> | null = null
  let probeController: AbortController | null = null

  const isActive = () => !stopped && isCurrent()
  const isCurrentEpisode = (startedEpisode: number) => isActive() && episode === startedEpisode

  function shouldRetry() {
    const currentSocket = getSocket()
    if (isDesktop()) return currentSocket.shouldReconnect
    // _handleClose schedules the next attempt BEFORE delivering the event.
    // retryCount === maxRetries can therefore mean the final attempt is queued,
    // not exhausted. shouldReconnect alone stays true even after exhaustion.
    return (
      currentSocket.shouldReconnect &&
      (currentSocket.retryCount < SESSION_SOCKET_MAX_RETRIES || lastAttemptRetryCount < SESSION_SOCKET_MAX_RETRIES)
    )
  }

  async function query(): Promise<Record<string, string>> {
    if (!isActive()) return {}
    lastAttemptRetryCount = getSocket().retryCount
    try {
      await recoveryInFlight
      if (!isActive()) return {}
      const token = await ensureActivitySession()
      if (!isActive()) return {}
      if (getAuthTransport() === 'token' && !token) throw new Error('No Activity session after renewal')
      if (probeAttempted && token && lastActivitySessionToken && token !== lastActivitySessionToken)
        renewalAttempted = true
      lastActivitySessionToken = token
      const nextQuery: Record<string, string> = {}
      if (getAuthTransport() === 'token' && token) nextQuery[CIVUP_ACTIVITY_SESSION_QUERY_PARAM] = token
      if (sessionAccessToken) nextQuery.accessToken = sessionAccessToken
      return nextQuery
    } catch (error) {
      if (isActive()) {
        relayDevLog('error', 'Socket Activity session renewal failed', error)
        onAuthError()
      }
      // Closing the wrapper prevents PartySocket from constructing a WebSocket
      // after this asynchronous query settles, including cancellation mid-renewal.
      return {}
    }
  }

  function refresh(): boolean {
    if (isDesktop()) return false
    if (!isActive() || getAuthTransport() !== 'token' || renewalAttempted || !shouldRetry()) return false
    renewalAttempted = true
    const startedEpisode = episode
    recoveryInFlight = refreshActivitySession(lastActivitySessionToken)
      .then(token => {
        if (!isCurrentEpisode(startedEpisode)) return
        if (!token) {
          onAuthError()
          return
        }
      })
      .catch(error => {
        if (!isCurrentEpisode(startedEpisode)) return
        relayDevLog('error', 'Socket Activity session rejection recovery failed', error)
        onAuthError()
      })
    return true
  }

  function probe() {
    if (isDesktop()) return
    if (!isActive() || getAuthTransport() !== 'token' || probeAttempted || renewalAttempted) return
    probeAttempted = true
    const startedEpisode = episode
    const rejectedToken = getActivitySessionToken()
    const controller = new AbortController()
    probeController = controller
    // WebSocket upgrade failures hide their HTTP status. This protected GET only
    // renews OAuth when the Activity guard marks a rejected session; ordinary
    // network failures, successful probes and unmarked 401s never force renewal.
    const aborted = new Promise<void>(resolve =>
      controller.signal.addEventListener('abort', () => resolve(), { once: true }),
    )
    const timeout = setTimeout(() => controller.abort(), SOCKET_AUTH_PROBE_TIMEOUT_MS)
    recoveryInFlight = Promise.race([
      activityApiGet('/api/activity/identity', { cache: 'no-store', signal: controller.signal }),
      aborted,
    ])
      .then(() => {
        if (!isCurrentEpisode(startedEpisode)) return
        const token = getActivitySessionToken()
        if (token && token !== rejectedToken) renewalAttempted = true
      })
      .catch(error => {
        if (!isCurrentEpisode(startedEpisode) || controller.signal.aborted) return
        relayDevLog('warn', 'Socket Activity session probe failed', error)
        if (error instanceof ApiError && error.status === 401 && !getActivitySessionToken()) onAuthError()
      })
      .finally(() => {
        clearTimeout(timeout)
        if (probeController === controller) probeController = null
      })
  }

  function opened() {
    episode += 1
    probeController?.abort()
    probeController = null
    recoveryInFlight = null
  }

  function authenticated() {
    // An upgrade can open and immediately close with 4401. Only session data
    // confirms recovery, preventing repeated OAuth exchanges for rejected tokens.
    renewalAttempted = false
    probeAttempted = false
  }

  function stop() {
    stopped = true
    episode += 1
    probeController?.abort()
    probeController = null
    recoveryInFlight = null
  }

  return { query, shouldRetry, refresh, probe, opened, authenticated, stop }
}

function stopSocketReconnects(currentSocket: ClientSocket, reason: string): void {
  currentSocket.close(1000, reason)
}

export function isFatalSocketClose(code: number): boolean {
  return code >= SOCKET_FATAL_CLOSE_MIN && code < SOCKET_FATAL_CLOSE_MAX
}
