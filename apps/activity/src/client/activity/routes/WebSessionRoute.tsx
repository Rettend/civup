import type { ActivityState } from '../activity-context'
import type { Accessor } from 'solid-js'
import { Match, Show, Switch } from 'solid-js'
import { DraftScoutingProvider } from '../../client/ScoutingProvider'
import { CancelledMatchScreen } from '../../components/StatusScreen'
import { DraftPage } from '../../pages/draft'
import {
  ActivityErrorPage,
  ActivityLoadingPage,
  draftScoutingEnabled,
  useActivityController,
} from '../activity-context'
import { SelectedActivityChat } from '../SelectedActivityChat'
import { SelectedActivityMatchActions } from '../SelectedActivityMatchActions'
import { WaitingLobby } from './LobbyWaitingRoute'

export default function WebSessionRoute() {
  const activity = useActivityController()
  const waitingState = () => {
    const state = activity.state()
    return state.status === 'lobby-waiting' ? state : null
  }

  return (
    <>
      <Show
        when={waitingState()}
        fallback={
          <WebSessionFallback
            state={activity.state}
            onSwitchTarget={activity.canSwitchTargets ? activity.openOverview : undefined}
          />
        }
      >
        {state => <WaitingLobby state={state()} />}
      </Show>
      <SelectedActivityChat />
    </>
  )
}

function WebSessionFallback(props: { state: Accessor<ActivityState>; onSwitchTarget?: () => void }) {
  const activity = useActivityController()
  const authenticatedState = () => {
    const state = props.state()
    return state.status === 'authenticated' ? state : null
  }

  return (
    <Show when={props.state().status === 'authenticated'} fallback={<WebSessionStatus state={props.state} />}>
      <Show
        when={!authenticatedState()?.cancelled}
        fallback={
          <CancelledMatchScreen matchId={authenticatedState()?.matchId} onBrowse={() => activity.openOverview()} />
        }
      >
        <DraftScoutingProvider
          mode={authenticatedState()?.lobbyMode}
          enabled={draftScoutingEnabled(activity.selectedSession?.(), authenticatedState()?.matchId ?? '')}
        >
          <DraftPage
            matchId={authenticatedState()?.matchId ?? ''}
            autoStart={authenticatedState()?.autoStart ?? false}
            steamLobbyLink={authenticatedState()?.steamLobbyLink ?? null}
            lobbyId={authenticatedState()?.lobbyId ?? null}
            lobbyMode={authenticatedState()?.lobbyMode ?? null}
            gameSettings={
              activity.selectedSession?.()?.session.matchId === authenticatedState()?.matchId
                ? activity.selectedSession?.()?.session.gameSettings
                : undefined
            }
            reported={authenticatedState()?.reported ?? false}
            onSwitchTarget={props.onSwitchTarget}
            onReconnect={activity.reconnect}
          />
        </DraftScoutingProvider>
        <SelectedActivityMatchActions matchId={authenticatedState()?.matchId ?? ''} />
      </Show>
    </Show>
  )
}

function WebSessionStatus(props: { state: Accessor<ActivityState> }) {
  const errorState = () => {
    const state = props.state()
    return state.status === 'error' ? state : null
  }
  const errorMessage = () => {
    const state = props.state()
    return state.status === 'error' ? state.message : ''
  }

  return (
    <Switch fallback={<ActivityErrorPage message="This session is unavailable." />}>
      <Match when={props.state().status === 'loading'}>
        <ActivityLoadingPage />
      </Match>
      <Match when={props.state().status === 'error'}>
        <ActivityErrorPage
          message={errorMessage()}
          signInUrl={errorState()?.signInUrl}
          onRetry={errorState()?.onRetry}
        />
      </Match>
    </Switch>
  )
}
