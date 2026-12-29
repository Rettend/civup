import { Show } from 'solid-js'
import { IconButton } from '~/client/components/ui/IconButton'
import { t } from './i18n'

/** A slash is part of the headphones drawing, not an unrelated mute icon. */
export function VoiceHeadphones(props: { slashed: boolean }) {
  return (
    <svg
      class="voice-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.7"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M4 13v-2a8 8 0 0 1 16 0v2M4 12H3v7h4v-7H4Zm16 0h1v7h-4v-7h3Z" />
      <Show when={props.slashed}>
        <path d="m3 3 18 18" />
      </Show>
    </svg>
  )
}

export function VoiceSettingsButton(props: { onClick: () => void }) {
  return (
    <IconButton label={`${t('settings')}: ${t('voice')}`} side="top" size="sm" onClick={() => props.onClick()}>
      <span class="i-ph:gear-six" aria-hidden="true" />
    </IconButton>
  )
}

/** Presentation only. Native owns completion and effective audio state. */
export function VoiceControls(props: {
  canJoin: boolean
  canLeave: boolean
  canMute: boolean
  canDeafen: boolean
  muted: boolean | null
  deafened: boolean | null
  speaking?: boolean
  joining?: boolean
  onJoin: () => void
  onLeave: () => void
  onMute: () => void
  onDeafen: () => void
}) {
  return (
    <>
      <Show when={!props.canLeave}>
        <IconButton
          label={t('voice_join')}
          side="top"
          size="sm"
          class="voice-join"
          disabled={!props.canJoin}
          onClick={() => props.onJoin()}
        >
          <span class="i-ph:phone-fill" aria-hidden="true" />
        </IconButton>
      </Show>
      <Show when={props.canMute}>
        <IconButton
          label={t(props.muted ? 'voice_unmute' : 'voice_mute')}
          side="top"
          size="sm"
          class="voice-mic"
          data-speaking={props.speaking && props.muted === false && props.deafened === false ? 'true' : undefined}
          aria-description={
            props.speaking && props.muted === false && props.deafened === false ? t('voice_speaking') : undefined
          }
          aria-pressed={props.muted === null ? undefined : props.muted ? 'true' : 'false'}
          tone={props.muted ? 'danger' : 'neutral'}
          onClick={() => props.onMute()}
        >
          <span class={props.muted ? 'i-ph:microphone-slash' : 'i-ph:microphone'} aria-hidden="true" />
        </IconButton>
      </Show>
      <Show when={props.canDeafen}>
        <IconButton
          label={t(props.deafened ? 'voice_undeafen' : 'voice_deafen')}
          side="top"
          size="sm"
          tone={props.deafened ? 'danger' : 'neutral'}
          aria-pressed={props.deafened === null ? undefined : props.deafened ? 'true' : 'false'}
          onClick={() => props.onDeafen()}
        >
          <VoiceHeadphones slashed={props.deafened === true} />
        </IconButton>
      </Show>
      <Show when={props.canLeave}>
        <IconButton
          label={t('voice_leave')}
          side="top"
          size="sm"
          class="voice-leave"
          tone="danger"
          aria-busy={props.joining ? 'true' : undefined}
          onClick={() => props.onLeave()}
        >
          <span class="i-ph:phone-disconnect-fill" aria-hidden="true" />
        </IconButton>
      </Show>
    </>
  )
}
