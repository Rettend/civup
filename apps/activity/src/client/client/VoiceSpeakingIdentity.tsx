import type { ParentProps } from 'solid-js'
import { Show } from 'solid-js'
import { t } from './i18n'
import { isVoiceSpeaking } from './voice-speaking'
import { useVoice } from './VoiceProvider'
import './voice-speaking.css'

/** Adds call feedback to an existing player identity without replacing turn colors. */
export function VoiceSpeakingIdentity(
  props: ParentProps<{
    playerId: string | null | undefined
    sessionId: string | null | undefined
    class?: string
  }>,
) {
  const voice = useVoice()
  const speaking = () => isVoiceSpeaking(voice?.owned(), props.playerId, props.sessionId)
  return (
    <span class={['voice-speaking-identity', props.class]} data-speaking={speaking() ? 'true' : undefined}>
      {props.children}
      <Show when={speaking()}>
        <span class="sr-only">{t('voice_speaking')}</span>
      </Show>
    </span>
  )
}
