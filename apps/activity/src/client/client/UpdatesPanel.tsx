import type { UpdatePhase, UpdateStatus } from '../platform/native-updates'
import { createSignal, onSettled, Show } from 'solid-js'
import { SkeletonRows } from '../components/stats/Figures'
import { Button } from '../components/ui/Button'
import { isDesktop } from '../platform/desktop-platform'
import { nativeUpdates } from '../platform/native-updates'
import { t } from './i18n'
import { locale } from './preferences'

const phaseMessages = {
  idle: 'updates_idle',
  checking: 'updates_checking',
  available: 'updates_available',
  current: 'updates_current',
  downloading: 'updates_downloading',
  ready: 'updates_ready',
  preparing: 'updates_preparing',
  installing: 'updates_installing',
  complete: 'updates_complete',
  failed: 'updates_failed',
  installFailed: 'updates_install_failed',
  cancelled: 'updates_cancelled',
} as const satisfies Record<UpdatePhase, Parameters<typeof t>[0]>

/** Mount inside a Settings section on the desktop surface only. */
export function UpdatesPanel(props: { onConfigured?: (configured: boolean) => void } = {}) {
  const [status, setStatus] = createSignal<UpdateStatus | null>(null)
  const [pending, setPending] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  let disposed = false
  let running = false
  let revision = -1
  const receive = (value: UpdateStatus) => {
    if (!disposed && value.revision > revision) {
      revision = value.revision
      setStatus(value)
      props.onConfigured?.(value.configured)
    }
  }
  const busy = () => pending() || ['checking', 'downloading', 'preparing', 'installing'].includes(status()?.phase ?? '')
  const run = async (action: () => Promise<UpdateStatus>) => {
    if (running || busy()) return
    running = true
    setPending(true)
    setFailed(false)
    try {
      receive(await action())
    } catch (error) {
      console.error('Application update action failed', error)
      if (!disposed) setFailed(true)
    } finally {
      running = false
      if (!disposed) setPending(false)
    }
  }
  onSettled(() => {
    if (!isDesktop()) return
    let unlisten: (() => void) | undefined
    // Subscribe before reading native state. Opening Settings never checks the network.
    void nativeUpdates
      .subscribe(receive)
      .then(async stop => {
        if (disposed) {
          stop()
          return
        }
        unlisten = stop
        receive(await nativeUpdates.status())
      })
      .catch(error => {
        console.error('Application update status unavailable', error)
        if (!disposed) setFailed(true)
      })
    return () => {
      disposed = true
      unlisten?.()
    }
  })
  const megabytes = (bytes: number) =>
    new Intl.NumberFormat(locale(), {
      style: 'unit',
      unit: 'megabyte',
      maximumFractionDigits: 1,
    }).format(bytes / 1_000_000)
  return (
    <Show when={status()?.configured !== false}>
      <div>
        <h2>{t('updates_title')}</h2>
        <Show
          when={status()}
          fallback={
            <>
              <Show when={failed()} fallback={<SkeletonRows count={3} height={26} />}>
                <p role="alert">{t('updates_status_failed')}</p>
                <Button variant="secondary" disabled={busy()} onClick={() => void run(nativeUpdates.status)}>
                  {t('retry')}
                </Button>
              </Show>
            </>
          }
        >
          {value => (
            <>
              <p>
                {t('updates_version')} {value().currentVersion}
              </p>
              <Show when={value().configured}>
                <p role="status">{t(phaseMessages[value().phase])}</p>
                <Show when={value().version}>
                  <p>
                    {t('updates_new_version')} {value().version}
                  </p>
                </Show>
                <Show when={value().phase === 'downloading'}>
                  <progress
                    aria-label={t('updates_downloading')}
                    value={value().total ? value().downloaded : undefined}
                    max={value().total ?? undefined}
                  />
                  <p>
                    {megabytes(value().downloaded)}
                    {value().total ? ` / ${megabytes(value().total!)}` : ''}
                  </p>
                </Show>
                <Show when={value().phase === 'ready'}>
                  <p>{t(value().installEnabled ? 'updates_close_notice' : 'updates_install_unavailable')}</p>
                </Show>
                <div class="client-actions">
                  <Button
                    variant="secondary"
                    disabled={busy() || ['complete', 'installFailed'].includes(value().phase)}
                    onClick={() => void run(nativeUpdates.check)}
                  >
                    {t('updates_check')}
                  </Button>
                  <Show
                    when={
                      value().selectionId &&
                      !['ready', 'complete', 'installFailed', 'installing', 'preparing'].includes(value().phase)
                    }
                  >
                    <Button
                      variant="primary"
                      disabled={busy()}
                      onClick={() => {
                        const selectionId = value().selectionId
                        if (selectionId) void run(() => nativeUpdates.download(selectionId))
                      }}
                    >
                      {t('updates_download')}
                    </Button>
                  </Show>
                  <Show when={value().phase === 'ready'}>
                    <Button
                      variant="primary"
                      disabled={busy() || !value().installEnabled || !value().selectionId || !value().payloadId}
                      onClick={() => {
                        const { selectionId, payloadId } = value()
                        if (selectionId && payloadId) void run(() => nativeUpdates.install(selectionId, payloadId))
                      }}
                    >
                      {t('updates_install')}
                    </Button>
                  </Show>
                  <Show when={['checking', 'downloading'].includes(value().phase)}>
                    <Button
                      variant="quiet"
                      disabled={!value().operationId}
                      onClick={() => {
                        const operationId = value().operationId
                        if (operationId) {
                          void nativeUpdates
                            .cancel(operationId)
                            .catch(error => console.error('Could not cancel application update', error))
                        }
                      }}
                    >
                      {t('cancel')}
                    </Button>
                  </Show>
                </div>
              </Show>
            </>
          )}
        </Show>
        <Show when={failed() && status()}>
          <p role="alert">{t('updates_failed')}</p>
        </Show>
      </div>
    </Show>
  )
}
