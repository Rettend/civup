import type { LobbySeatIntent, PlayerRow, RankRoleSetDetail } from './helpers'
import type { LobbyRequestTask } from './lobby-request-lane'
import type { DraftSetupPageProps } from './types'
import type { LobbyArrangeStrategy, LobbySnapshot } from '~/client/stores'
import {
  action,
  createEffect,
  createMemo,
  createOptimistic,
  createSignal,
  createStore,
  onCleanup,
  onFlush,
  onSettled,
  reconcile,
  snapshot,
  untrack,
} from 'solid-js'
import { formatModeLabel, inferGameMode, isTeamMode as isTeamGameMode, slotToTeamIndex } from '@civup/game'
import { t } from '~/client/client/i18n'
import { isDesktop } from '~/client/platform/desktop-platform'
import { localModCheckItems, runModCheck } from '~/client/platform/mod-check'
import {
  arrangeLobbySlots,
  cancelLobby,
  avatarUrl as currentAvatarUrl,
  displayName as currentDisplayName,
  draftStore,
  fillLobbyWithTestPlayers,
  isMiniView,
  isMobileLayout,
  isSpectator,
  connectionStatus,
  lobbyModChecks,
  lobbyReady,
  placeLobbySlot,
  repeatLobbyDraft,
  removeLobbySlot,
  sendCancel,
  sendLobbyReady,
  sendModCheck,
  sendStart,
  startLobbyDraft,
  transferLobbyHost,
  updateLobbyConfig,
  userId,
} from '~/client/stores'
import { buildFfaRows, buildMiniColumns, buildTeamRows, splitFfaRows } from './draftSetupRows'
import {
  applyLobbyIntents,
  buildLobbyBalanceSummary,
  hasViewerPlacement,
  resolveOptimisticLobbyPlacementAction,
  resolvePendingJoinGhostSlot,
} from './helpers'
import { createLobbyConfigSave } from './lobby-config-save'
import { createLobbyRequestLane } from './lobby-request-lane'
import { useDraftSetupConfigState } from './useDraftSetupConfigState'

const CONFIG_MESSAGE_TIMEOUT_MS = 4000
const READY_SETTLE_MS = 180

export function useDraftSetupState(props: DraftSetupPageProps) {
  const state = () => draftStore.state
  // Server snapshots are reconciled into one store, so a partial or repeated snapshot only updates the values that
  // changed and every seat, row, button and dropdown keeps its element.
  const [server, setServer] = createStore<{ lobby: LobbySnapshot | null }>({
    lobby: untrack(() => copyLobby(props.lobby ?? null)),
  })
  const lobbyState = () => server.lobby
  const [repeatAvailability, setRepeatAvailability] = createSignal(
    untrack(() => ({ id: props.lobby?.id, value: props.lobby?.repeatDraft ?? null })),
  )
  const [configMessage, setConfigMessage] = createSignal<string | null>(null)
  const [configMessageTone, setConfigMessageTone] = createSignal<'error' | 'info' | 'warning' | null>(null)
  const [rankRoleSetDetail, setRankRoleSetDetail] = createSignal<RankRoleSetDetail | null>(null)
  const [dragOverSlot, setDragOverSlot] = createSignal<number | null>(null)
  // Each action shows its result at once through optimistic values, which revert when the action finishes. By then
  // the server's answer has been accepted, so nothing flickers back.
  const [seatIntents, setSeatIntents] = createOptimistic<LobbySeatIntent[]>([])
  const [joinSlot, setJoinSlot] = createOptimistic<number | null>(null)
  const [lobbyBusy, setLobbyBusy] = createOptimistic(false)
  const [pendingArrangeStrategy, setPendingArrangeStrategy] = createOptimistic<LobbyArrangeStrategy | null>(null)
  const [startPending, setStartPending] = createOptimistic(false)
  const [repeatPending, setRepeatPending] = createOptimistic(false)
  const [cancelPending, setCancelPending] = createOptimistic(false)
  const [pendingSteamLink, setPendingSteamLink] = createOptimistic<{ link: string | null } | null>(null)
  const lobbyRequests = new Set<Promise<unknown>>()
  let configMessageTimeout: ReturnType<typeof setTimeout> | null = null

  const applyLobbySnapshot = (incomingLobby: LobbySnapshot | null, onlyCurrent = false) => {
    const current = untrack(lobbyState)
    if (!incomingLobby) {
      if (!onlyCurrent) setServer(draft => void (draft.lobby = null))
      return
    }
    if (current?.id !== incomingLobby.id) {
      if (!onlyCurrent) setServer(draft => void (draft.lobby = copyLobby(incomingLobby)))
      return
    }
    if (incomingLobby.revision < current.revision) return
    const next = copyLobby({
      ...incomingLobby,
      tournament: incomingLobby.tournament === undefined ? snapshot(current.tournament) : incomingLobby.tournament,
      // Only the selected session feed resolves whether a draft can be repeated.
      repeatDraft:
        incomingLobby.repeatDraft === undefined && incomingLobby.revision === current.revision
          ? snapshot(current.repeatDraft)
          : incomingLobby.repeatDraft,
    })!
    // An action response or shared feed can arrive after the personalized socket message.
    const id = userId()
    if (
      id &&
      next.placement &&
      current.placement &&
      current.mode === next.mode &&
      current.placement.startsAt === next.placement.startsAt &&
      !hasViewerPlacement(next, id) &&
      hasViewerPlacement(current, id)
    ) {
      const global = current.placement.statesByPlayerId[id]
      const mode = current.placement.modeStatesByPlayerId?.[id]
      if (global) next.placement.statesByPlayerId[id] = snapshot(global)
      if (mode && next.placement.modeStatesByPlayerId) next.placement.modeStatesByPlayerId[id] = snapshot(mode)
      next.placement.viewerIncluded = true
    }
    setServer(draft => {
      if (draft.lobby) reconcile(next)(draft.lobby)
    })
  }

  createEffect(
    () => props.lobby ?? null,
    lobby => applyLobbySnapshot(lobby),
  )

  // Seat moves, settings and other lobby changes from this page reach the server one at a time.
  const lobbyLane = createLobbyRequestLane()
  /** Keeps track of a lobby request so later requests such as starting the draft wait for it. */
  const trackLobbyRequest = (request: (task: LobbyRequestTask) => Promise<unknown>, key?: string) => {
    const guarded = async (task: LobbyRequestTask) => {
      try {
        await request(task)
      } catch (error) {
        console.error('Lobby request failed', error)
        if (!task.superseded()) showErrorMessage(t('draft_setup_failed_to_save'))
      }
    }
    const running = key ? lobbyLane.replace(key, guarded) : lobbyLane.queue(() => guarded({ superseded: () => false }))
    lobbyRequests.add(running)
    void running.finally(() => lobbyRequests.delete(running))
    return running
  }
  const waitForLobbyRequests = () => Promise.allSettled(lobbyRequests)
  const seatAction = action(function* (
    intent: LobbySeatIntent | null,
    ghostSlot: number | null,
    request: (task: LobbyRequestTask) => Promise<unknown>,
    /** A newer seat change with the same key replaces this one if it has not been sent yet. */
    key?: string,
  ) {
    setLobbyBusy(true)
    if (intent) setSeatIntents(intents => [...intents, intent])
    if (ghostSlot != null) setJoinSlot(ghostSlot)
    yield trackLobbyRequest(request, key)
  })
  const arrangeAction = action(function* (strategy: LobbyArrangeStrategy, request: () => Promise<unknown>) {
    setLobbyBusy(true)
    setPendingArrangeStrategy(strategy)
    yield trackLobbyRequest(request)
  })
  const steamLinkAction = action(function* (link: string | null, request: () => Promise<unknown>) {
    setPendingSteamLink({ link })
    // The link waits for queued settings first, and those settings need the lane, so only the send itself joins it.
    const running = request().catch(error => {
      console.error('Lobby request failed', error)
      showErrorMessage(t('draft_setup_failed_to_save'))
    })
    lobbyRequests.add(running)
    void running.finally(() => lobbyRequests.delete(running))
    yield running
  })
  const startAction = action(function* (request: () => Promise<unknown>) {
    setStartPending(true)
    yield request()
  })
  const repeatAction = action(function* (request: () => Promise<unknown>) {
    setRepeatPending(true)
    yield request()
  })
  const cancelAction = action(function* (request: () => Promise<unknown>) {
    setCancelPending(true)
    yield request()
  })
  /** The draft is starting or the lobby is being cancelled; the only time lobby controls are locked. */
  const lobbyEnding = () => startPending() || repeatPending() || cancelPending()
  const seatsLocked = () => lobbyEnding() || (lobbyState() != null && lobbyState()?.status !== 'open')

  const clearConfigMessage = () => {
    if (configMessageTimeout) {
      clearTimeout(configMessageTimeout)
      configMessageTimeout = null
    }
    setConfigMessage(null)
    setConfigMessageTone(null)
    setRankRoleSetDetail(null)
  }
  const scheduleConfigMessageClear = () => {
    if (configMessageTimeout) clearTimeout(configMessageTimeout)
    configMessageTimeout = setTimeout(() => {
      configMessageTimeout = null
      clearConfigMessage()
    }, CONFIG_MESSAGE_TIMEOUT_MS)
  }
  const showErrorMessage = (message: string) => {
    setConfigMessage(message)
    setConfigMessageTone('error')
    setRankRoleSetDetail(null)
    scheduleConfigMessageClear()
  }
  const showInfoMessage = (message: string) => {
    setConfigMessage(message)
    setConfigMessageTone('info')
    setRankRoleSetDetail(null)
    scheduleConfigMessageClear()
  }
  const showRankRoleSetMessage = (detail: RankRoleSetDetail) => {
    setConfigMessage(t('draft_setup_rank_set', { bound: detail.boundLabel, role: detail.roleLabel }))
    setConfigMessageTone('info')
    setRankRoleSetDetail(detail)
    scheduleConfigMessageClear()
  }

  // A write in the same event as an action is held until the action finishes. Clear the message on its own.
  const clearConfigMessageNow = () => onFlush(clearConfigMessage)

  onSettled(() => () => {
    if (configMessageTimeout) clearTimeout(configMessageTimeout)
  })

  const lobbySave = createLobbyConfigSave(
    lobbyState,
    lobby => applyLobbySnapshot(lobby, true),
    showErrorMessage,
    lobbyLane.queue,
  )
  const currentLobby = createMemo(() =>
    applyLobbyIntents(
      lobbyState(),
      seatIntents(),
      lobbySave.optimistic()?.patch.targetSize,
      userId(),
      currentDisplayName(),
      currentAvatarUrl(),
    ),
  )
  const persistentConfigMessage = () => currentLobby()?.tournament?.rematchWarning ?? null
  const effectiveConfigMessage = () => configMessage() ?? persistentConfigMessage()
  const effectiveConfigMessageTone = () => configMessageTone() ?? (persistentConfigMessage() ? 'warning' : null)
  const [previewSlot, setPreviewSlot] = createSignal<number | null>(null)
  const lobbyBalance = createMemo(() => buildLobbyBalanceSummary(currentLobby(), userId(), previewSlot()))
  const teamBalance = (team: number) => lobbyBalance()?.teams.find(summary => summary.team === team) ?? null
  const pendingSelfJoinSlot = () =>
    resolvePendingJoinGhostSlot(
      currentLobby(),
      userId(),
      props.showJoinPending === true || joinSlot() != null,
      props.joinEligibility,
      joinSlot(),
    )
  const steamLobbyLink = () => {
    const pending = pendingSteamLink()
    return pending ? pending.link : (currentLobby()?.steamLobbyLink ?? props.steamLobbyLink ?? null)
  }
  const isLobbyMode = () => currentLobby() != null
  const hostId = () => currentLobby()?.hostId ?? draftStore.hostId ?? state()?.seats[0]?.playerId ?? null
  const amHost = () => {
    const id = userId()
    return Boolean(id && id === hostId())
  }
  const lobbyMode = () => inferGameMode(currentLobby()?.mode ?? state()?.formatId)
  const formatLabel = () => {
    const lobby = currentLobby()
    if (lobby)
      return formatModeLabel(lobby.mode, 'DRAFT', {
        redDeath: configState.derived.draftConfig().redDeath,
        civBlitz: configState.derived.draftConfig().civBlitz,
        targetSize: lobby.targetSize,
      })
    return formatModeLabel(inferGameMode(state()?.formatId), 'DRAFT', {
      redDeath: configState.derived.isRedDeath(),
      targetSize: state()?.seats.length,
    })
  }
  const miniFormatLabel = () => {
    const lobby = currentLobby()
    if (lobby)
      return formatModeLabel(lobby.mode, 'DRAFT', {
        redDeath: configState.derived.draftConfig().redDeath,
        compactRedDeath: true,
        civBlitz: configState.derived.draftConfig().civBlitz,
        targetSize: lobby.targetSize,
      })
    return formatModeLabel(inferGameMode(state()?.formatId), 'DRAFT', {
      redDeath: configState.derived.isRedDeath(),
      compactRedDeath: true,
      targetSize: state()?.seats.length,
    })
  }
  const statsLabel = () => {
    const config = configState.derived.draftConfig()
    if (config.civBlitz) return t('draft_setup_civ_blitz')
    if (config.redDeath) return t('draft_setup_red_death')

    const lobby = currentLobby()
    const baseLabel = lobby
      ? formatModeLabel(lobby.mode, 'DRAFT', { targetSize: lobby.targetSize })
      : formatModeLabel(inferGameMode(state()?.formatId), 'DRAFT', { targetSize: state()?.seats.length })
    return t('draft_setup_stats_label', { mode: baseLabel })
  }
  const isTeamMode = () => {
    const lobby = currentLobby()
    if (lobby) return inferGameMode(lobby.mode) !== 'ffa'
    return state()?.seats.some(seat => seat.team != null) ?? false
  }
  const teamIndices = () => {
    const lobby = currentLobby()
    if (lobby) {
      const mode = inferGameMode(lobby.mode)
      const indices = new Set<number>()
      for (let slot = 0; slot < lobby.entries.length; slot++) {
        const team = slotToTeamIndex(mode, slot, lobby.targetSize)
        if (team != null) indices.add(team)
      }
      return [...indices].sort((a, b) => a - b)
    }
    return Array.from(new Set((state()?.seats ?? []).flatMap(seat => (seat.team == null ? [] : [seat.team])))).sort(
      (a, b) => a - b,
    )
  }
  const filledSlots = () => currentLobby()?.entries.filter(entry => entry != null).length ?? 0
  const currentUserLobbySlot = createMemo(() => {
    const id = userId()
    if (!id) return null
    const slot = currentLobby()?.entries.findIndex(entry => entry?.playerId === id) ?? -1
    return slot >= 0 ? slot : null
  })
  const isCurrentUserSlotted = () => currentUserLobbySlot() != null

  const configState = useDraftSetupConfigState({
    props,
    currentLobby,
    amHost,
    isLobbyMode,
    lobbyMode,
    filledSlots,
    lobbySave,
    lobbyEnding,
    lobbyBusy: () => lobbyBusy() || startPending(),
    clearConfigMessage,
    showErrorMessage,
    showInfoMessage,
    showRankRoleSetMessage,
  })

  createEffect(
    () => {
      const current = lobbyState()
      return { id: current?.id, saving: configState.pending.lobbyConfig(), value: current?.repeatDraft }
    },
    ({ id, saving, value }) => {
      setRepeatAvailability(previous => {
        if (previous.id !== id) return { id, value: value ?? null }
        if (saving || value === undefined || value === previous.value) return previous
        return { id, value }
      })
    },
  )
  const repeatDraft = () => repeatAvailability().value
  const lobbyRankBadge = () => {
    const rank = currentLobby()?.lobbyRank ?? null
    if (!rank) return null

    // Without the server's rank role the tier number means nothing to players.
    const roleOption = configState.options.rankedRoles().find(option => option.tier === rank.tier)
    if (!roleOption) return null
    return {
      label: roleOption.label,
      color: roleOption.color ?? null,
      leaderPoolSize: rank.leaderPoolSize,
    }
  }

  const arrangeTargetLabel = () => (isTeamGameMode(lobbyMode()) ? 'teams' : 'seat order')
  const randomizeButtonLabel = () =>
    isTeamGameMode(lobbyMode()) ? t('draft_setup_shuffle_players') : t('draft_setup_randomize_seats')
  const randomizeButtonTitle = () =>
    isTeamGameMode(lobbyMode()) ? t('draft_setup_shuffle_players') : t('draft_setup_randomize_seats')
  const showRandomizeLobbyAction = () => lobbyMode() !== '1v1'
  const showBalanceLobbyAction = () => lobbyMode() !== '1v1'
  const seatCountToggleConfig = () => {
    const lobby = currentLobby()
    if (!lobby) return null
    if (lobbyMode() === '2v2') {
      return {
        collapsedSize: 4,
        expandedSize: 8,
        addLabel: t('draft_setup_add_two_teams'),
        removeLabel: t('draft_setup_remove_extra_teams'),
        addMessage: t('draft_setup_added_two_teams'),
        removeMessage: t('draft_setup_removed_extra_teams'),
        blockedTitle: t('draft_setup_clear_teams'),
      }
    }
    if (
      lobbyMode() === 'ffa' &&
      !configState.derived.optimisticDraftConfig().redDeath &&
      (lobby.targetSize === 8 || lobby.targetSize === 12)
    ) {
      return {
        collapsedSize: 8,
        expandedSize: 12,
        addLabel: t('draft_setup_add_more_seats'),
        removeLabel: t('draft_setup_remove_extra_seats'),
        addMessage: t('draft_setup_added_four_seats'),
        removeMessage: t('draft_setup_removed_extra_seats'),
        blockedTitle: t('draft_setup_clear_ffa_seats'),
      }
    }
    return null
  }
  const showSeatCountToggle = () => seatCountToggleConfig() != null
  const hasExpandedSeats = () => currentLobby()?.targetSize === seatCountToggleConfig()?.expandedSize
  const extraSeatsOccupied = () => {
    const config = seatCountToggleConfig()
    if (!config) return false
    return (currentLobby()?.entries.slice(config.collapsedSize) ?? []).some(entry => entry != null)
  }
  const canToggleSeatCount = () => amHost() && !seatsLocked() && (!hasExpandedSeats() || !extraSeatsOccupied())
  const seatCountToggleLabel = () => {
    const config = seatCountToggleConfig()
    if (!config) return ''
    return hasExpandedSeats() ? config.removeLabel : config.addLabel
  }
  const seatCountToggleTitle = () =>
    hasExpandedSeats() && extraSeatsOccupied() ? (seatCountToggleConfig()?.blockedTitle ?? '') : seatCountToggleLabel()
  const isLargeTeamLobbyMode = () => isLobbyMode() && (lobbyMode() === '5v5' || lobbyMode() === '6v6')
  const canCurrentUserPlaceSelf = () => {
    if (!isLobbyMode() || !userId()) return false
    if (props.showJoinPending && !isCurrentUserSlotted()) return false
    if (props.joinEligibility && !props.joinEligibility.canJoin && !isCurrentUserSlotted()) return false
    return true
  }
  const joinLobbyTargetSlot = createMemo(() => {
    const lobby = currentLobby()
    const currentUserId = userId()
    if (!lobby || !currentUserId || isCurrentUserSlotted()) return null
    const suggestedSlot = resolvePendingJoinGhostSlot(lobby, currentUserId, true, props.joinEligibility ?? null)
    if (suggestedSlot != null) return suggestedSlot
    const firstEmptySlot = lobby.entries.findIndex(entry => entry == null)
    return firstEmptySlot >= 0 ? firstEmptySlot : null
  })
  const canJoinLobby = () => !isCurrentUserSlotted() && canCurrentUserPlaceSelf() && joinLobbyTargetSlot() != null
  const canLeaveLobby = () => isLobbyMode() && !amHost() && currentUserLobbySlot() != null
  const joinLobbyButtonTitle = () => {
    if (props.showJoinPending) return t('draft_setup_joining_lobby')
    if (props.joinEligibility?.blockedReason) return props.joinEligibility.blockedReason
    if (joinLobbyTargetSlot() == null) return t('draft_setup_no_empty_seats')
    return t('draft_setup_join_lobby')
  }

  const rowBuildInput = createMemo(() => ({
    lobby: currentLobby(),
    draftState: state(),
    hostId: hostId(),
    currentUserId: userId(),
    currentUserDisplayName: currentDisplayName(),
    currentUserAvatarUrl: currentAvatarUrl(),
    pendingSelfJoinSlot: pendingSelfJoinSlot(),
  }))
  // Memoized so that unrelated re-renders (e.g. `lobbyActionPending` toggling
  // while the host is performing an arrange) don't rebuild the row objects and
  // force `<For>` to remount chip DOM — that would cancel the FLIP animation
  // in `DraftSetupPlayersPanel` mid-flight.
  const teamRowsByTeam = createMemo(() => {
    const input = rowBuildInput()
    const map = new Map<number, PlayerRow[]>()
    for (const team of teamIndices()) map.set(team, buildTeamRows(input, team))
    return map
  })
  const teamRows = (team: number) => teamRowsByTeam().get(team) ?? []
  const ffaRows = createMemo(() => buildFfaRows(rowBuildInput()))
  const ffaColumnsSplit = createMemo(() => splitFfaRows(ffaRows()))
  const ffaFirstColumn = () => ffaColumnsSplit()[0]
  const ffaSecondColumn = () => ffaColumnsSplit()[1]
  const ffaColumnsPair = createMemo<[PlayerRow[], PlayerRow[]]>(() => [ffaFirstColumn(), ffaSecondColumn()])

  const canJoinSlot = (row: PlayerRow) => row.empty && !seatsLocked() && canCurrentUserPlaceSelf()
  const seatControls = (row: PlayerRow): 'manage' | 'leave' | null => {
    if (!isLobbyMode() || seatsLocked() || row.empty || !row.playerId || row.pendingSelf || row.isHost) return null
    const id = userId()
    if (amHost()) return 'manage'
    return row.playerId === id ? 'leave' : null
  }
  const readyScope = createMemo(() => {
    const lobby = currentLobby()
    const id = userId()
    return lobby?.status === 'open' && id && isCurrentUserSlotted() && !amHost()
      ? JSON.stringify([lobby.id, lobby.mode, id])
      : null
  })
  const [desiredReady, setDesiredReady] = createSignal<boolean | null>(null)
  let savingReady = false
  let nextReadySend = 0
  let readyTimer: ReturnType<typeof setTimeout> | undefined
  let readyGeneration = 0
  let disposed = false
  const clearReady = () => {
    clearTimeout(readyTimer)
    setDesiredReady(null)
  }
  createEffect(readyScope, () => {
    readyGeneration++
    clearReady()
  })
  onCleanup(() => {
    disposed = true
    clearTimeout(readyTimer)
  })
  const confirmedReady = () => {
    const ready = lobbyReady()
    return ready?.lobbyId === currentLobby()?.id && !!ready?.playerIds.includes(userId() ?? '')
  }
  const scheduleReady = (desired: boolean) => {
    clearTimeout(readyTimer)
    if (!savingReady && desired === confirmedReady()) return clearReady()
    setDesiredReady(desired)
    if (!savingReady) readyTimer = setTimeout(saveReady, Math.max(READY_SETTLE_MS, nextReadySend - Date.now()))
  }
  const saveReady = async () => {
    const lobby = currentLobby()
    const sent = desiredReady()
    if (!lobby || !readyScope() || sent == null || sent === confirmedReady()) return clearReady()
    const started = readyGeneration
    savingReady = true
    nextReadySend = Date.now() + 1000
    const result = await sendLobbyReady(lobby.id, lobby.mode, sent)
    if (disposed) return
    savingReady = false
    const desired = desiredReady()
    if (desired == null) return
    if (started !== readyGeneration) return scheduleReady(desired)
    if (!result) {
      clearReady()
      showErrorMessage(t('lobby_ready_failed'))
      return
    }
    if (typeof result === 'object') nextReadySend = Math.max(nextReadySend, Date.now() + result.retryAfterMs)
    if (result === true && sent === desired) return clearReady()
    scheduleReady(desired)
  }
  const handleToggleReady = () => {
    if (readyScope() && !seatsLocked()) scheduleReady(!isCurrentUserReady())
  }
  const readyPlayerIds = createMemo(() => {
    const lobby = currentLobby()
    const ready = lobbyReady()
    const ids = new Set(lobby && lobby.status === 'open' && ready?.lobbyId === lobby.id ? ready.playerIds : [])
    const id = userId()
    if (id && readyScope() && desiredReady() != null) {
      if (desiredReady()) ids.add(id)
      else ids.delete(id)
    }
    return ids
  })
  const isRowReady = (row: PlayerRow) =>
    !row.isHost && !row.empty && !row.pendingSelf && readyPlayerIds().has(row.playerId ?? '')
  const isCurrentUserReady = () => readyPlayerIds().has(userId() ?? '')
  const readyCount = createMemo(() => {
    const lobby = currentLobby()
    if (!lobby) return { ready: 0, total: 0 }
    const guests = lobby.entries.flatMap(entry => (entry && entry.playerId !== lobby.hostId ? [entry.playerId] : []))
    return { ready: 1 + guests.filter(id => readyPlayerIds().has(id)).length, total: 1 + guests.length }
  })
  const seatModChecks = createMemo(() => {
    const lobby = currentLobby()
    const checks = lobbyModChecks()
    return lobby && lobby.status === 'open' && checks?.lobbyId === lobby.id ? checks.checks : {}
  })
  const rowModCheck = (row: PlayerRow) => (row.empty || !row.playerId ? undefined : seatModChecks()[row.playerId])
  const modProblemCount = () => Object.values(seatModChecks()).filter(check => check.status === 'problem').length
  // Desktop players send only the ids of failed checks, so others can see who needs to fix their mods.
  const modCheckTarget = createMemo(() => {
    const lobby = currentLobby()
    if (!isDesktop() || !lobby || lobby.status !== 'open' || connectionStatus() !== 'connected') return null
    const id = userId()
    if (!id || !lobby.entries.some(entry => entry?.playerId === id)) return null
    return `${lobby.id}|${configState.derived.draftConfig().leaderDataVersion ?? 'live'}`
  })
  let lastModCheckAt = 0
  const reportModCheck = (target: string) => {
    lastModCheckAt = Date.now()
    const [lobbyId, version] = target.split('|') as [string, 'live' | 'beta']
    void runModCheck().then(check => {
      if (check && untrack(modCheckTarget) === target) sendModCheck(lobbyId, localModCheckItems(check, version))
    })
  }
  createEffect(modCheckTarget, target => {
    if (!target) return
    reportModCheck(target)
    const onFocus = () => {
      if (Date.now() - lastModCheckAt > 15_000) reportModCheck(target)
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  })
  const canDragRow = (row: PlayerRow) => {
    if (!isLobbyMode() || seatsLocked() || row.empty || !row.playerId || row.pendingSelf) return false
    const id = userId()
    if (!id) return false
    if (amHost()) return true
    return row.playerId === id
  }
  const canDropOnRow = (row: PlayerRow, dragged: string) => {
    if (!isLobbyMode() || seatsLocked()) return false
    const id = userId()
    if (!dragged || !id) return false
    if (amHost()) return true
    return dragged === id && row.empty
  }

  const handleSeatCountToggle = () => {
    const lobby = currentLobby()
    const config = seatCountToggleConfig()
    if (!lobby || !config || !canToggleSeatCount()) return
    const expand = lobby.targetSize <= config.collapsedSize
    void configState.actions.changeTargetSize(
      expand ? config.expandedSize : config.collapsedSize,
      expand ? config.addMessage : config.removeMessage,
    )
  }
  const handleFillTestPlayers = () => {
    const lobby = currentLobby()
    const currentUserId = userId()
    if (!lobby || !currentUserId || !amHost() || seatsLocked()) return
    clearConfigMessageNow()
    return seatAction(null, null, async () => {
      const result = await fillLobbyWithTestPlayers(lobby.mode, lobby.id, currentUserId)
      if (!result.ok) return showErrorMessage(result.error)
      if (result.lobby) applyLobbySnapshot(result.lobby, true)
      showInfoMessage(
        result.addedCount > 0
          ? result.addedCount === 1
            ? t('draft_setup_added_test_player', { count: result.addedCount })
            : t('draft_setup_added_test_players', { count: result.addedCount })
          : t('draft_setup_lobby_full'),
      )
    })
  }
  const handleMovePlayerToSlot = (slot: number, draggedPlayerId: string) => {
    const lobby = currentLobby()
    const currentUserId = userId()
    if (!lobby || !currentUserId || seatsLocked()) return
    const movingSelf = draggedPlayerId === currentUserId
    const intent = resolveOptimisticLobbyPlacementAction(lobby, currentUserId, draggedPlayerId, slot, amHost())
    const ghostSlot = movingSelf && !isCurrentUserSlotted() && props.joinEligibility?.canJoin !== false ? slot : null
    const payload: {
      lobbyId: string
      userId: string
      targetSlot: number
      playerId?: string
      displayName?: string
      avatarUrl?: string | null
    } = {
      lobbyId: lobby.id,
      userId: currentUserId,
      targetSlot: slot,
      displayName: currentDisplayName(),
      avatarUrl: currentAvatarUrl(),
    }
    if (amHost() && draggedPlayerId !== currentUserId) payload.playerId = draggedPlayerId
    clearConfigMessageNow()
    // Only the last seat chosen for a player matters, so a newer move replaces one that is still waiting.
    return seatAction(
      intent,
      ghostSlot,
      async task => {
        const result = await placeLobbySlot(lobby.mode, payload)
        if (!result.ok) {
          // The player already chose another seat; that move decides where they end up.
          if (!task.superseded()) showErrorMessage(result.error)
          return
        }
        if (result.lobby) applyLobbySnapshot(result.lobby, true)
        if (result.transferNotice) showInfoMessage(result.transferNotice)
      },
      `seat:${draggedPlayerId}`,
    )
  }
  const [joining, setJoining] = createSignal(false)
  const handlePlaceSelf = async (slot: number) => {
    const currentUserId = userId()
    if (!currentUserId) return
    if (!isCurrentUserSlotted() && props.onJoinLobby) {
      if (joining()) return
      setJoining(true)
      try {
        await props.onJoinLobby(slot)
      } finally {
        setJoining(false)
      }
      return
    }
    await handleMovePlayerToSlot(slot, currentUserId)
  }
  const handleRemoveFromSlot = (slot: number) => {
    const lobby = currentLobby()
    const currentUserId = userId()
    if (!lobby || !currentUserId || seatsLocked()) return
    const removingPlayerId = lobby.entries[slot]?.playerId ?? null
    let intent: LobbySeatIntent | null = null
    if (removingPlayerId === currentUserId) intent = { kind: 'remove-self' }
    else if (removingPlayerId && amHost()) intent = { kind: 'remove-player', playerId: removingPlayerId }
    clearConfigMessageNow()
    return seatAction(intent, null, async () => {
      const result = await removeLobbySlot(lobby.mode, { lobbyId: lobby.id, userId: currentUserId, slot })
      if (!result.ok) return showErrorMessage(result.error)
      if (result.lobby) applyLobbySnapshot(result.lobby, true)
    })
  }
  const handleTransferHost = (targetPlayerId: string) => {
    const lobby = currentLobby()
    const currentUserId = userId()
    if (!lobby || !currentUserId || !amHost() || seatsLocked()) return
    if (targetPlayerId === lobby.hostId) return
    const targetName = lobby.entries.find(entry => entry?.playerId === targetPlayerId)?.displayName ?? t('player')
    clearConfigMessageNow()
    return seatAction({ kind: 'transfer-host', playerId: targetPlayerId }, null, async () => {
      const result = await transferLobbyHost(lobby.mode, { lobbyId: lobby.id, userId: currentUserId, targetPlayerId })
      if (!result.ok) return showErrorMessage(result.error)
      if (result.lobby) applyLobbySnapshot(result.lobby, true)
      showInfoMessage(t('draft_setup_now_host', { name: targetName }))
    })
  }
  /** Settings and seat changes still in flight finish before the draft starts. */
  const waitForLobbyChanges = async () => {
    const configSaved = await configState.actions.flushPendingEdits()
    await waitForLobbyRequests()
    return configSaved
  }
  const handleStartLobbyDraftAction = () => {
    const lobby = currentLobby()
    const currentUserId = userId()
    if (!lobby || !currentUserId || !amHost() || !configState.derived.canStartLobby() || lobbyEnding()) return
    clearConfigMessageNow()
    // oxlint-disable-next-line solid/reactivity -- Checks the lobby again once earlier changes have saved.
    return startAction(async () => {
      if (!(await waitForLobbyChanges())) return

      const latestLobby = currentLobby()
      const latestUserId = userId()
      if (!latestLobby || !latestUserId || !amHost() || !configState.derived.canStartLobby()) return

      const result = await startLobbyDraft(latestLobby.mode, latestLobby.id, latestUserId)
      if (!result.ok) return showErrorMessage(result.error)
      props.onLobbyStarted?.(result.matchId, latestLobby.steamLobbyLink, result.sessionAccessToken)
      showInfoMessage(t('draft_setup_draft_created'))
    })
  }
  const handleRepeatLobbyDraftAction = () => {
    const lobby = currentLobby()
    const currentUserId = userId()
    if (!lobby || !currentUserId || !amHost() || !repeatDraft() || lobbyEnding()) return
    clearConfigMessageNow()
    // oxlint-disable-next-line solid/reactivity -- Checks the lobby again once earlier changes have saved.
    return repeatAction(async () => {
      const configSaved = await waitForLobbyChanges()
      const latestLobby = currentLobby()
      if (!configSaved || latestLobby?.id !== lobby.id || !amHost() || !repeatDraft()) return
      const result = await repeatLobbyDraft(latestLobby.mode, latestLobby.id, currentUserId)
      if (!result.ok) return showErrorMessage(result.error)
      props.onLobbyStarted?.(result.matchId, lobby.steamLobbyLink, result.sessionAccessToken)
      showInfoMessage(result.kind === 'resume' ? t('draft_setup_draft_restored') : t('draft_setup_draft_repeated'))
    })
  }
  const handleArrangeLobby = (strategy: LobbyArrangeStrategy) => {
    const lobby = currentLobby()
    const currentUserId = userId()
    if (!lobby || !currentUserId || !amHost() || seatsLocked()) return
    const mode = lobbyMode()
    clearConfigMessageNow()
    return arrangeAction(strategy, async () => {
      const result = await arrangeLobbySlots(lobby.mode, lobby.id, currentUserId, strategy)
      if (!result.ok) return showErrorMessage(result.error)
      if (result.lobby) applyLobbySnapshot(result.lobby, true)
      showInfoMessage(
        strategy === 'balance'
          ? isTeamGameMode(mode)
            ? t('draft_setup_teams_auto_balanced_message')
            : t('draft_setup_seats_auto_balanced_message')
          : strategy === 'shuffle-teams'
            ? mode === '1v1'
              ? t('draft_setup_first_pick_randomized_message')
              : t('draft_setup_teams_shuffled_message')
            : isTeamGameMode(mode)
              ? t('draft_setup_teams_randomized_message')
              : t('draft_setup_seats_randomized_message'),
      )
    })
  }
  const handleCancelAction = () => {
    if (cancelPending()) return
    const lobby = currentLobby()
    if (!lobby) {
      sendCancel('cancel')
      return
    }
    const currentUserId = userId()
    if (!currentUserId) return showErrorMessage(t('draft_setup_unknown_user'))
    clearConfigMessageNow()
    return cancelAction(async () => {
      const result = await cancelLobby(lobby.mode, lobby.id, currentUserId)
      if (!result.ok) return showErrorMessage(result.error)
      showInfoMessage(t('draft_setup_lobby_cancelled'))
    })
  }
  const handleSaveSteamLink = (link: string | null) => {
    const lobby = currentLobby()
    const currentUserId = userId()
    if (!lobby || !currentUserId || !isCurrentUserSlotted() || link === steamLobbyLink()) return
    // The link editor closes in the same event; start the save after that close lands.
    onFlush(() => {
      clearConfigMessage()
      // oxlint-disable-next-line solid/reactivity -- Reads the lobby as it is once earlier settings have saved.
      void steamLinkAction(link, async () => {
        await lobbySave.wait()
        const current = lobbyState()
        if (current?.id !== lobby.id) return
        const result = await lobbyLane.queue(() =>
          updateLobbyConfig(current.mode, lobby.id, currentUserId, { steamLobbyLink: link }),
        )
        if (!result.ok) return showErrorMessage(result.error)
        if (result.lobby) applyLobbySnapshot(result.lobby, true)
        showInfoMessage(link ? t('draft_setup_steam_link_updated') : t('draft_setup_steam_link_cleared'))
      })
    })
  }

  const miniColumns = () =>
    buildMiniColumns({
      isTeamMode: isTeamMode(),
      teamIndices: teamIndices(),
      teamRows,
      ffaColumns: [ffaFirstColumn(), ffaSecondColumn()],
      draftState: state(),
      previewPicks: draftStore.previews.picks,
    })
  const setupStatusText = () => {
    if (isLobbyMode()) {
      if (amHost())
        return configState.derived.canStartLobby()
          ? t('draft_setup_status_ready')
          : t('draft_setup_status_waiting_players')
      return isCurrentUserSlotted() ? t('draft_setup_status_waiting_host') : t('draft_setup_status_spectating')
    }
    if (amHost()) return t('draft_setup_status_ready')
    return isSpectator() ? t('draft_setup_status_spectating') : t('draft_setup_status_waiting_host')
  }
  const desktopSetupPanelMaxHeightClass = () => {
    if (amHost()) return 'lg:max-h-[432px]'
    if (isCurrentUserSlotted() && lobbyMode() === '6v6') return 'lg:max-h-[368px]'
    return 'lg:max-h-[336px]'
  }

  const handleJoinLobby = async () => {
    const slot = joinLobbyTargetSlot()
    if (slot == null) return
    await handlePlaceSelf(slot)
  }
  const handleLeaveLobby = async () => {
    const slot = currentUserLobbySlot()
    if (slot == null) return
    await handleRemoveFromSlot(slot)
  }
  const sendStartAction = () => {
    if (!amHost() || isLobbyMode() || startPending()) return
    clearConfigMessageNow()
    return startAction(async () => {
      const configSaved = await configState.actions.flushPendingEdits()
      if (!configSaved) return
      sendStart()
    })
  }

  const pending = {
    start: startPending,
    ready: () => desiredReady() != null,
    join: () => joining() || props.showJoinPending === true || joinSlot() != null,
    leave: () => seatIntents().some(intent => intent.kind === 'remove-self'),
    repeat: repeatPending,
    cancel: cancelPending,
    /** Locked only while the draft starts or the lobby is cancelled, never for other requests. */
    locked: seatsLocked,
  }

  const layout = {
    isMiniView,
    isMobileLayout,
    desktopSetupPanelMaxHeightClass,
  }

  const header = {
    steamLobbyLink,
    isLobbyMode,
    isHost: amHost,
    canSaveSteamLobbyLink: isCurrentUserSlotted,
    formatLabel,
    lobbyRank: lobbyRankBadge,
    modeLabelClass: configState.derived.modeLabelClass,
    saveSteamLobbyLink: handleSaveSteamLink,
  }

  const players = {
    sessionId: () => currentLobby()?.id ?? state()?.matchId ?? null,
    isTeamMode,
    isLargeTeamLobbyMode,
    teamIndices,
    teamRows,
    teamBalance,
    ffaColumns: ffaColumnsPair,
    dragOverSlot,
    pending,
    arrangeEvent: () => currentLobby()?.lastArrange ?? null,
    pendingArrangeStrategy,
    rankedRoles: configState.options.rankedRoles,
    statsLabel,
    placement: () => currentLobby()?.placement != null,
    unranked: configState.derived.isUnranked,
    permissions: {
      canDragRow,
      canDropOnRow,
      canJoinSlot,
      seatControls,
    },
    isRowReady,
    rowModCheck,
    actions: {
      previewSeat: setPreviewSlot,
      join: handlePlaceSelf,
      remove: handleRemoveFromSlot,
      transferHost: handleTransferHost,
      dragEnter: setDragOverSlot,
      drop: handleMovePlayerToSlot,
    },
    teamCountToggle: {
      show: showSeatCountToggle,
      expanded: hasExpandedSeats,
      canToggle: canToggleSeatCount,
      label: seatCountToggleLabel,
      title: seatCountToggleTitle,
      toggle: handleSeatCountToggle,
    },
  }

  const status = {
    text: setupStatusText,
    currentLobby,
    filledSlots,
    isCurrentUserSlotted,
    canJoinLobby,
    canLeaveLobby,
    joinLobbyButtonTitle,
  }

  const actions = {
    isHost: amHost,
    isLobbyMode,
    pending,
    canStartLobby: configState.derived.canStartLobby,
    repeatDraft,
    arrangeTargetLabel,
    randomizeButtonLabel,
    randomizeButtonTitle,
    showRandomizeLobbyAction,
    showBalanceLobbyAction,
    readyCount,
    modProblemCount,
    isCurrentUserReady,
    toggleReady: handleToggleReady,
    fillTestPlayersAvailable: configState.derived.fillTestPlayersAvailable,
    sendStart: sendStartAction,
    cancel: handleCancelAction,
    joinLobby: handleJoinLobby,
    leaveLobby: handleLeaveLobby,
    startLobbyDraft: handleStartLobbyDraftAction,
    repeatLobbyDraft: handleRepeatLobbyDraftAction,
    randomizeLobby: () => handleArrangeLobby('randomize'),
    balanceLobby: () => handleArrangeLobby('balance'),
    fillTestPlayers: handleFillTestPlayers,
  }

  const config = {
    isLobbyMode,
    isHost: amHost,
    lobbyMode,
    message: {
      text: effectiveConfigMessage,
      tone: effectiveConfigMessageTone,
      rankRoleSetDetail: () => (configMessage() ? rankRoleSetDetail() : null),
    },
    ...configState,
  }

  const mini = {
    formatLabel: miniFormatLabel,
    titleAccent: () =>
      configState.derived.isCivBlitz() ? 'cyan' : configState.derived.isRedDeath() ? 'orange' : 'gold',
    rightLabel: () => (currentLobby() ? `${filledSlots()}/${currentLobby()!.targetSize}` : null),
    columns: miniColumns,
  }

  return {
    layout,
    header,
    players,
    status,
    actions,
    config,
    mini,
  }
}

/** A private copy of a snapshot. The store updates its copy in place, which must never change the caller's object. */
function copyLobby(lobby: LobbySnapshot | null): LobbySnapshot | null {
  return lobby ? structuredClone(snapshot(lobby)) : null
}
