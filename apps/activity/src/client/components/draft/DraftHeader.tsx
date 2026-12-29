import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js'
import { formatMapVoteResultLabel, formatMapVoteResultTitle, MAP_SCRIPT_BY_ID, MAP_TYPE_BY_ID } from '@civup/game'
import { t } from '~/client/client/i18n'
import { cn } from '~/client/lib/css'
import { teamIndexToken } from '~/client/lib/result-placements'
import { getVisualSeatOrder } from '~/client/lib/seat-order'
import {
  clearFfaPlacements,
  clearHiddenDraftLeaderSelections,
  clearResultSelections,
  currentStepDuration,
  draftNow,
  draftStore,
  ffaPlacementOrder,
  hiddenDraftLeaderSelections,
  isHiddenDraftComplete,
  isMapVotePhase,
  isMobileLayout,
  MAP_VOTE_REVEAL_DURATION_SECONDS,
  MAP_VOTE_VOTING_DURATION_SECONDS,
  mapVotePhase,
  mapVoteRevealEndsAt,
  mapVoteVotingEndsAt,
  mapVoteWinningScript,
  mapVoteWinningType,
  phaseAccent,
  phaseAccentColor,
  phaseHeaderBg,
  phaseLabel,
  reportMatchResult,
  scrubMatchResult,
  selectedWinningTeam,
  sendRevert,
  sendScrub,
  setResultSelectionsLocked,
  teamPlacementOrder,
  userId,
} from '~/client/stores'
import { Button, HorizontalScroller } from '../ui'
import { IconButton } from '../ui/IconButton'
import { Tooltip } from '../ui/Tooltip'
import { BanSquare } from './BanSquare'
import { visibleDraftBans } from './draftAvailability'
import { DraftCornerActions } from './DraftCornerActions'

interface DraftHeaderProps {
  presentation?: 'activity' | 'workspace'
  resultMode?: boolean
  steamLobbyLink?: string | null
  onSaveSteamLink?: (link: string | null) => void
  savePending?: boolean
  onSwitchTarget?: () => void
  reportResultStatus?: 'idle' | 'checking' | 'submitting' | 'done'
  /** Unranked games are reported without rating changes. */
  unranked?: boolean
  onReportStarted?: (matchId: string) => void
  onReportComplete?: (matchId: string, held?: boolean) => void
  onReportFailed?: (matchId: string) => void
}

type ResultStatus =
  | 'idle'
  | 'submitting:result'
  | 'processing:result'
  | 'submitting:scrub'
  | 'submitting:revert'
  | 'done'
interface ResultNotice {
  message: string
  tone: 'info' | 'error'
}

/** Header bar: bans on left/right, phase label centered, timer with shrinking line */
export function DraftHeader(props: DraftHeaderProps) {
  type DraftHostAction = 'scrub' | 'revert'

  const state = () => draftStore.state
  const workspace = () => props.presentation === 'workspace'
  const accent = () => (isMapVotePhase() ? ('gold' as const) : phaseAccent())
  const accentColor = () => (isMapVotePhase() ? 'var(--accent)' : phaseAccentColor())
  const headerBg = () => (isComplete() ? 'bg-bg-subtle' : isMapVotePhase() ? 'bg-bg-subtle' : phaseHeaderBg())
  const amHost = () => userId() === draftStore.hostId
  const isParticipant = () => {
    const uid = userId()
    const s = state()
    if (!uid || !s) return false
    return s.seats.some(seat => seat.playerId === uid)
  }
  const [phaseFlash, setPhaseFlash] = createSignal(false)
  const [armedHostAction, setArmedHostAction] = createSignal<DraftHostAction | null>(null)
  const [pendingHostAction, setPendingHostAction] = createSignal<DraftHostAction | null>(null)
  let phaseFlashTimeout: ReturnType<typeof setTimeout> | null = null

  const teamIndices = createMemo(() =>
    [...new Set((state()?.seats ?? []).flatMap(seat => (seat.team == null ? [] : [seat.team])))].sort((a, b) => a - b),
  )
  const teamCount = () => teamIndices().length
  const isTeamMode = () => teamCount() > 0
  const isComplete = () => state()?.status === 'complete'
  const seatCount = () => state()?.seats.length ?? 0

  const displayPhaseLabel = () => (isMapVotePhase() ? 'MAP VOTING' : phaseLabel())
  const winningMapTypeOption = () => {
    const id = mapVoteWinningType()
    return id ? MAP_TYPE_BY_ID[id] : null
  }
  const winningMapScriptOption = () => {
    const id = mapVoteWinningScript()
    return id ? MAP_SCRIPT_BY_ID[id] : null
  }
  const hasWinningMap = () => winningMapTypeOption() != null && winningMapScriptOption() != null
  const showWinningMapBadge = () =>
    hasWinningMap() && !isMapVotePhase() && (state()?.status === 'active' || state()?.status === 'complete')
  const showHostActions = () => amHost() && (state()?.status === 'active' || isMapVotePhase())

  const clearPhaseFlashTimeout = () => {
    if (phaseFlashTimeout == null) return
    clearTimeout(phaseFlashTimeout)
    phaseFlashTimeout = null
  }

  const disarmHostAction = () => {
    setArmedHostAction(null)
  }
  createEffect(armedHostAction, action => {
    if (!action) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') disarmHostAction()
    }
    // The mobile button's tooltip handles Escape during document capture.
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('blur', disarmHostAction)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('blur', disarmHostAction)
    }
  })

  const visibleBanSelections = createMemo(() => {
    const s = state()
    return s ? visibleDraftBans(s) : []
  })
  const allBans = () => visibleBanSelections().map(b => b.civId)
  const teamBans = createMemo(() => {
    const seats = state()?.seats ?? []
    const groups = new Map<number, string[]>()
    for (const ban of visibleBanSelections()) {
      const team = seats[ban.seatIndex]?.team
      if (team == null) continue
      const bans = groups.get(team) ?? []
      bans.push(ban.civId)
      groups.set(team, bans)
    }
    return groups
  })
  const teamsOnSide = (side: 'left' | 'right') =>
    teamIndices().filter((team, column) => column % 2 === (side === 'left' ? 0 : 1) && teamBans().has(team))
  const ffaBansOnSide = (side: 'left' | 'right') => {
    const bans = allBans()
    const split = Math.ceil(bans.length / 2)
    return side === 'left' ? bans.slice(0, split) : bans.slice(split)
  }

  const [secondsLeft, setSecondsLeft] = createSignal(0)
  const timerEndsAt = () => {
    if (!isMapVotePhase()) return draftStore.timerEndsAt
    return mapVotePhase() === 'voting' ? mapVoteVotingEndsAt() : mapVoteRevealEndsAt()
  }

  createEffect(
    () => ({ endsAt: timerEndsAt(), now: draftNow() }),
    ({ endsAt, now }) => {
      if (endsAt == null) {
        setSecondsLeft(0)
        return
      }
      const nextEndsAt = endsAt

      function tick() {
        setSecondsLeft(Math.ceil(Math.max(0, nextEndsAt - draftNow()) / 1000))
      }
      setSecondsLeft(Math.ceil(Math.max(0, nextEndsAt - now) / 1000))
      const interval = setInterval(tick, 100)
      return () => clearInterval(interval)
    },
  )

  const duration = () => {
    if (!isMapVotePhase()) return currentStepDuration()
    return mapVotePhase() === 'voting' ? MAP_VOTE_VOTING_DURATION_SECONDS : MAP_VOTE_REVEAL_DURATION_SECONDS
  }

  const usesDangerTimerState = () => !isMapVotePhase()
  const isUrgent = () => usesDangerTimerState() && secondsLeft() <= 10 && secondsLeft() > 5
  const isCritical = () => usesDangerTimerState() && secondsLeft() <= 5 && secondsLeft() > 0
  const isExpired = () => timerEndsAt() != null && secondsLeft() <= 0

  // Brief phase flash on ban/pick transitions
  createEffect(
    () => ({ accent: accent(), active: state()?.status === 'active' }),
    (next, prev) => {
      if (!prev || prev.accent === next.accent || !next.active) return

      clearPhaseFlashTimeout()
      setPhaseFlash(true)
      phaseFlashTimeout = setTimeout(() => {
        setPhaseFlash(false)
        phaseFlashTimeout = null
      }, 220)
    },
  )

  onSettled(() => () => {
    clearPhaseFlashTimeout()
    setResultSelectionsLocked(false)
  })

  // ── Result Reporting ────────────────────────
  const [resultStatus, setResultStatus] = createSignal<ResultStatus>('idle')
  const [resultNotice, setResultNotice] = createSignal<ResultNotice | null>(null)
  const visibleResultStatus = () => {
    if (props.reportResultStatus === 'done') return 'done'
    if (
      props.reportResultStatus === 'submitting' &&
      resultStatus() !== 'submitting:scrub' &&
      resultStatus() !== 'submitting:revert' &&
      resultStatus() !== 'processing:result'
    )
      return 'submitting:result'
    return resultStatus()
  }
  const resultLocked = () => visibleResultStatus() !== 'idle'

  createEffect(
    () => ({ locked: resultLocked(), status: visibleResultStatus() }),
    ({ locked, status }) => {
      setResultSelectionsLocked(locked)
      if (status === 'done') setResultNotice(null)
    },
  )

  let lastResultMatchId = untrack(() => state()?.matchId ?? null)
  createEffect(
    () => state()?.matchId ?? null,
    matchId => {
      if (matchId === lastResultMatchId) return
      lastResultMatchId = matchId
      setResultStatus('idle')
      setResultNotice(null)
      setPendingHostAction(null)
      clearResultSelections()
      clearHiddenDraftLeaderSelections()
      disarmHostAction()
    },
  )

  let hasTrackedResultStatus = false
  let lastDraftStatus = untrack(() => state()?.status)
  createEffect(
    () => state()?.status,
    status => {
      if (hasTrackedResultStatus && status === lastDraftStatus) return
      hasTrackedResultStatus = true
      lastDraftStatus = status
      if (status === 'complete') return
      setResultStatus('idle')
      setResultNotice(null)
      setPendingHostAction(null)
      clearResultSelections()
      clearHiddenDraftLeaderSelections()
    },
  )

  const handleReportSuccess = (matchId: string, held?: boolean) => {
    setResultStatus(held && props.onReportComplete ? 'idle' : 'done')
    setResultNotice(null)
    props.onReportComplete?.(matchId, held)
  }

  const handleReportFailure = (
    matchId: string,
    result: { error: string; reason?: 'processing' | 'finalizing' },
    clearSelectionsAfterFailure?: () => void,
  ) => {
    props.onReportFailed?.(matchId)
    if (result.reason === 'processing' || result.reason === 'finalizing') {
      setResultStatus('processing:result')
      setResultNotice({ message: result.error, tone: 'info' })
      return
    }

    setResultStatus('idle')
    setResultNotice({ message: result.error, tone: 'error' })
    clearSelectionsAfterFailure?.()
  }

  const reportSelectedTeam = async () => {
    const uid = userId()
    const team = selectedWinningTeam()
    if (!uid || team == null) return

    setResultNotice(null)
    setResultStatus('submitting:result')
    const matchId = draftStore.state!.matchId
    props.onReportStarted?.(matchId)
    const teamToken = teamIndexToken(team)
    const res = await reportMatchResult(matchId, uid, teamToken, hiddenDraftLeaderAssignmentPayload())
    if (res.ok) {
      handleReportSuccess(matchId, res.held)
      return
    }
    handleReportFailure(matchId, res)
  }

  const reportOrderedTeams = async () => {
    const uid = userId()
    const order = teamPlacementOrder()
    const totalTeams = teamCount()
    if (!uid || order.length !== totalTeams) return

    setResultNotice(null)
    setResultStatus('submitting:result')
    const matchId = draftStore.state!.matchId
    props.onReportStarted?.(matchId)
    const placements = order.map(teamIndexToken).join('\n')
    const res = await reportMatchResult(matchId, uid, placements, hiddenDraftLeaderAssignmentPayload())
    if (res.ok) {
      handleReportSuccess(matchId, res.held)
      return
    }

    handleReportFailure(matchId, res, clearResultSelections)
  }

  const reportFfa = async () => {
    const uid = userId()
    if (!uid) return
    const order = ffaPlacementOrder()
    const s = state()
    if (!s || order.length !== seatCount()) return
    const matchId = s.matchId
    setResultNotice(null)
    setResultStatus('submitting:result')
    props.onReportStarted?.(matchId)
    const placements = order.map(idx => `<@${s.seats[idx]!.playerId}>`).join('\n')
    const res = await reportMatchResult(matchId, uid, placements, hiddenDraftLeaderAssignmentPayload())
    if (res.ok) {
      handleReportSuccess(matchId, res.held)
    } else {
      handleReportFailure(matchId, res, clearFfaPlacements)
    }
  }

  const confirmResult = async () => {
    disarmHostAction()
    if (isTeamMode()) {
      if (teamCount() > 2) {
        await reportOrderedTeams()
        return
      }
      await reportSelectedTeam()
      return
    }
    await reportFfa()
  }

  const scrubMatch = async () => {
    const uid = userId()
    const s = state()
    if (!amHost() || !uid || !s || pendingHostAction() != null || resultLocked()) return

    if (s.status === 'complete') {
      setResultNotice(null)
      setResultStatus('submitting:scrub')
      const res = await scrubMatchResult(s.matchId, uid)
      setResultStatus(res.ok ? 'done' : 'idle')
      setResultNotice(res.ok ? null : { message: res.error, tone: 'error' })
      return
    }

    setPendingHostAction('scrub')
    if (sendScrub() === false) setPendingHostAction(null)
  }

  const revertDraft = () => {
    const s = state()
    if (
      !amHost() ||
      !s ||
      pendingHostAction() != null ||
      resultLocked() ||
      (s.status !== 'active' && !isMapVotePhase())
    )
      return

    setPendingHostAction('revert')
    if (sendRevert() === false) setPendingHostAction(null)
  }

  const confirmHostAction = (action: DraftHostAction, button: HTMLButtonElement) => {
    const context = hostActionContext()
    if (!context || (context === 'result' && action !== 'scrub')) return
    if (armedHostAction() !== action) {
      button.focus({ preventScroll: true })
      setArmedHostAction(action)
      return
    }

    disarmHostAction()
    if (action === 'revert') {
      revertDraft()
      return
    }
    void scrubMatch()
  }

  const canManageDraft = () => amHost() && !resultLocked()
  const canManageDraftPhase = () => showHostActions() && pendingHostAction() == null && !resultLocked()
  const canSubmitResult = () => isParticipant() && !resultLocked()
  const hiddenDraftLeaderSelectionReady = () => {
    const s = state()
    if (!isHiddenDraftComplete() || !s) return true
    return hiddenDraftLeaderSelections().length >= s.seats.length
  }
  const hiddenDraftLeaderAssignmentPayload = (): Record<string, string> | undefined => {
    const s = state()
    if (!isHiddenDraftComplete() || !s) return undefined
    const selections = hiddenDraftLeaderSelections()
    return Object.fromEntries(
      getVisualSeatOrder(s.seats).map((seatIndex, selectionIndex) => [
        s.seats[seatIndex]!.playerId,
        selections[selectionIndex]!,
      ]),
    )
  }
  const resultSelectionReady = () => {
    if (!hiddenDraftLeaderSelectionReady()) return false
    if (!isTeamMode()) return ffaPlacementOrder().length === seatCount()
    if (teamCount() > 2) return teamPlacementOrder().length === teamCount()
    return selectedWinningTeam() != null
  }
  const canShowResultActions = () => isParticipant() && (!workspace() || props.resultMode)
  const hostActionContext = createMemo(() => {
    if (pendingHostAction() != null) return null
    if (canManageDraftPhase()) return 'draft'
    if (isComplete() && canShowResultActions() && canManageDraft() && props.reportResultStatus !== 'checking')
      return 'result'
    return null
  })
  createEffect(hostActionContext, disarmHostAction, { defer: true })
  const showMobileActionRow = () => {
    if (!isMobileLayout()) return false
    if (showHostActions()) return true
    return isComplete() && canShowResultActions()
  }
  const hasSteamLobbyButton = () => props.presentation !== 'workspace'
  const hasOverviewButton = () => Boolean(props.onSwitchTarget)
  // The rail stays centred, so it leaves room for a corner button on both sides.
  const mobileRailInset = () => (hasSteamLobbyButton() || hasOverviewButton() ? '7rem' : '0rem')

  const confirmationHint = () => {
    if (workspace() && armedHostAction()) {
      return {
        line1: t(armedHostAction() === 'revert' ? 'match_workspace_return_confirm' : 'match_workspace_scrap_confirm'),
        line2: t('match_workspace_click_confirm'),
      }
    }
    if (armedHostAction() === 'revert')
      return { line1: 'Revert will return everyone to the lobby.', line2: 'Click again to confirm.' }
    if (armedHostAction() === 'scrub')
      return { line1: 'Scrub will cancel the draft completely.', line2: 'Click again to confirm.' }
    return null
  }

  function HostActionButton(props: { action: DraftHostAction; label: string; iconClass: string; iconOnly: boolean }) {
    const loadingLabel = () =>
      workspace()
        ? t(props.action === 'revert' ? 'match_workspace_returning' : 'match_workspace_scrapping')
        : props.action === 'revert'
          ? 'Reverting'
          : 'Scrubbing'
    const pending = () => pendingHostAction() === props.action
    const armed = () => armedHostAction() === props.action || pending()
    const label = () => (pending() ? loadingLabel() : props.label)
    const disabled = () => pendingHostAction() != null || !canManageDraftPhase()

    return (
      <Show
        when={props.iconOnly}
        fallback={
          <Button
            size="sm"
            variant={armed() ? 'danger' : 'secondary'}
            disabled={disabled()}
            aria-label={label()}
            onBlur={disarmHostAction}
            onClick={event => confirmHostAction(props.action, event.currentTarget)}
          >
            <span class={pending() ? 'i-gg:spinner animate-spin' : props.iconClass} aria-hidden="true" />
            {label()}
          </Button>
        }
      >
        <IconButton
          label={label()}
          tooltip={label()}
          variant="outline"
          tone={armed() ? 'danger' : 'neutral'}
          disabled={disabled()}
          onBlur={disarmHostAction}
          onClick={event => confirmHostAction(props.action, event.currentTarget)}
        >
          <span class={pending() ? 'i-gg:spinner text-sm animate-spin' : cn(props.iconClass, 'text-sm')} />
        </IconButton>
      </Show>
    )
  }

  function ActiveHostActions(props: { iconOnly: boolean }) {
    return (
      <div class="flex gap-2 items-center relative">
        <div class="flex gap-2 items-center">
          <HostActionButton
            action="revert"
            label={workspace() ? t('match_workspace_return_lobby') : 'Revert'}
            iconClass="i-ph-arrow-u-up-left-bold"
            iconOnly={props.iconOnly}
          />
          <HostActionButton
            action="scrub"
            label={workspace() ? t('match_workspace_scrap_draft') : 'Scrub'}
            iconClass="i-ph-x-bold"
            iconOnly={props.iconOnly}
          />
        </div>
        <Show when={confirmationHint()}>
          {hint => (
            <div
              class={cn(
                'pointer-events-none absolute z-20 border border-border rounded-lg bg-bg-subtle/80 px-3 py-1.5 text-xs text-fg-muted shadow-lg backdrop-blur-sm text-center',
                props.iconOnly
                  ? 'left-1/2 top-full mt-2 -translate-x-1/2 w-max max-w-[calc(100vw-2rem)]'
                  : 'left-full top-1/2 ml-2 -translate-y-1/2 whitespace-nowrap',
              )}
            >
              {hint().line1}
              <br />
              {hint().line2}
            </div>
          )}
        </Show>
      </div>
    )
  }

  const unrankedTag = () => (
    <Show when={props.unranked}>
      <span class="text-xs text-fg-muted tracking-widest font-bold uppercase">{t('normal')}</span>
    </Show>
  )
  const renderResultActions = () => (
    <Show
      when={props.reportResultStatus !== 'checking' && visibleResultStatus() !== 'done'}
      fallback={
        visibleResultStatus() === 'done' && (
          <span class="flex flex-wrap gap-2 items-baseline justify-center">
            <span class="text-sm text-accent tracking-widest font-bold uppercase sm:text-lg">Result reported</span>
            {unrankedTag()}
          </span>
        )
      }
    >
      <div class="flex flex-wrap gap-2 items-center justify-center">
        {unrankedTag()}
        <Button
          size="sm"
          variant="primary"
          disabled={!canSubmitResult() || !resultSelectionReady()}
          onClick={confirmResult}
        >
          <Show when={workspace()}>
            <span class="i-ph-flag-checkered-bold" aria-hidden="true" />
          </Show>
          {visibleResultStatus() === 'submitting:result'
            ? workspace()
              ? t('match_workspace_reporting')
              : 'Submitting'
            : visibleResultStatus() === 'processing:result'
              ? workspace()
                ? t('match_bar_finalizing')
                : 'Finalizing'
              : props.presentation === 'workspace'
                ? t('match_workspace_report_result')
                : 'Confirm Result'}
        </Button>
        <Show when={amHost()}>
          <Button
            size="sm"
            variant="danger"
            disabled={!canManageDraft()}
            onBlur={disarmHostAction}
            onClick={event => confirmHostAction('scrub', event.currentTarget)}
          >
            <Show when={workspace()}>
              <span class="i-ph-trash" aria-hidden="true" />
            </Show>
            {visibleResultStatus() === 'submitting:scrub'
              ? workspace()
                ? t('match_workspace_scrapping')
                : 'Submitting'
              : armedHostAction() === 'scrub'
                ? workspace()
                  ? t('match_workspace_confirm_scrap')
                  : 'Confirm Scrub'
                : workspace()
                  ? t('scrap_match')
                  : 'Scrub'}
          </Button>
        </Show>
      </div>
    </Show>
  )

  const renderBanItems = (bans: string[], showPlaceholder: boolean) => (
    <Show
      when={bans.length > 0}
      fallback={showPlaceholder ? <span class="text-xs text-fg-muted/30 whitespace-nowrap">No bans</span> : null}
    >
      <For each={bans}>{civId => <BanSquare civId={civId} />}</For>
    </Show>
  )

  const renderTeamBans = (side: 'left' | 'right') => (
    <div class="flex shrink-0 gap-3 items-center">
      <For each={teamsOnSide(side)} fallback={renderBanItems([], state()?.status !== 'waiting')}>
        {team => (
          <div
            role="group"
            aria-label={t('draft_setup_team_letter', { letter: teamIndexToken(team) })}
            class="flex shrink-0 gap-1.5 items-center"
          >
            {renderBanItems(teamBans().get(team) ?? [], false)}
          </div>
        )}
      </For>
    </div>
  )

  const renderBanRail = (side: 'left' | 'right') => (
    <div class={cn('flex min-w-0 flex-1 overflow-hidden', side === 'left' ? 'justify-start' : 'justify-end')}>
      <HorizontalScroller
        class="max-w-full w-fit"
        contentClass="flex flex-nowrap items-center gap-1.5 whitespace-nowrap"
      >
        <Show
          when={isTeamMode()}
          fallback={renderBanItems(ffaBansOnSide(side), side === 'left' && state()?.status !== 'waiting')}
        >
          {renderTeamBans(side)}
        </Show>
      </HorizontalScroller>
    </div>
  )

  const renderMobileBanRail = () => (
    <HorizontalScroller
      class="mx-auto max-w-full"
      style={{ width: `calc(100% - ${mobileRailInset()})` }}
      contentClass={cn(
        'flex w-max min-w-full items-center whitespace-nowrap',
        isTeamMode() ? 'justify-between gap-2' : 'justify-center gap-1.5',
      )}
    >
      <Show
        when={isTeamMode()}
        fallback={renderBanItems(allBans(), state()?.status !== 'waiting' && allBans().length === 0)}
      >
        <>
          {renderTeamBans('left')}
          <div class="shrink-0 h-8 w-8" />
          {renderTeamBans('right')}
        </>
      </Show>
    </HorizontalScroller>
  )

  const renderDesktopActiveCenterCluster = () => (
    <div
      data-draft-header-center
      data-testid="draft-header-desktop-phase-cluster"
      class="gap-4 grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-stretch"
    >
      <div data-testid="draft-header-desktop-phase-cluster-left" class="flex min-w-0 items-center justify-end">
        <Show when={showWinningMapBadge()}>
          <WinningMapBadge />
        </Show>
      </div>

      <div class="flex flex-col gap-0.5 items-center justify-center">
        <span
          class={cn('text-xs font-bold tracking-widest uppercase', accent() === 'red' ? 'text-danger' : 'text-accent')}
        >
          {displayPhaseLabel()}
        </span>

        <div class="flex min-h-6 items-center justify-center">
          <Show when={timerEndsAt() != null}>
            <span
              class={cn(
                'font-mono text-lg font-bold tabular-nums leading-none',
                isExpired() && 'text-fg-subtle',
                isCritical() && 'text-danger animate-pulse',
                isUrgent() && !isCritical() && 'text-danger',
                !isUrgent() && !isCritical() && !isExpired() && 'text-fg',
              )}
            >
              {secondsLeft()}s
            </span>
          </Show>
        </div>
      </div>

      <div data-testid="draft-header-desktop-phase-cluster-right" class="flex min-w-0 items-center justify-start">
        <Show when={showHostActions()}>
          <ActiveHostActions iconOnly={false} />
        </Show>
      </div>
    </div>
  )

  return (
    <header
      class={cn('relative z-30 flex flex-col shrink-0 overflow-x-clip', headerBg(), 'transition-colors duration-200')}
    >
      <Show when={phaseFlash()}>
        <div
          class={cn(
            'pointer-events-none absolute inset-0 z-0 anim-phase-flash',
            accent() === 'red' ? 'bg-danger/20' : 'bg-accent/20',
          )}
        />
      </Show>

      <DraftCornerActions
        steamLobbyLink={hasSteamLobbyButton() ? (props.steamLobbyLink ?? null) : undefined}
        onSaveSteamLink={props.onSaveSteamLink}
        savePending={props.savePending}
        onSwitchTarget={props.onSwitchTarget}
      />

      <Show when={isMobileLayout()}>
        <div class="flex flex-col relative z-10">
          <div class="px-12 pb-1.5 pt-2 text-center flex flex-col pointer-events-none items-center justify-center">
            <div class="flex gap-2 min-h-4 items-center justify-center">
              <span
                class={cn(
                  'text-xs font-bold tracking-widest uppercase',
                  accent() === 'red' ? 'text-danger' : 'text-accent',
                )}
              >
                {displayPhaseLabel()}
              </span>
            </div>

            <div class="flex min-h-5 items-center justify-center relative">
              <Show when={timerEndsAt() != null}>
                <span
                  class={cn(
                    'font-mono text-base font-bold tabular-nums leading-none',
                    isExpired() && 'text-fg-subtle',
                    isCritical() && 'text-danger animate-pulse',
                    isUrgent() && !isCritical() && 'text-danger',
                    !isUrgent() && !isCritical() && !isExpired() && 'text-fg',
                  )}
                >
                  {secondsLeft()}s
                </span>
              </Show>
            </div>
          </div>

          <div class="px-3 pb-2 min-h-8 relative">{renderMobileBanRail()}</div>

          <Show when={showMobileActionRow()}>
            <div class="px-3 pb-2 flex justify-center">
              <div class="w-fit relative">
                <Show when={showWinningMapBadge()}>
                  <div class="mr-2 min-w-0 right-full top-1/2 absolute -translate-y-1/2">
                    <WinningMapBadge compact />
                  </div>
                </Show>

                <Show when={showHostActions()} fallback={renderResultActions()}>
                  <ActiveHostActions iconOnly />
                </Show>
              </div>
            </div>
          </Show>
        </div>
      </Show>

      <Show when={!isMobileLayout()}>
        {/* The Activity row shares the corner buttons' top inset and height. */}
        <div class={cn('px-4 pb-2.5 relative z-10', workspace() ? 'pt-2.5' : 'pt-4')}>
          <div
            class={cn(
              'grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-4 pr-16',
              hasSteamLobbyButton() && 'h-9 grid-rows-1 pl-16',
            )}
          >
            {renderBanRail('left')}

            {/* Center: phase + timer / post-draft controls */}
            <Show
              when={!isComplete()}
              fallback={
                <div data-draft-header-center class="flex gap-3 items-center relative">
                  <Show when={showWinningMapBadge()}>
                    <div class="mr-3 min-w-0 right-full top-1/2 absolute -translate-y-1/2">
                      <WinningMapBadge />
                    </div>
                  </Show>
                  <Show
                    when={canShowResultActions()}
                    fallback={
                      <span class="text-lg text-accent tracking-widest font-bold uppercase">{phaseLabel()}</span>
                    }
                  >
                    {renderResultActions()}
                  </Show>
                </div>
              }
            >
              {renderDesktopActiveCenterCluster()}
            </Show>

            {renderBanRail('right')}
          </div>
        </div>
      </Show>

      <Show when={isComplete() && canShowResultActions() && visibleResultStatus() !== 'done' && resultNotice()}>
        {notice => (
          <div
            class={cn(
              'relative z-10 mx-auto max-w-[18rem] px-3 pb-2 text-center text-xs',
              notice().tone === 'error' ? 'text-danger' : 'text-fg-muted',
            )}
          >
            {notice().message}
          </div>
        )}
      </Show>

      {/* Shrinking timer line */}
      <Show when={timerEndsAt() != null && !isExpired()}>
        <div class="flex h-0.5 w-full items-center justify-center relative z-0">
          <TimerLine
            endsAt={timerEndsAt()!}
            durationMs={duration() * 1000}
            class={cn('h-full rounded-full', isCritical() && 'animate-pulse')}
            color={isCritical() || isUrgent() ? 'var(--danger)' : accentColor()}
          />
        </div>
      </Show>
    </header>
  )
}

/**
 * The timer shows time left, so it moves every frame instead of in CSS transition steps. That keeps it smooth
 * when animations are off, which turns off transitions too.
 */
export function TimerLine(props: { endsAt: number; durationMs: number; color: string; class?: string }) {
  let bar: HTMLDivElement | undefined

  createEffect(
    () => ({ endsAt: props.endsAt, durationMs: props.durationMs }),
    ({ endsAt, durationMs }) => {
      let frame = 0
      const draw = () => {
        if (!bar) return
        const left = Math.max(0, endsAt - untrack(draftNow))
        bar.style.width = durationMs > 0 ? `${Math.min(1, left / durationMs) * 100}%` : '0%'
        if (left > 0) frame = requestAnimationFrame(draw)
      }
      draw()
      return () => cancelAnimationFrame(frame)
    },
  )

  return (
    <div ref={bar} data-testid="draft-timer-line" class={props.class} style={{ 'background-color': props.color }} />
  )
}

/**
 * Compact badge showing the map that was voted in. Rendered near the phase
 * label so the picked map is visible throughout the ban/pick draft.
 */
function WinningMapBadge(props: { compact?: boolean }) {
  const label = () => formatMapVoteResultLabel(mapVoteWinningType(), mapVoteWinningScript())
  const title = () => formatMapVoteResultTitle(mapVoteWinningType(), mapVoteWinningScript())

  return (
    <Tooltip content={title()}>
      {trigger => (
        <div
          {...trigger}
          tabindex="0"
          class={cn(
            'rounded-full bg-bg/60 border border-border flex max-w-full items-center overflow-hidden',
            props.compact ? 'max-w-[calc(50vw-3rem)] px-2 py-0.5' : 'mt-0.5 max-w-[14rem] px-2.5 py-0.5',
          )}
          aria-label={title()}
        >
          <span
            class={cn(
              'block truncate whitespace-nowrap text-fg font-medium tracking-wide',
              props.compact ? 'text-[10px]' : 'text-[11px]',
            )}
          >
            {label()}
          </span>
        </div>
      )}
    </Tooltip>
  )
}
