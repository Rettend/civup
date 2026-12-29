import { For, Show } from 'solid-js'
import { Button } from '../components/ui/Button'
import { Dropdown } from '../components/ui/Dropdown'
import { Switch } from '../components/ui/Switch'
import { companion, companionBusy, companionState } from '../platform/companion'
import { t } from './i18n'

/** The app finds and follows the running game by itself; a choice appears only when several games run. */
export function GameConnectionSettings() {
  return (
    <Show when={companionState()}>
      {state => (
        <>
          <h3>{t('bridge_title')}</h3>
          <Switch
            label={t('bridge_enable')}
            checked={state().preferences.bridgeEnabled}
            disabled={companionBusy()}
            onChange={enabled => void companion.gameEnable(enabled, state().preferences.bridgeDx12)}
          />
          <Show when={state().preferences.bridgeEnabled}>
            <p role="status">
              {t(
                state().game.connected ? 'bridge_connected' : state().game.lost ? 'lobby_lost' : 'bridge_disconnected',
              )}
            </p>
            <Show when={state().game.bothVersions}>
              <Dropdown
                label={t('bridge_directx')}
                tone="neutral"
                value={state().preferences.bridgeDx12 ? 'dx12' : 'dx11'}
                disabled={companionBusy()}
                options={[
                  { value: 'dx11', label: 'DirectX 11' },
                  { value: 'dx12', label: 'DirectX 12' },
                ]}
                onChange={value => void companion.gameEnable(true, value === 'dx12')}
              />
            </Show>
            <Show when={!state().game.connected && (state().game.candidates?.length ?? 0) > 1}>
              <For each={state().game.candidates}>
                {candidate => (
                  <div class="client-setting-row">
                    <span>
                      {t('bridge_game')} {candidate.index + 1}{' '}
                      <span class="client-muted ml-1">{candidate.dllVersion}</span>
                    </span>
                    <Button
                      variant="secondary"
                      disabled={companionBusy() || state().game.pending}
                      onClick={() =>
                        void companion.game({
                          kind: 'select',
                          index: candidate.index,
                          generation: state().game.discoveryGeneration ?? 0,
                        })
                      }
                    >
                      {t('bridge_select')}
                    </Button>
                  </div>
                )}
              </For>
            </Show>
          </Show>
        </>
      )}
    </Show>
  )
}
