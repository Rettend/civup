import type { ActivityState } from '../activity-context'
import { useParams } from '@solidjs/router'
import { createMemo, Match, Show, Switch } from 'solid-js'
import { DraftScoutingProvider } from '../../client/ScoutingProvider'
import { DraftCornerActions } from '../../components/draft/DraftCornerActions'
import { CancelledMatchScreen } from '../../components/StatusScreen'
import { DraftPage } from '../../pages/draft'
import { draftStore, isMiniView } from '../../stores'
import {
  ActivityErrorPage,
  ActivityLoadingPage,
  ActivityRedirectingPage,
  draftScoutingEnabled,
  useActivityController,
} from '../activity-context'
import { SelectedActivityChat } from '../SelectedActivityChat'
import { SelectedActivityMatchActions } from '../SelectedActivityMatchActions'

type AuthenticatedState = Extract<ActivityState, { status: 'authenticated' }>
type ErrorState = Extract<ActivityState, { status: 'error' }>

export default function DraftActivityRoute() {
  const activity = useActivityController()
  const params = useParams<{ matchId: string }>()

  // The controller replaces its state object on every refresh and session message, even when nothing visible
  // changed. Only switch views when the view itself changes, so the draft stays mounted while it refreshes.
  const view = createMemo(() => {
    const state = activity.state()
    if (state.status === 'loading' || state.status === 'error') return state.status
    if (state.status !== 'authenticated' || state.matchId !== params.matchId) return 'redirecting'
    return state.cancelled ? 'cancelled' : 'draft'
  })
  const authenticated = (): AuthenticatedState | null => {
    const state = activity.state()
    return state.status === 'authenticated' ? state : null
  }
  const error = (): ErrorState | null => {
    const state = activity.state()
    return state.status === 'error' ? state : null
  }

  return (
    <Switch fallback={<ActivityRedirectingPage />}>
      <Match when={view() === 'loading'}>
        <ActivityLoadingPage />
      </Match>
      <Match when={view() === 'error'}>
        <ActivityErrorPage message={error()?.message ?? ''} onRetry={error()?.onRetry} />
      </Match>
      <Match when={view() === 'cancelled'}>
        <CancelledMatchScreen
          matchId={params.matchId}
          corner={
            <Show when={!isMiniView()}>
              <DraftCornerActions
                steamLobbyLink={
                  draftStore.state?.matchId === params.matchId && draftStore.state.cancelReason === 'scrub'
                    ? undefined
                    : (authenticated()?.steamLobbyLink ?? null)
                }
                onSwitchTarget={activity.canSwitchTargets ? activity.openOverview : undefined}
              />
            </Show>
          }
        >
          <SelectedActivityChat targetId={params.matchId} />
        </CancelledMatchScreen>
      </Match>
      <Match when={view() === 'draft'}>
        <Show when={params.matchId} keyed>
          {matchId => (
            <DraftScoutingProvider
              mode={authenticated()?.lobbyMode}
              enabled={draftScoutingEnabled(activity.selectedSession?.(), matchId)}
            >
              <DraftPage
                matchId={matchId}
                autoStart={authenticated()?.autoStart ?? false}
                steamLobbyLink={authenticated()?.steamLobbyLink ?? null}
                lobbyId={authenticated()?.lobbyId ?? null}
                lobbyMode={authenticated()?.lobbyMode ?? null}
                gameSettings={
                  activity.selectedSession?.()?.session.matchId === matchId
                    ? activity.selectedSession?.()?.session.gameSettings
                    : undefined
                }
                reported={authenticated()?.reported}
                onSwitchTarget={activity.canSwitchTargets ? activity.openOverview : undefined}
                onReconnect={activity.reconnect}
              />
              <SelectedActivityMatchActions matchId={matchId} />
              <SelectedActivityChat targetId={matchId} />
            </DraftScoutingProvider>
          )}
        </Show>
      </Match>
    </Switch>
  )
}
