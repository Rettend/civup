import type { GameSettingsAgreement } from '@civup/game'
import type { JSX } from '@solidjs/web'
import { createEffect, createSignal, For, Match, Show, Switch } from 'solid-js'
import { t } from '~/client/client/i18n'
import { DraftView } from '~/client/components/draft'
import { DraftCornerActions } from '~/client/components/draft/DraftCornerActions'
import { Skeleton } from '~/client/components/stats/Figures'
import { StatusScreen } from '~/client/components/StatusScreen'
import { Button } from '~/client/components/ui/Button'
import { FloatingUiScaleMenu } from '~/client/components/ui/UiScaleMenu'
import { activityApiGet } from '~/client/lib/activity-request'
import {
  connectionError,
  connectionStatus,
  draftStore,
  isMapVotePhase,
  isMiniView,
  sendStart,
  userId,
} from '~/client/stores'

type ReportResultStatus = 'idle' | 'checking' | 'submitting' | 'done'

export interface DraftPageProps {
  presentation?: 'activity' | 'workspace'
  resultMode?: boolean
  gameSettings?: GameSettingsAgreement
  matchId: string
  autoStart: boolean
  steamLobbyLink: string | null
  lobbyId: string | null
  lobbyMode: string | null
  reported?: boolean
  onReported?: () => void
  onSwitchTarget?: () => void
  /** Offers a Reconnect button when the draft connection was lost. */
  onReconnect?: () => void
}

export function DraftPage(props: DraftPageProps) {
  const [autoStartSent, setAutoStartSent] = createSignal(false)
  const [submittingReportMatchId, setSubmittingReportMatchId] = createSignal<string | null>(null)
  const [reportedMatchId, setReportedMatchId] = createSignal<string | null>(null)

  const [checked, setChecked] = createSignal<{ matchId: string; reported: boolean } | null>(null)
  let checkId = 0
  createEffect(
    () => (!props.reported && draftStore.state?.status === 'complete' ? props.matchId : null),
    matchId => {
      if (!matchId) return
      const refresh = async () => {
        if (reportedMatchId() === matchId) return
        const id = ++checkId
        const status = await activityApiGet<{ reported: boolean }>(`/api/match/state/${matchId}?reportOnly=1`, {
          signal: AbortSignal.timeout(1000),
        }).catch(() => null)
        if (id === checkId) setChecked({ matchId, reported: status?.reported ?? false })
      }
      const onVisibilityChange = () => {
        if (!document.hidden) void refresh()
      }
      void refresh()
      document.addEventListener('visibilitychange', onVisibilityChange)
      return () => {
        checkId++
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    },
  )

  const hasDraftState = () => !!props.matchId && draftStore.state?.matchId === props.matchId
  const hasTerminalState = () => {
    const status = draftStore.state?.status
    return hasDraftState() && (status === 'complete' || status === 'cancelled')
  }
  const amHost = () => {
    const currentUserId = userId()
    if (!currentUserId) return false
    return hasDraftState() && currentUserId === draftStore.hostId
  }
  // A hidden Activity closes its socket and reconnects when shown again. Keep the draft on screen through that
  // instead of swapping to a status screen and remounting it, which replays its entrance and turn effects.
  const isRestoringDraft = () => {
    const status = connectionStatus()
    return (
      hasDraftState() &&
      (status === 'reconnecting' ||
        status === 'connecting' ||
        (status === 'disconnected' && document.visibilityState === 'hidden'))
    )
  }
  const shouldRenderDraftView = () => {
    const status = connectionStatus()
    return (
      status === 'connected' ||
      isRestoringDraft() ||
      (hasTerminalState() && (status === 'error' || status === 'disconnected'))
    )
  }
  const isWaitingForDraftStart = () => draftStore.state?.status === 'waiting' && !isMapVotePhase()
  const shouldShowDraftView = () => hasDraftState() && (isMiniView() || !isWaitingForDraftStart())
  const reportResultStatus = (): ReportResultStatus => {
    if (props.reported) return 'done'
    if (reportedMatchId() === props.matchId) return 'done'
    if (submittingReportMatchId() === props.matchId) return 'submitting'
    const status = checked()
    if (status?.matchId === props.matchId) return status.reported ? 'done' : 'idle'
    if (connectionStatus() === 'connected' && draftStore.state?.status === 'complete') return 'checking'
    return 'idle'
  }

  const handleReportStarted = (matchId: string) => {
    if (matchId !== props.matchId) return
    setSubmittingReportMatchId(matchId)
  }

  const handleReportComplete = (matchId: string, held?: boolean) => {
    if (matchId !== props.matchId) return
    setSubmittingReportMatchId(null)
    checkId++
    if (held) setChecked({ matchId, reported: true })
    else setReportedMatchId(matchId)
    props.onReported?.()
  }

  const handleReportFailed = (matchId: string) => {
    if (matchId !== props.matchId) return
    setSubmittingReportMatchId(null)
  }

  createEffect(
    () =>
      props.autoStart &&
      !autoStartSent() &&
      connectionStatus() === 'connected' &&
      draftStore.state?.status === 'waiting' &&
      !isMapVotePhase() &&
      amHost(),
    shouldStart => {
      if (!shouldStart) return
      const sent = sendStart()
      if (!sent) return

      setAutoStartSent(true)
    },
  )

  const reconnectButton = () => (
    <Show when={props.onReconnect}>
      <Button variant="primary" size="sm" class="mt-4" onClick={() => props.onReconnect?.()}>
        <span class="i-ph-arrow-clockwise" aria-hidden="true" />
        {t('reconnect')}
      </Button>
    </Show>
  )

  return (
    <Switch>
      <Match when={connectionStatus() === 'connecting' && !hasDraftState()}>
        <JoiningDraftRoomScreen presentation={props.presentation} />
      </Match>

      <Match when={props.reported && !hasDraftState()}>
        <ReportedMatchScreen
          presentation={props.presentation}
          steamLobbyLink={props.steamLobbyLink}
          onSwitchTarget={props.onSwitchTarget}
        />
      </Match>

      <Match when={shouldRenderDraftView()}>
        <>
          <Show
            when={shouldShowDraftView()}
            fallback={
              hasDraftState() ? (
                autoStartSent() || (props.autoStart && amHost()) ? (
                  <AutoStartingDraftScreen presentation={props.presentation} />
                ) : (
                  <WaitingForDraftStartScreen
                    presentation={props.presentation}
                    isHost={amHost()}
                    onStart={() => {
                      const sent = sendStart()
                      if (sent) setAutoStartSent(true)
                    }}
                  />
                )
              ) : (
                <JoiningDraftRoomScreen presentation={props.presentation} />
              )
            }
          >
            <DraftView
              presentation={props.presentation}
              resultMode={props.resultMode}
              gameSettings={props.gameSettings}
              matchId={props.matchId}
              steamLobbyLink={props.steamLobbyLink}
              lobbyId={props.lobbyId}
              lobbyMode={props.lobbyMode}
              onSwitchTarget={props.onSwitchTarget}
              reportResultStatus={reportResultStatus()}
              onReportStarted={handleReportStarted}
              onReportComplete={handleReportComplete}
              onReportFailed={handleReportFailed}
            />
          </Show>
          <Show when={connectionStatus() === 'reconnecting' || connectionStatus() === 'connecting'}>
            <div class="pointer-events-none bottom-3 left-3 fixed z-50 sm:bottom-4 sm:left-4">
              <div class="text-xs text-fg px-3 py-1.5 border border-border rounded-full bg-bg-subtle/90 shadow-2xl shadow-black/30 backdrop-blur-sm">
                {props.presentation === 'workspace' ? t('reconnecting') : 'Reconnecting...'}
              </div>
            </div>
          </Show>
        </>
      </Match>

      <Match when={connectionStatus() === 'reconnecting'}>
        <DraftStatusShell presentation={props.presentation}>
          <div class="text-center">
            <Show when={props.presentation !== 'workspace'}>
              <div class="text-2xl text-accent font-bold mb-2">CivUp</div>
            </Show>
            <div class="text-sm text-fg-muted">
              {props.presentation === 'workspace' ? t('reconnecting') : 'Reconnecting to draft room...'}
            </div>
          </div>
        </DraftStatusShell>
      </Match>

      <Match when={connectionStatus() === 'error'}>
        <DraftStatusShell presentation={props.presentation}>
          <div class="p-6 text-center rounded-lg bg-bg-subtle max-w-md">
            <div class="text-lg text-danger font-bold mb-2">
              {props.presentation === 'workspace' ? t('match_workspace_connection_failed') : 'Connection Error'}
            </div>
            <Show when={props.presentation !== 'workspace'}>
              <div class="text-sm text-fg-muted">{connectionError() ?? 'Failed to connect to draft room'}</div>
            </Show>
            {reconnectButton()}
          </div>
        </DraftStatusShell>
      </Match>

      <Match when={connectionStatus() === 'disconnected'}>
        <DraftStatusShell presentation={props.presentation}>
          <div class="p-6 text-center rounded-lg bg-bg-subtle max-w-md">
            <div class="text-lg text-fg-subtle font-bold mb-2">
              {props.presentation === 'workspace' ? t('match_workspace_connection_failed') : 'Disconnected'}
            </div>
            <Show when={props.presentation !== 'workspace'}>
              <div class="text-sm text-fg-muted">Lost connection to the draft room.</div>
            </Show>
            {reconnectButton()}
          </div>
        </DraftStatusShell>
      </Match>
    </Switch>
  )
}

export function ReportedMatchScreen(props: {
  presentation?: 'activity' | 'workspace'
  steamLobbyLink?: string | null
  onSwitchTarget?: () => void
}) {
  return (
    <StatusScreen
      icon="i-ph-flag-checkered-bold"
      tone="accent"
      title={t('result_reported')}
      detail={t('result_reported_detail')}
      fill={props.presentation === 'workspace' ? 'area' : 'screen'}
      corner={
        <Show when={props.presentation !== 'workspace' && !isMiniView()}>
          <DraftCornerActions steamLobbyLink={props.steamLobbyLink ?? null} onSwitchTarget={props.onSwitchTarget} />
          <FloatingUiScaleMenu />
        </Show>
      }
      actions={
        <Show when={props.onSwitchTarget}>
          <Button variant="primary" onClick={() => props.onSwitchTarget?.()}>
            <span class="i-ph-squares-four" aria-hidden="true" />
            {t('browse_lobbies')}
          </Button>
        </Show>
      }
    />
  )
}

function JoiningDraftRoomScreen(props: { presentation?: 'activity' | 'workspace' }) {
  return (
    <Show
      when={props.presentation === 'workspace'}
      fallback={
        <DraftStatusShell presentation={props.presentation}>
          <div class="text-center">
            <div class="text-2xl text-accent font-bold mb-2">CivUp</div>
            <div class="text-sm text-fg-muted">Joining draft room...</div>
          </div>
        </DraftStatusShell>
      }
    >
      <div class="flex flex-1 flex-col gap-2 min-h-0" role="status" aria-label={t('match_workspace_joining')}>
        <Skeleton height={64} />
        <div class="mx-auto w-1/2">
          <Skeleton height={16} />
        </div>
        <div class="flex-1 gap-12 grid grid-cols-2 min-h-0">
          <For each={[0, 1]}>
            {() => (
              <div class="gap-1 grid grid-cols-2 grid-rows-2">
                <For each={[0, 1, 2, 3]}>
                  {() => (
                    <div class="p-3 rounded-md bg-bg-subtle flex flex-col gap-2 justify-end">
                      <Skeleton width="45%" height={16} />
                      <Skeleton width="65%" height={12} />
                    </div>
                  )}
                </For>
              </div>
            )}
          </For>
        </div>
        <div class="mx-auto py-2 w-1/3">
          <Skeleton height={36} />
        </div>
      </div>
    </Show>
  )
}

function AutoStartingDraftScreen(props: { presentation?: 'activity' | 'workspace' }) {
  return (
    <DraftStatusShell presentation={props.presentation}>
      <div class="text-center">
        <Show when={props.presentation !== 'workspace'}>
          <div class="text-2xl text-accent font-bold mb-2">CivUp</div>
        </Show>
        <div class="text-sm text-fg-muted">
          {props.presentation === 'workspace' ? t('match_workspace_starting') : 'Starting draft...'}
        </div>
      </div>
    </DraftStatusShell>
  )
}

function WaitingForDraftStartScreen(props: {
  isHost: boolean
  onStart: () => void
  presentation?: 'activity' | 'workspace'
}) {
  return (
    <DraftStatusShell presentation={props.presentation}>
      <div class="p-6 text-center border border-border-subtle rounded-lg bg-bg-subtle flex flex-col gap-3 max-w-md items-center">
        <Show when={props.presentation !== 'workspace'}>
          <div class="text-2xl text-accent font-bold">CivUp</div>
        </Show>
        <div class="text-sm text-fg-muted">
          {props.presentation === 'workspace'
            ? t(props.isHost ? 'match_workspace_starting' : 'match_workspace_waiting_start')
            : props.isHost
              ? 'Preparing draft room...'
              : 'Waiting for host to start draft...'}
        </div>
        <Show when={props.isHost}>
          <Show
            when={props.presentation === 'workspace'}
            fallback={
              <Button variant="primary" onClick={() => props.onStart()}>
                Start Draft
              </Button>
            }
          >
            <Button variant="primary" onClick={() => props.onStart()}>
              <span class="i-ph-play-fill" aria-hidden="true" />
              {t('match_workspace_start_draft')}
            </Button>
          </Show>
        </Show>
      </div>
    </DraftStatusShell>
  )
}

function DraftStatusShell(props: { children: JSX.Element; presentation?: 'activity' | 'workspace' }) {
  return (
    <main
      class={[
        'text-fg font-sans bg-bg flex items-center justify-center relative',
        props.presentation === 'workspace' ? 'draft-status-workspace' : 'min-h-screen',
      ]}
    >
      <Show when={props.presentation !== 'workspace' && !isMiniView()}>
        <FloatingUiScaleMenu />
      </Show>
      {props.children}
    </main>
  )
}
