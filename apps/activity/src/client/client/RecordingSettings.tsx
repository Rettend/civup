import type { CompanionState } from '../platform/companion'
import { createSignal, For, onCleanup, Show } from 'solid-js'
import { SkeletonRows } from '../components/stats/Figures'
import { Button } from '../components/ui/Button'
import { Dialog } from '../components/ui/Dialog'
import { Dropdown } from '../components/ui/Dropdown'
import { Switch } from '../components/ui/Switch'
import { companion, companionBusy, companionError, companionState } from '../platform/companion'
import { isDesktop } from '../platform/desktop-platform'
import { shownPath } from '../platform/shown-path'
import { CompanionFeedback } from './CompanionFeedback'
import { GameHistory } from './GameHistory'
import { t } from './i18n'
import { locale } from './preferences'

function storageUsed(status: CompanionState['status']) {
  const bytes = status.archive_bytes + status.database_bytes + status.staging_bytes + status.upload_storage_bytes
  const size = new Intl.NumberFormat(locale(), {
    style: 'unit',
    unit: 'megabyte',
    maximumFractionDigits: 1,
  }).format(bytes / 1_000_000)
  return status.storage_truncated ? `${size}+` : size
}

function fileSize(bytes: number) {
  const scale = bytes >= 1_000_000_000 ? 1_000_000_000 : 1_000_000
  return new Intl.NumberFormat(locale(), {
    style: 'unit',
    unit: scale === 1_000_000 ? 'megabyte' : 'gigabyte',
    maximumFractionDigits: 1,
  }).format(bytes / scale)
}

const waitingMessages = {
  civ: 'archive_wait_civ',
  packing: 'archive_wait_packing',
  busy: 'archive_wait_busy',
} as const

function ArchiveSettings(props: { state: CompanionState }) {
  const storage = () => props.state.storage
  const days = () => props.state.preferences.retentionDays
  const needsChoice = () => storage().choose || storage().unsure
  const unlimited = () => needsChoice() || storage().keepForever
  const [pending, setPending] = createSignal<{ title: string; apply: () => void } | null>(null)
  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  const preview = async (change: { days: number } | { sizeGb: number }, apply: () => void) => {
    const revision = props.state.gamesRevision
    const result = await companion.storagePreview(change)
    if (!result || disposed) return
    const confirm = () => {
      if (revision !== props.state.gamesRevision) void preview(change, apply)
      else apply()
    }
    if (result.games === 0) return confirm()
    const size = fileSize(result.bytes)
    const title =
      result.games === 1
        ? t('archive_delete_one', { size })
        : t('archive_delete_many', { games: String(result.games), size })
    setPending({ title, apply: confirm })
  }
  const duration = (value: number) =>
    new Intl.NumberFormat(locale(), { style: 'unit', unit: 'day', unitDisplay: 'long' }).format(value)
  const size = (value: number) => new Intl.NumberFormat(locale(), { style: 'unit', unit: 'gigabyte' }).format(value)
  const changeDays = (value: string) => {
    const { sizeGb } = storage()
    if (value === 'forever') return void companion.setStorage(sizeGb, true, needsChoice() ? days() : undefined)
    const next = Number(value)
    const apply = () => {
      const { record, autoUpload } = props.state.preferences
      if (unlimited()) void companion.setStorage(sizeGb, false, next)
      else void companion.preferences(record, autoUpload, next)
    }
    if (unlimited()) void preview({ days: next, sizeGb }, apply)
    else if (next < days()) void preview({ days: next }, apply)
    else apply()
  }
  const changeSize = (value: string) => {
    const sizeGb = Number(value)
    const apply = () => void companion.setStorage(sizeGb, false)
    if (sizeGb < storage().sizeGb) void preview({ sizeGb }, apply)
    else apply()
  }
  return (
    <>
      <div class="gap-4 grid grid-cols-2">
        <Dropdown
          label={t('recording_keep_days')}
          tone="neutral"
          placeholder={t('archive_choose')}
          value={needsChoice() ? undefined : storage().keepForever ? 'forever' : String(days())}
          options={[
            ...[7, 30, 90, 365].map(n => ({ value: String(n), label: duration(n) })),
            { value: 'forever', label: t('archive_forever') },
          ]}
          disabled={companionBusy()}
          onChange={changeDays}
        />
        <Dropdown
          label={t('archive_limit')}
          tone="neutral"
          value={String(storage().sizeGb)}
          options={[2, 5, 10, 20].map(n => ({ value: String(n), label: size(n) }))}
          disabled={companionBusy() || unlimited()}
          onChange={changeSize}
        />
      </div>
      <div class="client-setting-row">
        <div class="min-w-0">
          <div>{t('recording_private_archive')}</div>
          <div class="client-path">{shownPath(props.state.archiveFolder)}</div>
          <Show when={props.state.error?.code === 'archive_missing'}>
            <p role="alert">{t('archive_missing')}</p>
          </Show>
          <Show when={storage().movingTo}>
            {path => (
              <p class="client-path" role={storage().moveError ? 'alert' : 'status'}>
                {storage().moveError
                  ? t('archive_failed', { folder: shownPath(path()) })
                  : t(storage().waiting ? waitingMessages[storage().waiting!] : 'archive_moving')}
              </p>
            )}
          </Show>
        </div>
        <div class="client-actions shrink-0">
          <Show
            when={!storage().movingTo}
            fallback={
              <Button
                variant="secondary"
                size="sm"
                disabled={companionBusy()}
                onClick={() => void companion.cancelMove()}
              >
                {t('cancel')}
              </Button>
            }
          >
            <Button
              variant="secondary"
              size="sm"
              disabled={companionBusy()}
              onClick={() => void companion.moveArchive(false)}
            >
              {t('archive_change')}
            </Button>
            <Show when={storage().custom}>
              <Button
                variant="quiet"
                size="sm"
                disabled={companionBusy()}
                onClick={() => void companion.moveArchive(true)}
              >
                {t('archive_reset')}
              </Button>
            </Show>
          </Show>
        </div>
      </div>
      <Show when={storage().oldFolder}>
        {path => (
          <div class="client-actions">
            <Button
              variant="secondary"
              size="sm"
              disabled={companionBusy() || !!storage().movingTo || !!storage().deletingOldCopy}
              onClick={() => {
                const folder = path()
                setPending({
                  title: t('archive_delete_copy_confirm'),
                  apply: () => {
                    if (storage().oldFolder === folder && !storage().movingTo && !storage().deletingOldCopy)
                      void companion.deleteOldCopy()
                  },
                })
              }}
            >
              {storage().oldFolderBytes == null
                ? t('archive_delete_copy')
                : t('archive_delete_copy_size', { size: fileSize(storage().oldFolderBytes!) })}
            </Button>
          </div>
        )}
      </Show>
      <Dialog
        open={!!pending()}
        title={pending()?.title ?? ''}
        closeLabel={t('close')}
        onClose={() => setPending(null)}
      >
        <div class="client-actions">
          <Button variant="quiet" onClick={() => setPending(null)}>
            {t('cancel')}
          </Button>
          <Button
            variant="danger"
            disabled={companionBusy()}
            onClick={() => {
              pending()?.apply()
              setPending(null)
            }}
          >
            {t('recording_delete')}
          </Button>
        </div>
      </Dialog>
    </>
  )
}

export function RecordingSettings() {
  const update = (record: boolean, upload: boolean, days: number) => void companion.preferences(record, upload, days)
  const [askUpload, setAskUpload] = createSignal(false)
  const upload = (on: boolean) => {
    const { record, retentionDays } = companionState()!.preferences
    update(record, on, retentionDays)
  }
  return (
    <Show when={isDesktop()}>
      <h2>{t('recording')}</h2>
      <Show
        when={companionState()}
        fallback={
          <Show when={!companionError()}>
            <SkeletonRows count={8} height={46} />
          </Show>
        }
      >
        {state => (
          <>
            <Switch
              label={t('recording_enable')}
              checked={state().preferences.record}
              disabled={companionBusy()}
              onChange={checked => update(checked, state().preferences.autoUpload, state().preferences.retentionDays)}
            />
            <Switch
              label={t('recording_auto_upload')}
              checked={state().preferences.autoUpload}
              disabled={companionBusy()}
              onChange={checked => (checked ? setAskUpload(true) : upload(false))}
            />
            <Dialog
              open={askUpload()}
              title={t('recording_auto_upload')}
              closeLabel={t('close')}
              onClose={() => setAskUpload(false)}
            >
              <p>{t('recording_public_notice')}</p>
              <div class="client-actions">
                <Button variant="quiet" onClick={() => setAskUpload(false)}>
                  {t('cancel')}
                </Button>
                <Button
                  variant="primary"
                  disabled={companionBusy()}
                  onClick={() => {
                    setAskUpload(false)
                    upload(true)
                  }}
                >
                  {t('mod_check_turn_on')}
                </Button>
              </div>
            </Dialog>
            <ArchiveSettings state={state()} />
            <Show when={state().status?.available}>
              <p class="client-muted">{t('recording_storage', { size: storageUsed(state().status) })}</p>
            </Show>
            <Show when={state().captureOptions}>
              {options => (
                <>
                  <h3>{t('capture_settings')}</h3>
                  <Show when={options().logging !== null} fallback={<p>{t('capture_missing')}</p>}>
                    <p role="status">
                      {t(options().logging ? 'capture_logging_on' : 'capture_logging_off')}{' '}
                      {options().frequency === 1
                        ? t('capture_every_turn', { count: String(options().keep) })
                        : options().frequency
                          ? t('capture_autosaves', {
                              turns: String(options().frequency),
                              count: String(options().keep),
                            })
                          : t('capture_no_saves')}
                    </p>
                    <Show when={!options().ready}>
                      <p class="client-muted">{t('capture_change')}</p>
                      <Show when={options().running !== false}>
                        <p>{t(options().running ? 'capture_close_game' : 'capture_unknown')}</p>
                      </Show>
                      <Button
                        variant="secondary"
                        disabled={companionBusy() || options().running !== false}
                        onClick={() => void companion.enableCapture()}
                      >
                        {t('capture_button')}
                      </Button>
                    </Show>
                  </Show>
                </>
              )}
            </Show>
            <h3>{t('recording_sources')}</h3>
            <p class="client-muted">{t('recording_source_hint')}</p>
            <For each={state().preferences.saveFolders}>
              {(path, index) => (
                <div class="client-setting-row">
                  <span class="client-path">{shownPath(path)}</span>
                  <Button
                    variant="danger"
                    disabled={companionBusy()}
                    onClick={() => void companion.forgetSource(index())}
                  >
                    {t('recording_forget_folder')}
                  </Button>
                </div>
              )}
            </For>
            <Button variant="secondary" disabled={companionBusy()} onClick={() => void companion.chooseSource()}>
              {t('choose_folder')}
            </Button>
            <GameHistory />
          </>
        )}
      </Show>
      <CompanionFeedback />
    </Show>
  )
}
