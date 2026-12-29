import type { DiscordSettings, DiscordSnapshot } from '../platform/native-voice'
import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { Button } from '~/client/components/ui/Button'
import { Dropdown } from '~/client/components/ui/Dropdown'
import { Slider } from '~/client/components/ui/Slider'
import { Switch } from '~/client/components/ui/Switch'
import { t } from './i18n'

const pttKeys = [
  { value: 0x56, label: 'V' },
  { value: 0x42, label: 'B' },
  { value: 0x54, label: 'T' },
  { value: 0x20, labelKey: 'voice_key_space' },
  { value: 0x10, label: 'Shift' },
  { value: 0x11, label: 'Ctrl' },
  { value: 0x12, label: 'Alt' },
  { value: 0x05, labelKey: 'voice_mouse_four' },
  { value: 0x06, labelKey: 'voice_mouse_five' },
] as const

/** Native owns key handling; unsupported microphone tests are not offered. */
export function VoiceSettingsControls(props: {
  snapshot: DiscordSnapshot | null
  pending: boolean
  onSave: (settings: DiscordSettings) => void
}) {
  const [draft, setDraft] = createSignal<DiscordSettings | null>(null)
  const signature = createMemo(() => JSON.stringify([props.snapshot?.ownerId, props.snapshot?.settings]))
  createEffect(signature, () => {
    const snapshot = untrack(() => props.snapshot)
    setDraft(snapshot ? structuredClone(snapshot.settings) : null)
  })
  const change = <K extends keyof DiscordSettings>(key: K, value: DiscordSettings[K]) =>
    setDraft(previous => (previous ? { ...previous, [key]: value } : null))
  return (
    <Show when={props.snapshot?.status === 'ready' && props.snapshot.capabilities.voice && draft()}>
      {value => (
        <form
          class="voice-settings-controls"
          onSubmit={event => {
            event.preventDefault()
            props.onSave(structuredClone(value()))
          }}
        >
          <fieldset disabled={props.pending}>
            <Show when={props.snapshot?.capabilities.devices}>
              <Dropdown
                label={t('voice_input_device')}
                tone="neutral"
                value={value().inputDeviceId ?? ''}
                disabled={props.pending}
                options={[
                  { value: '', label: t('system') },
                  ...(props.snapshot?.inputDevices ?? []).map(device => ({ value: device.id, label: device.name })),
                ]}
                onChange={id => change('inputDeviceId', id || null)}
              />
              <Dropdown
                label={t('voice_output_device')}
                tone="neutral"
                value={value().outputDeviceId ?? ''}
                disabled={props.pending}
                options={[
                  { value: '', label: t('system') },
                  ...(props.snapshot?.outputDevices ?? []).map(device => ({ value: device.id, label: device.name })),
                ]}
                onChange={id => change('outputDeviceId', id || null)}
              />
            </Show>
            <label>
              {t('voice_input_volume')} <output>{value().inputVolume}%</output>
              <Slider
                ariaLabel={t('voice_input_volume')}
                min={0}
                max={100}
                value={value().inputVolume}
                disabled={props.pending}
                onInput={volume => change('inputVolume', volume)}
              />
            </label>
            <label>
              {t('voice_output_volume')} <output>{value().outputVolume}%</output>
              <Slider
                ariaLabel={t('voice_output_volume')}
                min={0}
                max={200}
                value={value().outputVolume}
                disabled={props.pending}
                onInput={volume => change('outputVolume', volume)}
              />
            </label>
            <Show when={props.snapshot?.capabilities.ptt}>
              <Dropdown
                label={t('voice_input_mode')}
                tone="neutral"
                value={value().audioMode}
                disabled={props.pending}
                options={[
                  { value: 'vad', label: t('voice_vad') },
                  { value: 'ptt', label: t('voice_ptt') },
                ]}
                onChange={mode => change('audioMode', mode as 'vad' | 'ptt')}
              />
              <Show when={value().audioMode === 'ptt'}>
                <Dropdown
                  label={t('voice_ptt_binding')}
                  tone="neutral"
                  value={String(value().pttKey)}
                  disabled={props.pending}
                  options={[
                    ...(!pttKeys.some(key => key.value === value().pttKey)
                      ? [{ value: String(value().pttKey), label: String(value().pttKey) }]
                      : []),
                    ...pttKeys.map(key => ({
                      value: String(key.value),
                      label: 'labelKey' in key ? t(key.labelKey) : key.label,
                    })),
                  ]}
                  onChange={key => change('pttKey', Number(key))}
                />
                <label>
                  {t('voice_ptt_release_delay')} <output>{value().pttReleaseDelay} ms</output>
                  <Slider
                    ariaLabel={t('voice_ptt_release_delay')}
                    min={0}
                    max={2000}
                    step={10}
                    value={value().pttReleaseDelay}
                    disabled={props.pending}
                    onInput={delay => change('pttReleaseDelay', delay)}
                  />
                </label>
              </Show>
            </Show>
            <Show when={value().audioMode === 'vad'}>
              <Switch
                label={t('voice_vad_automatic')}
                ariaLabel={t('voice_vad_automatic')}
                checked={value().vadAutomatic}
                disabled={props.pending}
                onChange={automatic => change('vadAutomatic', automatic)}
              />
              <Show when={!value().vadAutomatic}>
                <label>
                  {t('voice_vad_threshold')}
                  <Slider
                    ariaLabel={t('voice_vad_threshold')}
                    min={-100}
                    max={0}
                    value={value().vadThreshold}
                    disabled={props.pending}
                    onInput={threshold => change('vadThreshold', threshold)}
                  />
                </label>
              </Show>
            </Show>
            <For
              each={
                [
                  ['noiseSuppression', 'voice_noise_suppression'],
                  ['echoCancellation', 'voice_echo_cancellation'],
                  ['automaticGainControl', 'voice_automatic_gain'],
                ] as const
              }
            >
              {([key, label]) => (
                <Switch
                  label={t(label)}
                  ariaLabel={t(label)}
                  checked={value()[key]}
                  disabled={props.pending}
                  onChange={checked => change(key, checked)}
                />
              )}
            </For>
            <Button type="submit" variant="secondary" size="sm" disabled={props.pending}>
              {t('save_settings')}
            </Button>
          </fieldset>
          <Show when={props.snapshot?.callStatus === 'connected' && props.snapshot.inputDetected === false}>
            <p role="status">{t('voice_no_input')}</p>
          </Show>
        </form>
      )}
    </Show>
  )
}
