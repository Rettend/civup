import type {
  ActivityLaunchSnapshot,
  ActivityOverviewSnapshot,
  ActivityTargetOption,
  LobbySnapshot,
} from '../src/client/stores'
import type { SessionStateSnapshot } from '@civup/session'
import type { Page, Route, WebSocketRoute } from '@playwright/test'
import { expect } from '@playwright/test'

declare global {
  interface Window {
    /** Set by the live harness: changes what the page reports about its visibility and focus. */
    liveSetPage?: (next: { visibility?: DocumentVisibilityState; focused?: boolean; event?: string }) => void
  }
}

export const LIVE_CHANNEL = 'live-channel'
export const LIVE_LOBBY = 'live-lobby'
export const livePlayers = {
  host: { playerId: 'live-host', displayName: 'Hana Host' },
  member: { playerId: 'live-member', displayName: 'Milo Member' },
  guest: { playerId: 'live-guest', displayName: 'Gus Guest' },
} as const
export type LiveViewer = keyof typeof livePlayers

export interface LiveBotOptions {
  viewer: LiveViewer
  /** How long the bot takes to answer each lobby change. */
  delayMs: number
  features: 'on' | 'off'
  /** Returns an error message for a change the bot should refuse. */
  reject?: (change: LiveChange) => string | null
}

/** The bot's answer to a change whose lobby changed while it was saving. */
export const LOBBY_CHANGED_ERROR = 'Someone else changed the lobby at the same time. Check the lobby and try again.'

export type LiveSocketKind = 'session' | 'activity'

interface LiveSocket {
  kind: LiveSocketKind
  route: WebSocketRoute
  /** A silent socket stays open but delivers nothing, like a connection that dropped without closing. */
  silent: boolean
}

export interface LiveChange {
  path: string
  body: Record<string, unknown>
  at: number
}

/**
 * Opens the real Activity (ActivityShell and the lobby route) against a fake bot that answers with the bot's HTTP
 * responses and its session and activity socket messages.
 */
export async function openLiveLobby(page: Page, options: LiveBotOptions) {
  const viewer = livePlayers[options.viewer]
  const start = Date.now()
  let lobby = initialLobby()
  const sessionSockets = new Set<WebSocketRoute>()
  const activitySockets = new Set<WebSocketRoute>()
  const liveSockets = new Set<LiveSocket>()
  const socketOpens: { kind: LiveSocketKind; at: number }[] = []
  const socketFrames: { kind: LiveSocketKind; at: number; data: string }[] = []
  const launchRequests: number[] = []
  const requests: { method: string; path: string; at: number }[] = []
  let refuseSockets = false
  const changes: LiveChange[] = []
  const answered: LiveChange[] = []
  const unhandled = new Set<string>()
  const log: string[] = []
  const stamp = () => `${String(Date.now() - start).padStart(5)}ms`

  page.on('console', message => {
    if (message.type() === 'error' || message.type() === 'warning')
      log.push(`${stamp()} ${message.type()}: ${message.text()}`)
  })

  const isSilent = (route: WebSocketRoute) => [...liveSockets].some(socket => socket.route === route && socket.silent)
  const broadcast = () => {
    const sessionState = JSON.stringify({ type: 'session-state', snapshot: sessionStateOf(lobby) })
    const lobbyMessage = JSON.stringify({ type: 'lobby', lobbyId: lobby.id, snapshot: lobby })
    for (const socket of sessionSockets) {
      if (isSilent(socket)) continue
      socket.send(sessionState)
      socket.send(lobbyMessage)
    }
    const overview = JSON.stringify({ type: 'overview', snapshot: overviewOf(lobby) })
    for (const socket of activitySockets) {
      if (isSilent(socket)) continue
      socket.send(overview)
      socket.send(lobbyMessage)
    }
    log.push(`${stamp()} broadcast revision ${lobby.revision}`)
  }

  await page.addInitScript(
    launch => {
      window.galleryDiscord = launch
      sessionStorage.clear()
      localStorage.clear()
    },
    { userId: viewer.playerId, displayName: viewer.displayName, channelId: LIVE_CHANNEL },
  )
  // Lets a test hide, show, blur and focus the page the way Discord does, without a real window manager.
  await page.addInitScript(() => {
    let visibility: DocumentVisibilityState = 'visible'
    let focused = true
    Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => visibility })
    Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => visibility === 'hidden' })
    Document.prototype.hasFocus = () => focused
    window.liveSetPage = next => {
      if (next.focused === false && focused) {
        focused = false
        window.dispatchEvent(new FocusEvent('blur'))
      }
      if (next.visibility && next.visibility !== visibility) {
        visibility = next.visibility
        document.dispatchEvent(new Event('visibilitychange'))
      }
      if (next.focused === true && !focused) {
        focused = true
        window.dispatchEvent(new FocusEvent('focus'))
      }
      if (next.event) window.dispatchEvent(new Event(next.event))
    }
  })

  await page.routeWebSocket(/\/api\/parties\/(session|activity)\//, socket => {
    const url = new URL(socket.url())
    const kind: LiveSocketKind = url.pathname.includes('/parties/session/') ? 'session' : 'activity'
    socketOpens.push({ kind, at: Date.now() - start })
    log.push(`${stamp()} ${kind} socket opened`)
    if (refuseSockets) {
      socket.close({ code: 1011, reason: 'Unavailable' })
      return
    }
    const live: LiveSocket = { kind, route: socket, silent: false }
    liveSockets.add(live)
    // Playwright keeps one close handler per socket.
    socket.onClose(() => {
      liveSockets.delete(live)
      sessionSockets.delete(socket)
      activitySockets.delete(socket)
    })
    socket.onMessage(message => {
      socketFrames.push({ kind, at: Date.now() - start, data: typeof message === 'string' ? message : '(binary)' })
    })
    if (kind === 'session') {
      sessionSockets.add(socket)
      // An open lobby connection receives the lobby, then the selected session's state.
      socket.send(JSON.stringify({ type: 'lobby', lobbyId: lobby.id, snapshot: lobby }))
      socket.send(JSON.stringify({ type: 'session-state', snapshot: sessionStateOf(lobby) }))
    } else {
      activitySockets.add(socket)
      socket.send(JSON.stringify({ type: 'overview', snapshot: overviewOf(lobby) }))
    }
  })

  // The session runtime broadcasts before the request returns; the Activity feed and voice updates can follow it.
  // Like the bot, a change is checked against the lobby as it was when the change arrived. If another change saved
  // in the meantime, the session refuses the stale write.
  const commit = async (route: Route, change: LiveChange, apply: () => unknown) => {
    changes.push(change)
    const readRevision = lobby.revision
    log.push(`${stamp()} request ${change.path} ${JSON.stringify(change.body)}`)
    await new Promise(resolve => setTimeout(resolve, options.delayMs))
    const refusal = lobby.revision !== readRevision ? LOBBY_CHANGED_ERROR : (options.reject?.(change) ?? null)
    if (refusal) {
      await route.fulfill({ status: 409, json: { error: refusal } }).catch(() => {})
    } else {
      lobby = { ...lobby, revision: lobby.revision + 1 }
      const response = apply()
      broadcast()
      await route.fulfill({ json: response }).catch(() => {})
      setTimeout(broadcast, 150)
    }
    answered.push(change)
    log.push(`${stamp()} answered ${change.path}${refusal ? ' with an error' : ''}`)
  }

  await page.route('**/api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const body = (request.postDataJSON() ?? {}) as Record<string, unknown>
    requests.push({ method: request.method(), path, at: Date.now() - start })
    if (path.startsWith('/api/activity/launch/')) {
      launchRequests.push(Date.now() - start)
      return route.fulfill({ json: launchOf(lobby, viewer.playerId) })
    }
    if (path === '/api/public/activity-features') return route.fulfill({ json: { enabled: options.features === 'on' } })
    if (path === '/api/activity/identity') return route.fulfill({ json: { userId: viewer.playerId } })
    if (path.startsWith('/api/lobby-ranks/'))
      return route.fulfill({
        json: { options: [{ tier: 'tier3', rank: 3, roleId: null, label: 'Gladiator', color: null }] },
      })
    if (path === '/api/activity/admin/capabilities' || path === '/api/dev-log' || path.endsWith('/fill-test'))
      return route.fulfill({ status: 404, json: { error: 'Not found' } })
    const change: LiveChange = { path, body, at: Date.now() - start }
    if (path === `/api/lobby/${lobby.mode}/place`) {
      return commit(route, change, () => {
        const playerId = (body.playerId as string | undefined) ?? (body.userId as string)
        const entries = lobby.entries.slice()
        const from = entries.findIndex(entry => entry?.playerId === playerId)
        const target = body.targetSlot as number
        const moving =
          from >= 0
            ? entries[from]!
            : { playerId, displayName: (body.displayName as string) ?? playerId, avatarUrl: null }
        const displaced = entries[target] ?? null
        entries[target] = moving
        if (from >= 0) entries[from] = displaced
        lobby = { ...lobby, entries, memberPlayerIds: memberIds(entries) }
        return { lobby, transferNotice: null }
      })
    }
    if (path === `/api/lobby/${lobby.mode}/remove`) {
      return commit(route, change, () => {
        const entries = lobby.entries.slice()
        entries[body.slot as number] = null
        lobby = { ...lobby, entries, memberPlayerIds: memberIds(entries) }
        return lobby
      })
    }
    if (path === `/api/lobby/${lobby.mode}/config`) {
      return commit(route, change, () => {
        const { lobbyId: _lobbyId, userId: _userId, minRole, maxRole, targetSize, steamLobbyLink, ...config } = body
        lobby = {
          ...lobby,
          minRole: minRole === undefined ? lobby.minRole : (minRole as LobbySnapshot['minRole']),
          maxRole: maxRole === undefined ? lobby.maxRole : (maxRole as LobbySnapshot['maxRole']),
          targetSize: typeof targetSize === 'number' ? targetSize : lobby.targetSize,
          steamLobbyLink: steamLobbyLink === undefined ? lobby.steamLobbyLink : (steamLobbyLink as string | null),
          draftConfig: { ...lobby.draftConfig, ...config },
        }
        return lobby
      })
    }
    unhandled.add(`${request.method()} ${path}`)
    return route.fulfill({ status: 404, json: { error: 'Not found' } })
  })

  await page.goto(`/?frame_id=live-frame&instance_id=live-instance&channel_id=${LIVE_CHANNEL}`, {
    waitUntil: 'domcontentloaded',
  })
  await expect(page.locator('[data-slot]').first()).toBeVisible({ timeout: 10_000 })
  // Ready once the lobby's session feed is connected and the seats have stopped moving into place.
  await expect.poll(() => sessionSockets.size, { timeout: 10_000 }).toBeGreaterThan(0)
  await page.locator('[data-slot]').last().click({ trial: true, timeout: 10_000 })

  return {
    get lobby() {
      return lobby
    },
    /** Every socket the Activity opened, in order, including refused ones. */
    socketOpens,
    /** Times the Activity asked for its launch snapshot over HTTP. */
    launchRequests,
    /** Every frame the Activity sent over its sockets. */
    socketFrames,
    /** Every bot API request the Activity made. */
    requests,
    /** How many sockets of this kind the Activity opened, including refused ones. */
    socketOpenCount(kind: LiveSocketKind) {
      return socketOpens.filter(socket => socket.kind === kind).length
    },
    /** Sockets of this kind the Activity still has open, including silenced ones it has not closed yet. */
    openSockets(kind: LiveSocketKind) {
      return [...liveSockets].filter(socket => socket.kind === kind).length
    },
    /** Another player joins on the server, the way a Discord button press would change the lobby. */
    joinFromDiscord(slot: number, player: { playerId: string; displayName: string }) {
      const entries = lobby.entries.slice()
      entries[slot] = { ...player, avatarUrl: null }
      lobby = { ...lobby, revision: lobby.revision + 1, entries, memberPlayerIds: memberIds(entries) }
      broadcast()
    },
    /** Keeps every current socket open but stops it from delivering anything, like a connection that died silently. */
    silenceSockets() {
      for (const socket of liveSockets) socket.silent = true
      log.push(`${stamp()} sockets silenced`)
    },
    /** Closes every current socket from the server side. */
    async closeSockets(code = 1011) {
      await Promise.all([...liveSockets].map(socket => socket.route.close({ code, reason: 'Gone' }).catch(() => {})))
      log.push(`${stamp()} sockets closed ${code}`)
    },
    /** While set, new sockets close as soon as they open, like a server that cannot be reached. */
    set refuseSockets(value: boolean) {
      refuseSockets = value
    },
    async setPage(next: { visibility?: DocumentVisibilityState; focused?: boolean; event?: 'online' | 'pageshow' }) {
      await page.evaluate(value => window.liveSetPage!(value), next)
    },
    changes,
    answered,
    unhandled,
    log,
    stamp,
    /**
     * Waits until the bot has answered every change it received and no further change follows. The Activity sends a
     * page's changes one at a time, so the next one can start just after an answer.
     */
    async settled() {
      await expect
        .poll(
          async () => {
            const count = changes.length
            if (answered.length !== count) return false
            await new Promise(resolve => setTimeout(resolve, 500))
            return changes.length === count && answered.length === count
          },
          { timeout: options.delayMs * 8 + 10_000 },
        )
        .toBe(true)
    },
  }
}

function initialLobby(): LobbySnapshot {
  const entries: LobbySnapshot['entries'] = [
    { ...livePlayers.host, avatarUrl: null },
    { ...livePlayers.member, avatarUrl: null },
    null,
    null,
    null,
    null,
    null,
    null,
  ]
  return {
    id: LIVE_LOBBY,
    revision: 1,
    mode: 'ffa',
    hostId: livePlayers.host.playerId,
    status: 'open',
    steamLobbyLink: null,
    minRole: null,
    maxRole: null,
    lobbyRank: null,
    lastArrange: null,
    memberPlayerIds: memberIds(entries),
    entries,
    minPlayers: 2,
    targetSize: 8,
    draftConfig: {
      banTimerSeconds: 60,
      pickTimerSeconds: 90,
      leaderPoolSize: null,
      leaderDataVersion: 'live',
      mapVoteEnabled: false,
      blindBans: true,
      blindPicks: false,
      simultaneousPick: false,
      permanentAlly: true,
      redDeath: false,
      dealOptionsSize: null,
      civBlitz: false,
      civBlitzOptionCount: 4,
      civBlitzExcludeBbgExpanded: true,
      randomDraft: false,
      hiddenDraft: false,
      duplicateFactions: false,
      closed: false,
    },
    tournament: null,
    repeatDraft: null,
    serverDefaults: { banTimerSeconds: 60, pickTimerSeconds: 90 },
  }
}

function memberIds(entries: LobbySnapshot['entries']) {
  return entries.flatMap(entry => (entry ? [entry.playerId] : []))
}

function players(lobby: LobbySnapshot) {
  return lobby.entries.flatMap(entry =>
    entry ? [{ playerId: entry.playerId, displayName: entry.displayName, avatarUrl: null }] : [],
  )
}

function targetOf(lobby: LobbySnapshot, viewerId: string): ActivityTargetOption {
  return {
    kind: 'lobby',
    id: lobby.id,
    lobbyId: lobby.id,
    matchId: null,
    channelId: LIVE_CHANNEL,
    mode: lobby.mode,
    status: 'open',
    participantCount: memberIds(lobby.entries).length,
    targetSize: lobby.targetSize,
    redDeath: false,
    civBlitz: false,
    isMember: memberIds(lobby.entries).includes(viewerId),
    isHost: lobby.hostId === viewerId,
    players: players(lobby),
    updatedAt: 1_000 + lobby.revision,
  }
}

function launchOf(lobby: LobbySnapshot, viewerId: string): ActivityLaunchSnapshot {
  const option = targetOf(lobby, viewerId)
  return {
    selection: {
      kind: 'lobby',
      option,
      pendingJoin: false,
      joinEligibility: { canJoin: true, blockedReason: null, pendingSlot: null },
      lobby,
    },
    options: [option],
  }
}

function overviewOf(lobby: LobbySnapshot): ActivityOverviewSnapshot {
  return {
    channelId: LIVE_CHANNEL,
    options: [
      {
        kind: 'lobby',
        id: lobby.id,
        lobbyId: lobby.id,
        matchId: null,
        channelId: LIVE_CHANNEL,
        mode: lobby.mode,
        status: 'open',
        participantCount: memberIds(lobby.entries).length,
        targetSize: lobby.targetSize,
        redDeath: false,
        civBlitz: false,
        hostId: lobby.hostId,
        memberPlayerIds: memberIds(lobby.entries),
        players: players(lobby),
        updatedAt: 1_000 + lobby.revision,
      },
    ],
  }
}

function sessionStateOf(lobby: LobbySnapshot): SessionStateSnapshot {
  return {
    terminalPending: false,
    session: {
      sessionId: lobby.id,
      matchId: null,
      phase: 'open',
      mode: 'ffa',
      hostId: lobby.hostId,
      version: lobby.revision,
      participantCount: memberIds(lobby.entries).length,
      targetSize: lobby.targetSize,
      closed: false,
      createdAt: 1_000,
      updatedAt: 1_000 + lobby.revision,
    },
    roster: lobby.entries.flatMap((entry, slotIndex) =>
      entry ? [{ playerId: entry.playerId, displayName: entry.displayName, avatarUrl: null, slotIndex }] : [],
    ),
  }
}
