import { createEffect, createSignal, onSettled } from 'solid-js'
import { subscribeSelectedNotifications } from '../stores/connection-store'
import { t } from './i18n'
import { voiceVenueServices } from './voice-services'
import { createVoiceVenueState } from './voice-venue-state'
import { VoiceDockView } from './VoiceDockView'
import { VoiceVenueControl } from './VoiceVenue'

/** Activity/browser fallback uses the existing selected socket, never browser audio. */
export function ActivityVoiceDock(props: { sessionId: string | null; playerId: string | null }) {
  const state = createVoiceVenueState(voiceVenueServices)
  const [expanded, setExpanded] = createSignal(false)
  let stop: (() => void) | undefined
  createEffect(
    () => ({ id: props.sessionId, actor: props.playerId }),
    ({ id, actor }) => {
      stop?.()
      // The Activity has no lobby voice settings, so the arrangement stays in view.
      setExpanded(!!id)
      state.select(id, actor ?? '')
      stop =
        id && actor
          ? subscribeSelectedNotifications(id, message => {
              if (message.type === 'voice-state') state.receive(message.voice)
            })
          : undefined
    },
  )
  onSettled(() => {
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpanded(false)
    }
    window.addEventListener('keydown', close)
    return () => {
      window.removeEventListener('keydown', close)
      stop?.()
      state.dispose()
    }
  })
  const label = () =>
    t(
      !props.sessionId
        ? 'voice_select_match'
        : state.view()?.venue.kind === 'external'
          ? 'voice_external'
          : state.view()?.venue.kind === 'disabled'
            ? 'voice_disabled'
            : state.view()?.venue.kind === 'native'
              ? 'voice_desktop_only'
              : 'voice',
    )
  return (
    <VoiceDockView
      single={!props.sessionId}
      label={label()}
      icon="headphones"
      members={[]}
      speaking={() => false}
      canExpand={!!props.sessionId}
      expanded={expanded()}
      onToggle={() => setExpanded(value => !value && !!props.sessionId)}
      rooms={<VoiceVenueControl state={state} />}
    />
  )
}
