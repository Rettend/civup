import type { ActivityState } from '../activity-context'
import type { Accessor } from 'solid-js'
import { useParams } from '@solidjs/router'
import { Match, Show, Switch } from 'solid-js'
import { scoutingLadder } from '../../client/scouting'
import { ScoutingProvider } from '../../client/ScoutingProvider'
import { DraftSetupPage } from '../../pages/draft-setup'
import {
  ActivityErrorPage,
  ActivityLoadingPage,
  ActivityRedirectingPage,
  useActivityController,
} from '../activity-context'
import { SelectedActivityChat } from '../SelectedActivityChat'

export default function LobbyWaitingRoute() {
  const activity = useActivityController()
  const params = useParams<{ lobbyId: string }>()

  const waitingState = () => {
    const state = activity.state()
    return state.status === 'lobby-waiting' && state.lobby.id === params.lobbyId ? state : null
  }

  return (
    <>
      <Show when={waitingState()} fallback={<LobbyWaitingFallback state={activity.state} />}>
        {state => <WaitingLobby state={state()} />}
      </Show>
      <SelectedActivityChat targetId={params.lobbyId} />
    </>
  )
}

export function WaitingLobby(props: { state: Extract<ActivityState, { status: 'lobby-waiting' }> }) {
  const activity = useActivityController()
  return (
    <ScoutingProvider
      ids={props.state.lobby.entries.flatMap(entry => (entry ? [entry.playerId] : []))}
      ladder={
        props.state.lobby.placement && activity.selectedSession?.()?.session.scoutingEnabled !== false
          ? scoutingLadder(props.state.lobby.mode, props.state.lobby.draftConfig)
          : null
      }
    >
      <DraftSetupPage
        lobby={props.state.lobby}
        showJoinPending={props.state.joinPending}
        joinEligibility={props.state.joinEligibility}
        onSwitchTarget={activity.canSwitchTargets ? activity.openOverview : undefined}
        onLobbyStarted={(matchId, steamLobbyLink, sessionAccessToken) => {
          activity.transitionToDraft(matchId, true, steamLobbyLink, sessionAccessToken)
        }}
      />
    </ScoutingProvider>
  )
}

function LobbyWaitingFallback(props: { state: Accessor<ActivityState> }) {
  const errorState = () => {
    const state = props.state()
    return state.status === 'error' ? state : null
  }

  return (
    <Switch fallback={<ActivityRedirectingPage />}>
      <Match when={props.state().status === 'loading'}>
        <ActivityLoadingPage />
      </Match>
      <Match when={props.state().status === 'error'}>
        <ActivityErrorPage message={errorState()?.message ?? ''} onRetry={errorState()?.onRetry} />
      </Match>
    </Switch>
  )
}
