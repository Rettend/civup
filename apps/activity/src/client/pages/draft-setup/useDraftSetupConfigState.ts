import type { DraftTimerConfig, LobbyModeValue, RankRoleSetDetail } from './helpers'
import type { createLobbyConfigSave, LobbyConfigPatch } from './lobby-config-save'
import type { DraftSetupPageProps, EditableConfigField, LobbyEditableDraftConfig } from './types'
import type { Accessor } from 'solid-js'
import type { LobbySnapshot, RankedRoleOptionSnapshot } from '~/client/stores'
import { createEffect, createMemo, createSignal, latest, onSettled, untrack } from 'solid-js'
import {
  canStartWithPlayerCount,
  CIV_BLITZ_DEFAULT_OPTION_COUNT,
  CIV_BLITZ_MIN_OPTION_COUNT,
  formatModeLabel,
  GAME_MODE_CHOICES,
  getCivBlitzOptionCountMaximum,
  getDefaultBanCount,
  getDraftBanCount,
  inferGameMode,
  isMapVoteSupportedForMode,
  isUnrankedMode,
  maxPlayerCount,
  normalizeAvailableLeaderDataVersion,
  normalizeCompetitiveTierBounds,
  requiresRedDeathDuplicateFactions,
} from '@civup/game'
import { t } from '~/client/client/i18n'
import { createOptimisticState } from '~/client/lib/optimistic-state'
import {
  canFillLobbyWithTestPlayers,
  draftStore,
  fetchLobbyRankedRoles,
  isRedDeathDraft,
  sendConfig,
  userId,
} from '~/client/stores'
import {
  findRankedRoleOptionByTier,
  formatLeaderPoolValue,
  formatLobbyMaxRole,
  formatLobbyMinRole,
  formatTimerValue,
  getLeaderPoolSizeMaximum,
  getLeaderPoolSizeMinimum,
  getTimerConfigFromDraft,
  leaderPoolSizePlaceholder,
  leaderPoolSizeToInput,
  MAX_TIMER_MINUTES,
  normalizeLobbyRankRoleValue,
  parseLeaderPoolSizeInput,
  parseTimerMinutesInput,
  supportsBlindBansControl,
  timerSecondsToMinutesInput,
  timerSecondsToMinutesPlaceholder,
} from './helpers'

function sameLobbyDraftConfig(a: LobbyEditableDraftConfig, b: LobbyEditableDraftConfig): boolean {
  return (
    a.banTimerSeconds === b.banTimerSeconds &&
    a.pickTimerSeconds === b.pickTimerSeconds &&
    a.leaderPoolSize === b.leaderPoolSize &&
    a.leaderDataVersion === b.leaderDataVersion &&
    a.mapVoteEnabled === b.mapVoteEnabled &&
    a.banCount === b.banCount &&
    a.blindBans === b.blindBans &&
    a.blindPicks === b.blindPicks &&
    a.simultaneousPick === b.simultaneousPick &&
    a.permanentAlly === b.permanentAlly &&
    a.redDeath === b.redDeath &&
    a.dealOptionsSize === b.dealOptionsSize &&
    a.civBlitz === b.civBlitz &&
    a.civBlitzOptionCount === b.civBlitzOptionCount &&
    a.civBlitzExcludeBbgExpanded === b.civBlitzExcludeBbgExpanded &&
    a.randomDraft === b.randomDraft &&
    a.hiddenDraft === b.hiddenDraft &&
    a.duplicateFactions === b.duplicateFactions &&
    a.closed === b.closed &&
    a.matchVoice === b.matchVoice &&
    a.ranked === b.ranked
  )
}

export function useDraftSetupConfigState(input: {
  props: DraftSetupPageProps
  currentLobby: Accessor<LobbySnapshot | null>
  amHost: Accessor<boolean>
  isLobbyMode: Accessor<boolean>
  lobbyMode: Accessor<LobbyModeValue>
  filledSlots: Accessor<number>
  /** The lobby's settings save queue, shared with seat count changes. */
  lobbySave: ReturnType<typeof createLobbyConfigSave>
  /** True only while the draft is starting or the lobby is being cancelled. */
  lobbyEnding: Accessor<boolean>
  /** True while a seat change or other lobby request is in flight. */
  lobbyBusy: Accessor<boolean>
  clearConfigMessage: () => void
  showErrorMessage: (message: string) => void
  showInfoMessage: (message: string) => void
  showRankRoleSetMessage: (detail: RankRoleSetDetail) => void
}) {
  const state = () => draftStore.state
  const [banMinutes, setBanMinutes] = createSignal('')
  const [pickMinutes, setPickMinutes] = createSignal('')
  const [leaderPoolInput, setLeaderPoolInput] = createSignal('')
  const [editingField, setEditingField] = createSignal<EditableConfigField | null>(null)
  const [rankedRoleOptions, setRankedRoleOptions] = createSignal<RankedRoleOptionSnapshot[]>(
    untrack(() => input.props.prefetchedRankedRoleOptions ?? []),
  )
  const [fillTestPlayersAvailable, setFillTestPlayersAvailable] = createSignal(
    untrack(() => input.props.prefetchedFillTestPlayersAvailable ?? false),
  )
  let clampedField: EditableConfigField | null = null
  let editingFocusVersion = 0
  let editVersion = 0
  let disposed = false
  onSettled(() => () => {
    disposed = true
  })

  const lobbySave = input.lobbySave
  // Requests in flight never disable settings; only a lobby that is starting, cancelled or no longer open does.
  const controlsDisabled = () =>
    input.lobbyEnding() || (input.currentLobby() != null && input.currentLobby()?.status !== 'open')
  const canEditLobby = () => input.isLobbyMode() && input.amHost() && !controlsDisabled()

  const rankedRoleRequest = createMemo(() => {
    const lobby = input.currentLobby()
    return !lobby ? null : (input.props.prefetchedRankedRoleOptions ?? `${lobby.mode}:${lobby.id}`)
  })
  createEffect(rankedRoleRequest, request => {
    if (request == null) {
      setRankedRoleOptions([])
      return
    }
    if (typeof request !== 'string') {
      setRankedRoleOptions(request)
      return
    }

    const separator = request.indexOf(':')
    const mode = request.slice(0, separator)
    const id = request.slice(separator + 1)
    if (isUnrankedMode(inferGameMode(mode))) {
      setRankedRoleOptions([])
      return
    }

    let cancelled = false
    void (async () => {
      const snapshot = await fetchLobbyRankedRoles(mode, id)
      if (cancelled) return
      setRankedRoleOptions(snapshot?.options ?? [])
    })()
    return () => {
      cancelled = true
    }
  })

  const fillTestPlayersRequest = createMemo(() => {
    const lobby = input.currentLobby()
    return !lobby ? null : (input.props.prefetchedFillTestPlayersAvailable ?? `${lobby.mode}:${lobby.id}`)
  })
  createEffect(fillTestPlayersRequest, request => {
    if (request == null) {
      setFillTestPlayersAvailable(false)
      return
    }
    if (typeof request === 'boolean') {
      setFillTestPlayersAvailable(request)
      return
    }

    const mode = request.slice(0, request.indexOf(':'))
    let cancelled = false
    void (async () => {
      const available = await canFillLobbyWithTestPlayers(mode)
      if (cancelled) return
      setFillTestPlayersAvailable(available)
    })()
    return () => {
      cancelled = true
    }
  })

  const draftConfig = (): LobbyEditableDraftConfig => {
    const lobby = input.currentLobby()
    if (lobby) return buildEditableLobbyDraftConfig(lobby)

    const draft = state()
    return {
      ...getTimerConfigFromDraft(draft),
      leaderPoolSize: null,
      leaderDataVersion: 'live',
      mapVoteEnabled: false,
      banCount: draft ? getDraftBanCount(draft) : 0,
      blindBans: true,
      blindPicks: false,
      simultaneousPick:
        state()?.formatId === 'default-ffa-simultaneous' ||
        state()?.formatId === 'default-ffa-visible-bans-simultaneous',
      permanentAlly: true,
      redDeath: isRedDeathDraft(),
      dealOptionsSize: null,
      civBlitz: false,
      civBlitzOptionCount: CIV_BLITZ_DEFAULT_OPTION_COUNT,
      civBlitzExcludeBbgExpanded: true,
      randomDraft: false,
      hiddenDraft: false,
      duplicateFactions: false,
      closed: false,
      matchVoice: false,
      ranked: true,
    }
  }

  const timerConfig = (): DraftTimerConfig => ({
    banTimerSeconds: draftConfig().banTimerSeconds,
    pickTimerSeconds: draftConfig().pickTimerSeconds,
  })

  const serverDefaultTimerConfig = (): DraftTimerConfig => {
    const lobby = input.currentLobby()
    return lobby
      ? {
          banTimerSeconds: lobby.serverDefaults.banTimerSeconds,
          pickTimerSeconds: lobby.serverDefaults.pickTimerSeconds,
        }
      : { banTimerSeconds: null, pickTimerSeconds: null }
  }

  const leaderPoolPlayerCount = () =>
    input.currentLobby()?.entries.filter(entry => entry != null).length ?? state()?.seats.length ?? 0
  const leaderPoolValidationCount = () =>
    input.currentLobby()?.targetSize ?? state()?.seats.length ?? leaderPoolPlayerCount()
  const leaderPoolMinimumValue = () =>
    isCivBlitzLobbyMode()
      ? CIV_BLITZ_MIN_OPTION_COUNT
      : getLeaderPoolSizeMinimum(input.lobbyMode(), leaderPoolValidationCount(), optimisticDraftConfig().banCount)
  const effectiveCivBlitzExcludeBbgExpanded = () => optimisticDraftConfig().civBlitzExcludeBbgExpanded
  const leaderPoolMaximumValue = () =>
    isCivBlitzLobbyMode()
      ? getCivBlitzOptionCountMaximum(optimisticDraftConfig().leaderDataVersion, {
          excludeBbgExpanded: effectiveCivBlitzExcludeBbgExpanded(),
        })
      : getLeaderPoolSizeMaximum(optimisticDraftConfig().leaderDataVersion)
  const lobbyLeaderPoolDefaultSize = () => input.currentLobby()?.lobbyRank?.leaderPoolSize ?? null
  const isRedDeathLobbyMode = () => (input.currentLobby() ? optimisticDraftConfig().redDeath : isRedDeathDraft())
  const isCivBlitzLobbyMode = () => (input.currentLobby() ? optimisticDraftConfig().civBlitz : false)
  const leaderPoolPlaceholderValue = () => {
    if (isCivBlitzLobbyMode()) return String(draftConfig().civBlitzOptionCount ?? CIV_BLITZ_DEFAULT_OPTION_COUNT)
    if (isRedDeathLobbyMode()) return String(draftConfig().dealOptionsSize ?? 2)
    const defaultSize = lobbyLeaderPoolDefaultSize()
    return defaultSize == null
      ? leaderPoolSizePlaceholder(input.lobbyMode(), leaderPoolPlayerCount(), input.currentLobby()?.targetSize)
      : String(defaultSize)
  }
  const currentDraftLeaderPoolSize = () => {
    const draftState = state()
    if (!draftState) return null
    return new Set([
      ...draftState.availableCivIds,
      ...draftState.bans.map(selection => selection.civId),
      ...draftState.picks.map(selection => selection.civId),
    ]).size
  }
  const formattedLeaderPool = () => {
    if (isCivBlitzLobbyMode()) return String(draftConfig().civBlitzOptionCount ?? CIV_BLITZ_DEFAULT_OPTION_COUNT)
    if (isRedDeathLobbyMode()) return String(draftConfig().dealOptionsSize ?? 2)
    const lobby = input.currentLobby()
    if (lobby) {
      const leaderPoolSize = draftConfig().leaderPoolSize
      if (leaderPoolSize != null) return String(leaderPoolSize)
      const defaultSize = lobbyLeaderPoolDefaultSize()
      return defaultSize == null
        ? formatLeaderPoolValue(null, inferGameMode(lobby.mode), leaderPoolPlayerCount(), lobby.targetSize)
        : String(defaultSize)
    }
    const size = currentDraftLeaderPoolSize()
    return size == null ? t('draft_setup_unknown') : String(size)
  }
  const banTimerPlaceholder = () => timerSecondsToMinutesPlaceholder(serverDefaultTimerConfig().banTimerSeconds)
  const pickTimerPlaceholder = () => timerSecondsToMinutesPlaceholder(serverDefaultTimerConfig().pickTimerSeconds)
  const timerInputStep = (value: string) => {
    const trimmed = value.trim()
    if (!trimmed) return '1'
    const numeric = Number(trimmed)
    if (!Number.isFinite(numeric)) return '0.1'
    return numeric >= 1 && Number.isInteger(numeric) ? '1' : '0.1'
  }

  const optimisticTimerConfig = createOptimisticState(draftConfig, { equals: sameLobbyDraftConfig })
  const optimisticDraftConfig = () => {
    if (!input.currentLobby()) return optimisticTimerConfig.value()
    return { ...draftConfig(), ...lobbySave.optimistic()?.patch }
  }
  const formattedMapVote = () => (draftConfig().mapVoteEnabled ? t('draft_setup_on') : t('draft_setup_off'))
  const formattedBbgVersion = () =>
    normalizeAvailableLeaderDataVersion(draftConfig().leaderDataVersion) === 'beta'
      ? t('draft_setup_beta')
      : t('draft_setup_live')
  const formattedBlindBans = () => (draftConfig().blindBans ? t('draft_setup_blind') : t('draft'))
  const formattedBlindPicks = () => (draftConfig().blindPicks ? t('draft_setup_blind') : t('draft'))
  const formattedSimultaneousPick = () => (draftConfig().simultaneousPick ? t('draft_setup_on') : t('draft_setup_off'))
  const formattedPermanentAlly = () => (draftConfig().permanentAlly ? t('draft_setup_on') : t('draft_setup_off'))
  const formattedRandomDraft = () => (draftConfig().randomDraft ? t('draft_setup_on') : t('draft_setup_off'))
  const formattedHiddenDraft = () => (draftConfig().hiddenDraft ? t('draft_setup_on') : t('draft_setup_off'))
  const formattedCivBlitz = () => (draftConfig().civBlitz ? t('draft_setup_on') : t('draft_setup_off'))
  const formattedCivBlitzBbgExpanded = () =>
    draftConfig().civBlitzExcludeBbgExpanded ? t('draft_setup_off') : t('draft_setup_on')
  const duplicateFactionsLocked = () => isRedDeathLobbyMode() && requiresRedDeathDuplicateFactions(input.lobbyMode())
  const draftDuplicateFactions = () => (duplicateFactionsLocked() ? true : draftConfig().duplicateFactions)
  const optimisticDuplicateFactions = () =>
    duplicateFactionsLocked() ? true : optimisticDraftConfig().duplicateFactions
  const duplicateOptionLabel = () =>
    isRedDeathLobbyMode() ? t('draft_setup_duplicate_factions') : t('draft_setup_duplicate_leaders')
  const formattedDuplicateFactions = () => (draftDuplicateFactions() ? t('draft_setup_on') : t('draft_setup_off'))
  const poolInputLabel = () =>
    isCivBlitzLobbyMode() ? t('draft_setup_options') : isRedDeathLobbyMode() ? t('draft_setup_factions') : t('leaders')
  const modeLabelClass = () =>
    isCivBlitzLobbyMode() ? 'text-cyan-300' : isRedDeathLobbyMode() ? 'text-[#f97316]' : 'text-accent'
  const formattedBanTimer = () =>
    formatTimerValue(timerConfig().banTimerSeconds, serverDefaultTimerConfig().banTimerSeconds)
  const formattedPickTimer = () =>
    formatTimerValue(timerConfig().pickTimerSeconds, serverDefaultTimerConfig().pickTimerSeconds)
  const isTournamentLobby = () => input.currentLobby()?.tournament?.configLocked === true
  const isUnrankedLobbyMode = () => isUnrankedMode(input.lobbyMode()) || optimisticDraftConfig().civBlitz
  const canStartLobby = () => {
    const lobby = input.currentLobby()
    if (!lobby) return false
    return canStartWithPlayerCount(inferGameMode(lobby.mode), input.filledSlots(), lobby.targetSize, {
      redDeath: optimisticDraftConfig().redDeath,
      permanentAlly: optimisticDraftConfig().permanentAlly,
    })
  }
  const lobbyMinRole = () => {
    const pending = lobbySave.optimistic()?.patch.minRole
    return pending === undefined ? (input.currentLobby()?.minRole ?? null) : pending
  }
  const formattedLobbyMinRole = () => formatLobbyMinRole(input.currentLobby()?.minRole ?? null, rankedRoleOptions())
  const lobbyMaxRole = () => {
    const pending = lobbySave.optimistic()?.patch.maxRole
    return pending === undefined ? (input.currentLobby()?.maxRole ?? null) : pending
  }
  const formattedLobbyMaxRole = () => formatLobbyMaxRole(input.currentLobby()?.maxRole ?? null, rankedRoleOptions())
  const lobbyModeOptions = () =>
    GAME_MODE_CHOICES.map(choice => ({
      value: choice.value,
      label: choice.name,
      disabled:
        input.filledSlots() >
        (choice.value === 'ffa' && optimisticDraftConfig().redDeath ? 10 : maxPlayerCount(choice.value)),
    }))
  const redDeathExtraFfaSeatsOccupied = () => {
    const lobby = input.currentLobby()
    return Boolean(
      lobby &&
      lobby.mode === 'ffa' &&
      !optimisticDraftConfig().redDeath &&
      (lobby.entries.slice(10) ?? []).some(entry => entry != null),
    )
  }
  const regularFfaExtraSeatsOccupied = () => {
    const lobby = input.currentLobby()
    return Boolean(lobby && lobby.mode === 'ffa' && (lobby.entries.slice(8) ?? []).some(entry => entry != null))
  }
  const canToggleRedDeath = () => !isTournamentLobby() && !redDeathExtraFfaSeatsOccupied()
  const supportsMapVoteToggle = () =>
    input.isLobbyMode() &&
    !isTournamentLobby() &&
    isMapVoteSupportedForMode(input.lobbyMode(), { redDeath: isRedDeathLobbyMode() })
  const supportsBlindBansToggle = () =>
    input.isLobbyMode() &&
    !isTournamentLobby() &&
    supportsBlindBansControl(input.lobbyMode(), {
      redDeath: isRedDeathLobbyMode(),
      targetSize: input.currentLobby()?.targetSize,
    })
  const supportsBlindPicksToggle = () => input.isLobbyMode() && !isTournamentLobby()
  const focusedTextInputField = (poolLabel: string): EditableConfigField | null => {
    if (typeof document === 'undefined') return null
    const activeElement = document.activeElement
    if (!(activeElement instanceof HTMLInputElement)) return null
    const ariaLabel = activeElement.getAttribute('aria-label')
    if (ariaLabel === t('draft_setup_ban_timer_minutes')) return 'ban'
    if (ariaLabel === t('draft_setup_pick_timer_minutes')) return 'pick'
    if (ariaLabel === poolLabel) return 'leaderPool'
    return null
  }

  createEffect(
    () => ({
      config: optimisticDraftConfig(),
      activeField: editingField(),
      civBlitz: isCivBlitzLobbyMode(),
      redDeath: isRedDeathLobbyMode(),
      poolLabel: poolInputLabel(),
    }),
    ({ config, activeField: editing, civBlitz, redDeath, poolLabel }) => {
      const activeField = editing ?? focusedTextInputField(poolLabel)
      if (activeField !== 'ban') setBanMinutes(timerSecondsToMinutesInput(config.banTimerSeconds))
      if (activeField !== 'pick') setPickMinutes(timerSecondsToMinutesInput(config.pickTimerSeconds))
      if (activeField !== 'leaderPool')
        setLeaderPoolInput(
          leaderPoolSizeToInput(
            civBlitz ? config.civBlitzOptionCount : redDeath ? config.dealOptionsSize : config.leaderPoolSize,
          ),
        )
    },
  )
  createEffect(
    () =>
      optimisticTimerConfig.status() === 'error'
        ? (optimisticTimerConfig.error() ?? t('draft_setup_failed_to_save'))
        : null,
    error => {
      if (error) input.showErrorMessage(error)
    },
  )
  const handleEditingFieldFocus = (field: EditableConfigField) => {
    editingFocusVersion += 1
    setEditingField(field)
  }

  const saveLobbyEdit = async (
    lobby: LobbySnapshot,
    patch: LobbyConfigPatch,
    options: { preserveConfigMessage?: boolean; mode?: LobbyModeValue; onSaved?: () => void } = {},
  ) => {
    if (!userId()) {
      input.showErrorMessage(t('draft_setup_unknown_user'))
      return false
    }
    const version = ++editVersion
    if (!options.preserveConfigMessage) input.clearConfigMessage()
    const saved = await lobbySave.save(lobby.id, patch, options.mode)
    if (saved && !disposed && input.currentLobby()?.id === lobby.id && editVersion === version) options.onSaved?.()
    return saved
  }

  const commitDraftConfig = async (
    nextConfig: LobbyEditableDraftConfig,
    options: { preserveConfigMessage?: boolean; targetSize?: number; onSaved?: () => void } = {},
  ) => {
    const lobby = input.currentLobby()
    if (lobby) {
      const current = optimisticDraftConfig()
      const patch: LobbyConfigPatch = {}
      for (const key of Object.keys(draftConfig()) as (keyof LobbyEditableDraftConfig)[]) {
        if (nextConfig[key] === current[key]) continue
        Object.assign(patch, { [key]: nextConfig[key] })
      }
      if (options.targetSize != null) patch.targetSize = options.targetSize
      if (nextConfig.civBlitz && !current.civBlitz) {
        patch.minRole = null
        patch.maxRole = null
      }
      return saveLobbyEdit(lobby, patch, options)
    }
    if (!userId()) {
      optimisticTimerConfig.clearError()
      input.showErrorMessage(t('draft_setup_unknown_user'))
      return false
    }
    if (!options.preserveConfigMessage) input.clearConfigMessage()
    return optimisticTimerConfig.commit(
      nextConfig,
      async () => {
        await sendConfig(nextConfig.banTimerSeconds, nextConfig.pickTimerSeconds)
      },
      { syncTimeoutMs: 5000, syncTimeoutMessage: t('draft_setup_save_not_confirmed') },
    )
  }

  const saveConfigEdits = async (activeField = editingField()) => {
    const activeFocusVersion = editingFocusVersion
    // Blur may normalize an input in the same event. Read the committed edits.
    await Promise.resolve()
    if (disposed) return false
    try {
      if (!input.amHost() || (input.currentLobby() && input.currentLobby()?.status !== 'open')) return true

      const parsedBan = parseTimerMinutesInput(banMinutes())
      const parsedPick = parseTimerMinutesInput(pickMinutes())
      const parsedLeaderPool = parseLeaderPoolSizeInput(
        leaderPoolInput(),
        leaderPoolMinimumValue(),
        leaderPoolMaximumValue(),
      )
      const preserveClampMessage = activeField != null && clampedField === activeField
      if (parsedBan === undefined || parsedPick === undefined || parsedLeaderPool === undefined) {
        optimisticTimerConfig.clearError()
        input.showErrorMessage(
          resolveConfigFieldRangeMessage(
            activeField,
            leaderPoolMinimumValue(),
            leaderPoolMaximumValue(),
            isRedDeathLobbyMode(),
            isCivBlitzLobbyMode(),
          ),
        )
        const current = optimisticDraftConfig()
        setBanMinutes(timerSecondsToMinutesInput(current.banTimerSeconds))
        setPickMinutes(timerSecondsToMinutesInput(current.pickTimerSeconds))
        setLeaderPoolInput(
          leaderPoolSizeToInput(
            isCivBlitzLobbyMode()
              ? current.civBlitzOptionCount
              : isRedDeathLobbyMode()
                ? current.dealOptionsSize
                : current.leaderPoolSize,
          ),
        )
        return false
      }

      const current = optimisticDraftConfig()
      const banTimerSeconds = parsedBan == null ? null : Math.round(parsedBan * 60)
      const pickTimerSeconds = parsedPick == null ? null : Math.round(parsedPick * 60)
      const leaderPoolSize = isRedDeathLobbyMode() || isCivBlitzLobbyMode() ? current.leaderPoolSize : parsedLeaderPool
      const dealOptionsSize = isRedDeathLobbyMode() ? parsedLeaderPool : current.dealOptionsSize
      const civBlitzOptionCount = isCivBlitzLobbyMode() ? parsedLeaderPool : current.civBlitzOptionCount

      if (
        banTimerSeconds === current.banTimerSeconds &&
        pickTimerSeconds === current.pickTimerSeconds &&
        leaderPoolSize === current.leaderPoolSize &&
        dealOptionsSize === current.dealOptionsSize &&
        civBlitzOptionCount === current.civBlitzOptionCount
      ) {
        optimisticTimerConfig.clearError()
        return true
      }

      return await commitDraftConfig(
        {
          banTimerSeconds,
          pickTimerSeconds,
          leaderPoolSize,
          leaderDataVersion: current.leaderDataVersion,
          mapVoteEnabled: current.mapVoteEnabled,
          banCount: current.banCount,
          blindBans: current.blindBans,
          blindPicks: current.blindPicks,
          simultaneousPick: current.simultaneousPick,
          permanentAlly: current.permanentAlly,
          redDeath: current.redDeath,
          dealOptionsSize,
          civBlitz: current.civBlitz,
          civBlitzOptionCount,
          civBlitzExcludeBbgExpanded: current.civBlitzExcludeBbgExpanded,
          randomDraft: current.randomDraft,
          hiddenDraft: current.hiddenDraft,
          duplicateFactions: current.duplicateFactions,
          closed: current.closed,
          matchVoice: current.matchVoice,
          ranked: current.ranked,
        },
        { preserveConfigMessage: preserveClampMessage },
      )
    } finally {
      if (activeField != null && clampedField === activeField) clampedField = null
      setEditingField(current =>
        current === activeField && editingFocusVersion === activeFocusVersion ? null : current,
      )
    }
  }
  const saveConfigOnBlur = (field: EditableConfigField) => saveConfigEdits(field)
  const flushPendingConfigEdits = async () => {
    const saved = await saveConfigEdits()
    const queueSucceeded = await lobbySave.wait()
    return saved && queueSucceeded !== false && latest(optimisticTimerConfig.status) !== 'error'
  }

  const handleLeaderDataVersionChange = async (checked: boolean) => {
    const current = optimisticDraftConfig()
    const nextVersion = checked ? 'beta' : 'live'
    if (!canEditLobby() || current.leaderDataVersion === nextVersion) return
    await commitDraftConfig({
      ...current,
      leaderDataVersion: nextVersion,
      leaderPoolSize:
        current.leaderPoolSize == null ? null : Math.min(current.leaderPoolSize, getLeaderPoolSizeMaximum(nextVersion)),
      civBlitzOptionCount:
        current.civBlitzOptionCount == null
          ? null
          : Math.min(
              current.civBlitzOptionCount,
              getCivBlitzOptionCountMaximum(nextVersion, { excludeBbgExpanded: current.civBlitzExcludeBbgExpanded }),
            ),
    })
  }
  const handleMapVoteEnabledChange = async (checked: boolean) => {
    const current = optimisticDraftConfig()
    if (!canEditLobby() || !supportsMapVoteToggle() || checked === current.mapVoteEnabled) return
    await commitDraftConfig({ ...current, mapVoteEnabled: checked })
  }
  const handleBanCountChange = async (banCount: number) => {
    const current = optimisticDraftConfig()
    if (!canEditLobby() || current.banCount === banCount) return
    const minimum = getLeaderPoolSizeMinimum(input.lobbyMode(), leaderPoolValidationCount(), banCount)
    const leaderPoolSize = current.leaderPoolSize == null ? null : Math.max(current.leaderPoolSize, minimum)
    await commitDraftConfig({ ...current, banCount, leaderPoolSize })
  }
  const handleBlindBansChange = async (checked: boolean) => {
    const current = optimisticDraftConfig()
    if (!canEditLobby() || !supportsBlindBansToggle() || checked === current.blindBans) return
    await commitDraftConfig({ ...current, blindBans: checked })
  }
  const handleBlindPicksChange = async (checked: boolean) => {
    const current = optimisticDraftConfig()
    if (!canEditLobby() || !supportsBlindPicksToggle() || checked === current.blindPicks) return
    await commitDraftConfig({
      ...current,
      blindPicks: checked,
      simultaneousPick: checked ? false : current.simultaneousPick,
    })
  }
  const handleSimultaneousPickChange = async (checked: boolean) => {
    const current = optimisticDraftConfig()
    if (!canEditLobby() || isTournamentLobby() || input.lobbyMode() !== 'ffa' || checked === current.simultaneousPick)
      return
    await commitDraftConfig({
      ...current,
      simultaneousPick: checked,
      blindPicks: checked ? false : current.blindPicks,
    })
  }
  const handlePermanentAllyChange = async (checked: boolean) => {
    const current = optimisticDraftConfig()
    if (
      !canEditLobby() ||
      isTournamentLobby() ||
      input.lobbyMode() !== 'ffa' ||
      current.redDeath ||
      checked === current.permanentAlly
    )
      return
    await commitDraftConfig({ ...current, permanentAlly: checked })
  }
  const handleRedDeathChange = async (checked: boolean) => {
    const lobby = input.currentLobby()
    const current = optimisticDraftConfig()
    if (!canEditLobby() || !canToggleRedDeath() || checked === current.redDeath) return
    await commitDraftConfig(
      {
        ...current,
        leaderPoolSize: checked ? null : current.leaderPoolSize,
        leaderDataVersion: checked ? 'live' : current.leaderDataVersion,
        mapVoteEnabled: checked ? false : current.mapVoteEnabled,
        blindBans: checked ? true : current.blindBans,
        simultaneousPick: checked ? false : current.simultaneousPick,
        permanentAlly: checked ? false : current.permanentAlly,
        redDeath: checked,
        dealOptionsSize: checked ? current.dealOptionsSize : null,
        civBlitz: checked ? false : current.civBlitz,
        duplicateFactions:
          checked && requiresRedDeathDuplicateFactions(input.lobbyMode()) ? true : current.duplicateFactions,
      },
      {
        targetSize: lobby?.mode === 'ffa' ? (checked ? 10 : regularFfaExtraSeatsOccupied() ? 12 : 8) : undefined,
        onSaved: () =>
          input.showInfoMessage(checked ? t('draft_setup_red_death_enabled') : t('draft_setup_red_death_disabled')),
      },
    )
  }
  const handleCivBlitzChange = async (checked: boolean) => {
    const current = optimisticDraftConfig()
    if (!canEditLobby() || isTournamentLobby() || checked === current.civBlitz) return
    await commitDraftConfig(
      {
        ...current,
        leaderPoolSize: checked ? null : current.leaderPoolSize,
        leaderDataVersion: checked ? 'live' : current.leaderDataVersion,
        blindPicks: checked ? false : current.blindPicks,
        simultaneousPick: checked ? false : current.simultaneousPick,
        permanentAlly: checked ? false : current.permanentAlly,
        redDeath: checked ? false : current.redDeath,
        dealOptionsSize: checked ? null : current.dealOptionsSize,
        civBlitz: checked,
        civBlitzOptionCount: current.civBlitzOptionCount ?? CIV_BLITZ_DEFAULT_OPTION_COUNT,
        randomDraft: checked ? false : current.randomDraft,
        hiddenDraft: checked ? false : current.hiddenDraft,
        duplicateFactions: checked ? false : current.duplicateFactions,
      },
      {
        onSaved: () =>
          input.showInfoMessage(checked ? t('draft_setup_civ_blitz_enabled') : t('draft_setup_civ_blitz_disabled')),
      },
    )
  }
  const handleCivBlitzExcludeBbgExpandedChange = async (checked: boolean) => {
    const current = optimisticDraftConfig()
    if (!canEditLobby() || isTournamentLobby() || !current.civBlitz || checked === current.civBlitzExcludeBbgExpanded)
      return
    await commitDraftConfig({
      ...current,
      civBlitzExcludeBbgExpanded: checked,
      civBlitzOptionCount:
        current.civBlitzOptionCount == null
          ? null
          : Math.min(
              current.civBlitzOptionCount,
              getCivBlitzOptionCountMaximum(current.leaderDataVersion, { excludeBbgExpanded: checked }),
            ),
    })
  }
  const handleRandomDraftChange = async (checked: boolean) => {
    const current = optimisticDraftConfig()
    if (!canEditLobby() || isTournamentLobby() || checked === current.randomDraft) return
    await commitDraftConfig({
      ...current,
      randomDraft: checked,
      hiddenDraft: checked ? false : current.hiddenDraft,
      civBlitz: checked ? false : current.civBlitz,
    })
  }
  const handleHiddenDraftChange = async (checked: boolean) => {
    const current = optimisticDraftConfig()
    if (!canEditLobby() || isTournamentLobby() || checked === current.hiddenDraft) return
    await commitDraftConfig({
      ...current,
      hiddenDraft: checked,
      randomDraft: checked ? false : current.randomDraft,
      civBlitz: checked ? false : current.civBlitz,
    })
  }
  const handleDuplicateFactionsChange = async (checked: boolean) => {
    const current = optimisticDraftConfig()
    if (!canEditLobby() || isTournamentLobby() || duplicateFactionsLocked() || checked === current.duplicateFactions)
      return
    await commitDraftConfig({ ...current, duplicateFactions: checked })
  }
  const handleLobbyOpenChange = async (checked: boolean) => {
    const current = optimisticDraftConfig()
    if (!canEditLobby() || current.closed === !checked) return
    await commitDraftConfig({ ...current, closed: !checked })
  }
  const handleMatchVoiceChange = async (checked: boolean) => {
    const current = optimisticDraftConfig()
    if (!canEditLobby() || current.matchVoice === checked) return
    await commitDraftConfig({ ...current, matchVoice: checked })
  }
  const rankedAvailable = () => input.currentLobby()?.rankedAvailable !== false
  // Tournament results never change ratings, and CivBlitz is always unranked.
  const showsRankedChoice = () => input.isLobbyMode() && !isTournamentLobby() && !isUnrankedLobbyMode()
  const handleRankedChange = async (ranked: boolean) => {
    const current = optimisticDraftConfig()
    if (!canEditLobby() || !showsRankedChoice() || current.ranked === ranked) return
    if (ranked && !rankedAvailable()) return
    await commitDraftConfig({ ...current, ranked })
  }
  const selectedLobbyMode = () => lobbySave.optimistic()?.mode ?? input.lobbyMode()
  const handleLobbyModeChange = async (nextMode: LobbyModeValue) => {
    const lobby = input.currentLobby()
    if (!lobby || !canEditLobby() || isTournamentLobby() || selectedLobbyMode() === nextMode) return
    await saveLobbyEdit(
      lobby,
      {},
      {
        mode: nextMode,
        onSaved: () =>
          input.showInfoMessage(
            t('draft_setup_game_mode_changed', {
              mode: formatModeLabel(nextMode, nextMode, {
                redDeath: draftConfig().redDeath,
                civBlitz: draftConfig().civBlitz,
              }),
            }),
          ),
      },
    )
  }
  const handleLobbyRoleChange = async (bound: 'minimum' | 'maximum', value: string) => {
    const lobby = input.currentLobby()
    if (!lobby || !canEditLobby() || isTournamentLobby() || isUnrankedLobbyMode()) return
    const tier = normalizeLobbyRankRoleValue(value)
    const next = normalizeCompetitiveTierBounds(
      bound === 'minimum' ? tier : lobbyMinRole(),
      bound === 'maximum' ? tier : lobbyMaxRole(),
    )
    if (lobbyMinRole() === next.minimum && lobbyMaxRole() === next.maximum) return
    await saveLobbyEdit(
      lobby,
      { minRole: next.minimum, maxRole: next.maximum },
      {
        onSaved: () => {
          void refreshRanksAfterSave(lobby.id, bound, next)
        },
      },
    )
  }
  const refreshRanksAfterSave = async (
    lobbyId: string,
    bound: 'minimum' | 'maximum',
    bounds: ReturnType<typeof normalizeCompetitiveTierBounds>,
  ) => {
    const mode = input.lobbyMode()
    const version = editVersion
    const refreshedOptions = await fetchLobbyRankedRoles(mode, lobbyId)
    if (disposed || input.currentLobby()?.id !== lobbyId || input.lobbyMode() !== mode || version !== editVersion)
      return
    if (refreshedOptions?.options?.length) setRankedRoleOptions(refreshedOptions.options)
    if (bounds.swapped) {
      input.showInfoMessage(t('draft_setup_ranks_swapped'))
      return
    }
    const tier = bounds[bound]
    if (!tier) {
      input.showInfoMessage(t(bound === 'minimum' ? 'draft_setup_min_rank_cleared' : 'draft_setup_max_rank_cleared'))
      return
    }
    const optionSource = refreshedOptions?.options?.length ? refreshedOptions.options : rankedRoleOptions()
    const role = findRankedRoleOptionByTier(optionSource, tier)
    input.showRankRoleSetMessage({
      boundLabel: t(bound === 'minimum' ? 'draft_setup_min_rank' : 'draft_setup_max_rank'),
      roleLabel: role?.label ?? t('stats_unranked'),
      roleColor: role?.color ?? null,
    })
  }
  const handleTargetSizeChange = async (targetSize: number, message: string) => {
    const lobby = input.currentLobby()
    if (!lobby || !canEditLobby() || lobby.targetSize === targetSize) return
    await saveLobbyEdit(lobby, { targetSize }, { onSaved: () => input.showInfoMessage(message) })
  }

  const handleClampedField = (field: EditableConfigField) => {
    clampedField = field
    optimisticTimerConfig.clearError()
    input.showErrorMessage(
      resolveConfigFieldRangeMessage(
        field,
        leaderPoolMinimumValue(),
        leaderPoolMaximumValue(),
        isRedDeathLobbyMode(),
        isCivBlitzLobbyMode(),
      ),
    )
  }
  const clearConfigInputError = () => {
    optimisticTimerConfig.clearError()
    input.clearConfigMessage()
  }
  const handleLeaderPoolInput = (value: string) => {
    clearConfigInputError()
    setLeaderPoolInput(value)
  }
  const handleBanMinutesInput = (value: string) => {
    clearConfigInputError()
    setBanMinutes(value)
  }
  const handlePickMinutesInput = (value: string) => {
    clearConfigInputError()
    setPickMinutes(value)
  }
  const showConfigSpinner = () =>
    input.props.showJoinPending ||
    lobbySave.optimistic() != null ||
    optimisticTimerConfig.status() === 'pending' ||
    input.lobbyBusy()

  const fields = {
    banMinutes,
    pickMinutes,
    leaderPoolInput,
    minRoleValue: () => lobbyMinRole() ?? '',
    maxRoleValue: () => lobbyMaxRole() ?? '',
  }

  const pending = {
    lobbyConfig: () => lobbySave.optimistic() != null,
    spinner: showConfigSpinner,
  }

  const derived = {
    timerConfig,
    draftConfig,
    optimisticDraftConfig,
    effectiveCivBlitzExcludeBbgExpanded,
    optimisticLobbyClosed: () => optimisticDraftConfig().closed,
    optimisticMatchVoice: () => optimisticDraftConfig().matchVoice,
    optimisticRanked: () => optimisticDraftConfig().ranked,
    rankedAvailable,
    showsRankedChoice,
    selectedLobbyMode,
    isRedDeath: isRedDeathLobbyMode,
    isCivBlitz: isCivBlitzLobbyMode,
    isTournamentLobby,
    isUnranked: isUnrankedLobbyMode,
    canStartLobby,
    canToggleRedDeath,
    supportsMapVote: supportsMapVoteToggle,
    supportsBlindBans: supportsBlindBansToggle,
    supportsBlindPicks: supportsBlindPicksToggle,
    leaderPoolMinimum: leaderPoolMinimumValue,
    leaderPoolMaximum: leaderPoolMaximumValue,
    leaderPoolPlaceholder: leaderPoolPlaceholderValue,
    banTimerPlaceholder,
    pickTimerPlaceholder,
    timerInputStep,
    fillTestPlayersAvailable,
    duplicateFactionsLocked,
    draftDuplicateFactions,
    optimisticDuplicateFactions,
    duplicateOptionLabel,
    poolInputLabel,
    modeLabelClass,
    formattedBanTimer,
    formattedBbgVersion,
    formattedBlindBans,
    formattedBlindPicks,
    formattedPermanentAlly,
    formattedDuplicateFactions,
    formattedCivBlitz,
    formattedCivBlitzBbgExpanded,
    formattedHiddenDraft,
    formattedLeaderPool,
    formattedLobbyMinRole,
    formattedLobbyMaxRole,
    formattedMapVote,
    formattedPickTimer,
    formattedRandomDraft,
    formattedSimultaneousPick,
  }

  const options = {
    rankedRoles: rankedRoleOptions,
    lobbyModes: lobbyModeOptions,
  }

  const actions = {
    setEditingField: handleEditingFieldFocus,
    saveOnBlur: saveConfigOnBlur,
    flushPendingEdits: flushPendingConfigEdits,
    clampField: handleClampedField,
    inputLeaderPool: handleLeaderPoolInput,
    inputBanMinutes: handleBanMinutesInput,
    inputPickMinutes: handlePickMinutesInput,
    changeLeaderDataVersion: handleLeaderDataVersionChange,
    changeMapVoteEnabled: handleMapVoteEnabledChange,
    changeBanCount: handleBanCountChange,
    changeBlindBans: handleBlindBansChange,
    changeBlindPicks: handleBlindPicksChange,
    changeSimultaneousPick: handleSimultaneousPickChange,
    changePermanentAlly: handlePermanentAllyChange,
    changeRedDeath: handleRedDeathChange,
    changeCivBlitz: handleCivBlitzChange,
    changeCivBlitzExcludeBbgExpanded: handleCivBlitzExcludeBbgExpandedChange,
    changeRandomDraft: handleRandomDraftChange,
    changeHiddenDraft: handleHiddenDraftChange,
    changeDuplicateFactions: handleDuplicateFactionsChange,
    changeLobbyOpen: handleLobbyOpenChange,
    changeMatchVoice: handleMatchVoiceChange,
    changeRanked: handleRankedChange,
    changeLobbyMode: handleLobbyModeChange,
    changeMinRole: (value: string) => handleLobbyRoleChange('minimum', value),
    changeMaxRole: (value: string) => handleLobbyRoleChange('maximum', value),
    changeTargetSize: handleTargetSizeChange,
    waitForLobbyConfig: lobbySave.wait,
  }

  return {
    controlsDisabled,
    fields,
    pending,
    derived,
    options,
    actions,
  }
}

export function buildEditableLobbyDraftConfig(lobby: LobbySnapshot): LobbyEditableDraftConfig {
  return {
    banTimerSeconds: lobby.draftConfig.banTimerSeconds,
    pickTimerSeconds: lobby.draftConfig.pickTimerSeconds,
    leaderPoolSize: lobby.draftConfig.leaderPoolSize,
    leaderDataVersion: lobby.draftConfig.leaderDataVersion,
    mapVoteEnabled: lobby.draftConfig.mapVoteEnabled,
    banCount: lobby.draftConfig.banCount ?? getDefaultBanCount(inferGameMode(lobby.mode)),
    blindBans: lobby.draftConfig.blindBans,
    blindPicks: lobby.draftConfig.blindPicks,
    simultaneousPick: lobby.draftConfig.simultaneousPick,
    permanentAlly:
      inferGameMode(lobby.mode) === 'ffa' && !lobby.draftConfig.redDeath
        ? lobby.draftConfig.permanentAlly !== false
        : false,
    redDeath: lobby.draftConfig.redDeath,
    dealOptionsSize: lobby.draftConfig.dealOptionsSize,
    civBlitz: lobby.draftConfig.civBlitz,
    civBlitzOptionCount: lobby.draftConfig.civBlitzOptionCount,
    civBlitzExcludeBbgExpanded: lobby.draftConfig.civBlitzExcludeBbgExpanded,
    randomDraft: lobby.draftConfig.randomDraft,
    hiddenDraft: lobby.draftConfig.hiddenDraft,
    duplicateFactions: lobby.draftConfig.duplicateFactions,
    closed: lobby.draftConfig.closed === true,
    matchVoice: lobby.draftConfig.matchVoice === true,
    ranked: lobby.draftConfig.gameSettings?.playType !== 'normal',
  }
}

export function resolveConfigFieldRangeMessage(
  field: EditableConfigField | null,
  leaderPoolMinimum: number,
  leaderPoolMaximum: number,
  isRedDeathLobbyMode: boolean,
  isCivBlitzLobbyMode = false,
): string {
  switch (field) {
    case 'ban':
      return t('draft_setup_ban_timer_range', { max: MAX_TIMER_MINUTES })
    case 'pick':
      return t('draft_setup_pick_timer_range', { max: MAX_TIMER_MINUTES })
    case 'leaderPool':
      if (isCivBlitzLobbyMode) return t('draft_setup_options_range', { min: leaderPoolMinimum, max: leaderPoolMaximum })
      return isRedDeathLobbyMode
        ? t('draft_setup_factions_range', { min: 2, max: 10 })
        : t('draft_setup_leaders_range', { min: leaderPoolMinimum, max: leaderPoolMaximum })
    default:
      return t('draft_setup_value_out_of_range')
  }
}
