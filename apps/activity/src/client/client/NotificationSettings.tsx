import type { NotificationEvent, NotificationPreferences } from '@civup/session'
import { createEffect, createSignal, For, onSettled, Show } from 'solid-js'
import { SkeletonRows } from '../components/stats/Figures'
import { Button } from '../components/ui/Button'
import { Switch } from '../components/ui/Switch'
import { TextInput } from '../components/ui/TextInput'
import { t } from './i18n'
import { localDelivery } from './notification-runtime'
import { social } from './social-state'
import { notificationLabels, SocialActionError } from './SocialPanel'
import { useVoice } from './VoiceProvider'

// These events have delivery sources now. Other saved preferences are retained untouched.
const events: NotificationEvent[] = [
  'friend_request',
  'friend_accepted',
  'invite',
  'result_reported',
  'result_revised',
  'ready_check',
]
const timeInput = (minute: number) =>
  `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`
const minutes = (value: string) => {
  const [hour, minute] = value.split(':').map(Number)
  return hour! * 60 + minute!
}

export function NotificationSettings() {
  const voice = useVoice()
  const channels = () => [
    ...(localDelivery.sound() !== 'unavailable' ? ['sound' as const] : []),
    ...(localDelivery.system() !== 'unavailable' ? ['system' as const] : []),
  ]
  const visibleEvents = () => [
    ...(channels().length ? events : []),
    ...(localDelivery.sound() !== 'unavailable' && voice?.snapshot()?.capabilities.voice === true
      ? (['voice_join', 'opponent_join'] as const)
      : []),
  ]
  const label = (event: NotificationEvent) => t(event === 'ready_check' ? 'social_drafting' : notificationLabels[event])
  const [draft, setDraft] = createSignal<NotificationPreferences | null>(null)
  const [saved, setSaved] = createSignal(false)
  onSettled(() => {
    void localDelivery.inspect()
  })
  createEffect(social.identity, id => {
    if (id) void social.loadPreferences()
  })
  createEffect(social.preferences, value => {
    setDraft(value ? structuredClone(value) : null)
  })
  const update = (change: (value: NotificationPreferences) => NotificationPreferences) => {
    setSaved(false)
    setDraft(value => (value ? change(value) : value))
  }
  const save = async (event: SubmitEvent) => {
    event.preventDefault()
    if (draft() && (await social.savePreferences(draft()!))) setSaved(true)
  }
  return (
    <section class="social-notification-settings">
      <h2>{t('social_notifications')}</h2>
      <Show when={social.identity()} fallback={<p>{t('social_sign_in')}</p>}>
        <SocialActionError keys={['preferences']} onRetry={() => void social.loadPreferences(true)} />
        <Show when={draft()} fallback={<SkeletonRows count={12} height={39} />}>
          {value => (
            <form onSubmit={event => void save(event)}>
              <Show when={localDelivery.sound() === 'locked' || localDelivery.sound() === 'failed'}>
                <Button type="button" variant="secondary" onClick={() => void localDelivery.enableSound()}>
                  {t('social_enable_sound')}
                </Button>
                <Show when={localDelivery.sound() === 'failed'}>
                  <p role="alert">{t('social_delivery_failed')}</p>
                </Show>
              </Show>
              <Show when={localDelivery.system() === 'default' || localDelivery.system() === 'failed'}>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={localDelivery.requesting()}
                  onClick={() => void localDelivery.requestSystem()}
                >
                  {t('social_allow_system')}
                </Button>
                <Show when={localDelivery.system() === 'failed'}>
                  <p role="alert">{t('social_delivery_failed')}</p>
                </Show>
              </Show>
              <Show when={localDelivery.system() === 'denied'}>
                <p role="status">{t('social_system_denied')}</p>
              </Show>
              <Show when={visibleEvents().length} fallback={<p>{t('social_inbox_always')}</p>}>
                <div class="client-table-scroll">
                  <table class="client-table social-channel-table">
                    <thead>
                      <tr>
                        <th>{t('social_event')}</th>
                        <For each={channels()}>
                          {channel => <th>{t(channel === 'sound' ? 'social_sound' : 'social_system_alert')}</th>}
                        </For>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={visibleEvents()}>
                        {event => (
                          <tr>
                            <th scope="row">{label(event)}</th>
                            <For each={channels()}>
                              {channel => (
                                <td>
                                  <Show
                                    when={channel !== 'system' || (event !== 'voice_join' && event !== 'opponent_join')}
                                  >
                                    <Switch
                                      ariaLabel={`${label(event)}: ${t(channel === 'sound' ? 'social_sound' : 'social_system_alert')}`}
                                      disabled={channel === 'system' && localDelivery.system() !== 'granted'}
                                      checked={value().channels[event]?.includes(channel) ?? false}
                                      onChange={checked =>
                                        update(previous => ({
                                          ...previous,
                                          channels: {
                                            ...previous.channels,
                                            [event]: checked
                                              ? [
                                                  ...(previous.channels[event] ?? []).filter(
                                                    selected => selected !== channel,
                                                  ),
                                                  channel,
                                                ]
                                              : (previous.channels[event] ?? []).filter(
                                                  selected => selected !== channel,
                                                ),
                                          },
                                        }))
                                      }
                                    />
                                  </Show>
                                </td>
                              )}
                            </For>
                          </tr>
                        )}
                      </For>
                    </tbody>
                  </table>
                </div>
                <Switch
                  label={t('social_quiet_hours')}
                  checked={value().quietHours.enabled}
                  onChange={enabled =>
                    update(previous => ({ ...previous, quietHours: { ...previous.quietHours, enabled } }))
                  }
                />
                <Show when={value().quietHours.enabled}>
                  <div class="social-quiet-times">
                    <TextInput
                      label={t('social_from')}
                      type="time"
                      required
                      value={timeInput(value().quietHours.startMinute)}
                      onChange={event =>
                        update(previous => ({
                          ...previous,
                          quietHours: { ...previous.quietHours, startMinute: minutes(event.currentTarget.value) },
                        }))
                      }
                    />
                    <TextInput
                      label={t('social_until')}
                      type="time"
                      required
                      value={timeInput(value().quietHours.endMinute)}
                      onChange={event =>
                        update(previous => ({
                          ...previous,
                          quietHours: { ...previous.quietHours, endMinute: minutes(event.currentTarget.value) },
                        }))
                      }
                    />
                    <TextInput
                      label={t('social_timezone')}
                      required
                      value={value().quietHours.timeZone}
                      placeholder={Intl.DateTimeFormat().resolvedOptions().timeZone}
                      onInput={event => {
                        const input = event.currentTarget
                        try {
                          Intl.DateTimeFormat('en', { timeZone: input.value })
                          input.setCustomValidity('')
                        } catch {
                          input.setCustomValidity(t('social_valid_timezone'))
                        }
                        update(previous => ({
                          ...previous,
                          quietHours: { ...previous.quietHours, timeZone: input.value },
                        }))
                      }}
                    />
                  </div>
                </Show>
                <Switch
                  label={t('social_defer_playing')}
                  checked={value().deferWhilePlaying}
                  onChange={deferWhilePlaying => update(previous => ({ ...previous, deferWhilePlaying }))}
                />
                <div class="social-actions">
                  <Button type="submit" variant="primary" disabled={social.pending().includes('preferences-save')}>
                    {t('social_save')}
                  </Button>
                  <Show when={saved()}>
                    <span role="status">{t('social_settings_saved')}</span>
                  </Show>
                </div>
                <SocialActionError keys={['preferences-save']} />
              </Show>
            </form>
          )}
        </Show>
      </Show>
    </section>
  )
}
