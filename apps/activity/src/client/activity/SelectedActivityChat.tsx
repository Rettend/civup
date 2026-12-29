import { Show } from 'solid-js'
import { MatchChat } from '../client/MatchChat'
import { useActivityController } from './activity-context'

export function SelectedActivityChat(props: { targetId?: string } = {}) {
  const activity = useActivityController()
  const selected = () => activity.selectedSession?.() ?? null
  return (
    <Show
      when={
        activity.newFeaturesEnabled() &&
        selected() &&
        activity.playerId?.() &&
        (!props.targetId ||
          props.targetId === selected()!.session.sessionId ||
          props.targetId === selected()!.session.matchId)
      }
    >
      <MatchChat
        sessionId={selected()!.session.sessionId}
        playerId={activity.playerId!()!}
        hostId={selected()!.session.hostId}
        participantIds={selected()!.roster.map(member => member.playerId)}
        readOnly={selected()!.session.phase === 'cancelled'}
      />
    </Show>
  )
}
