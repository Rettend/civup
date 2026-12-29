import type { GameSettingsAgreement } from '@civup/game'
import { createEffect, createMemo, createSignal, onSettled, Show } from 'solid-js'
import { formatModeLabel, inferGameMode, isRedDeathFormatId } from '@civup/game'
import { CompletedDraft } from '~/client/client/CompletedDraft'
import { t } from '~/client/client/i18n'
import { MatchWorkspaceFooter } from '~/client/client/MatchWorkspaceFooter'
import { openCivBlitzModDownload } from '~/client/lib/civblitz-mod-download'
import { cn } from '~/client/lib/css'
import { preloadLeaderFullPortraitIds } from '~/client/lib/leader-full-portrait'
import {
  canOpenLeaderGrid,
  currentPickTargetSeatIndex,
  currentStep,
  draftStore,
  gridOpen,
  hasSubmitted,
  isHiddenDraftComplete,
  isMapVotePhase,
  isMiniView,
  isMyTurn,
  isSpectator,
  mapVotePhase,
  setGridOpen,
  updateDraftSteamLobbyLink,
  updateLobbyConfig,
  userId,
} from '~/client/stores'
import { cancelledMatchStatus, StatusScreen } from '../StatusScreen'
import { Button } from '../ui/Button'
import { FloatingUiScaleMenu } from '../ui/UiScaleMenu'
import { DraftCornerActions } from './DraftCornerActions'
import { DraftHeader } from './DraftHeader'
import { DraftTimeline } from './DraftTimeline'
import { LeaderGridOverlay } from './LeaderGridOverlay'
import { MapVoteOverlay } from './MapVoteOverlay'
import { MiniView } from './MiniView'
import { SlotStrip } from './SlotStrip'
import { DraftInfoPanel, TeamCompositionButton } from './TeamComposition'

interface DraftViewProps {
  presentation?: 'activity' | 'workspace'
  resultMode?: boolean
  gameSettings?: GameSettingsAgreement
  matchId: string
  steamLobbyLink?: string | null
  lobbyId?: string | null
  lobbyMode?: string | null
  onSwitchTarget?: () => void
  reportResultStatus?: 'idle' | 'checking' | 'submitting' | 'done'
  onReportStarted?: (matchId: string) => void
  onReportComplete?: (matchId: string, held?: boolean) => void
  onReportFailed?: (matchId: string) => void
}

/** The last turn that flashed, kept across remounts so a reconnect does not replay it. */
let lastFlashedTurnKey: string | null = null

/** Main draft layout */
export function DraftView(props: DraftViewProps) {
  const state = () => draftStore.state
  const workspace = () => props.presentation === 'workspace'
  const showCompletedSummary = () =>
    workspace() && state()?.status === 'complete' && !props.resultMode && (!reviewRequested() || !gridOpen())
  const gameMode = () => inferGameMode(props.lobbyMode ?? state()?.formatId)
  const formatLabel = () =>
    formatModeLabel(props.lobbyMode ?? inferGameMode(state()?.formatId), '', {
      redDeath: isRedDeathFormatId(state()?.formatId ?? ''),
      civBlitz: !!state()?.civBlitz,
      targetSize: state()?.seats.length,
    })
  const [reviewRequested, setReviewRequested] = createSignal(false)
  const completedToken = createMemo(() => (state()?.status === 'complete' ? state()?.matchId : null))
  createEffect(completedToken, () => {
    setReviewRequested(false)
  })
  const [autoOpenedGridToken, setAutoOpenedGridToken] = createSignal<string | null>(null)
  const [autoOpenedMapVoteToken, setAutoOpenedMapVoteToken] = createSignal<string | null>(null)
  const [steamLobbySavePending, setSteamLobbySavePending] = createSignal(false)
  const [modDownloadPending, setModDownloadPending] = createSignal(false)
  let scrubRedirectTimeout: ReturnType<typeof setTimeout> | null = null

  const steamLobbyLink = () => (state() ? draftStore.steamLobbyLink : (props.steamLobbyLink ?? null))

  createEffect(
    () => {
      const current = state()
      if (!current || current.status === 'cancelled') return null

      const leaderIds = new Set(current.availableCivIds)
      for (const selection of current.bans) leaderIds.add(selection.civId)
      for (const selection of current.pendingBlindBans) leaderIds.add(selection.civId)
      for (const selection of current.blindPickBans ?? []) leaderIds.add(selection.civId)
      for (const selection of current.picks) leaderIds.add(selection.civId)

      return { leaderIds, version: draftStore.leaderDataVersion }
    },
    portraits => {
      if (portraits) preloadLeaderFullPortraitIds(portraits.leaderIds, portraits.version)
    },
  )

  createEffect(
    () => state()?.status === 'cancelled' && state()?.cancelReason === 'scrub' && Boolean(props.onSwitchTarget),
    shouldRedirect => {
      if (!shouldRedirect) {
        if (!scrubRedirectTimeout) return
        clearTimeout(scrubRedirectTimeout)
        scrubRedirectTimeout = null
        return
      }
      if (scrubRedirectTimeout) return

      scrubRedirectTimeout = setTimeout(() => {
        scrubRedirectTimeout = null
        props.onSwitchTarget?.()
      }, 5000)
    },
  )

  onSettled(() => () => {
    if (!scrubRedirectTimeout) return
    clearTimeout(scrubRedirectTimeout)
    scrubRedirectTimeout = null
  })

  const isMyPickTurn = () => {
    const step = currentStep()
    return !!step && step.action === 'pick' && currentPickTargetSeatIndex() != null && !hasSubmitted()
  }

  const [showTurnFlash, setShowTurnFlash] = createSignal(false)
  let turnFlashTimeout: ReturnType<typeof setTimeout> | null = null

  createEffect(
    () => {
      const current = state()
      return isMyPickTurn() && current ? `${current.matchId}:${current.currentStepIndex}` : null
    },
    turnKey => {
      if (turnKey == null || turnKey === lastFlashedTurnKey) return
      // Module scope: the view remounts after a reconnect, and the same turn must not flash again.
      lastFlashedTurnKey = turnKey
      if (turnFlashTimeout) clearTimeout(turnFlashTimeout)
      setShowTurnFlash(true)
      turnFlashTimeout = setTimeout(() => {
        setShowTurnFlash(false)
        turnFlashTimeout = null
      }, 550)
    },
  )

  onSettled(() => () => {
    if (turnFlashTimeout) {
      clearTimeout(turnFlashTimeout)
      turnFlashTimeout = null
    }
  })

  createEffect(isMiniView, mini => {
    if (!mini) return
    setGridOpen(false)
  })

  const isMapVoteVoting = () => mapVotePhase() === 'voting'
  const isMapVoteReveal = () => mapVotePhase() === 'reveal'
  const canReviewCompleteDraft = () => state()?.status === 'complete' && !isHiddenDraftComplete()
  const isCompleteCivBlitz = () => state()?.status === 'complete' && state()?.civBlitz != null
  const canDownloadCivBlitzMod = () =>
    isCompleteCivBlitz() && state()?.civBlitz?.excludeBbgExpanded === true && !isSpectator()

  createEffect(
    () => ({
      token: state() && isMapVoteVoting() ? `${draftStore.initVersion}:${state()!.matchId}:map-vote` : null,
      mini: isMiniView(),
      openedToken: autoOpenedMapVoteToken(),
    }),
    ({ token, mini, openedToken }) => {
      if (!token) {
        setAutoOpenedMapVoteToken(null)
        return
      }
      if (mini || openedToken === token) return

      setGridOpen(true)
      setAutoOpenedMapVoteToken(token)
    },
  )

  createEffect(
    () => isMapVoteReveal() && gridOpen(),
    close => {
      if (!close) return
      setGridOpen(false)
    },
  )

  createEffect(
    () => {
      const current = state()
      const seatIndex = draftStore.seatIndex
      if (!current || current.status !== 'active' || seatIndex == null) return { reset: true, token: null }
      if (isMiniView() || isMapVotePhase() || !canOpenLeaderGrid() || !isMyTurn() || hasSubmitted())
        return { reset: false, token: null }

      const step = currentStep()
      const targetSeatIndex = step?.action === 'pick' ? currentPickTargetSeatIndex() : seatIndex
      if (step?.action === 'pick' && (targetSeatIndex == null || targetSeatIndex !== seatIndex))
        return { reset: false, token: null }

      const nextToken = `${draftStore.initVersion}:${current.matchId}:${current.currentStepIndex}:${seatIndex}:${targetSeatIndex ?? seatIndex}`
      return { reset: false, token: autoOpenedGridToken() === nextToken ? null : nextToken }
    },
    ({ reset, token }) => {
      if (reset) setAutoOpenedGridToken(null)
      if (!token) return
      setGridOpen(true)
      setAutoOpenedGridToken(token)
    },
  )

  const isActiveOrComplete = () => isMapVotePhase() || state()?.status === 'active' || state()?.status === 'complete'
  const canSaveSteamLobbyLink = () => draftStore.seatIndex != null && Boolean(props.lobbyId) && Boolean(props.lobbyMode)
  const canToggleOverlay = () =>
    isMapVoteVoting() || canOpenLeaderGrid() || isHiddenDraftComplete() || canReviewCompleteDraft()
  const showOverlayToggle = () =>
    state()?.status === 'active' || isMapVoteVoting() || isHiddenDraftComplete() || canReviewCompleteDraft()
  const overlayToggleLabel = () => {
    if (isMapVoteVoting()) return gridOpen() ? 'Close map vote' : 'Open map vote'
    return gridOpen() ? 'Close leader grid' : 'Open leader grid'
  }

  const handleSaveSteamLink = async (link: string | null) => {
    const currentUserId = userId()
    if (!canSaveSteamLobbyLink() || !currentUserId || steamLobbySavePending()) return
    if (link === steamLobbyLink()) return

    setSteamLobbySavePending(true)
    try {
      const result = await updateLobbyConfig(props.lobbyMode!, props.lobbyId!, currentUserId, {
        steamLobbyLink: link,
      })
      if (!result.ok) {
        console.error('Failed to update Steam lobby link:', result.error)
        return
      }

      updateDraftSteamLobbyLink(result.lobby.steamLobbyLink)
    } finally {
      setSteamLobbySavePending(false)
    }
  }

  const handleModDownload = async () => {
    if (!canDownloadCivBlitzMod() || modDownloadPending()) return
    setModDownloadPending(true)
    try {
      await openCivBlitzModDownload(props.matchId)
    } catch (error) {
      console.error('Failed to open the match mod download:', error)
    } finally {
      setModDownloadPending(false)
    }
  }

  const gridToggle = () => (
    <button
      type="button"
      class={cn(
        'flex items-center gap-1 rounded-full px-5 py-1.5 text-xs font-medium cursor-pointer pointer-events-auto bg-bg-subtle border border-border text-fg-muted',
        canToggleOverlay() && 'hover:bg-bg-muted hover:text-fg transition-colors',
        !canToggleOverlay() && 'cursor-default opacity-50',
      )}
      aria-label={overlayToggleLabel()}
      disabled={!canToggleOverlay()}
      onClick={() => {
        if (canToggleOverlay()) setGridOpen(!gridOpen())
      }}
    >
      <Show when={gridOpen()} fallback={<div class="i-ph-caret-up-bold anim-fade-in text-sm" />}>
        <div class="i-ph-caret-down-bold anim-fade-in text-sm" />
      </Show>
    </button>
  )

  return (
    <Show
      when={state()?.status === 'cancelled'}
      fallback={
        <Show when={!isMiniView()} fallback={<MiniView />}>
          <Show when={isActiveOrComplete()}>
            <div class={workspace() ? 'draft-view-owner-workspace' : 'contents'}>
              <div class={workspace() ? 'draft-board-owner' : 'contents'} hidden={showCompletedSummary()}>
                {/* Active + Complete draft view */}
                <div
                  class={[
                    'text-fg font-sans bg-bg flex flex-col relative overflow-hidden',
                    workspace() ? 'draft-frame-workspace' : 'h-screen',
                  ]}
                >
                  <DraftHeader
                    presentation={props.presentation}
                    resultMode={props.resultMode}
                    steamLobbyLink={steamLobbyLink()}
                    onSaveSteamLink={canSaveSteamLobbyLink() ? handleSaveSteamLink : undefined}
                    savePending={steamLobbySavePending()}
                    onSwitchTarget={workspace() ? undefined : props.onSwitchTarget}
                    reportResultStatus={props.reportResultStatus}
                    unranked={props.gameSettings?.playType === 'normal'}
                    onReportStarted={props.onReportStarted}
                    onReportComplete={props.onReportComplete}
                    onReportFailed={props.onReportFailed}
                  />
                  <DraftTimeline />

                  {/* Main area */}
                  <div class="flex flex-1 min-h-0 relative z-0">
                    <Show when={!workspace()}>
                      <FloatingUiScaleMenu class={gridOpen() ? 'z-5' : 'z-40'} disabled={gridOpen()} />
                    </Show>
                    <SlotStrip summary={workspace() && !props.resultMode} />
                    <Show
                      when={
                        (state()?.status === 'active' && !isMapVotePhase()) ||
                        isHiddenDraftComplete() ||
                        canReviewCompleteDraft()
                      }
                    >
                      <LeaderGridOverlay />
                    </Show>
                    <Show when={isMapVoteVoting()}>
                      <MapVoteOverlay />
                    </Show>

                    {/* Grid toggle button */}
                    <Show when={showOverlayToggle() && !workspace()}>
                      <div class="flex pointer-events-none inset-x-0 bottom-3 justify-center absolute z-50">
                        <div class="relative">
                          {gridToggle()}
                          <TeamCompositionButton mode={gameMode()} class="draft-grid-toggle-side" />
                        </div>
                      </div>
                    </Show>

                    {/* Status indicator */}
                    <Show when={!gridOpen() && showOverlayToggle()}>
                      <div class="flex inset-x-0 bottom-12 justify-center absolute z-5">
                        <Show when={isSpectator()}>
                          <span class="text-xs text-fg-subtle px-3 py-1 rounded-full bg-bg-subtle/80">Spectating</span>
                        </Show>
                      </div>
                    </Show>

                    {/* Post-draft message */}
                    <Show when={state()?.status === 'complete' && !workspace()}>
                      <div class="flex pointer-events-none inset-x-0 top-16 justify-center absolute z-50">
                        <div class="px-4 py-2 border border-border-subtle rounded-lg bg-bg-subtle/80 flex flex-col gap-2 pointer-events-auto shadow-2xl shadow-black/50 items-center backdrop-blur-sm">
                          <span class="text-base text-accent font-bold">
                            {isCompleteCivBlitz() ? 'Draft complete' : 'You can close the activity!'}
                          </span>
                          <Show
                            when={isCompleteCivBlitz()}
                            fallback={<span class="text-sm text-fg/80">Don't forget to report the result</span>}
                          >
                            <Show
                              when={state()?.civBlitz?.excludeBbgExpanded === true}
                              fallback={
                                <span class="text-sm text-fg/80">
                                  Shared mod download is not available for BBG Expanded drafts.
                                </span>
                              }
                            >
                              <Show when={!isSpectator()}>
                                <Button
                                  variant="primary"
                                  disabled={!canDownloadCivBlitzMod() || modDownloadPending()}
                                  onClick={() => void handleModDownload()}
                                >
                                  <span
                                    class={
                                      modDownloadPending() ? 'i-ph-spinner-gap animate-spin' : 'i-ph-download-simple'
                                    }
                                    aria-hidden="true"
                                  />
                                  {modDownloadPending() ? 'Opening download...' : 'Download leaders mod'}
                                </Button>
                                <span class="text-xs text-fg/70">Everyone installs this same mod.</span>
                              </Show>
                            </Show>
                          </Show>
                        </div>
                      </div>
                    </Show>
                  </div>

                  <Show when={workspace()}>
                    <MatchWorkspaceFooter format={formatLabel()}>
                      <Show when={showOverlayToggle()} fallback={<TeamCompositionButton mode={gameMode()} />}>
                        <div class="relative flex">
                          {gridToggle()}
                          <TeamCompositionButton mode={gameMode()} class="draft-grid-toggle-side" />
                        </div>
                      </Show>
                    </MatchWorkspaceFooter>
                  </Show>

                  <Show when={isMyPickTurn()}>
                    <div class="screen-glow-mask opacity-12 w-14 pointer-events-none inset-y-0 left-0 absolute z-30 from-[var(--accent)] to-transparent bg-gradient-to-r" />
                    <div class="screen-glow-mask opacity-12 w-14 pointer-events-none inset-y-0 right-0 absolute z-30 from-[var(--accent)] to-transparent bg-gradient-to-l" />
                  </Show>

                  <Show when={showTurnFlash()}>
                    <div
                      class="anim-turn-flash pointer-events-none inset-0 absolute z-0"
                      style={{
                        background:
                          'radial-gradient(ellipse at center, transparent 30%, rgba(200, 170, 110, 0.5) 100%)',
                      }}
                    />
                  </Show>
                </div>
                <Show when={workspace()}>
                  <DraftInfoPanel mode={gameMode()} />
                </Show>
              </div>
              <Show when={showCompletedSummary()}>
                <div class="draft-frame-workspace">
                  <CompletedDraft
                    sessionId={props.lobbyId ?? props.matchId}
                    steamLobbyLink={steamLobbyLink()}
                    gameSettings={props.gameSettings}
                    format={formatLabel()}
                    mode={gameMode()}
                    onDownloadMod={canDownloadCivBlitzMod() ? () => void handleModDownload() : undefined}
                    modDownloadPending={modDownloadPending()}
                    onViewDraft={() => {
                      setReviewRequested(true)
                      setGridOpen(true)
                    }}
                  />
                  <MatchWorkspaceFooter format={formatLabel()} />
                </div>
              </Show>
            </div>
          </Show>
        </Show>
      }
    >
      <Show when={!isMiniView()} fallback={<MiniView />}>
        <CancelledDraftScreen
          presentation={props.presentation}
          steamLobbyLink={steamLobbyLink()}
          onSwitchTarget={props.onSwitchTarget}
        />
      </Show>
    </Show>
  )
}

function CancelledDraftScreen(props: {
  steamLobbyLink: string | null
  onSwitchTarget?: () => void
  presentation?: 'activity' | 'workspace'
}) {
  const reason = () => draftStore.state?.cancelReason ?? 'scrub'
  const status = () => cancelledMatchStatus(reason())
  const workspace = () => props.presentation === 'workspace'

  return (
    <StatusScreen
      icon={status().icon}
      title={status().title}
      detail={status().detail}
      fill={workspace() ? 'area' : 'screen'}
      actions={
        <Show when={props.onSwitchTarget}>
          <Button variant="primary" onClick={() => props.onSwitchTarget?.()}>
            <span class="i-ph-squares-four" aria-hidden="true" />
            {t('browse_lobbies')}
          </Button>
        </Show>
      }
      corner={
        <>
          <DraftCornerActions
            onSwitchTarget={props.onSwitchTarget}
            steamLobbyLink={reason() !== 'scrub' ? props.steamLobbyLink : undefined}
          />
          <Show when={!workspace()}>
            <FloatingUiScaleMenu />
          </Show>
        </>
      }
    />
  )
}
