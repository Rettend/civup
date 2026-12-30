import { Show } from 'solid-js'
import { Switch } from '../components/ui/Switch'
import { companion, companionBusy, companionState } from '../platform/companion'
import { t } from './i18n'

export function OverlaySettings() {
  return (
    <Show when={companionState()}>
      {state => (
        <section>
          <Switch
            label={t('component_auto')}
            checked={state().preferences.bgeAuto ?? true}
            disabled={companionBusy()}
            onChange={enabled => void companion.bgeAuto(enabled)}
          />
          <Switch
            label={t('pace_overlay_auto')}
            checked={state().preferences.overlay}
            disabled={companionBusy()}
            onChange={enabled => void companion.overlayAuto(enabled)}
          />
        </section>
      )}
    </Show>
  )
}
