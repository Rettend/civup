import { Show } from 'solid-js'
import { t } from './i18n'
import { VoiceConnection } from './VoiceConnection'
import { useVoice } from './VoiceProvider'
import { VoiceSettingsControls } from './VoiceSettingsControls'

export function VoiceSettings() {
  const voice = useVoice()
  return (
    <section>
      <h2>{t('voice')}</h2>
      <VoiceConnection voice={voice} manage />
      <Show when={voice?.snapshot()?.available && voice?.snapshot()?.status === 'disabled'}>
        <p class="client-muted">{t('voice_connect_from_dock')}</p>
      </Show>
      <VoiceSettingsControls
        snapshot={voice?.owned() ?? null}
        pending={voice?.pending() ?? false}
        onSave={settings => {
          if (voice) void voice.saveSettings(settings, voice.owned())
        }}
      />
    </section>
  )
}
