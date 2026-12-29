import type { ActivityTargetDescriptor } from '../lib/activity-targets'
import type { AutosaveFolderFile } from '../lib/autosave-folder-zip'
import type { PlayerDataExportFile, PlayerDataExportState } from '../lib/player-data-export'
import type {
  ActivityLaunchSelection,
  ActivityLaunchSnapshot,
  ActivityOverviewSnapshot,
  ActivityStateChange,
  ActivityTargetOption,
  LobbyJoinEligibilitySnapshot,
  LobbySnapshot,
  LobbyStateWatch,
  SelectedSessionStateChange,
  SessionSocketTarget,
} from '../stores'
import type { ActivityState } from './activity-context'
import type { ReturnTrigger } from './route-policy'
import type { SessionStateSnapshot } from '@civup/session'
import type { JSX } from '@solidjs/web'
import { useLocation, useNavigate } from '@solidjs/router'
import { createEffect, createMemo, createSignal, lazy, Loading, onSettled, Show, untrack } from 'solid-js'
import { account, accountConfigured } from '../client/account'
import { NotificationRuntime } from '../client/notification-runtime'
import { SocialRuntime } from '../client/SocialPanel'
import { activityFetch } from '../lib/activity-request'
import {
  activityTargetOptionKey,
  activityTargetsMatch,
  filterClearedActivityTargetOptions,
  getBrokenMatchRefreshKey,
  isVisibleLobbyLive,
  resolveAutoSelectedActivityTarget,
  resolveMissingLiveTarget,
  shouldApplyActivityLaunchSnapshotRefresh,
  shouldApplyResolvedActivitySelection,
  shouldHoldAuthenticatedDraftStateForSelection,
  shouldReconnectVisibleActivityTarget,
  shouldRequestActivityTargetSelection,
} from '../lib/activity-targets'
import { fetchActivityAdminCapabilities, NO_ACTIVITY_ADMIN_CAPABILITIES } from '../lib/admin-capabilities'
import { getAutosaveUploadErrorMessage, uploadAutosaveMultipart } from '../lib/autosave-upload'
import { relayDevLog } from '../lib/dev-log'
import { reload } from '../lib/load-chunk'
import { recordStartupDiagnostic, startupStage } from '../lib/startup-diagnostics'
import {
  bootstrapBrowserChannel,
  bootstrapBrowserSession,
  BrowserLaunchValidationError,
  browserSignInUrl,
  BrowserSignInRequiredError,
} from '../platform/browser-platform'
import { bootstrapDiscordPlatform } from '../platform/discord-platform'
import { openExternalLink } from '../platform/external-links'
import {
  connectionStatus,
  connectionCloseReason,
  connectToSession,
  disconnect,
  draftStore,
  fetchActivityLaunchSnapshot,
  noteServerLobby,
  noteServerSessionPhase,
  reconnectSelectedSessionIfDown,
  resetDraft,
  selectActivityTarget,
  setAuthenticatedUser,
  setIsMiniView,
  setIsMobileLayout,
  watchLobbyState,
} from '../stores'
import { ActivityControllerContext, ActivityLoadingPage, ConnectionLostNotice } from './activity-context'
import { useActivityFeatures, useActivityFeaturesRefresh } from './activity-features'
import {
  browserChannelPath,
  browserPracticePath,
  browserSessionPath,
  parseBrowserLaunchRoute,
  parseBrowserReturnPath,
  shouldFetchOnReturn,
  shouldWatchChannelFeed,
} from './route-policy'
import { preloadDraftActivityRoute, preloadLobbyOverviewRoute, preloadLobbyWaitingRoute } from './route-preloads'

const SESSION_SOCKET_TARGET = resolveSessionSocketTarget()
const MINI_VIEW_MAX_WIDTH = 430
const MINI_VIEW_MAX_HEIGHT = 260
const MINI_VIEW_MIN_ASPECT_RATIO = 1.5
const MOBILE_LAYOUT_BREAKPOINT = 640
const AUTOSAVE_UPLOAD_ACCEPT = '.zip,application/zip,application/x-zip-compressed'
const MAX_AUTOSAVE_UPLOAD_BYTES = 512 * 1024 * 1024

type AutosaveUploadState =
  | { status: 'idle' }
  | { status: 'uploading'; fileName: string }
  | { status: 'success'; fileName: string }
  | { status: 'error'; message: string }

interface AutosaveUploadInitResponse {
  id?: string
  partSizeBytes?: number
  error?: string
}

// Loaded apart from the shell. A chunk that fails to load leaves the dock out rather than the screen blank.
const ActivityVoiceDock = lazy(() =>
  import('../client/ActivityVoiceDock').then(
    module => ({ default: module.ActivityVoiceDock }),
    () => ({ default: () => null }),
  ),
)

interface WebkitDataTransferItem {
  webkitGetAsEntry?: () => WebkitFileSystemEntry | null
}

interface WebkitFileSystemEntry {
  isFile: boolean
  isDirectory: boolean
  name: string
}

interface WebkitFileSystemFileEntry extends WebkitFileSystemEntry {
  isFile: true
  file: (success: (file: File) => void, error?: (error: DOMException) => void) => void
}

interface WebkitFileSystemDirectoryEntry extends WebkitFileSystemEntry {
  isDirectory: true
  createReader: () => WebkitFileSystemDirectoryReader
}

interface WebkitFileSystemDirectoryReader {
  readEntries: (success: (entries: WebkitFileSystemEntry[]) => void, error?: (error: DOMException) => void) => void
}

let cachedOverviewTargets: ActivityTargetOption[] = []

type LiveActivityTargetState =
  | {
      kind: 'lobby'
      id: string
      pendingJoin: boolean
    }
  | {
      kind: 'match'
      id: string
      pendingJoin: boolean
      sessionAccessToken: string | null
      steamLobbyLink: string | null
      lobbyId: string | null
      mode: string | null
      status: ActivityTargetOption['status']
    }

type LiveRoute =
  | { kind: 'root' }
  | { kind: 'overview' }
  | { kind: 'uploads' }
  | { kind: 'lobby'; id: string }
  | { kind: 'draft'; id: string }

export default function ActivityShell(props: { surface: 'web' | 'discord-embedded'; children?: JSX.Element }) {
  const navigate = useNavigate()
  const location = useLocation()
  // Each surface is a separate layout route; this shell never changes surface.
  const surface = untrack(() => props.surface)
  const activityFeatures = useActivityFeatures()
  const refreshActivityFeatures = useActivityFeaturesRefresh()
  const newFeaturesEnabled = () => activityFeatures() === true
  const canRenderRoute = () => surface === 'web' || newFeaturesEnabled() || parseLiveRoute(location.pathname) !== null
  const browserRoute = () => (surface === 'web' ? parseBrowserLaunchRoute(location.pathname) : null)
  const directBrowserSessionId = () => {
    const route = browserRoute()
    return route?.kind === 'session' ? route.sessionId : null
  }
  const browserReturnPath = () =>
    browserRoute()?.kind === 'channel' ? parseBrowserReturnPath(location.search, 'session') : null
  const browserReturnRoute = () => {
    const path = browserReturnPath()
    return path ? parseBrowserLaunchRoute(path) : null
  }
  const browserRouteKey = () => `${location.pathname}${location.search}`
  const [state, setState] = createSignal<ActivityState>({ status: 'loading' })
  const [canonicalSession, setCanonicalSession] = createSignal<SessionStateSnapshot | null>(null)
  const [availableTargets, setAvailableTargets] = createSignal<ActivityTargetOption[]>(cachedOverviewTargets)
  const [pickerBusy, setPickerBusy] = createSignal(false)
  const [pickerError, setPickerError] = createSignal<string | null>(null)
  const [lastResolvedSelection, setLastResolvedSelection] = createSignal<ActivityLaunchSelection | null>(null)
  const [fallbackOptions, setFallbackOptions] = createSignal<ActivityTargetOption[]>([])
  const [clearedTarget, setClearedTarget] = createSignal<ActivityTargetDescriptor>(null)
  const [overviewPinned, setOverviewPinned] = createSignal(false)
  const [liveOverviewSnapshot, setLiveOverviewSnapshot] = createSignal<ActivityOverviewSnapshot | null | undefined>(
    undefined,
  )
  const [liveTargetState, setLiveTargetState] = createSignal<LiveActivityTargetState | null>(null)
  const [liveLobbySnapshotVersion, setLiveLobbySnapshotVersion] = createSignal(0)
  const [autosaveDragActive, setAutosaveDragActive] = createSignal(false)
  const [autosaveUploadState, setAutosaveUploadState] = createSignal<AutosaveUploadState>({ status: 'idle' })
  const [adminCapabilities, setAdminCapabilities] = createSignal(NO_ACTIVITY_ADMIN_CAPABILITIES)
  const [playerDataExportState, setPlayerDataExportState] = createSignal<PlayerDataExportState>({ status: 'idle' })
  const [loadedBrowserRouteKey, setLoadedBrowserRouteKey] = createSignal<string | null>(null)
  // The channel feed stopped reconnecting, so the overview no longer updates until it is restarted.
  const [activityFeedStopped, setActivityFeedStopped] = createSignal(false)
  let activityWatch: LobbyStateWatch | null = null
  let activityWatchVersion = 0
  let feedStartTimer: ReturnType<typeof setTimeout> | null = null
  let lastFeedAttemptAt = Number.NEGATIVE_INFINITY
  let consecutiveFeedStarts = 0
  let selectedSessionVersion = 0
  let selectedConnection: { sessionId: string; sessionAccessToken: string | null } | null = null
  let launchSnapshotFallbackTimeout: ReturnType<typeof setTimeout> | null = null
  let autosaveUploadResetTimeout: ReturnType<typeof setTimeout> | null = null
  let autosaveFileInput: HTMLInputElement | undefined
  let autosaveFolderInput: HTMLInputElement | undefined
  let autosaveDragDepth = 0
  let activeChannelId: string | null = null
  let activeUserId: string | null = null
  let pendingTargetSelectionKey: string | null = null
  let brokenMatchRefreshKey: string | null = null
  let selectionRequestVersion = 0
  let liveStateRevision = 0
  let launchSnapshotRequestVersion = 0
  let browserRouteRequestVersion = 0
  let adminCapabilitiesRequestVersion = 0
  let playerDataExportRequestVersion = 0
  let pendingPlayerDataExport: PlayerDataExportFile | null = null
  let readyPlayerDataExportOwner: (() => boolean) | null = null
  let overviewPushSourcePath: string | null = null
  let overviewRouteShown = false
  let pendingLiveRoutePath: string | null = null
  let suppressAutoSelection = false
  let refreshInFlight: object | null = null
  let overviewRefresh: object | null = null
  // A refresh asked for while another was running; it starts once that one ends so its answer is current.
  let freshRefreshQueued = false
  // When the current state was last requested over HTTP, so quick alt-tabs share one request.
  let lastFreshSnapshotAt = Number.NEGATIVE_INFINITY
  // Discord can report a shown Activity as hidden. A focus event after that means someone is using it after all.
  let focusedWhileHidden = false
  let disposed = false
  const liveLobbySnapshots = new Map<string, LobbySnapshot>()
  const failedAutoSelectionKeys = new Set<string>()
  const autoSelectionWaits = new Map<string, { failures: number; timeout: ReturnType<typeof setTimeout> | null }>()
  let manualRequestVersion = -1

  const stopActivityWatch = (reason: string) => {
    activityWatchVersion += 1
    if (feedStartTimer !== null) clearTimeout(feedStartTimer)
    feedStartTimer = null
    clearLaunchSnapshotFallback()
    setActivityFeedStopped(false)
    activityWatch?.close(reason)
    activityWatch = null
  }

  const clearLaunchSnapshotFallback = () => {
    if (!launchSnapshotFallbackTimeout) return
    clearTimeout(launchSnapshotFallbackTimeout)
    launchSnapshotFallbackTimeout = null
  }

  const clearAutosaveUploadReset = () => {
    if (!autosaveUploadResetTimeout) return
    clearTimeout(autosaveUploadResetTimeout)
    autosaveUploadResetTimeout = null
  }

  const hasHydratedLiveActivityState = () => liveOverviewSnapshot() !== undefined

  /** Whether someone may be looking at the Activity. Hidden Activities keep no sockets and never poll. */
  const isActivityInUse = () => document.visibilityState !== 'hidden' || focusedWhileHidden

  const updateAvailableTargets = (options: ActivityTargetOption[]) => {
    cachedOverviewTargets = options
    setAvailableTargets(options)
  }

  const disconnectSelectedSession = () => {
    selectedSessionVersion += 1
    selectedConnection = null
    disconnect()
  }

  const connectSelectedSession = (sessionId: string, sessionAccessToken: string | null) => {
    if (disposed || !isActivityInUse()) return
    if (
      selectedConnection?.sessionId === sessionId &&
      selectedConnection.sessionAccessToken === sessionAccessToken &&
      ['connecting', 'reconnecting', 'connected'].includes(untrack(connectionStatus))
    )
      return
    selectedConnection = { sessionId, sessionAccessToken }
    if (untrack(canonicalSession)?.session.sessionId !== sessionId) setCanonicalSession(null)
    const requestVersion = ++selectedSessionVersion
    connectToSession(SESSION_SOCKET_TARGET, sessionId, sessionAccessToken, {
      keepAfterDraft: true,
      onStateChanged: change => {
        if (disposed || requestVersion !== selectedSessionVersion) return
        handleSelectedSessionStateChange(change)
      },
    })
  }

  const clearDraftConnection = () => {
    disconnectSelectedSession()
    setCanonicalSession(null)
    resetDraft()
  }

  const isLobbyConnectionLive = (lobbyId: string) =>
    isVisibleLobbyLive({
      visibleLobbyId: lobbyId,
      connectedSessionId: selectedConnection?.sessionId ?? null,
      connectionStatus: untrack(connectionStatus),
    })

  const isDraftConnectionInFlight = () => {
    const status = connectionStatus()
    return status === 'connecting' || status === 'reconnecting' || status === 'connected'
  }

  const readSelectionState = () => ({
    current: state(),
    canonical: canonicalSession(),
    lastSelection: lastResolvedSelection(),
    targets: availableTargets(),
    fallback: fallbackOptions(),
    cleared: clearedTarget(),
    inFlight: isDraftConnectionInFlight(),
    draft: draftStore.state ? { status: draftStore.state.status, cancelReason: draftStore.state.cancelReason } : null,
    browserRoute: browserRoute(),
    directSessionId: directBrowserSessionId(),
    pathname: location.pathname,
  })

  const shouldHoldAuthenticatedDraftState = (
    nextSelectionKind: 'lobby' | 'match' | null = null,
    selectionState = readSelectionState(),
  ) => {
    if (selectionState.current.status !== 'authenticated') return false
    return shouldHoldAuthenticatedDraftStateForSelection({
      nextSelectionKind,
      hasInFlightConnection: selectionState.inFlight,
      draftState: selectionState.draft,
    })
  }

  onSettled(() => () => {
    disposed = true
    clearAutoSelectionWaits()
    clearAutosaveUploadReset()
    browserRouteRequestVersion += 1
    selectionRequestVersion += 1
    launchSnapshotRequestVersion += 1
    liveStateRevision += 1
    adminCapabilitiesRequestVersion += 1
    playerDataExportRequestVersion += 1
    refreshInFlight = null
    pendingPlayerDataExport = null
    activeChannelId = null
    activeUserId = null
    stopActivityWatch('unmount')
    clearDraftConnection()
  })

  onSettled(() => {
    const viewport = window.visualViewport
    const syncMiniView = () => {
      const width = viewport?.width ?? window.innerWidth
      const height = viewport?.height ?? window.innerHeight
      const isLandscape = width > height
      const aspectRatio = height > 0 ? width / height : 0

      setIsMobileLayout(width < MOBILE_LAYOUT_BREAKPOINT)
      setIsMiniView(
        isLandscape &&
          width <= MINI_VIEW_MAX_WIDTH &&
          height <= MINI_VIEW_MAX_HEIGHT &&
          aspectRatio >= MINI_VIEW_MIN_ASPECT_RATIO,
      )
    }

    syncMiniView()
    window.addEventListener('resize', syncMiniView)
    viewport?.addEventListener('resize', syncMiniView)

    return () => {
      window.removeEventListener('resize', syncMiniView)
      viewport?.removeEventListener('resize', syncMiniView)
    }
  })

  onSettled(() => {
    if (surface === 'web') return
    const handleDragEnter = (event: DragEvent) => {
      if (!isFileDrag(event)) return
      event.preventDefault()
      autosaveDragDepth += 1
      setAutosaveDragActive(true)
    }

    const handleDragOver = (event: DragEvent) => {
      if (!isFileDrag(event)) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
      setAutosaveDragActive(true)
    }

    const handleDragLeave = (event: DragEvent) => {
      if (!isFileDrag(event)) return
      autosaveDragDepth = Math.max(0, autosaveDragDepth - 1)
      if (autosaveDragDepth === 0) setAutosaveDragActive(false)
    }

    const handleDrop = (event: DragEvent) => {
      if (!isFileDrag(event)) return
      event.preventDefault()
      autosaveDragDepth = 0
      setAutosaveDragActive(false)

      void handleAutosaveDrop(event.dataTransfer)
    }

    window.addEventListener('dragenter', handleDragEnter)
    window.addEventListener('dragover', handleDragOver)
    window.addEventListener('dragleave', handleDragLeave)
    window.addEventListener('drop', handleDrop)

    return () => {
      window.removeEventListener('dragenter', handleDragEnter)
      window.removeEventListener('dragover', handleDragOver)
      window.removeEventListener('dragleave', handleDragLeave)
      window.removeEventListener('drop', handleDrop)
    }
  })

  const currentTargetKey = () => {
    const current = state()
    if (current.status === 'lobby-waiting') return activityTargetOptionKey({ kind: 'lobby', id: current.lobby.id })
    if (current.status === 'authenticated') return activityTargetOptionKey({ kind: 'match', id: current.matchId })
    const lastSelection = lastResolvedSelection()
    if (!lastSelection) return null
    return activityTargetOptionKey(lastSelection.option)
  }

  const visibleTargetOptions = (options: readonly ActivityTargetOption[]) =>
    filterClearedActivityTargetOptions(options, clearedTarget())

  const targetStateFromSelection = (selection: ActivityLaunchSelection): LiveActivityTargetState => {
    if (selection.kind === 'lobby') {
      return {
        kind: 'lobby',
        id: selection.option.id,
        pendingJoin: selection.pendingJoin,
      }
    }

    return {
      kind: 'match',
      id: selection.matchId,
      pendingJoin: false,
      sessionAccessToken: selection.sessionAccessToken,
      steamLobbyLink: selection.steamLobbyLink,
      lobbyId: selection.lobbyId ?? selection.option.lobbyId,
      mode: selection.mode ?? selection.option.mode,
      status: selection.option.status,
    }
  }

  const resolveMatchSelectionOption = (
    matchId: string,
    lobbyId: string | null,
    lobbyMode: string | null,
    selectionState = readSelectionState(),
  ): ActivityTargetOption => {
    const resolved =
      selectionState.targets.find(option => option.kind === 'match' && option.id === matchId) ??
      selectionState.fallback.find(option => option.kind === 'match' && option.id === matchId)
    if (resolved) return resolved

    const lastSelection = selectionState.lastSelection
    if (lastSelection?.kind === 'match' && lastSelection.matchId === matchId) {
      return lastSelection.option
    }

    return {
      kind: 'match',
      id: matchId,
      lobbyId: lobbyId ?? '',
      matchId,
      channelId: activeChannelId ?? '',
      mode: lobbyMode ?? '1v1',
      status: 'drafting',
      participantCount: 0,
      targetSize: 0,
      redDeath: false,
      civBlitz: false,
      isMember: true,
      isHost: false,
      updatedAt: Date.now(),
    }
  }

  const transitionToDraft = (
    matchId: string,
    autoStart: boolean,
    steamLobbyLink: string | null,
    sessionAccessToken: string | null,
    lobbyContext?: {
      lobbyId: string | null
      lobbyMode: string | null
      reported?: boolean
    },
    selectionState = readSelectionState(),
  ) => {
    if (disposed) return
    setPickerError(null)

    const current = selectionState.current
    const nextAutoStart =
      current.status === 'authenticated' && current.matchId === matchId ? current.autoStart || autoStart : autoStart
    const isSameMatch = current.status === 'authenticated' && current.matchId === matchId
    const hasTerminalDraft = selectionState.draft?.status === 'complete' || selectionState.draft?.status === 'cancelled'
    const nextLobbyId =
      lobbyContext?.lobbyId ??
      (current.status === 'lobby-waiting'
        ? current.lobby.id
        : current.status === 'authenticated'
          ? current.lobbyId
          : null)
    const nextLobbyMode =
      lobbyContext?.lobbyMode ??
      (current.status === 'lobby-waiting'
        ? current.lobby.mode
        : current.status === 'authenticated'
          ? current.lobbyMode
          : null)
    const canonical = selectionState.canonical
    const selectedCanonical =
      canonical && (canonical.session.matchId === matchId || canonical.session.sessionId === nextLobbyId)
        ? canonical
        : null
    const retainCanonical =
      selectedCanonical &&
      (selectedCanonical.terminalPending ||
        (selectedCanonical.session.phase !== 'reported' && selectedCanonical.session.phase !== 'cancelled'))
    const nextReported = selectedCanonical?.session.phase === 'reported' || lobbyContext?.reported === true

    const previousSelection = selectionState.lastSelection
    if (previousSelection?.kind !== 'match' || previousSelection.matchId !== matchId) {
      setLastResolvedSelection({
        kind: 'match',
        option: resolveMatchSelectionOption(matchId, nextLobbyId, nextLobbyMode, selectionState),
        matchId,
        steamLobbyLink,
        sessionAccessToken,
        lobbyId: nextLobbyId,
        mode: nextLobbyMode,
      })
    }

    setState({
      status: 'authenticated',
      matchId,
      autoStart: nextAutoStart,
      steamLobbyLink,
      sessionAccessToken,
      lobbyId: nextLobbyId,
      lobbyMode: nextLobbyMode,
      reported: nextReported,
    })
    if (nextReported && !selectedCanonical?.terminalPending) {
      const shouldKeepTerminalDraft = isSameMatch && hasTerminalDraft
      disconnectSelectedSession()
      if (!shouldKeepTerminalDraft) resetDraft()
      return
    }
    if (isSameMatch && (selectionState.inFlight || (hasTerminalDraft && !retainCanonical) || !isActivityInUse())) return

    if (!isSameMatch || !retainCanonical) resetDraft()
    connectSelectedSession(nextLobbyId ?? matchId, sessionAccessToken)
  }

  const handleSelectedSessionStateChange = (change: SelectedSessionStateChange) => {
    if (disposed || change.type === 'voice-state') return
    liveStateRevision += 1

    if (change.type === 'session-state') {
      const previous = canonicalSession()
      const next = change.snapshot
      if (previous?.session.sessionId === next.session.sessionId && previous.session.version > next.session.version)
        return
      setCanonicalSession(next)
      const current = state()
      if (current.status === 'authenticated' && current.matchId === next.session.matchId)
        setState({
          ...current,
          reported: next.session.phase === 'reported',
          cancelled: next.session.phase === 'cancelled',
        })
      if (!next.terminalPending && (next.session.phase === 'reported' || next.session.phase === 'cancelled')) {
        disconnectSelectedSession()
        if (current.status === 'lobby-waiting' && current.lobby.id === next.session.sessionId) {
          setLastResolvedSelection(null)
          setLiveTargetState(null)
          setClearedTarget({ kind: 'lobby', id: current.lobby.id })
          setState({ status: 'overview' })
        }
      }
      return
    }

    if (change.type === 'session-started') {
      const phase = canonicalSession()?.session.phase
      if (phase === 'active' || phase === 'swap' || phase === 'reported' || phase === 'cancelled') return
      transitionToDraft(change.matchId, true, change.steamLobbyLink, change.sessionAccessToken, {
        lobbyId: change.lobbyId,
        lobbyMode: change.mode,
      })
      return
    }

    if (change.snapshot) {
      const snapshot = change.snapshot
      const current = liveLobbySnapshots.get(snapshot.id)
      if (current && snapshot.revision < current.revision) return
      liveLobbySnapshots.set(snapshot.id, snapshot)
      setLiveLobbySnapshotVersion(version => version + 1)

      const currentState = state()
      if (
        currentState.status === 'authenticated' &&
        (currentState.matchId === snapshot.id || currentState.lobbyId === snapshot.id)
      ) {
        const currentUserId = activeUserId ?? ''
        const existingOption =
          availableTargets().find(option => option.kind === 'lobby' && option.id === snapshot.id) ?? null
        const option = existingOption ?? buildLobbyTargetOptionFromSnapshot(snapshot, currentUserId, activeChannelId)
        const options = existingOption ? availableTargets() : [...availableTargets(), option]
        const joinEligibility = resolveLiveJoinEligibility(options, option, snapshot, currentUserId)

        resetDraft()
        setLastResolvedSelection({
          kind: 'lobby',
          option,
          pendingJoin: false,
          joinEligibility,
          lobby: snapshot,
        })
        setLiveTargetState({ kind: 'lobby', id: snapshot.id, pendingJoin: false })
        setState({ status: 'lobby-waiting', lobby: snapshot, joinPending: false, joinEligibility })
        connectSelectedSession(snapshot.id, null)
        return
      }

      setState(prev => {
        if (prev.status !== 'lobby-waiting' || prev.lobby.id !== snapshot.id) return prev
        const option =
          availableTargets().find(target => target.kind === 'lobby' && target.id === snapshot.id) ??
          lastResolvedSelection()?.option
        const joinEligibility = option
          ? resolveLiveJoinEligibility(availableTargets(), option, snapshot, activeUserId ?? '')
          : prev.joinEligibility
        return { status: 'lobby-waiting', lobby: snapshot, joinPending: prev.joinPending, joinEligibility }
      })
      return
    }

    liveLobbySnapshots.delete(change.lobbyId)
    setLiveLobbySnapshotVersion(version => version + 1)
    const current = state()
    if (current.status === 'lobby-waiting' && current.lobby.id === change.lobbyId) {
      disconnectSelectedSession()
      setLastResolvedSelection(null)
      setLiveTargetState(null)
      setClearedTarget({ kind: 'lobby', id: change.lobbyId })
      setState({ status: 'overview' })
      void requestActivityLaunchSnapshotRefresh()
    }
  }

  /** Reconnects the selected lobby or draft when it should be live. Returns whether it started connecting. */
  const reconnectVisibleSelection = (): boolean => {
    const current = state()
    if (
      !shouldReconnectVisibleActivityTarget({
        appStatus: current.status,
        connectionStatus: connectionStatus(),
        draftStatus: draftStore.state?.status ?? null,
        hasOpenSwapWindow: draftStore.swapState != null,
        sessionPhase: canonicalSession()?.session.phase,
        terminalPending: canonicalSession()?.terminalPending,
      })
    ) {
      return false
    }

    if (current.status === 'authenticated') {
      connectSelectedSession(current.lobbyId ?? current.matchId, current.sessionAccessToken)
      return true
    }

    if (current.status === 'lobby-waiting') {
      connectSelectedSession(current.lobby.id, null)
      return true
    }
    return false
  }

  const applyLaunchSnapshot = (
    snapshot: ActivityLaunchSnapshot,
    autoStart = false,
    allowSelectionWhileOverview = false,
    selectionState = readSelectionState(),
  ) => {
    if (disposed) return
    const filteredSnapshot: ActivityLaunchSnapshot = {
      selection:
        snapshot.selection && activityTargetsMatch(snapshot.selection.option, selectionState.cleared)
          ? null
          : snapshot.selection,
      options: filterClearedActivityTargetOptions(snapshot.options, selectionState.cleared),
    }
    const current = selectionState.current
    updateAvailableTargets(filteredSnapshot.options)

    if (!filteredSnapshot.selection) {
      setPickerError(null)

      if (shouldHoldAuthenticatedDraftState(null, selectionState)) return
      if (current.status === 'lobby-waiting' && isLobbyConnectionLive(current.lobby.id)) return

      setLastResolvedSelection(null)
      if (current.status === 'authenticated') {
        clearDraftConnection()
      } else if (current.status === 'lobby-waiting') {
        disconnectSelectedSession()
      }

      setState({ status: 'overview' })
      return
    }

    if (
      current.status === 'authenticated' &&
      filteredSnapshot.selection.kind === 'lobby' &&
      shouldHoldAuthenticatedDraftState('lobby', selectionState)
    )
      return

    setLastResolvedSelection(filteredSnapshot.selection)

    if (
      !shouldApplyResolvedActivitySelection({
        isOverviewVisible: current.status === 'overview' || pendingLiveRoutePath === '/overview',
        allowSelectionWhileOverview,
      })
    ) {
      return
    }

    if (filteredSnapshot.selection.kind === 'lobby') {
      const nextLobby = filteredSnapshot.selection.lobby
      const joinPending = filteredSnapshot.selection.pendingJoin
      const joinEligibility = filteredSnapshot.selection.joinEligibility
      setPickerError(null)

      if (current.status === 'authenticated') {
        clearDraftConnection()
      }

      setState(prev => {
        if (prev.status !== 'lobby-waiting')
          return { status: 'lobby-waiting', lobby: nextLobby, joinPending, joinEligibility }
        const resolvedLobby = nextLobby.revision < prev.lobby.revision ? prev.lobby : nextLobby
        if (
          isSameLobbySnapshot(prev.lobby, resolvedLobby) &&
          prev.joinPending === joinPending &&
          prev.joinEligibility.canJoin === joinEligibility.canJoin &&
          prev.joinEligibility.blockedReason === joinEligibility.blockedReason &&
          prev.joinEligibility.pendingSlot === joinEligibility.pendingSlot
        ) {
          return prev
        }
        return { status: 'lobby-waiting', lobby: resolvedLobby, joinPending, joinEligibility }
      })
      // The resolved selection supplies the authorized lobby ID. Open lobbies
      // use the existing account/Activity authentication, with no draft token.
      connectSelectedSession(nextLobby.id, null)
      return
    }

    if (filteredSnapshot.selection.option.reported === true) {
      if (
        current.status === 'authenticated' &&
        current.matchId === filteredSnapshot.selection.matchId &&
        selectionState.draft?.status === 'complete'
      ) {
        if (!current.reported) setState({ ...current, reported: true })
        return
      }
      transitionToDraft(
        filteredSnapshot.selection.matchId,
        autoStart,
        filteredSnapshot.selection.steamLobbyLink,
        filteredSnapshot.selection.sessionAccessToken,
        {
          lobbyId: filteredSnapshot.selection.lobbyId ?? filteredSnapshot.selection.option.lobbyId,
          lobbyMode: filteredSnapshot.selection.mode ?? filteredSnapshot.selection.option.mode,
          reported: true,
        },
        selectionState,
      )
      return
    }

    transitionToDraft(
      filteredSnapshot.selection.matchId,
      autoStart,
      filteredSnapshot.selection.steamLobbyLink,
      filteredSnapshot.selection.sessionAccessToken,
      {
        lobbyId: filteredSnapshot.selection.lobbyId ?? filteredSnapshot.selection.option.lobbyId,
        lobbyMode: filteredSnapshot.selection.mode ?? filteredSnapshot.selection.option.mode,
      },
      selectionState,
    )
  }

  const hydrateActivityLaunchSnapshot = (snapshot: ActivityLaunchSnapshot, allowSelectionWhileOverview = false) => {
    const filteredSnapshot: ActivityLaunchSnapshot = {
      selection:
        snapshot.selection && activityTargetsMatch(snapshot.selection.option, clearedTarget())
          ? null
          : snapshot.selection,
      options: visibleTargetOptions(snapshot.options),
    }

    setFallbackOptions(filteredSnapshot.options)
    if (filteredSnapshot.selection) setLiveTargetState(targetStateFromSelection(filteredSnapshot.selection))
    if (filteredSnapshot.selection?.kind === 'lobby') {
      liveLobbySnapshots.set(filteredSnapshot.selection.lobby.id, filteredSnapshot.selection.lobby)
      setLiveLobbySnapshotVersion(version => version + 1)
    }
    applyLaunchSnapshot(filteredSnapshot, false, allowSelectionWhileOverview)
  }

  const refreshActivityLaunchSnapshot = async (channelId: string, userId: string, route = browserRoute()) => {
    if (disposed) return
    const requestVersion = ++launchSnapshotRequestVersion
    const routeRequestVersion = browserRouteRequestVersion
    const liveStateRevisionAtStart = liveStateRevision
    const initialLoad = untrack(state).status === 'loading'
    const refreshRequestAtStart = refreshInFlight
    lastFreshSnapshotAt = Date.now()
    if (surface === 'web' && route?.kind === 'channel') {
      const bootstrap = await bootstrapBrowserChannel(route.channelId)
      if (
        disposed ||
        requestVersion !== launchSnapshotRequestVersion ||
        routeRequestVersion !== browserRouteRequestVersion ||
        liveStateRevisionAtStart !== liveStateRevision ||
        activeChannelId !== channelId ||
        activeUserId !== userId
      )
        return
      hydrateActivityLaunchSnapshot(bootstrap.context.snapshot)
      return
    }
    let snapshot: ActivityLaunchSnapshot | null
    try {
      snapshot = initialLoad
        ? await startupStage('First lobby snapshot', async signal => {
            const initial = await fetchActivityLaunchSnapshot(channelId, userId, signal)
            if (!initial) throw new Error('Initial lobby request failed')
            return initial
          })
        : await fetchActivityLaunchSnapshot(channelId, userId)
    } catch (error) {
      recordStartupDiagnostic('First lobby snapshot', 'request failed', error)
      snapshot = null
    }

    if (snapshot && !disposed && activeChannelId === channelId && activeUserId === userId) noteServerSnapshot(snapshot)

    if (
      disposed ||
      !shouldApplyActivityLaunchSnapshotRefresh({
        requestVersion,
        latestRequestVersion: launchSnapshotRequestVersion,
        requestedChannelId: channelId,
        requestedUserId: userId,
        activeChannelId,
        activeUserId,
        hydratedLiveState: hasHydratedLiveActivityState(),
        liveStateRevisionAtStart,
        liveStateRevision,
      })
    ) {
      // Live updates arrived meanwhile, so the overview and selection stay as they are. A newer lobby revision or a
      // draft that started is still news: the socket that should have delivered it may be the one that went quiet.
      if (
        !disposed &&
        requestVersion === launchSnapshotRequestVersion &&
        activeChannelId === channelId &&
        activeUserId === userId &&
        snapshot?.selection
      ) {
        if (snapshot.selection.kind === 'lobby') acceptNewerLobbySnapshot(snapshot.selection.lobby)
        else acceptStartedDraft(snapshot.selection)
      }
      return
    }

    // The first usable screen can accept clicks before the caller's finally runs.
    // Release only this completed startup request, never a newer refresh.
    if (initialLoad && refreshInFlight === refreshRequestAtStart) refreshInFlight = null

    if (!snapshot) {
      if (state().status === 'loading') {
        setState({
          status: 'error',
          message: 'Could not load your lobby. Try again.',
          onRetry: () => {
            if (disposed || refreshInFlight || state().status !== 'error') return
            setState({ status: 'loading' })
            void requestActivityLaunchSnapshotRefresh()
          },
        })
      }
      return
    }

    hydrateActivityLaunchSnapshot(snapshot)
  }

  /**
   * Lets the open sockets compare an HTTP answer with what they delivered. One that has been open for a moment and is
   * still behind missed updates and is replaced.
   */
  const noteServerSnapshot = (snapshot: ActivityLaunchSnapshot) => {
    const selection = snapshot.selection
    if (!selection) return
    if (selection.kind === 'lobby') {
      noteServerLobby(selection.lobby)
      return
    }
    const status = selection.option.status
    if (status !== 'drafting' && status !== 'active' && status !== 'completed') return
    const lobbyId = selection.lobbyId ?? selection.option.lobbyId
    noteServerSessionPhase(
      lobbyId ? [lobbyId, selection.matchId] : [selection.matchId],
      status === 'drafting' ? 'draft' : 'active',
    )
  }

  /** Opens the draft that started from the lobby on screen, the same way a live `session-started` message would. */
  const acceptStartedDraft = (selection: Extract<ActivityLaunchSelection, { kind: 'match' }>) => {
    const current = untrack(state)
    const lobbyId = selection.lobbyId ?? selection.option.lobbyId
    if (current.status !== 'lobby-waiting' || !lobbyId || current.lobby.id !== lobbyId) return
    if (selection.option.reported === true) return
    if (activityTargetsMatch(selection.option, untrack(clearedTarget))) return
    liveStateRevision += 1
    transitionToDraft(selection.matchId, false, selection.steamLobbyLink, selection.sessionAccessToken, {
      lobbyId,
      lobbyMode: selection.mode ?? selection.option.mode,
    })
  }

  /** Shows a lobby snapshot that is newer than the one on screen, the same way a live lobby update would. */
  const acceptNewerLobbySnapshot = (snapshot: LobbySnapshot) => {
    const known = liveLobbySnapshots.get(snapshot.id)
    const current = untrack(state)
    const shown = current.status === 'lobby-waiting' && current.lobby.id === snapshot.id ? current.lobby : null
    if (!known && !shown) return
    if ((known && snapshot.revision <= known.revision) || (shown && snapshot.revision <= shown.revision)) return
    liveStateRevision += 1
    liveLobbySnapshots.set(snapshot.id, snapshot)
    setLiveLobbySnapshotVersion(version => version + 1)
    setState(prev =>
      prev.status === 'lobby-waiting' && prev.lobby.id === snapshot.id && snapshot.revision > prev.lobby.revision
        ? { ...prev, lobby: snapshot }
        : prev,
    )
  }

  /**
   * Fetches the current launch snapshot. A fresh request made while another is running waits for it and then runs,
   * so a reconnect never depends on an answer that was requested before the connection was lost.
   */
  const requestActivityLaunchSnapshotRefresh = async (route = browserRoute(), options: { fresh?: boolean } = {}) => {
    if (disposed) return
    if (options.fresh && refreshInFlight) {
      freshRefreshQueued = true
      return
    }
    try {
      await runActivityLaunchSnapshotRefresh(route)
    } finally {
      if (freshRefreshQueued && !refreshInFlight && !disposed) {
        freshRefreshQueued = false
        void requestActivityLaunchSnapshotRefresh(browserRoute(), { fresh: true })
      }
    }
  }

  const runActivityLaunchSnapshotRefresh = async (route: ReturnType<typeof browserRoute>) => {
    const directSessionId = route?.kind === 'session' ? route.sessionId : null
    if (directSessionId) {
      if (refreshInFlight) return
      const routeRequestVersion = browserRouteRequestVersion
      const requestVersion = ++launchSnapshotRequestVersion
      const liveStateRevisionAtStart = liveStateRevision
      const refreshRequest = {}
      refreshInFlight = refreshRequest
      try {
        const bootstrap = await bootstrapBrowserSession(directSessionId)
        if (
          disposed ||
          routeRequestVersion !== browserRouteRequestVersion ||
          requestVersion !== launchSnapshotRequestVersion ||
          liveStateRevisionAtStart !== liveStateRevision
        )
          return
        if (bootstrap.context.status === 'ended') {
          setState({ status: 'error', message: 'This session has ended.' })
          clearDraftConnection()
          return
        }
        hydrateActivityLaunchSnapshot(
          {
            selection: bootstrap.context.selection,
            options: [bootstrap.context.selection.option],
          },
          true,
        )
      } finally {
        if (refreshInFlight === refreshRequest) refreshInFlight = null
      }
      return
    }
    const channelId = activeChannelId
    const userId = activeUserId
    if (!channelId || !userId || refreshInFlight) return

    const refreshRequest = {}
    refreshInFlight = refreshRequest
    try {
      await refreshActivityLaunchSnapshot(channelId, userId, route)
    } finally {
      if (refreshInFlight === refreshRequest) refreshInFlight = null
    }
  }

  const navigateToSelectionFromOverview = (
    selection: ActivityLaunchSelection,
    options: { auto?: boolean } = {},
    selectionState = readSelectionState(),
  ) => {
    if (surface === 'web') {
      const sessionId =
        selection.kind === 'lobby' ? selection.lobby.id : (selection.lobbyId ?? selection.option.lobbyId)
      navigate(browserSessionPath(sessionId), { scroll: false })
      return
    }
    if (options.auto || selectionState.current.status !== 'overview') return
    if (parseLiveRoute(selectionState.pathname)?.kind !== 'overview') return

    const selectedPath = getCanonicalSelectionPath(selection)
    pendingLiveRoutePath = selectedPath
    navigate(selectedPath, { scroll: false })
  }

  const openOverview = (options: { replace?: boolean } = {}, selectionState = readSelectionState()) => {
    if (surface === 'web') {
      const channelId = activeChannelId
      if (!channelId) return
      navigate(browserChannelPath(channelId, directBrowserSessionId() ?? undefined), { scroll: false })
      return
    }

    const current = selectionState.current
    const replace = options.replace ?? false
    pendingTargetSelectionKey = null
    pendingLiveRoutePath = '/overview'
    selectionRequestVersion += 1
    setPickerBusy(false)
    setPickerError(null)
    if (!replace && selectionState.pathname !== '/overview') overviewPushSourcePath = selectionState.pathname
    setOverviewPinned(true)
    setState({ status: 'overview' })
    navigate('/overview', { replace, scroll: false })
    if (current.status === 'authenticated') {
      clearDraftConnection()
    } else if (current.status === 'lobby-waiting') {
      disconnectSelectedSession()
      resetDraft()
    } else {
      resetDraft()
    }
    const alreadyRefreshing = refreshInFlight !== null
    void requestActivityLaunchSnapshotRefresh()
    overviewRefresh = alreadyRefreshing ? null : refreshInFlight
  }

  const openPractice = () => {
    if (surface === 'web') {
      const channelId = activeChannelId
      if (!channelId) return
      const returnRoute = browserReturnRoute()
      navigate(browserPracticePath(channelId, returnRoute?.kind === 'session' ? returnRoute.sessionId : undefined), {
        scroll: false,
      })
      return
    }

    pendingTargetSelectionKey = null
    pendingLiveRoutePath = null
    selectionRequestVersion += 1
    launchSnapshotRequestVersion += 1
    setPickerBusy(false)
    setPickerError(null)
    stopActivityWatch('practice')
    clearDraftConnection()
    navigate('/practice/great-people', { scroll: false })
  }

  const openAutosaveUpload = () => {
    if (autosaveUploadState().status === 'uploading') return
    autosaveFileInput?.click()
  }

  const openAutosaveFolderUpload = () => {
    if (autosaveUploadState().status === 'uploading') return
    autosaveFolderInput?.click()
  }

  const openAutosaveCatalog = () => {
    navigate('/uploads', { scroll: false })
  }

  const canViewAutosaveCatalog = () => {
    return surface === 'discord-embedded' && adminCapabilities().autosaveCatalog
  }

  const canExportPlayerData = () => adminCapabilities().playerDataExport

  const refreshAdminCapabilities = async () => {
    const requestVersion = ++adminCapabilitiesRequestVersion
    setAdminCapabilities(NO_ACTIVITY_ADMIN_CAPABILITIES)
    const capabilities = await fetchActivityAdminCapabilities()
    if (requestVersion === adminCapabilitiesRequestVersion) setAdminCapabilities(capabilities)
  }

  const exportPlayerData = async () => {
    if (!canExportPlayerData()) return
    const currentState = playerDataExportState()
    if (currentState.status === 'loading' || currentState.status === 'estimating') return
    if (currentState.status === 'ready' && !readyPlayerDataExportOwner?.()) return
    const requestVersion = ++playerDataExportRequestVersion
    const routeKey = browserRouteKey()
    const routeVersion = browserRouteRequestVersion
    const ownsContext = () =>
      !disposed &&
      (surface !== 'web' || (browserRouteRequestVersion === routeVersion && browserRouteKey() === routeKey))
    const owns = () => ownsContext() && requestVersion === playerDataExportRequestVersion
    if (!owns()) return
    if (currentState.status === 'ready') {
      await openPlayerDataExportDownload(currentState.url, owns)
      return
    }

    const shouldEstimate =
      currentState.status === 'idle' || (currentState.status === 'error' && currentState.retry === 'estimate')
    if (shouldEstimate) {
      setPlayerDataExportState({ status: 'estimating' })
      try {
        const { fetchPlayerDataExportEstimate } = await import('../lib/player-data-export')
        if (!owns()) return
        const estimate = await fetchPlayerDataExportEstimate()
        if (owns()) setPlayerDataExportState({ status: 'estimate', estimate })
      } catch (error) {
        if (!owns()) return
        setPlayerDataExportState({
          status: 'error',
          retry: 'estimate',
          message:
            error instanceof Error && error.message.trim().length > 0
              ? error.message
              : 'Player data export estimate failed.',
        })
      }
      return
    }

    if (currentState.status !== 'estimate' && !(currentState.status === 'error' && currentState.retry === 'export'))
      return

    const existingExport = pendingPlayerDataExport
    setPlayerDataExportState(
      existingExport
        ? {
            status: 'loading',
            phase: 'workbook',
            players: existingExport.source.players.length,
            ratings: existingExport.source.ratings.length,
            matches: existingExport.source.matches.length,
            participants: existingExport.source.participants.length,
            bans: existingExport.source.bans.length,
          }
        : {
            status: 'loading',
            phase: 'players',
            players: 0,
            ratings: 0,
            matches: 0,
            participants: 0,
            bans: 0,
          },
    )

    try {
      const { createPlayerDataExport, publishPlayerDataExport } = await import('../lib/player-data-export')
      if (!owns()) return
      const result =
        existingExport ??
        (await createPlayerDataExport({
          onProgress(progress) {
            if (owns()) setPlayerDataExportState({ status: 'loading', ...progress })
          },
        }))
      if (!owns()) return
      pendingPlayerDataExport = result
      const published = await publishPlayerDataExport(result)
      if (!owns()) return
      pendingPlayerDataExport = null
      readyPlayerDataExportOwner = ownsContext
      setPlayerDataExportState({
        status: 'ready',
        filename: published.filename,
        url: published.url,
        players: result.source.players.length,
        matches: result.source.matches.length,
      })
      await openPlayerDataExportDownload(published.url, owns)
    } catch (error) {
      if (!owns()) return
      setPlayerDataExportState({
        status: 'error',
        retry: 'export',
        message:
          error instanceof Error && error.message.trim().length > 0 ? error.message : 'Player data export failed.',
      })
    }
  }

  const openPlayerDataExportDownload = async (url: string, owns: () => boolean) => {
    if (!owns()) return
    try {
      const opened = await openExternalLink(url)
      if (!opened && owns()) window.open(url, '_blank', 'noopener')
    } catch (error) {
      if (!owns()) return
      console.error('Player data download failed:', error)
      window.open(url, '_blank', 'noopener')
    }
  }

  const setAutosaveUploadMessage = (nextState: AutosaveUploadState, resetDelayMs = 4500) => {
    if (disposed) return
    clearAutosaveUploadReset()
    setAutosaveUploadState(nextState)
    if (nextState.status === 'uploading') return

    autosaveUploadResetTimeout = setTimeout(() => {
      autosaveUploadResetTimeout = null
      setAutosaveUploadState({ status: 'idle' })
    }, resetDelayMs)
  }

  const uploadAutosaveFile = async (file: File | null) => {
    if (!file) return
    const validationError = validateAutosaveUploadFile(file)
    if (validationError) {
      setAutosaveUploadMessage({ status: 'error', message: validationError })
      return
    }

    clearAutosaveUploadReset()
    setAutosaveUploadState({ status: 'uploading', fileName: file.name })

    try {
      await uploadAutosaveFileMultipart(file)
      setAutosaveUploadMessage({ status: 'success', fileName: file.name })
    } catch (error) {
      setAutosaveUploadMessage(
        {
          status: 'error',
          message: error instanceof Error && error.message.trim().length > 0 ? error.message : 'Upload failed',
        },
        6500,
      )
    }
  }

  const uploadAutosaveFileMultipart = async (file: File) => {
    const current = state()
    const initResponse = await activityFetch('/api/uploads/autosaves/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: file.name,
        fileSizeBytes: file.size,
        contentType: file.type || 'application/zip',
        channelId: activeChannelId,
        matchId: current.status === 'authenticated' ? current.matchId : null,
      }),
    })
    const initPayload = (await initResponse.json().catch(() => null)) as AutosaveUploadInitResponse | null
    if (!initResponse.ok) {
      throw new Error(getAutosaveUploadErrorMessage(initResponse.status, initPayload?.error))
    }
    if (!initPayload?.id) throw new Error('Upload init returned an invalid response')

    const partSizeBytes = normalizeAutosaveMultipartPartSize(initPayload.partSizeBytes)
    if (partSizeBytes == null) {
      await activityFetch(`/api/uploads/autosaves/${encodeURIComponent(initPayload.id)}/abort`, {
        method: 'POST',
      }).catch(() => null)
      throw new Error('Upload init returned an invalid multipart response')
    }
    relayDevLog('warn', '[autosave-upload] multipart init ok', {
      id: initPayload.id,
      fileName: file.name,
      fileSizeBytes: file.size,
      partSizeBytes,
    })
    await uploadAutosaveMultipart({ file, uploadId: initPayload.id, partSizeBytes })
  }

  const uploadAutosaveFolder = async (fileList: FileList | null) => {
    const files = Array.from(fileList ?? []).map(file => ({
      file,
      relativePath: file.webkitRelativePath || file.name,
    }))

    await uploadAutosaveFolderFiles(files)
  }

  const uploadAutosaveFolderFiles = async (files: readonly AutosaveFolderFile[]) => {
    if (files.length === 0) return

    const folderName = resolveFolderUploadName(files)
    const zipName = `${folderName}.zip`
    clearAutosaveUploadReset()
    setAutosaveUploadState({ status: 'uploading', fileName: zipName })

    try {
      const { zipAutosaveFolder } = await import('../lib/autosave-folder-zip').catch(() => {
        throw new Error('Failed to zip folder')
      })
      const zipFile = await zipAutosaveFolder(files, zipName)
      await uploadAutosaveFile(zipFile)
    } catch (error) {
      setAutosaveUploadMessage(
        {
          status: 'error',
          message: error instanceof Error && error.message.trim().length > 0 ? error.message : 'Failed to zip folder',
        },
        6500,
      )
    }
  }

  const handleAutosaveDrop = async (dataTransfer: DataTransfer | null) => {
    if (!dataTransfer) return

    try {
      const folderFiles = await readDroppedFolderFiles(dataTransfer)
      if (folderFiles) {
        await uploadAutosaveFolderFiles(folderFiles)
        return
      }

      const files = dataTransfer.files
      if (!files || files.length === 0) return
      if (files.length > 1) {
        setAutosaveUploadMessage({ status: 'error', message: 'Drop one autosave zip or folder at a time' })
        return
      }
      await uploadAutosaveFile(files.item(0))
    } catch (error) {
      setAutosaveUploadMessage(
        {
          status: 'error',
          message: error instanceof Error && error.message.trim().length > 0 ? error.message : 'Drop failed',
        },
        6500,
      )
    }
  }

  const requestTargetSelection = async (option: ActivityTargetOption, auto = false, isCurrent = () => true) => {
    if (!isCurrent()) return
    if (surface === 'web') {
      navigate(browserSessionPath(option.lobbyId), { scroll: false })
      return
    }
    const channelId = activeChannelId
    const currentUserId = activeUserId
    if (!channelId || !currentUserId) return

    const optionKey = activityTargetOptionKey(option)
    if (pendingTargetSelectionKey === optionKey) return
    if (auto && pendingTargetSelectionKey && manualRequestVersion === selectionRequestVersion) return

    pendingTargetSelectionKey = optionKey
    const requestVersion = ++selectionRequestVersion
    if (!auto) manualRequestVersion = requestVersion
    setPickerBusy(true)
    setPickerError(null)

    const result = await selectActivityTarget(channelId, currentUserId, option)
    if (requestVersion !== selectionRequestVersion) return
    if (!isCurrent()) {
      pendingTargetSelectionKey = null
      setPickerBusy(false)
      return
    }
    if (result.ok) {
      if (result.snapshot.selection) navigateToSelectionFromOverview(result.snapshot.selection, { auto })
      pendingTargetSelectionKey = null
      failedAutoSelectionKeys.delete(optionKey)
      clearAutoSelectionWaits()
      setPickerBusy(false)
      setPickerError(null)
      hydrateActivityLaunchSnapshot(result.snapshot, true)
      return
    }

    if (pendingTargetSelectionKey === optionKey) {
      pendingTargetSelectionKey = null
    }
    if (auto) {
      failedAutoSelectionKeys.add(optionKey)
      if (result.status !== 409) scheduleAutoSelectionRetry(optionKey)
      else autoSelectionWaits.delete(optionKey)
    }
    setPickerBusy(false)
    setPickerError(result.error)
    if (!auto || isActivityInUse()) void requestActivityLaunchSnapshotRefresh()
    if (auto && state().status === 'loading') {
      setState({ status: 'error', message: result.error })
    }
  }

  // A failed automatic selection waits 1, 2, 4, 8, 16, then 30 seconds before it may be tried again.
  const scheduleAutoSelectionRetry = (key: string) => {
    const failures = (autoSelectionWaits.get(key)?.failures ?? 0) + 1
    const delay = Math.min(2 ** (failures - 1), 30) * 1000
    const timeout = isActivityInUse() ? setTimeout(() => retryAutoSelection(key), delay) : null
    autoSelectionWaits.set(key, { failures, timeout })
  }

  const pauseAutoSelectionRetry = (key: string) => {
    const wait = autoSelectionWaits.get(key)
    if (!wait?.timeout) return
    clearTimeout(wait.timeout)
    wait.timeout = null
  }

  const retryAutoSelection = (key: string) => {
    pauseAutoSelectionRetry(key)
    failedAutoSelectionKeys.delete(key)
    void requestActivityLaunchSnapshotRefresh()
    if (activityWatch) applyLiveActivityState()
  }

  const clearAutoSelectionWaits = () => {
    for (const key of autoSelectionWaits.keys()) {
      pauseAutoSelectionRetry(key)
      failedAutoSelectionKeys.delete(key)
    }
    autoSelectionWaits.clear()
  }

  const readLiveActivityState = () => ({
    overviewSnapshot: liveOverviewSnapshot(),
    targetState: liveTargetState(),
    lobbyVersion: liveLobbySnapshotVersion(),
    fallback: fallbackOptions(),
    pinned: overviewPinned(),
    // Selection/connection state is sampled, not a dependency: applying live
    // data writes those same values. Only the live inputs above trigger replay.
    selectionState: untrack(readSelectionState),
  })

  const applyLiveActivityState = (input = readLiveActivityState()) => {
    const currentUserId = activeUserId
    const { overviewSnapshot, targetState, selectionState } = input
    const pinned = input.pinned || pendingLiveRoutePath === '/overview'
    const current = selectionState.current
    if (!currentUserId || overviewSnapshot === undefined) return

    clearLaunchSnapshotFallback()

    const rawOptions =
      overviewSnapshot === undefined
        ? selectionState.fallback
        : overviewSnapshot
          ? materializeOverviewOptions(overviewSnapshot, currentUserId)
          : []
    const options = applyLiveLobbyMembership(
      filterClearedActivityTargetOptions(rawOptions, selectionState.cleared),
      liveLobbySnapshots,
      currentUserId,
    )
    const resolvedSnapshot = buildLiveActivityLaunchSnapshot(options, targetState, liveLobbySnapshots, currentUserId)
    const targetOption = targetState
      ? (options.find(option => activityTargetOptionKey(option) === activityTargetOptionKey(targetState)) ?? null)
      : null
    const waitingOnLobbySnapshot =
      targetState?.kind === 'lobby' && targetOption != null && !liveLobbySnapshots.has(targetState.id)
    const pendingSelectionKey = pendingTargetSelectionKey
    const resolvedAutoSelectedOption = resolveAutoSelectedActivityTarget({
      options,
      target: targetState,
      overviewPinned: pinned,
      suppressAutoSelection,
    })
    const autoSelectedOption =
      resolvedAutoSelectedOption && !failedAutoSelectionKeys.has(activityTargetOptionKey(resolvedAutoSelectedOption))
        ? resolvedAutoSelectedOption
        : null

    updateAvailableTargets(options)

    if (targetState && !targetOption) {
      const missingTarget = resolveMissingLiveTarget({
        options,
        target: targetState,
        currentLobbyId: current.status === 'lobby-waiting' ? current.lobby.id : null,
        hasCurrentLobbySnapshot: targetState.kind === 'lobby' && liveLobbySnapshots.has(targetState.id),
        hasLiveLobbyConnection: targetState.kind === 'lobby' && isLobbyConnectionLive(targetState.id),
        failedAutoSelectionKeys,
      })
      if (missingTarget.kind === 'promote') {
        void requestTargetSelection(missingTarget.option, true)
        return
      }
      if (missingTarget.kind === 'hold') return

      setLiveTargetState(null)
      setClearedTarget(targetState)
      // A draft that is still waiting for its retry must stay eligible for it.
      const retryPending = options.some(
        option => option.lobbyId === targetState.id && autoSelectionWaits.has(activityTargetOptionKey(option)),
      )
      if (!retryPending) suppressAutoSelection = true
      void requestActivityLaunchSnapshotRefresh(selectionState.browserRoute)
      return
    }

    if (resolvedSnapshot?.selection) {
      const resolvedKey = activityTargetOptionKey(resolvedSnapshot.selection.option)
      const allowSelectionWhileOverview =
        !pinned || (pendingSelectionKey != null && pendingSelectionKey === resolvedKey)
      if (
        !shouldApplyResolvedActivitySelection({
          isOverviewVisible: current.status === 'overview',
          allowSelectionWhileOverview,
        })
      ) {
        return
      }

      if (pendingSelectionKey === resolvedKey) {
        pendingTargetSelectionKey = null
        setPickerBusy(false)
      }
      applyLaunchSnapshot(resolvedSnapshot, false, allowSelectionWhileOverview, selectionState)
      return
    }

    if (waitingOnLobbySnapshot) return

    if (!targetOption) {
      if (autoSelectedOption) {
        void requestTargetSelection(autoSelectedOption, true)
        if (current.status === 'loading') return
      }
    }

    if (pendingTargetSelectionKey == null) {
      setPickerBusy(false)
    }
    applyLaunchSnapshot({ selection: null, options }, false, !pinned, selectionState)
  }

  const handleActivityStateChange = (channelId: string, currentUserId: string, change: ActivityStateChange) => {
    if (disposed || activeChannelId !== channelId || activeUserId !== currentUserId) return
    liveStateRevision += 1

    if (change.type === 'overview') {
      setLiveOverviewSnapshot(change.snapshot)
      return
    }

    if (change.type === 'lobby') {
      if (change.snapshot) {
        const snapshot = change.snapshot
        const current = liveLobbySnapshots.get(snapshot.id)
        if (current && snapshot.revision < current.revision) {
          return
        }
        liveLobbySnapshots.set(snapshot.id, snapshot)
      } else {
        liveLobbySnapshots.delete(change.lobbyId)
        if (liveOverviewSnapshot() === null) {
          void requestActivityLaunchSnapshotRefresh()
        }
      }
      setLiveLobbySnapshotVersion(version => version + 1)
    }
  }

  createEffect(readLiveActivityState, input => applyLiveActivityState(input))

  createEffect(
    () => state().status,
    status => {
      if (status !== 'overview' && pendingLiveRoutePath !== '/overview') setOverviewPinned(false)
    },
  )

  createEffect(
    () => {
      const current = state()
      return {
        status: current.status,
        route: browserRoute(),
        refreshKey: getBrokenMatchRefreshKey({
          appStatus: current.status,
          currentMatchId: current.status === 'authenticated' ? current.matchId : null,
          connectionStatus: connectionStatus(),
          connectionCloseReason: connectionCloseReason(),
          draftState: draftStore.state,
        }),
      }
    },
    ({ status, refreshKey, route }) => {
      if (status !== 'authenticated') {
        brokenMatchRefreshKey = null
        return
      }

      if (!refreshKey || brokenMatchRefreshKey === refreshKey) return

      brokenMatchRefreshKey = refreshKey
      void requestActivityLaunchSnapshotRefresh(route)
    },
  )

  const shouldWatchFeed = () =>
    (surface !== 'web' || loadedBrowserRouteKey() === browserRouteKey()) &&
    shouldWatchChannelFeed({ directSessionId: directBrowserSessionId(), status: state().status })

  const startActivityWatch = (channelId: string, currentUserId: string) => {
    if (disposed || activityWatch || feedStartTimer !== null) return
    const requestVersion = ++activityWatchVersion
    setActivityFeedStopped(false)
    clearLaunchSnapshotFallback()
    pendingTargetSelectionKey = null
    selectionRequestVersion += 1

    // A hidden Discord frame can repeatedly gain and lose focus. Only reopen if it stays in use.
    const now = Date.now()
    if (now - lastFeedAttemptAt >= 10_000) consecutiveFeedStarts = 0
    lastFeedAttemptAt = now
    const delay = [0, 0, 500, 2_000][consecutiveFeedStarts] ?? 8_000
    // The overview already requested the list it needs while waiting for the feed.
    if (!delay || !overviewRefresh || overviewRefresh !== refreshInFlight) {
      liveStateRevision += 1
      launchSnapshotRequestVersion += 1
    }
    overviewRefresh = null
    suppressAutoSelection = false
    clearAutoSelectionWaits()
    failedAutoSelectionKeys.clear()
    setPickerBusy(false)
    setFallbackOptions([])
    setLiveOverviewSnapshot(undefined)
    liveLobbySnapshots.clear()
    setLiveLobbySnapshotVersion(version => version + 1)

    const open = () => {
      feedStartTimer = null
      if (disposed || requestVersion !== activityWatchVersion || !isActivityInUse() || !untrack(shouldWatchFeed)) return
      if (channelId !== activeChannelId || currentUserId !== activeUserId) return
      lastFeedAttemptAt = Date.now()
      consecutiveFeedStarts += 1
      openActivityWatch(channelId, currentUserId, requestVersion)
    }
    if (delay) feedStartTimer = setTimeout(open, delay)
    else open()
  }

  const openActivityWatch = (channelId: string, currentUserId: string, requestVersion: number) => {
    activityWatch = watchLobbyState(SESSION_SOCKET_TARGET, {
      channelId,
      userId: currentUserId,
      onStateChanged: change => {
        if (disposed || requestVersion !== activityWatchVersion) return
        handleActivityStateChange(channelId, currentUserId, change)
      },
      onError: message => {
        if (disposed || requestVersion !== activityWatchVersion) return
        if (liveOverviewSnapshot() === undefined) {
          setState({ status: 'error', message })
        }
      },
      onStopped: () => {
        if (disposed || requestVersion !== activityWatchVersion) return
        // Forget the closed watch so the next focus, visibility or network event, or Reconnect, starts a new one.
        activityWatch = null
        setActivityFeedStopped(true)
      },
    })

    launchSnapshotFallbackTimeout = setTimeout(() => {
      launchSnapshotFallbackTimeout = null
      if (activeChannelId !== channelId || activeUserId !== currentUserId || hasHydratedLiveActivityState()) return
      void refreshActivityLaunchSnapshot(channelId, currentUserId)
    }, 1500)
  }

  createEffect(
    () => ({
      shouldWatch: shouldWatchFeed(),
      channelId: activeChannelId,
      userId: activeUserId,
    }),
    ({ shouldWatch, channelId, userId }) => {
      if (!shouldWatch || !channelId || !userId || !isActivityInUse()) {
        stopActivityWatch(`route:${untrack(state).status}`)
        return
      }
      if (!activityWatch && !untrack(activityFeedStopped)) startActivityWatch(channelId, userId)
    },
  )

  const handleTargetSelection = async (option: ActivityTargetOption, isCurrent = () => true) => {
    if (!isCurrent()) return
    suppressAutoSelection = false
    const optionKey = activityTargetOptionKey(option)
    clearAutoSelectionWaits()
    failedAutoSelectionKeys.delete(optionKey)
    if (!shouldRequestActivityTargetSelection({ option, currentTargetKey: currentTargetKey() })) {
      pendingTargetSelectionKey = optionKey
      const lastSelection = lastResolvedSelection()
      if (lastSelection && activityTargetOptionKey(lastSelection.option) === optionKey) {
        navigateToSelectionFromOverview(lastSelection)
      }
      applyLiveActivityState()
      return
    }
    await requestTargetSelection(option, false, isCurrent)
  }

  const restoreLastSelection = async (selectionState = readSelectionState(), liveInput = readLiveActivityState()) => {
    if (surface === 'web') {
      const returnPath = browserReturnPath()
      if (returnPath) navigate(returnPath, { scroll: false })
      return
    }

    const lastSelection = selectionState.lastSelection
    if (!lastSelection) return
    suppressAutoSelection = false
    const optionKey = activityTargetOptionKey(lastSelection.option)
    clearAutoSelectionWaits()
    failedAutoSelectionKeys.delete(optionKey)
    const selectedKey =
      selectionState.current.status === 'authenticated'
        ? activityTargetOptionKey({ kind: 'match', id: selectionState.current.matchId })
        : selectionState.current.status === 'lobby-waiting'
          ? activityTargetOptionKey({ kind: 'lobby', id: selectionState.current.lobby.id })
          : activityTargetOptionKey(lastSelection.option)
    if (!shouldRequestActivityTargetSelection({ option: lastSelection.option, currentTargetKey: selectedKey })) {
      pendingTargetSelectionKey = optionKey
      navigateToSelectionFromOverview(lastSelection, {}, selectionState)
      applyLiveActivityState({ ...liveInput, selectionState })
      return
    }
    await requestTargetSelection(lastSelection.option)
  }

  const canResumeSelection = () => browserReturnPath() != null || lastResolvedSelection() != null

  // Browser pages sign in with the website account when there is one, otherwise with the browser sign-in cookie.
  // Changing or signing out of the account reloads the page; restoring the account it already opened with does not.
  const [browserAuthorityVersion, setBrowserAuthorityVersion] = createSignal(0)
  let browserAccountKey: string | null | undefined
  let browserBootstrapPending = false
  let browserAccountAdopted = false
  createEffect(
    () => {
      if (surface !== 'web') return undefined
      const actor = account()
      return actor ? JSON.stringify([actor.accountId, actor.playerId]) : null
    },
    key => {
      if (key === undefined) return
      const previous = browserAccountKey
      browserAccountKey = key
      if (previous === undefined || previous === key) return
      const actor = untrack(account)
      if (previous === null && actor && (browserBootstrapPending || activeUserId === actor.playerId)) {
        browserAccountAdopted = browserBootstrapPending
        return
      }
      setBrowserAuthorityVersion(version => version + 1)
    },
  )
  const browserOwnerKey = createMemo(() =>
    surface === 'web' ? JSON.stringify([browserRouteKey(), browserAuthorityVersion()]) : null,
  )
  createEffect(browserOwnerKey, key => {
    if (!key) return
    const route = untrack(browserRoute)
    const routeKey = untrack(browserRouteKey)
    const requestVersion = ++browserRouteRequestVersion
    launchSnapshotRequestVersion += 1
    selectionRequestVersion += 1
    adminCapabilitiesRequestVersion += 1
    playerDataExportRequestVersion += 1
    pendingPlayerDataExport = null
    readyPlayerDataExportOwner = null
    setAdminCapabilities(NO_ACTIVITY_ADMIN_CAPABILITIES)
    setPlayerDataExportState({ status: 'idle' })
    activeChannelId = null
    activeUserId = null
    refreshInFlight = null

    stopActivityWatch('account')
    clearDraftConnection()
    setLoadedBrowserRouteKey(null)
    setLastResolvedSelection(null)
    setClearedTarget(null)
    setLiveOverviewSnapshot(undefined)
    setLiveTargetState(null)
    setFallbackOptions([])
    updateAvailableTargets([])
    liveLobbySnapshots.clear()
    setLiveLobbySnapshotVersion(version => version + 1)
    setOverviewPinned(false)
    setPickerBusy(false)
    setPickerError(null)
    setState({ status: 'loading' })
    setAuthenticatedUser(null)

    const owns = () => !disposed && requestVersion === browserRouteRequestVersion && browserRouteKey() === routeKey
    // An account restored while this was loading must be the player the page opened as; otherwise load once more.
    const ownsIdentity = (userId: string) => {
      const adopted = browserAccountAdopted
      browserAccountAdopted = false
      const actor = untrack(account)
      if (!adopted || !actor || actor.playerId === userId) return true
      setBrowserAuthorityVersion(version => version + 1)
      return false
    }

    browserBootstrapPending = true
    browserAccountAdopted = false
    void (async () => {
      try {
        if (!route) throw new Error('Invalid browser URL')
        if (route.kind === 'session') {
          const bootstrap = await bootstrapBrowserSession(route.sessionId)
          if (!owns()) return
          browserBootstrapPending = false
          if (!ownsIdentity(bootstrap.identity.userId)) return
          setAuthenticatedUser(bootstrap.identity)
          activeUserId = bootstrap.identity.userId
          void refreshAdminCapabilities()
          if (bootstrap.context.status === 'ended') {
            setLoadedBrowserRouteKey(routeKey)
            setState({ status: 'error', message: 'This session has ended.' })
            return
          }
          activeChannelId = bootstrap.context.selection.option.channelId
          setLoadedBrowserRouteKey(routeKey)
          hydrateActivityLaunchSnapshot(
            {
              selection: bootstrap.context.selection,
              options: [bootstrap.context.selection.option],
            },
            true,
          )
          return
        }

        const bootstrap = await bootstrapBrowserChannel(route.channelId)
        if (!owns()) return
        browserBootstrapPending = false
        if (!ownsIdentity(bootstrap.identity.userId)) return
        setAuthenticatedUser(bootstrap.identity)
        activeChannelId = bootstrap.context.channelId
        activeUserId = bootstrap.identity.userId
        void refreshAdminCapabilities()
        setOverviewPinned(true)
        setLoadedBrowserRouteKey(routeKey)
        hydrateActivityLaunchSnapshot(bootstrap.context.snapshot, true)
      } catch (err) {
        if (!owns()) return
        browserBootstrapPending = false
        const adopted = browserAccountAdopted
        browserAccountAdopted = false
        if (err instanceof BrowserSignInRequiredError && adopted && untrack(account)) {
          setBrowserAuthorityVersion(version => version + 1)
          return
        }
        if (err instanceof BrowserSignInRequiredError) {
          // While the website is on and has accounts, sign in there; otherwise use the browser lobby sign-in.
          const accountSignIn = untrack(newFeaturesEnabled) && untrack(accountConfigured) !== false
          setState({
            status: 'error',
            message: err.message,
            signInUrl: accountSignIn ? browserSignInUrl() : err.signInUrl,
            onRetry: () => window.location.reload(),
          })
          return
        }
        console.error('Browser app setup failed:', err)
        relayDevLog('error', 'Browser app setup failed', err)
        setState({
          status: 'error',
          message: err instanceof BrowserLaunchValidationError ? err.message : 'Could not open the activity.',
        })
      }
    })()
  })

  createEffect(
    () => (surface === 'web' ? account() : null),
    actor => {
      if (!actor || activeUserId !== actor.playerId) return
      setAuthenticatedUser({ userId: actor.playerId, displayName: actor.displayName, avatarUrl: actor.avatarUrl })
      void refreshAdminCapabilities()
    },
  )

  onSettled(() => {
    if (surface === 'web') return
    void (async () => {
      try {
        // Sign-in takes a while, so fetch the screens it can lead to meanwhile.
        void preloadLobbyOverviewRoute().catch(() => {})
        void preloadLobbyWaitingRoute().catch(() => {})
        const bootstrap = await bootstrapDiscordPlatform()
        if (disposed) return
        setAuthenticatedUser(bootstrap.identity)
        const channelId = bootstrap.channelId

        if (!channelId) {
          setState({ status: 'error', message: 'Open this activity from Discord.' })
          return
        }

        activeChannelId = channelId
        activeUserId = bootstrap.identity.userId
        // Fetched now because this page cannot reload for it if a deploy replaces the file while a lobby waits.
        void preloadDraftActivityRoute().catch(() => {})
        void refreshAdminCapabilities()
        const initialRoute = parseLiveRoute(location.pathname)
        if (initialRoute?.kind === 'overview') {
          setOverviewPinned(true)
          if (availableTargets().length > 0) setState({ status: 'overview' })
        }
        void requestActivityLaunchSnapshotRefresh()
      } catch (err) {
        if (disposed) return
        console.error('Discord SDK setup failed:', err)
        recordStartupDiagnostic('Discord startup', 'failed', err)
        relayDevLog('error', 'Activity app setup failed', err)
        setState({
          status: 'error',
          message: 'Could not open the activity.',
          onRetry: reload,
        })
      }
    })()
  })

  /** Closes every socket of a page nobody is looking at, so hidden Activities never retry or poll. */
  const suspendLiveConnections = (reason: 'hidden' | 'blur') => {
    // Keep the current draft UI state, but drop background sockets so hidden activities do not keep retrying.
    disconnectSelectedSession()
    stopActivityWatch(reason)
    for (const key of autoSelectionWaits.keys()) pauseAutoSelectionRetry(key)
  }

  const resumeLiveConnections = (trigger: ReturnTrigger) => {
    if (disposed || !activeUserId || !isActivityInUse()) return

    const current = state()
    if (current.status === 'lobby-waiting' || current.status === 'authenticated') {
      const session = reconnectSelectedSessionIfDown()
      if (session === 'none' || session === 'stopped') reconnectVisibleSelection()
    }

    if (activeChannelId && shouldWatchFeed()) {
      const feed = activityWatch?.reconnectIfDown() ?? 'stopped'
      if (feed === 'stopped' || feed === 'none') startActivityWatch(activeChannelId, activeUserId)
    }

    const now = Date.now()
    if (shouldFetchOnReturn({ trigger, lastFetchAt: lastFreshSnapshotAt, now })) {
      lastFreshSnapshotAt = now
      refreshActivityFeatures()
      void requestActivityLaunchSnapshotRefresh(browserRoute(), { fresh: true })
    }
    if (trigger === 'reconnect') for (const key of autoSelectionWaits.keys()) retryAutoSelection(key)
  }

  const reconnectLiveConnections = () => resumeLiveConnections('reconnect')

  onSettled(() => {
    const handleVisibilityChange = () => {
      focusedWhileHidden = false
      if (!activeUserId) return
      if (document.visibilityState === 'hidden') {
        suspendLiveConnections('hidden')
        return
      }
      resumeLiveConnections('visible')
    }
    // Discord can switch channels, minimize to picture-in-picture or come back from another app without a visibility
    // change, so focus, network and page lifecycle events check the connection as well.
    const handleFocus = () => {
      if (document.visibilityState === 'hidden') focusedWhileHidden = true
      resumeLiveConnections('focus')
    }
    const handleBlur = () => {
      if (!focusedWhileHidden) return
      focusedWhileHidden = false
      if (activeUserId) suspendLiveConnections('blur')
    }
    const handleOnline = () => resumeLiveConnections('online')
    const handlePageShow = () => resumeLiveConnections('pageshow')
    const handleResume = () => resumeLiveConnections('resume')

    document.addEventListener('visibilitychange', handleVisibilityChange)
    document.addEventListener('resume', handleResume)
    window.addEventListener('focus', handleFocus)
    window.addEventListener('blur', handleBlur)
    window.addEventListener('online', handleOnline)
    window.addEventListener('pageshow', handlePageShow)
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      document.removeEventListener('resume', handleResume)
      window.removeEventListener('focus', handleFocus)
      window.removeEventListener('blur', handleBlur)
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('pageshow', handlePageShow)
    }
  })

  /** The screen may be out of date because a connection gave up and is waiting for the player. */
  const connectionLost = () => {
    const current = state()
    if (current.status === 'lobby-waiting') return connectionStatus() === 'error'
    if (current.status === 'overview') return activityFeedStopped()
    return false
  }

  let routeRestoreAttemptKey: string | null = null

  createEffect(
    () =>
      surface === 'web'
        ? null
        : {
            pathname: location.pathname,
            current: state(),
            selection: lastResolvedSelection(),
            busy: pickerBusy(),
            features: activityFeatures(),
            selectionState: untrack(readSelectionState),
            liveInput: readLiveActivityState(),
          },
    snapshot => {
      if (!snapshot) return
      const { pathname, current, selection, busy, features, selectionState, liveInput } = snapshot
      const route = parseLiveRoute(pathname)
      if (route?.kind !== 'overview') overviewRouteShown = false
      if (!route) {
        if (features === false && current.status !== 'loading') {
          pendingLiveRoutePath = null
          navigate(getCanonicalLivePath(current) ?? '/', { replace: true, scroll: false })
        }
        return
      }
      if (current.status === 'loading' || current.status === 'error') return
      const canonicalPath = getCanonicalLivePath(current)
      if (!canonicalPath) return

      // Router navigation can hold the same staged update as shell state. Never
      // replace that in-flight destination using the last committed selection.
      if (pendingLiveRoutePath) {
        if (pathname !== pendingLiveRoutePath) return
        pendingLiveRoutePath = null
      }

      if (route?.kind === 'uploads') return
      if (route?.kind === 'overview') {
        routeRestoreAttemptKey = null
        if (current.status === 'overview') {
          overviewPushSourcePath = null
          overviewRouteShown = true
          return
        }
        // Coming to this address opens the overview. A match or lobby that arrives while already here moves on.
        if (!overviewRouteShown) {
          openOverview({ replace: true }, selectionState)
          return
        }
      }

      if (pathname === canonicalPath) {
        routeRestoreAttemptKey = null
        return
      }

      if (canonicalPath === '/overview' && overviewPushSourcePath === pathname) return
      if (
        current.status === 'overview' &&
        route &&
        route.kind !== 'root' &&
        liveRouteMatchesSelection(route, selection)
      ) {
        const routeKey = liveRouteKey(route)
        if (!busy && routeRestoreAttemptKey !== routeKey) {
          routeRestoreAttemptKey = routeKey
          void restoreLastSelection(selectionState, liveInput)
        }
        return
      }

      routeRestoreAttemptKey = null
      navigate(canonicalPath, { replace: true, scroll: false })
    },
  )

  const socialPlayerId = () => (state().status !== 'loading' && state().status !== 'error' ? activeUserId : null)
  const voiceSessionId = () => {
    const current = state()
    if (current.status === 'lobby-waiting') return current.lobby.id
    if (current.status !== 'authenticated') return null
    const canonical = canonicalSession()?.session
    return canonical && (canonical.matchId === current.matchId || canonical.sessionId === current.lobbyId)
      ? canonical.sessionId
      : current.lobbyId
  }
  const socialSession = () => {
    const value = canonicalSession()
    return value &&
      value.session.phase !== 'reported' &&
      value.session.phase !== 'cancelled' &&
      value.roster.some(member => member.playerId === socialPlayerId())
      ? value.session
      : null
  }

  return (
    <ActivityControllerContext
      value={{
        newFeaturesEnabled,
        selectedSession: canonicalSession,
        playerId: socialPlayerId,
        canSwitchTargets: true,
        canResumeSelection,
        state,
        availableTargets,
        pickerBusy,
        pickerError,
        lastResolvedSelection,
        currentTargetKey,
        openOverview,
        openPractice,
        openAutosaveUpload,
        openAutosaveFolderUpload,
        openAutosaveCatalog,
        canViewAutosaveCatalog,
        canExportPlayerData,
        exportPlayerData,
        playerDataExportState,
        handleTargetSelection,
        restoreLastSelection,
        transitionToDraft,
        reconnect: reconnectLiveConnections,
      }}
    >
      <Show when={newFeaturesEnabled()}>
        <SocialRuntime
          playerId={socialPlayerId()}
          sessionId={socialSession()?.sessionId ?? null}
          sessionPhase={socialSession()?.phase ?? null}
        />
        <NotificationRuntime />
        <Loading>
          <ActivityVoiceDock sessionId={voiceSessionId()} playerId={socialPlayerId()} />
        </Loading>
      </Show>
      <Show when={canRenderRoute()} fallback={<ActivityLoadingPage />}>
        {props.children}
      </Show>
      <input
        ref={element => {
          autosaveFileInput = element
        }}
        type="file"
        class="hidden"
        accept={AUTOSAVE_UPLOAD_ACCEPT}
        onChange={event => {
          const file = event.currentTarget.files?.item(0) ?? null
          event.currentTarget.value = ''
          void uploadAutosaveFile(file)
        }}
      />
      <input
        ref={element => {
          autosaveFolderInput = element
          element.setAttribute('webkitdirectory', '')
          element.setAttribute('directory', '')
        }}
        type="file"
        class="hidden"
        multiple
        onChange={event => {
          const files = event.currentTarget.files
          event.currentTarget.value = ''
          void uploadAutosaveFolder(files)
        }}
      />
      <Show when={connectionLost()}>
        <ConnectionLostNotice onReconnect={reconnectLiveConnections} />
      </Show>
      <AutosaveDropOverlay visible={autosaveDragActive()} />
      <AutosaveUploadToast
        state={autosaveUploadState()}
        onDismiss={() => {
          clearAutosaveUploadReset()
          setAutosaveUploadState({ status: 'idle' })
        }}
      />
    </ActivityControllerContext>
  )
}

function AutosaveDropOverlay(props: { visible: boolean }) {
  return (
    <Show when={props.visible}>
      <div class="fixed inset-0 z-[80] flex items-center justify-center bg-black/65 backdrop-blur-[2px] pointer-events-none">
        <div class="mx-6 max-w-md rounded-3xl border border-border-subtle bg-bg-subtle/92 px-8 py-7 text-center shadow-2xl">
          <div class="i-ph-upload-simple-bold mx-auto mb-4 text-5xl text-fg-muted" />
          <div class="text-xl font-bold text-fg">Upload autosaves</div>
          <div class="mt-2 text-sm text-fg-muted">
            Upload the <code class="rounded bg-bg px-1 py-0.5 text-fg">auto</code> folder to share the game with others
          </div>
        </div>
      </div>
    </Show>
  )
}

function AutosaveUploadToast(props: { state: AutosaveUploadState; onDismiss: () => void }) {
  const iconClass = () => {
    const status = props.state.status
    if (status === 'success') return 'i-ph-check-circle-bold text-emerald-300'
    if (status === 'error') return 'i-ph-warning-circle-bold text-danger'
    return 'i-gg:spinner animate-spin text-fg-muted'
  }

  const messageClass = () => {
    const status = props.state.status
    if (status === 'error') return 'text-danger'
    if (status === 'success') return 'text-emerald-100'
    return 'text-fg'
  }

  const message = () => {
    const state = props.state
    if (state.status === 'uploading') return `Uploading ${state.fileName}...`
    if (state.status === 'success') return `Uploaded ${state.fileName}`
    if (state.status === 'error') return state.message
    return ''
  }

  return (
    <Show when={props.state.status !== 'idle'}>
      <div class="fixed bottom-5 right-5 z-[90] max-w-[min(24rem,calc(100vw-2.5rem))]">
        <div class="flex items-start gap-3 rounded-2xl border border-border-subtle bg-bg-subtle/95 px-4 py-3 text-fg shadow-2xl backdrop-blur">
          <span class={[iconClass(), 'mt-0.5 shrink-0 text-xl']} />
          <div class={['min-w-0 flex-1 text-sm font-semibold break-words', messageClass()]}>{message()}</div>
          <Show when={props.state.status !== 'uploading'}>
            <button
              type="button"
              class="text-fg-muted transition hover:text-fg"
              aria-label="Dismiss upload status"
              onClick={() => props.onDismiss()}
            >
              <span class="i-ph-x-bold text-base" />
            </button>
          </Show>
        </div>
      </div>
    </Show>
  )
}

function resolveFolderUploadName(files: readonly AutosaveFolderFile[]): string {
  const relativePath = files.find(entry => entry.relativePath)?.relativePath ?? ''
  const root = relativePath.split(/[\\/]+/).find(segment => segment.trim().length > 0) ?? ''
  return sanitizeFolderUploadBaseName(root || 'autosaves')
}

function sanitizeFolderUploadBaseName(value: string): string {
  const normalized = value
    .trim()
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 120)

  return normalized.length > 0 ? normalized : 'autosaves'
}

async function readDroppedFolderFiles(dataTransfer: DataTransfer): Promise<AutosaveFolderFile[] | null> {
  const entries = Array.from(dataTransfer.items ?? [])
    .filter(item => item.kind === 'file')
    .map(item => (item as unknown as WebkitDataTransferItem).webkitGetAsEntry?.() ?? null)
    .filter((entry): entry is WebkitFileSystemEntry => entry != null)

  const directories = entries.filter(isWebkitDirectoryEntry)
  if (directories.length === 0) return null
  if (entries.length !== 1 || directories.length !== 1) throw new Error('Drop one autosave folder at a time')
  const directory = directories[0]
  if (!directory) throw new Error('Drop one autosave folder at a time')

  return readDroppedDirectoryEntries(directory, directory.name)
}

async function readDroppedDirectoryEntries(
  directory: WebkitFileSystemDirectoryEntry,
  relativePath: string,
): Promise<AutosaveFolderFile[]> {
  const entries = await readAllDirectoryEntries(directory)
  const files = await Promise.all(
    entries.map(async entry => {
      const childPath = `${relativePath}/${entry.name}`
      if (isWebkitFileEntry(entry)) {
        return [{ file: await readDroppedFileEntry(entry), relativePath: childPath }]
      }
      if (isWebkitDirectoryEntry(entry)) return readDroppedDirectoryEntries(entry, childPath)
      return []
    }),
  )

  return files.flat()
}

async function readAllDirectoryEntries(directory: WebkitFileSystemDirectoryEntry): Promise<WebkitFileSystemEntry[]> {
  const reader = directory.createReader()
  const entries: WebkitFileSystemEntry[] = []

  while (true) {
    const batch = await new Promise<WebkitFileSystemEntry[]>((resolve, reject) => {
      reader.readEntries(resolve, reject)
    })
    if (batch.length === 0) return entries
    entries.push(...batch)
  }
}

async function readDroppedFileEntry(entry: WebkitFileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => {
    entry.file(resolve, reject)
  })
}

function isWebkitFileEntry(entry: WebkitFileSystemEntry): entry is WebkitFileSystemFileEntry {
  return entry.isFile
}

function isWebkitDirectoryEntry(entry: WebkitFileSystemEntry): entry is WebkitFileSystemDirectoryEntry {
  return entry.isDirectory
}

function validateAutosaveUploadFile(file: File): string | null {
  if (!file.name.trim().toLowerCase().endsWith('.zip')) return 'Please upload one .zip file'
  if (file.size <= 0) return 'Selected zip is empty'
  if (file.size > MAX_AUTOSAVE_UPLOAD_BYTES) return 'This upload path supports autosave zips up to 512 MB'
  return null
}

function normalizeAutosaveMultipartPartSize(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

function isFileDrag(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files')
}

function parseLiveRoute(pathname: string): LiveRoute | null {
  const normalized = pathname.replace(/\/+$/, '') || '/'
  if (normalized === '/') return { kind: 'root' }
  if (normalized === '/overview' || normalized === '/play') return { kind: 'overview' }
  if (normalized === '/uploads') return { kind: 'uploads' }

  const match = normalized.match(/^\/(lobby|draft)\/([^/]+)$/)
  if (!match?.[1] || !match[2]) return null

  const id = decodeURIComponent(match[2])
  if (match[1] === 'lobby') return { kind: 'lobby', id }
  return { kind: 'draft', id }
}

function liveRouteKey(route: LiveRoute): string {
  if (route.kind === 'root' || route.kind === 'overview' || route.kind === 'uploads') return route.kind
  return `${route.kind}:${route.id}`
}

function liveRouteMatchesSelection(route: LiveRoute, selection: ActivityLaunchSelection | null): boolean {
  if (!selection) return false
  if (route.kind === 'lobby') return selection.kind === 'lobby' && selection.lobby.id === route.id
  if (route.kind === 'draft') return selection.kind === 'match' && selection.matchId === route.id
  return false
}

function getCanonicalSelectionPath(selection: ActivityLaunchSelection): string {
  if (selection.kind === 'lobby') return `/lobby/${encodeURIComponent(selection.lobby.id)}`
  return `/draft/${encodeURIComponent(selection.matchId)}`
}

function getCanonicalLivePath(state: ActivityState): string | null {
  if (state.status === 'loading' || state.status === 'error') return null
  if (state.status === 'overview') return '/overview'
  if (state.status === 'lobby-waiting') return `/lobby/${encodeURIComponent(state.lobby.id)}`
  if (state.status === 'authenticated') return `/draft/${encodeURIComponent(state.matchId)}`
  return null
}

function resolveSessionSocketTarget(): SessionSocketTarget {
  return {
    host: typeof window !== 'undefined' ? window.location.host : 'localhost:5173',
    prefix: 'api/parties',
    label: 'activity-origin',
  }
}

function materializeOverviewOptions(
  snapshot: ActivityOverviewSnapshot | null,
  currentUserId: string,
): ActivityTargetOption[] {
  if (!snapshot) return []

  return snapshot.options
    .map(option => ({
      kind: option.kind,
      id: option.id,
      lobbyId: option.lobbyId,
      matchId: option.matchId,
      channelId: option.channelId,
      mode: option.mode,
      status: option.status,
      participantCount: option.participantCount,
      targetSize: option.targetSize,
      redDeath: option.redDeath,
      civBlitz: option.civBlitz,
      isMember: option.memberPlayerIds.includes(currentUserId),
      isHost: option.hostId === currentUserId,
      players: option.players ?? [],
      updatedAt: option.updatedAt,
    }))
    .sort(compareActivityTargetOptions)
}

function compareActivityTargetOptions(left: ActivityTargetOption, right: ActivityTargetOption): number {
  const leftPriority = activityTargetPriority(left)
  const rightPriority = activityTargetPriority(right)
  if (leftPriority !== rightPriority) return leftPriority - rightPriority

  if (left.updatedAt !== right.updatedAt) return right.updatedAt - left.updatedAt
  if (left.redDeath !== right.redDeath) return left.redDeath ? -1 : 1
  if (left.mode !== right.mode) return left.mode.localeCompare(right.mode)
  return left.id.localeCompare(right.id)
}

function activityTargetPriority(option: ActivityTargetOption): number {
  if (option.isHost) return 0
  if (option.isMember) return 1
  if (option.kind === 'lobby') return 2
  return option.status === 'drafting' ? 3 : 4
}

function buildLiveActivityLaunchSnapshot(
  options: ActivityTargetOption[],
  targetState: LiveActivityTargetState | null,
  liveLobbySnapshots: ReadonlyMap<string, LobbySnapshot>,
  currentUserId: string,
): ActivityLaunchSnapshot | null {
  if (!targetState) return null

  const option = options.find(candidate => activityTargetOptionKey(candidate) === activityTargetOptionKey(targetState))
  if (!option) return null

  if (targetState.kind === 'lobby') {
    const lobby = liveLobbySnapshots.get(targetState.id)
    if (!lobby) return null

    return {
      selection: {
        kind: 'lobby',
        option,
        pendingJoin: targetState.pendingJoin,
        joinEligibility: resolveLiveJoinEligibility(options, option, lobby, currentUserId),
        lobby,
      },
      options,
    }
  }

  return {
    selection: {
      kind: 'match',
      option,
      matchId: targetState.id,
      steamLobbyLink: targetState.steamLobbyLink,
      sessionAccessToken: targetState.sessionAccessToken,
      lobbyId: targetState.lobbyId,
      mode: targetState.mode,
    },
    options,
  }
}

function buildLobbyTargetOptionFromSnapshot(
  snapshot: LobbySnapshot,
  currentUserId: string,
  channelId: string | null,
): ActivityTargetOption {
  return {
    kind: 'lobby',
    id: snapshot.id,
    lobbyId: snapshot.id,
    matchId: null,
    channelId: channelId ?? '',
    mode: snapshot.mode as ActivityTargetOption['mode'],
    status: snapshot.draftConfig.closed === true ? 'closed' : 'open',
    participantCount: snapshot.entries.filter(entry => entry != null).length,
    targetSize: snapshot.targetSize,
    redDeath: snapshot.draftConfig.redDeath,
    civBlitz: snapshot.draftConfig.civBlitz,
    isMember: isLobbySnapshotMember(snapshot, currentUserId),
    isHost: snapshot.hostId === currentUserId,
    updatedAt: Date.now(),
  }
}

function resolveLiveJoinEligibility(
  options: ActivityTargetOption[],
  selectedOption: ActivityTargetOption,
  lobby: LobbySnapshot,
  currentUserId: string,
): LobbyJoinEligibilitySnapshot {
  if (selectedOption.isMember || isLobbySnapshotMember(lobby, currentUserId)) {
    return {
      canJoin: true,
      blockedReason: null,
      pendingSlot: null,
    }
  }

  if (lobby.status !== 'open') {
    return {
      canJoin: false,
      blockedReason: 'This lobby is no longer open.',
      pendingSlot: null,
    }
  }

  if (
    options.some(
      option =>
        option.kind === 'match' &&
        option.status === 'drafting' &&
        option.id !== selectedOption.id &&
        (option.isHost || option.isMember),
    )
  ) {
    return {
      canJoin: false,
      blockedReason: 'You are already in a live match.',
      pendingSlot: null,
    }
  }

  if (
    options.some(
      option => option.kind === 'lobby' && option.id !== selectedOption.id && (option.isHost || option.isMember),
    )
  ) {
    return {
      canJoin: false,
      blockedReason: 'You are already in another open lobby.',
      pendingSlot: null,
    }
  }

  const pendingSlot = lobby.entries.findIndex(entry => entry == null)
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

function applyLiveLobbyMembership(
  options: ActivityTargetOption[],
  liveLobbySnapshots: ReadonlyMap<string, LobbySnapshot>,
  currentUserId: string,
): ActivityTargetOption[] {
  return options.map(option => {
    if (option.kind !== 'lobby') return option
    const snapshot = liveLobbySnapshots.get(option.id)
    if (!snapshot) return option

    const status = snapshot.draftConfig.closed === true ? 'closed' : 'open'
    const participantCount = snapshot.entries.filter(entry => entry != null).length
    const isMember = option.isMember || isLobbySnapshotMember(snapshot, currentUserId)
    const isHost = snapshot.hostId === currentUserId
    if (
      option.status === status &&
      option.participantCount === participantCount &&
      option.targetSize === snapshot.targetSize &&
      option.mode === snapshot.mode &&
      option.redDeath === snapshot.draftConfig.redDeath &&
      option.isMember === isMember &&
      option.isHost === isHost
    )
      return option

    return {
      ...option,
      mode: snapshot.mode,
      status,
      participantCount,
      targetSize: snapshot.targetSize,
      redDeath: snapshot.draftConfig.redDeath,
      isMember,
      isHost,
    }
  })
}

function isLobbySnapshotMember(snapshot: LobbySnapshot, currentUserId: string): boolean {
  if (!currentUserId) return false
  return (
    snapshot.entries.some(entry => entry?.playerId === currentUserId) ||
    snapshot.memberPlayerIds?.includes(currentUserId) === true
  )
}

function isSameLobbySnapshot(a: LobbySnapshot, b: LobbySnapshot): boolean {
  if (a.id !== b.id) return false
  if (a.revision !== b.revision) return false
  if (a.mode !== b.mode) return false
  if (a.hostId !== b.hostId) return false
  if (a.status !== b.status) return false
  if (a.minRole !== b.minRole) return false
  if (a.maxRole !== b.maxRole) return false
  if ((a.lobbyRank?.tier ?? null) !== (b.lobbyRank?.tier ?? null)) return false
  if ((a.lobbyRank?.leaderPoolSize ?? null) !== (b.lobbyRank?.leaderPoolSize ?? null)) return false
  if (a.minPlayers !== b.minPlayers) return false
  if (a.targetSize !== b.targetSize) return false
  if (a.draftConfig.banTimerSeconds !== b.draftConfig.banTimerSeconds) return false
  if (a.draftConfig.pickTimerSeconds !== b.draftConfig.pickTimerSeconds) return false
  if (a.draftConfig.leaderPoolSize !== b.draftConfig.leaderPoolSize) return false
  if (a.draftConfig.leaderDataVersion !== b.draftConfig.leaderDataVersion) return false
  if (a.draftConfig.banCount !== b.draftConfig.banCount) return false
  if (a.draftConfig.blindBans !== b.draftConfig.blindBans) return false
  if (a.draftConfig.blindPicks !== b.draftConfig.blindPicks) return false
  if (a.draftConfig.simultaneousPick !== b.draftConfig.simultaneousPick) return false
  if (a.draftConfig.redDeath !== b.draftConfig.redDeath) return false
  if (a.draftConfig.dealOptionsSize !== b.draftConfig.dealOptionsSize) return false
  if (a.draftConfig.randomDraft !== b.draftConfig.randomDraft) return false
  if ((a.draftConfig.closed === true) !== (b.draftConfig.closed === true)) return false
  if ((a.tournament?.id ?? null) !== (b.tournament?.id ?? null)) return false
  if ((a.tournament?.rematchWarning ?? null) !== (b.tournament?.rematchWarning ?? null)) return false
  if ((a.repeatDraft === undefined) !== (b.repeatDraft === undefined)) return false
  if ((a.repeatDraft?.kind ?? null) !== (b.repeatDraft?.kind ?? null)) return false
  if ((a.repeatDraft?.matchId ?? null) !== (b.repeatDraft?.matchId ?? null)) return false
  if (a.serverDefaults.banTimerSeconds !== b.serverDefaults.banTimerSeconds) return false
  if (a.serverDefaults.pickTimerSeconds !== b.serverDefaults.pickTimerSeconds) return false
  if (a.entries.length !== b.entries.length) return false

  for (let i = 0; i < a.entries.length; i++) {
    const aEntry = a.entries[i]
    const bEntry = b.entries[i]
    if ((aEntry == null) !== (bEntry == null)) return false
    if (!aEntry || !bEntry) continue
    if (aEntry.playerId !== bEntry.playerId) return false
    if (aEntry.displayName !== bEntry.displayName) return false
    if ((aEntry.avatarUrl ?? null) !== (bEntry.avatarUrl ?? null)) return false
  }

  return true
}
