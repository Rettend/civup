import { Show } from 'solid-js'
import { account } from '../client/account'
import { CivChecklist } from '../client/CivChecklist'
import { SelectedMatchActions } from '../client/SelectedMatchActions'
import { getAuthTransport } from '../platform/runtime'
import { isMiniView } from '../stores'
import { useActivityController } from './activity-context'

export function SelectedActivityMatchActions(props: { matchId: string }) {
  const activity = useActivityController()
  const selected = () => {
    const value = activity.newFeaturesEnabled() ? activity.selectedSession?.() : null
    const state = activity.state()
    const playerId = activity.playerId?.()
    return value &&
      playerId &&
      state.status === 'authenticated' &&
      !state.reported &&
      !state.cancelled &&
      state.matchId === props.matchId &&
      value.session.matchId === props.matchId &&
      value.session.sessionId === (state.lobbyId ?? state.matchId) &&
      value.session.phase === 'active' &&
      value.roster.some(member => member.playerId === playerId)
      ? value
      : null
  }
  return (
    <Show when={selected()}>
      {value => (
        <>
          <Show when={!isMiniView()}>
            <div class="match-activity-checklist">
              <CivChecklist session={value().session} playerId={activity.playerId?.() ?? null} member heading />
            </div>
          </Show>
          <SelectedMatchActions
            selected={value()}
            playerId={activity.playerId?.() ?? null}
            accountId={getAuthTransport() === 'token' ? null : (account()?.accountId ?? null)}
          />
        </>
      )}
    </Show>
  )
}
