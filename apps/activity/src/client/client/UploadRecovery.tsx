import type { MessageKey } from './i18n'
import { For, Show, createSignal } from 'solid-js'
import { buttonClass } from '../components/ui/Button'
import { companion, companionBusy, companionState, uploadRecovery } from '../platform/companion'
import { t } from './i18n'

const status: Record<string, MessageKey> = {
  preparing: 'recording_recovery_preparing',
  pending: 'recording_recovery_pending',
  paused: 'recording_upload_paused',
  closed: 'recording_recovery_closed',
  reconciling: 'recording_recovery_reconciling',
  completed: 'recording_upload_completed',
  stopped: 'recording_recovery_stopped',
  unknown: 'recording_recovery_unknown',
}
export function UploadRecovery() {
  const [confirm, setConfirm] = createSignal<string | null>(null)
  const active = () =>
    companionBusy() || ['preparing', 'selecting', 'uploading'].includes(companionState()?.upload.state ?? '')
  return (
    <Show when={uploadRecovery().length}>
      <section>
        <h3>{t('recording_recovery_title')}</h3>
        <For each={uploadRecovery()}>
          {item => (
            <div>
              <h4>
                {t(item.kind === 'match' ? 'recording_recovery_match' : 'recording_recovery_external')}
                <Show when={item.sessionId}>
                  <code class="ml-2">{item.sessionId?.slice(0, 12)}</code>
                </Show>
              </h4>
              <p role="status">{t(status[item.state] ?? 'recording_recovery_pending')}</p>
              <div class="client-actions">
                <Show when={item.canResume}>
                  <button
                    type="button"
                    class={buttonClass()}
                    disabled={active()}
                    onClick={() => void companion.recoverUpload(item.id, 'resume')}
                  >
                    {t('recording_resume_upload')}
                  </button>
                </Show>
                <Show when={item.canStop}>
                  <button
                    type="button"
                    class={buttonClass()}
                    disabled={active()}
                    onClick={() => setConfirm(`stop:${item.id}`)}
                  >
                    {t('recording_stop_upload')}
                  </button>
                </Show>
                <Show when={item.canPreserve}>
                  <button
                    type="button"
                    class={buttonClass()}
                    disabled={active()}
                    onClick={() => setConfirm(`preserve:${item.id}`)}
                  >
                    {t('recording_preserve_upload')}
                  </button>
                </Show>
                <Show when={item.canRemove}>
                  <button
                    type="button"
                    class={buttonClass()}
                    disabled={active()}
                    onClick={() => setConfirm(`remove_local:${item.id}`)}
                  >
                    {t('recording_remove_upload_copy')}
                  </button>
                </Show>
              </div>
              <Show when={confirm()?.endsWith(`:${item.id}`)}>
                <p>
                  {t(
                    confirm()?.startsWith('remove_local:')
                      ? 'recording_remove_upload_notice'
                      : confirm()?.startsWith('preserve:')
                        ? 'recording_preserve_upload_notice'
                        : 'recording_stop_upload_notice',
                  )}
                </p>
                <div class="client-actions">
                  <button
                    type="button"
                    class={buttonClass()}
                    disabled={active()}
                    onClick={() => {
                      const action = confirm()?.split(':')[0] as 'stop' | 'preserve' | 'remove_local'
                      setConfirm(null)
                      void companion.recoverUpload(item.id, action)
                    }}
                  >
                    {t('recording_upload_confirm')}
                  </button>
                  <button type="button" class={buttonClass()} onClick={() => setConfirm(null)}>
                    {t('cancel')}
                  </button>
                </div>
              </Show>
            </div>
          )}
        </For>
      </section>
    </Show>
  )
}
