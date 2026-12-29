import type { DiscordMember, DiscordRosterMember, DiscordSnapshot } from '../platform/native-voice'
import { Portal } from '@solidjs/web'
import { createEffect, createMemo, createSignal, createUniqueId, latest, onSettled, Show, untrack } from 'solid-js'
import { Button } from '~/client/components/ui/Button'
import { bodyZoom, floatingPosition } from '~/client/components/ui/floating-position'
import { IconButton } from '~/client/components/ui/IconButton'
import { Slider } from '~/client/components/ui/Slider'
import { TextInput } from '~/client/components/ui/TextInput'
import { Tooltip } from '~/client/components/ui/Tooltip'
import { t } from './i18n'
import { isVoiceSpeaking } from './voice-speaking'
import { VoiceHeadphones } from './VoiceControls'

export function VoiceAvatar(props: { member: DiscordRosterMember; speaking?: boolean; dimmed?: boolean }) {
  const [failed, setFailed] = createSignal(false)
  const avatar = createMemo(() => props.member.avatarUrl)
  createEffect(avatar, () => {
    setFailed(false)
  })
  return (
    <span
      class="voice-avatar"
      data-speaking={props.speaking ? 'true' : undefined}
      data-dimmed={props.dimmed ? '' : undefined}
    >
      <Show
        when={props.member.avatarUrl && !failed()}
        fallback={<span aria-hidden="true">{Array.from(props.member.displayName)[0]?.toUpperCase()}</span>}
      >
        <img src={props.member.avatarUrl!} alt="" onError={() => setFailed(true)} />
      </Show>
    </span>
  )
}

export function VoiceMember(props: {
  member: DiscordRosterMember | DiscordMember
  snapshot: DiscordSnapshot | null
  dimmed?: boolean
  presence?: 'unknown' | 'disconnected'
  pending: boolean
  canModerate: boolean
  onPeer: (member: DiscordMember, change: { muted?: boolean; volume?: number }, snapshot: DiscordSnapshot) => void
  onRemove: (playerId: string, reason: string, snapshot: DiscordSnapshot) => Promise<boolean>
}) {
  const id = createUniqueId()
  const [opened, setOpened] = createSignal<DiscordSnapshot | null | false>(false)
  const [reason, setReason] = createSignal('')
  const [removing, setRemoving] = createSignal(false)
  const [invalid, setInvalid] = createSignal<'required' | 'long' | null>(null)
  const [volume, setVolume] = createSignal(100)
  const [position, setPosition] = createSignal({ left: '0px', top: '0px' })
  let root: HTMLSpanElement | undefined
  let trigger: HTMLButtonElement | undefined
  let panel: HTMLDivElement | undefined
  let disposed = false
  const measure = () => {
    if (disposed || opened() === false || !trigger || !panel) return
    // Open beside the room list rather than over it.
    const avatar = trigger.getBoundingClientRect()
    const list = trigger.closest('.voice-panel')?.getBoundingClientRect()
    const value = floatingPosition(
      list
        ? {
            left: list.left,
            right: list.right,
            width: list.width,
            top: avatar.top,
            bottom: avatar.bottom,
            height: avatar.height,
          }
        : avatar,
      panel.getBoundingClientRect(),
      { width: window.innerWidth, height: window.innerHeight },
      'right',
      bodyZoom(),
    )
    setPosition({ left: `${value.left}px`, top: `${value.top}px` })
  }
  const native = () => ('memberId' in props.member ? (props.member as DiscordMember) : null)
  const sameOwner = () => {
    const captured = opened()
    const value = props.snapshot
    return (
      !!captured &&
      !!value &&
      captured.ownerId === value.ownerId &&
      captured.accountId === value.accountId &&
      captured.playerId === value.playerId &&
      captured.sessionId === value.sessionId
    )
  }
  const canPeer = () =>
    sameOwner() &&
    props.snapshot?.callStatus === 'connected' &&
    props.snapshot.rooms
      .find(room => room.key === props.snapshot?.roomKey)
      ?.members.some(member => member.memberId === native()?.memberId) &&
    props.member.playerId !== props.snapshot.playerId
  const speaking = () => isVoiceSpeaking(props.snapshot, props.member.playerId, props.snapshot?.sessionId)
  const description = () =>
    props.dimmed
      ? t(props.presence === 'disconnected' ? 'not_connected' : 'voice_unknown')
      : [
          speaking() ? t('voice_speaking') : null,
          native()?.selfMuted ? t('voice_muted') : null,
          native()?.selfDeafened ? t('voice_deafened') : null,
        ]
          .filter(Boolean)
          .join(', ') || undefined
  const close = (focus = false) => {
    setOpened(false)
    setRemoving(false)
    setReason('')
    setInvalid(null)
    if (focus) trigger?.focus()
  }
  const owner = createMemo(
    () =>
      `${props.snapshot?.ownerId}\0${props.snapshot?.accountId}\0${props.snapshot?.playerId}\0${props.snapshot?.sessionId}`,
  )
  const observedVolume = createMemo(() => native()?.volume)
  createEffect(owner, () => close())
  createEffect(observedVolume, value => {
    setVolume(value ?? 100)
  })
  createEffect(invalid, () => {
    queueMicrotask(measure)
  })
  onSettled(() => {
    const outside = (event: PointerEvent | FocusEvent) => {
      const target = event.target as Node
      if (!root?.contains(target) && !panel?.contains(target)) close()
    }
    const dismiss = () => close()
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    window.addEventListener('resize', dismiss)
    return () => {
      disposed = true
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
      window.removeEventListener('resize', dismiss)
    }
  })
  const open = () => {
    if (opened() !== false) return close()
    const displayed = props.snapshot
    setOpened(displayed)
    queueMicrotask(() =>
      untrack(() => {
        measure()
        if (disposed || latest(opened) !== displayed) return
        const control = panel?.querySelector<HTMLElement>('.voice-member-volume button, form input')
        ;(control ?? panel?.querySelector<HTMLButtonElement>('button'))?.focus()
      }),
    )
  }
  const remove = async (event: SubmitEvent) => {
    event.preventDefault()
    const snapshot = opened()
    if (!snapshot || !sameOwner() || !props.canModerate || props.pending || removing()) return
    const text = reason().trim()
    if (!text || new TextEncoder().encode(text).length > 200) return setInvalid(text ? 'long' : 'required')
    setRemoving(true)
    try {
      if ((await props.onRemove(props.member.playerId, text, snapshot)) && opened() === snapshot && sameOwner())
        close(true)
    } finally {
      if (opened() === snapshot) setRemoving(false)
    }
  }
  return (
    <span ref={root} class="voice-member">
      <Tooltip content={props.member.displayName} side="top">
        {tip => (
          <button
            ref={trigger}
            type="button"
            class="voice-avatar-button"
            aria-label={props.member.displayName}
            aria-describedby={tip['aria-describedby']}
            aria-haspopup="dialog"
            aria-expanded={opened() !== false ? 'true' : 'false'}
            aria-controls={opened() !== false ? id : undefined}
            aria-description={description()}
            onClick={open}
          >
            <VoiceAvatar member={props.member} speaking={speaking()} dimmed={props.dimmed} />
            <Show when={native()?.selfMuted === true || native()?.selfDeafened === true}>
              <span
                class="voice-avatar-badge"
                role="img"
                aria-label={t(native()?.selfDeafened ? 'voice_deafened' : 'voice_muted')}
              >
                <Show
                  when={native()?.selfDeafened}
                  fallback={<span class="i-ph:microphone-slash" aria-hidden="true" />}
                >
                  <VoiceHeadphones slashed />
                </Show>
              </span>
            </Show>
          </button>
        )}
      </Tooltip>
      <Show when={props.member.role === 'spectator'}>
        <small class="voice-spectator">{t('voice_spectator')}</small>
      </Show>
      <Show when={opened() !== false}>
        <Portal>
          <div
            ref={panel}
            id={id}
            role="dialog"
            aria-label={props.member.displayName}
            class="voice-member-popover"
            style={position()}
            onKeyDown={event => {
              if (event.key === 'Escape') {
                event.stopPropagation()
                close(true)
              }
            }}
          >
            <header>
              <VoiceAvatar member={props.member} />
              <span>
                <strong>{props.member.displayName}</strong>
                <Show when={props.member.role === 'spectator'}>
                  <small>{t('voice_spectator')}</small>
                </Show>
              </span>
              <IconButton label={t('close')} size="sm" onClick={() => close(true)}>
                <span class="i-ph:x" aria-hidden="true" />
              </IconButton>
            </header>
            <Show when={canPeer()}>
              <div class="voice-member-volume">
                <IconButton
                  label={t(native()?.locallyMuted ? 'voice_local_unmute' : 'voice_local_mute')}
                  size="sm"
                  tone={native()?.locallyMuted ? 'danger' : 'neutral'}
                  aria-pressed={native()?.locallyMuted ? 'true' : 'false'}
                  disabled={props.pending}
                  onClick={() => {
                    const member = native()
                    const snapshot = opened()
                    if (member && snapshot && canPeer()) props.onPeer(member, { muted: !member.locallyMuted }, snapshot)
                  }}
                >
                  <span
                    class={native()?.locallyMuted ? 'i-ph:speaker-slash' : 'i-ph:speaker-high'}
                    aria-hidden="true"
                  />
                </IconButton>
                <Slider
                  ariaLabel={`${props.member.displayName}: ${t('voice_player_volume')}`}
                  min={0}
                  max={200}
                  value={volume()}
                  disabled={props.pending}
                  onInput={setVolume}
                  onChange={value => {
                    const member = native()
                    const snapshot = opened()
                    if (member && snapshot && canPeer()) props.onPeer(member, { volume: value }, snapshot)
                  }}
                />
                <output>{volume()}%</output>
              </div>
            </Show>
            <Show when={props.canModerate && sameOwner()}>
              <form onSubmit={event => void remove(event)}>
                <TextInput
                  label={t('chat_reason')}
                  value={reason()}
                  maxlength={200}
                  required
                  onInput={event => {
                    setReason(event.currentTarget.value)
                    setInvalid(null)
                  }}
                />
                <Show when={invalid()}>
                  <p role="alert">{t(invalid() === 'required' ? 'voice_reason_required' : 'voice_short_reason')}</p>
                </Show>
                <Button type="submit" variant="danger" size="sm" disabled={props.pending || removing()}>
                  <span class="i-ph-user-minus" aria-hidden="true" />
                  {t('voice_remove')}
                </Button>
              </form>
            </Show>
          </div>
        </Portal>
      </Show>
    </span>
  )
}
