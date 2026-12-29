import type { LobbySnapshot, SelectedSessionStateChange } from '../stores/connection-store'
import type { GameMode, GameSettingsAgreement } from '@civup/game'
import type { SessionDiscoveryPage, SessionStateSnapshot, SessionSummary, VoiceSessionView } from '@civup/session'
import { createSignal } from 'solid-js'
import { ApiError } from '@civup/utils'

const validationMessages = {
  'This lobby is full.': 'lobby_full',
  'This lobby is closed.': 'lobby_join_denied',
  'This lobby is private.': 'lobby_join_denied',
  'The draft already started. You cannot join this lobby.': 'draft_started',
  'Finish or cancel your current draft before creating another lobby.': 'finish_current_draft',
  'Leave or cancel your current lobby before creating another one.': 'leave_current_lobby',
} as const

export interface SelectedMatch extends SessionStateSnapshot {
  lobby: LobbySnapshot | null
  socketPath: string
  sessionAccessToken: string | null
}
export interface MatchServices {
  get: <T>(path: string) => Promise<T>
  post: <T>(path: string, body: unknown) => Promise<T>
  resolveSessionId: (id: string) => Promise<string>
  connect: (match: SelectedMatch, change: (event: SelectedSessionStateChange) => void) => void
  disconnect: () => void
  readHint: (playerId: string) => string | null
  writeHint: (playerId: string, sessionId: string | null) => void
}
export interface MatchNavigation {
  sessionId: string
  /** Recheck immediately before navigation; ownership can change after the promise resolves. */
  isCurrent: () => boolean
}
export interface PendingLobbyCreate {
  mode: GameMode
  playType: 'normal' | 'ranked'
  status: 'submitting' | 'uncertain' | 'created'
}
interface CreateRequest {
  actor: string
  accountId: string
  json: string
  intent: PendingLobbyCreate
  sessionId: string | null
  running: boolean
}

/** One owner per shell. Route changes do not create another transport or trust a saved roster. */
export function createMatchController(services: MatchServices) {
  const [selected, setSelected] = createSignal<SelectedMatch | null>(null)
  /** The player whose lobbies and matches can be read now. `account()` can be set a moment earlier. */
  const [user, setUser] = createSignal<{ playerId: string; accountId: string } | null>(null)
  const [voice, setVoice] = createSignal<VoiceSessionView | null>(null)
  const [voiceSelection, setVoiceSelection] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  const [failureMessage, setFailureMessage] = createSignal<
    (typeof validationMessages)[keyof typeof validationMessages] | 'match_action_failed'
  >('match_action_failed')
  const [signInRequired, setSignInRequired] = createSignal(false)
  const [page, setPage] = createSignal<SessionDiscoveryPage>({ sessions: [], nextCursor: null })
  const [discovering, setDiscovering] = createSignal(false)
  const [discoveryFailed, setDiscoveryFailed] = createSignal(false)
  const [discovered, setDiscovered] = createSignal(false)
  const [autoStart, setAutoStart] = createSignal(false)
  const [pendingCreate, setPendingCreate] = createSignal<PendingLobbyCreate | null>(null)
  let playerId: string | null = null
  let accountId: string | null = null
  let version = 0
  let discoveryVersion = 0
  let connected: string | null = null
  let current: SelectedMatch | null = null
  let createRequest: CreateRequest | null = null
  let voiceInterest: string | null = null
  let voicePinned = false
  let currentVoice: VoiceSessionView | null = null
  let pendingVoiceSelection: {
    actor: string | null
    owner: string | null
    resume: () => Promise<MatchNavigation | null>
    isCurrent: () => boolean
  } | null = null

  function needsVoiceChoice(id: string | null, resume: () => Promise<MatchNavigation | null>, isCurrent = () => true) {
    if (!voicePinned || !voiceInterest || id === voiceInterest || (id !== null && id === current?.session.matchId))
      return false
    pendingVoiceSelection = { actor: playerId, owner: accountId, resume, isCurrent }
    setVoiceSelection(true)
    return true
  }

  function clear() {
    version++
    discoveryVersion++
    connected = null
    current = null
    createRequest = null
    voiceInterest = null
    voicePinned = false
    pendingVoiceSelection = null
    currentVoice = null
    setVoiceSelection(false)
    setVoice(null)
    setPendingCreate(null)
    services.disconnect()
    setUser(null)
    setSelected(null)
    setPage({ sessions: [], nextCursor: null })
    setDiscovered(false)
    setBusy(false)
    setDiscovering(false)
    setAutoStart(false)
  }
  function reject(error: unknown) {
    console.error('Match action failed', error)
    setFailureMessage(
      error instanceof ApiError && error.status >= 400 && error.status < 500
        ? (validationMessages[error.message as keyof typeof validationMessages] ?? 'match_action_failed')
        : 'match_action_failed',
    )
    if (error instanceof ApiError && error.status === 401) {
      if (playerId) services.writeHint(playerId, null)
      playerId = null
      accountId = null
      clear()
      setSignInRequired(true)
    } else {
      setFailed(true)
    }
  }
  function accept(value: SelectedMatch, request: number) {
    if (request !== version || !playerId) return
    // A late match read must not detach an already joined call's lifecycle feed.
    if (voicePinned && voiceInterest && value.session.sessionId !== voiceInterest) return
    if (current?.session.sessionId === value.session.sessionId && current.session.version > value.session.version)
      return
    if (current?.session.sessionId !== value.session.sessionId || value.session.phase === 'open') setAutoStart(false)
    if (current?.session.sessionId !== value.session.sessionId) {
      voiceInterest = null
      currentVoice = null
      setVoice(null)
    }
    current = value
    setSelected(value)
    services.writeHint(playerId, value.session.sessionId)
    const terminal =
      !value.terminalPending && (value.session.phase === 'reported' || value.session.phase === 'cancelled')
    // A successful selected-session read authorizes this lifecycle feed, not a seat.
    // Browser spectators need live venue changes even while voice is off.
    if (terminal) {
      if (connected) services.disconnect()
      connected = null
      voiceInterest = null
      voicePinned = false
    } else if (connected !== value.session.sessionId) {
      services.disconnect()
      connected = value.session.sessionId
      const id = connected
      services.connect(value, event => {
        if (connected !== id || !current || current.session.sessionId !== id) return
        if (event.type === 'voice-state') {
          if (event.voice.sessionId !== id) return
          receiveVoice(event.voice)
        } else if (event.type === 'session-state') {
          if (event.snapshot.session.sessionId !== id || event.snapshot.session.version < current.session.version)
            return
          accept(
            {
              ...current,
              ...event.snapshot,
              lobby: event.snapshot.session.phase === 'open' ? current.lobby : null,
            },
            version,
          )
        } else if (event.type === 'lobby' && event.snapshot) {
          if (current.session.phase !== 'open') return
          const lobby = event.snapshot
          if (current.lobby && lobby.revision < current.lobby.revision) return
          accept({ ...current, lobby }, version)
        } else if (event.type === 'session-started') {
          current = {
            ...current,
            lobby: null,
            session: {
              ...current.session,
              matchId: event.matchId,
              phase: current.session.phase === 'open' ? 'draft' : current.session.phase,
            },
          }
          setSelected(current)
        } else if (event.type === 'lobby' && !event.snapshot) {
          void refresh()
        }
      })
    }
  }
  async function load(id: string, request: number, isCurrent = () => true) {
    const value = await services.get<SelectedMatch>(`/api/sessions/${encodeURIComponent(id)}`)
    if (request !== version || !playerId || !isCurrent()) return null
    accept(value, request)
    return value
  }
  async function open(id: string, options: { isCurrent?: () => boolean } = {}) {
    if (!playerId) {
      setSignInRequired(true)
      return
    }
    if (
      needsVoiceChoice(
        id,
        async () => {
          await open(id, options)
          return null
        },
        options.isCurrent,
      )
    )
      return
    if (
      current &&
      (current.session.sessionId === id || current.session.matchId === id) &&
      connected === current.session.sessionId
    )
      return
    const request = ++version
    const actor = playerId
    const owner = accountId
    const owns = () =>
      request === version && actor === playerId && owner === accountId && (options.isCurrent?.() ?? true)
    setBusy(true)
    setFailed(false)
    try {
      try {
        await load(id, request, owns)
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 404) || !owns()) throw error
        const canonicalId = await services.resolveSessionId(id)
        if (owns()) await load(canonicalId, request, owns)
      }
    } catch (error) {
      if (owns()) reject(error)
    } finally {
      if (request === version) setBusy(false)
    }
  }
  async function refresh() {
    if (current) {
      const request = version
      try {
        await load(current.session.sessionId, request)
      } catch (error) {
        if (request === version) reject(error)
      }
    }
  }
  async function reconnect() {
    if (!current) return
    const id = current.session.sessionId
    services.disconnect()
    connected = null
    await open(id)
  }
  async function maybe<T>(path: string): Promise<T | null> {
    try {
      return await services.get<T>(path)
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null
      throw error
    }
  }
  async function restore(id: string, ownerAccountId = id) {
    if (playerId === id && accountId === ownerAccountId) return
    clear()
    playerId = id
    accountId = ownerAccountId
    setUser({ playerId, accountId })
    setSignInRequired(false)
    setFailed(false)
    const request = version
    setBusy(true)
    try {
      // Current account membership wins over a last-viewed local hint.
      const lobby = await maybe<LobbySnapshot>(`/api/lobby/user/${encodeURIComponent(id)}`)
      if (request !== version) return
      if (lobby) {
        await load(lobby.id, request)
        return
      }
      const active = await maybe<{ matchId: string }>(`/api/match/user/${encodeURIComponent(id)}`)
      if (request !== version) return
      if (active) {
        // Resolve match IDs through the existing launch resolver: they need not be session IDs.
        const sessionId = await services.resolveSessionId(active.matchId)
        if (request !== version) return
        await load(sessionId, request)
        return
      }
      const hint = services.readHint(id)
      if (!hint) return
      const previous = await maybe<SelectedMatch>(`/api/sessions/${encodeURIComponent(hint)}`)
      if (request !== version) return
      // A saved viewing choice is not membership in someone else's open lobby.
      if (previous && (previous.session.hostId === id || previous.roster.some(member => member.playerId === id)))
        accept(previous, request)
      else services.writeHint(id, null)
    } catch (error) {
      if (request === version) reject(error)
    } finally {
      if (request === version) setBusy(false)
    }
  }
  async function fetchLobbies(mode: GameMode | undefined, running: boolean, cursor?: string | null, limit = 25) {
    const query = new URLSearchParams({ limit: String(limit) })
    if (mode) query.set('mode', mode === '4v4' ? '4v4,5v5,6v6' : mode)
    if (cursor) query.set('cursor', cursor)
    else if (running) query.set('running', '1')
    const get = () => services.get<SessionDiscoveryPage>(`/api/sessions?${query}`)
    try {
      return await get()
    } catch (error) {
      if (mode !== '4v4' || !(error instanceof ApiError) || error.status !== 400) throw error
      // Older servers only understand single modes. Keep their cursor while filtering each open page.
      query.delete('mode')
      query.delete('running')
      const value = await get()
      return { ...value, sessions: value.sessions.filter(entry => ['4v4', '5v5', '6v6'].includes(entry.mode)) }
    }
  }
  async function discover(mode?: GameMode, { more = false, running = false } = {}) {
    if (!playerId) return
    const request = ++discoveryVersion
    setDiscovering(true)
    setDiscoveryFailed(false)
    try {
      const value = await fetchLobbies(mode, running, more ? page().nextCursor : null)
      if (request !== discoveryVersion) return
      setPage(previous =>
        more ? { ...value, running: previous.running, sessions: [...previous.sessions, ...value.sessions] } : value,
      )
      setDiscovered(true)
    } catch (error) {
      if (request === discoveryVersion) {
        console.error('Lobby discovery failed', error)
        setDiscoveryFailed(true)
        if (error instanceof ApiError && error.status === 401) reject(error)
      }
    } finally {
      if (request === discoveryVersion) setDiscovering(false)
    }
  }
  async function refreshLobbies(mode?: GameMode, running = false) {
    if (!playerId || discovering()) return
    const request = ++discoveryVersion
    try {
      const value = await fetchLobbies(mode, running, null, page().sessions.length > 25 ? 50 : 25)
      if (request !== discoveryVersion) return
      // An unchanged list keeps its cards, so focus and hover survive.
      if (JSON.stringify(value) !== JSON.stringify(page())) setPage(value)
      setDiscovered(true)
      setDiscoveryFailed(false)
    } catch (error) {
      if (request === discoveryVersion && error instanceof ApiError && error.status === 401) reject(error)
    }
  }
  function updateCreate(receipt: CreateRequest, status: PendingLobbyCreate['status']) {
    if (createRequest !== receipt || playerId !== receipt.actor || accountId !== receipt.accountId) return
    receipt.intent = { ...receipt.intent, status }
    setPendingCreate(receipt.intent)
  }
  async function sendCreate(receipt: CreateRequest): Promise<MatchNavigation | null> {
    if (!playerId || busy() || receipt.running || receipt.actor !== playerId || receipt.accountId !== accountId)
      return null
    receipt.running = true
    const request = ++version
    const owns = () => request === version && playerId === receipt.actor && accountId === receipt.accountId
    setBusy(true)
    setFailed(false)
    try {
      if (!receipt.sessionId) {
        const value = await services.post<{ session: SessionSummary }>('/api/sessions', JSON.parse(receipt.json))
        receipt.sessionId = value.session.sessionId
        updateCreate(receipt, 'created')
        if (!owns()) return null
      }
      await load(receipt.sessionId, request)
      if (!owns()) return null
      createRequest = null
      setPendingCreate(null)
      const sessionId = receipt.sessionId
      return { sessionId, isCurrent: () => owns() && current?.session.sessionId === sessionId }
    } catch (error) {
      if (createRequest === receipt) {
        const rejected =
          !receipt.sessionId && error instanceof ApiError && [400, 401, 403, 404, 409, 413, 422].includes(error.status)
        if (rejected && receipt.intent.status !== 'uncertain') {
          createRequest = null
          setPendingCreate(null)
        } else {
          updateCreate(receipt, receipt.sessionId ? 'created' : 'uncertain')
        }
      }
      if (owns()) reject(error)
      return null
    } finally {
      receipt.running = false
      if (owns()) setBusy(false)
    }
  }
  async function create(mode: GameMode, gameSettings?: GameSettingsAgreement, options: { closed?: boolean } = {}) {
    // An uncertain command can only be repeated through the explicit original-intent retry.
    if (!playerId || !accountId || busy() || createRequest) return null
    const requestedSettings = gameSettings ? structuredClone(gameSettings) : undefined
    if (needsVoiceChoice(null, () => create(mode, requestedSettings, options))) return null
    const receipt: CreateRequest = {
      actor: playerId,
      accountId,
      json: JSON.stringify({
        mode,
        requestId: crypto.randomUUID(),
        gameSettings,
        ...(options.closed ? { closed: true } : {}),
      }),
      intent: { mode, playType: gameSettings?.playType ?? 'normal', status: 'submitting' },
      sessionId: null,
      running: false,
    }
    createRequest = receipt
    setPendingCreate(receipt.intent)
    return sendCreate(receipt)
  }
  async function retryCreate() {
    return createRequest ? sendCreate(createRequest) : null
  }
  async function join(id: string, targetSlot?: number) {
    if (!playerId || busy()) return false
    if (
      needsVoiceChoice(id, async () => {
        if (!(await join(id, targetSlot))) return null
        return { sessionId: id, isCurrent: () => current?.session.sessionId === id }
      })
    )
      return false
    const request = ++version
    const actor = playerId
    const owner = accountId
    const owns = () => request === version && playerId === actor && accountId === owner
    setBusy(true)
    setFailed(false)
    try {
      await services.post(`/api/sessions/${encodeURIComponent(id)}/join`, { targetSlot })
      if (!owns()) return false
      await load(id, request)
      return owns()
    } catch (error) {
      if (request === version) reject(error)
      return false
    } finally {
      if (request === version) setBusy(false)
    }
  }
  function signOut() {
    if (playerId) services.writeHint(playerId, null)
    playerId = null
    accountId = null
    createRequest = null
    clear()
  }
  function suspend() {
    playerId = null
    accountId = null
    clear()
  }
  function receiveVoice(value: VoiceSessionView) {
    if (value.sessionId !== current?.session.sessionId) return
    if (currentVoice && currentVoice.revision > value.revision) return
    currentVoice = value
    setVoice(value)
  }
  function setVoiceInterest(id: string | null, pinned = false) {
    if (id && (current?.session.sessionId !== id || busy())) return false
    if (
      id &&
      !current?.terminalPending &&
      (current?.session.phase === 'reported' || current?.session.phase === 'cancelled')
    )
      return false
    if (voiceInterest === id && voicePinned === (!!id && pinned)) return true
    voiceInterest = id
    voicePinned = !!id && pinned
    if (current) accept(current, version)
    return true
  }
  async function confirmVoiceSelection(leave: () => Promise<boolean>) {
    const choice = pendingVoiceSelection
    if (!choice || choice.actor !== playerId || choice.owner !== accountId || !(await leave())) return null
    if (choice !== pendingVoiceSelection || choice.actor !== playerId || choice.owner !== accountId) return null
    voicePinned = false
    pendingVoiceSelection = null
    setVoiceSelection(false)
    if (!choice.isCurrent()) return null
    voiceInterest = null
    return choice.resume()
  }
  return {
    user,
    voice,
    receiveVoice,
    setVoiceInterest,
    voiceSelection,
    confirmVoiceSelection,
    cancelVoiceSelection: () => {
      pendingVoiceSelection = null
      setVoiceSelection(false)
    },
    pendingCreate,
    retryCreate,
    isMember: (id: string) => {
      const value = selected()
      return (
        !!playerId &&
        value?.session.sessionId === id &&
        (value.session.hostId === playerId || value.roster.some(member => member.playerId === playerId))
      )
    },
    autoStart,
    started: () => setAutoStart(true),
    selected,
    busy,
    failed,
    failureMessage,
    signInRequired,
    page,
    discovering,
    discoveryFailed,
    discovered,
    restore,
    open,
    refresh,
    reconnect,
    discover,
    refreshLobbies,
    create,
    join,
    signOut,
    suspend,
    dispose: clear,
  }
}
export type MatchController = ReturnType<typeof createMatchController>
