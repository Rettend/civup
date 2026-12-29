import { For, Show, createSignal } from 'solid-js'
import { buttonClass } from '../components/ui/Button'
import { companion, companionBusy, companionState } from '../platform/companion'
import { t } from './i18n'

export function GameHistory() {
  const [removing, setRemoving] = createSignal<{ id: string; intent: string; contentsOnly: boolean } | null>(null)
  const game = () => companionState()?.game
  return (
    <Show when={game()?.historyIntent && game()?.history?.length}>
      <section>
        <h3>{t('recording_history')}</h3>
        <p class="client-muted">{t('recording_history_private')}</p>
        <For each={game()?.history}>
          {item => (
            <div class="client-setting-row">
              <code>{item.id.slice(0, 12)}</code>
              <span>{t(item.state === 'ended' ? 'recording_history_ended' : 'recording_history_saved')}</span>
              <div class="client-actions">
                <button
                  type="button"
                  class={buttonClass()}
                  disabled={companionBusy()}
                  onClick={() => {
                    const intent = game()?.historyIntent
                    if (intent) void companion.exportHistory(item.id, intent)
                  }}
                >
                  {t('recording_export')}
                </button>
                <Show
                  when={!item.reportPinned && (item.state === 'ended' || item.observations > 0 || item.commands > 0)}
                >
                  <Show
                    when={
                      removing()?.id === item.id &&
                      removing()?.intent === game()?.historyIntent &&
                      removing()?.contentsOnly === (item.state !== 'ended')
                    }
                    fallback={
                      <button
                        type="button"
                        class={buttonClass()}
                        disabled={companionBusy()}
                        onClick={() => {
                          const intent = game()?.historyIntent
                          if (intent) setRemoving({ id: item.id, intent, contentsOnly: item.state !== 'ended' })
                        }}
                      >
                        {t(item.state === 'ended' ? 'recording_delete' : 'recording_history_free_space')}
                      </button>
                    }
                  >
                    <Show when={item.state !== 'ended'}>
                      <p>{t('recording_history_discard_warning')}</p>
                    </Show>
                    <button
                      type="button"
                      class={buttonClass('danger')}
                      disabled={companionBusy()}
                      onClick={() => {
                        const selected = removing()
                        if (selected && selected.intent === game()?.historyIntent) {
                          if (selected.contentsOnly) void companion.discardHistory(selected.id, selected.intent)
                          else void companion.removeHistory(selected.id, selected.intent)
                        }
                        setRemoving(null)
                      }}
                    >
                      {t(item.state === 'ended' ? 'recording_delete_confirm' : 'recording_history_discard_confirm')}
                    </button>
                    <button type="button" class={buttonClass()} onClick={() => setRemoving(null)}>
                      {t('cancel')}
                    </button>
                  </Show>
                </Show>
              </div>
            </div>
          )}
        </For>
      </section>
    </Show>
  )
}
