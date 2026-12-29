import type { DiscordRosterMember } from '../platform/native-voice'
import type { JSX } from '@solidjs/web'
import { For, Show } from 'solid-js'
import { Tooltip } from '~/client/components/ui/Tooltip'
import { t } from './i18n'
import { VoiceHeadphones } from './VoiceControls'
import { VoiceAvatar } from './VoiceMember'
import './voice.css'

const stackSize = 3

/** Presentation only: the shell and the gallery supply state and actions. */
export function VoiceDockView(props: {
  /** Only the headphones button, when there is no match voice to show. */
  single: boolean
  label: string
  icon: 'headphones' | 'speaker' | 'pending'
  /** Why voice cannot be used here. The button stays quiet and explains it on hover or focus. */
  unavailable?: string | null
  roomName?: string | null
  members: DiscordRosterMember[]
  speaking: (playerId: string) => boolean
  canExpand: boolean
  expanded: boolean
  busy?: boolean
  onToggle: () => void
  rooms?: JSX.Element
  controls?: JSX.Element
  notices?: JSX.Element
}) {
  const overflow = () => props.members.length - stackSize
  return (
    <aside
      class="client-voice"
      data-single={props.single ? '' : undefined}
      data-expanded={props.expanded ? '' : undefined}
      aria-label={t('voice')}
    >
      <Show when={props.expanded && props.canExpand}>
        <div id="voice-details" class="voice-panel" role="region" aria-label={t('voice_destination')}>
          {props.rooms}
        </div>
      </Show>
      {props.notices}
      <div class="voice-strip" aria-busy={props.busy ? 'true' : undefined}>
        <Tooltip content={props.unavailable} disabled={!props.unavailable}>
          {trigger => (
            <button
              type="button"
              class="voice-toggle"
              aria-label={props.label}
              aria-expanded={props.canExpand ? (props.expanded ? 'true' : 'false') : undefined}
              aria-controls={props.canExpand ? 'voice-details' : undefined}
              aria-describedby={trigger['aria-describedby']}
              data-unavailable={props.unavailable ? '' : undefined}
              data-connected={props.icon === 'speaker' ? '' : undefined}
              onClick={() => props.onToggle()}
            >
              <Show when={!props.unavailable || props.icon !== 'headphones'} fallback={<VoiceHeadphones slashed />}>
                <span
                  class={
                    props.icon === 'pending'
                      ? 'i-ph:spinner-gap voice-pending-icon'
                      : props.icon === 'speaker'
                        ? 'i-ph:speaker-high'
                        : 'i-ph:headphones'
                  }
                  aria-hidden="true"
                />
              </Show>
              <Show when={props.roomName}>
                <span class="voice-current-room">{props.roomName}</span>
              </Show>
              <Show when={!props.single && props.members.length}>
                <span class="voice-avatar-stack" aria-hidden="true">
                  <For each={props.members.slice(0, stackSize)}>
                    {member => <VoiceAvatar member={member} speaking={props.speaking(member.playerId)} />}
                  </For>
                  <Show when={overflow() > 0}>
                    <span class="voice-avatar voice-avatar-more">+{overflow()}</span>
                  </Show>
                </span>
              </Show>
              <Show when={props.canExpand}>
                <span class="voice-toggle-caret i-ph:caret-up-bold" aria-hidden="true" />
              </Show>
            </button>
          )}
        </Tooltip>
        <Show when={!props.single && props.controls}>{props.controls}</Show>
      </div>
    </aside>
  )
}
