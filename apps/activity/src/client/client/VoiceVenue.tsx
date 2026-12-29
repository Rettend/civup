import type { VoiceVenueState } from './voice-venue-state'
import type { VoiceRoomKey, VoiceVenue } from '@civup/session'
import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { Button } from '~/client/components/ui/Button'
import { Dropdown } from '~/client/components/ui/Dropdown'
import { TextInput } from '~/client/components/ui/TextInput'
import { openExternalLink } from '../platform/external-links'
import { t } from './i18n'
import { voiceLink } from './voice-venue-state'

export function voiceRoomName(key: VoiceRoomKey) {
  return t(key === 'all' ? 'voice_all' : key === 'team:0' ? 'voice_team_one' : 'voice_team_two')
}

/** Destinations do not imply observed external-channel presence. */
export function VoiceVenueLinks(props: { state: VoiceVenueState; onExternalOpen?: () => void }) {
  const [openFailed, setOpenFailed] = createSignal(false)
  createEffect(
    () => `${props.state.identityGeneration()}\0${props.state.view()?.sessionId}`,
    () => {
      setOpenFailed(false)
    },
  )
  const open = async (value: string) => {
    const url = voiceLink(value)
    const view = props.state.view()
    const generation = props.state.identityGeneration()
    setOpenFailed(false)
    if (url) props.onExternalOpen?.()
    if (
      (!url || !(await openExternalLink(url))) &&
      view === props.state.view() &&
      generation === props.state.identityGeneration()
    )
      setOpenFailed(true)
  }
  const rooms = () => {
    const venue = props.state.view()?.venue
    return venue?.kind === 'external' ? venue.rooms : []
  }
  return (
    <div class="voice-room-links">
      <For each={rooms()}>
        {room => (
          <Button variant="secondary" size="sm" disabled={!voiceLink(room.url)} onClick={() => void open(room.url)}>
            <span class="i-ph:arrow-square-out" aria-hidden="true" />
            {voiceRoomName(room.key)}
          </Button>
        )}
      </For>
      <Show when={openFailed()}>
        <p role="alert">{t('voice_link_failed')}</p>
      </Show>
    </div>
  )
}

/** Lobby settings own the arrangement; the dock only renders its destinations. */
export function VoiceVenueControl(props: {
  state: VoiceVenueState
  /** Leaves out the visible label where a heading already names the control. */
  headed?: boolean
  onExternalOpen?: () => void
}) {
  const [kind, setKind] = createSignal<VoiceVenue['kind']>('disabled')
  const [urls, setUrls] = createSignal<Partial<Record<VoiceRoomKey, string>>>({})
  const [invalid, setInvalid] = createSignal(false)
  const signature = createMemo(() =>
    JSON.stringify([
      props.state.identityGeneration(),
      props.state.view()?.sessionId,
      props.state.view()?.venue,
      props.state.view()?.roomKeys,
      props.state.view()?.canManage,
    ]),
  )
  createEffect(signature, () => {
    const view = untrack(props.state.view)
    setKind(view?.venue.kind ?? 'disabled')
    setUrls(
      view?.venue.kind === 'external' ? Object.fromEntries(view.venue.rooms.map(room => [room.key, room.url])) : {},
    )
    setInvalid(false)
  })
  const save = (event: SubmitEvent) => {
    event.preventDefault()
    const view = props.state.view()
    if (!view) return
    const rooms = view.roomKeys.map(key => ({ key, url: voiceLink(urls()[key] ?? '') }))
    if (kind() === 'external' && rooms.some(room => !room.url)) return setInvalid(true)
    const venue: VoiceVenue =
      kind() === 'external'
        ? { kind: 'external', rooms: rooms.map(room => ({ key: room.key, url: room.url! })) }
        : { kind: kind() as 'native' | 'disabled' }
    void props.state.save(venue)
  }
  return (
    <section class="voice-venue">
      <Show when={props.state.view()}>
        {view => (
          <>
            <Show
              when={view().canManage}
              fallback={
                <p>
                  {t(
                    view().venue.kind === 'native'
                      ? 'voice_native'
                      : view().venue.kind === 'external'
                        ? 'voice_external'
                        : 'voice_disabled',
                  )}
                </p>
              }
            >
              <form onSubmit={save}>
                <Dropdown
                  label={props.headed ? undefined : t('voice_destination')}
                  ariaLabel={t('voice_destination')}
                  value={kind()}
                  tone="neutral"
                  disabled={props.state.pending()}
                  options={[
                    { value: 'disabled', label: t('voice_disabled') },
                    { value: 'native', label: t('voice_native') },
                    { value: 'external', label: t('voice_external') },
                  ]}
                  onChange={value => {
                    setKind(value as VoiceVenue['kind'])
                    setInvalid(false)
                  }}
                />
                <Show when={kind() === 'external'}>
                  <For each={view().roomKeys}>
                    {key => (
                      <TextInput
                        label={voiceRoomName(key)}
                        type="url"
                        required
                        value={urls()[key] ?? ''}
                        maxlength={2048}
                        disabled={props.state.pending()}
                        onInput={event => {
                          const value = event.currentTarget.value
                          setInvalid(false)
                          setUrls(previous => ({ ...previous, [key]: value }))
                        }}
                      />
                    )}
                  </For>
                </Show>
                <Show when={invalid()}>
                  <p role="alert">{t('voice_link_invalid')}</p>
                </Show>
                <Button type="submit" variant="secondary" size="sm" disabled={props.state.pending()}>
                  <span class="i-ph-check-bold" aria-hidden="true" />
                  {t('save_settings')}
                </Button>
              </form>
            </Show>
            <Show when={view().venue.kind === 'external'}>
              <VoiceVenueLinks state={props.state} onExternalOpen={props.onExternalOpen} />
            </Show>
            <Show when={view().removed}>
              <p>{t('voice_removed')}</p>
            </Show>
            <Show when={view().cleanupPending}>
              <p role="status">{t('voice_cleanup_pending')}</p>
            </Show>
          </>
        )}
      </Show>
      <Show when={props.state.failed()}>
        <p role="alert">
          {props.state.refusal() ?? t(props.state.failed() === 'load' ? 'voice_load_failed' : 'voice_action_failed')}
        </p>
        <Button variant="quiet" size="sm" onClick={() => void props.state.refresh()}>
          <span class="i-ph-arrow-clockwise" aria-hidden="true" />
          {t('refresh')}
        </Button>
      </Show>
    </section>
  )
}
