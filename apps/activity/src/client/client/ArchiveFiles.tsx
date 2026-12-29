import type { PublicGameFiles } from '@civup/session/game-archive'
import { For, Show } from 'solid-js'
import { buttonClass } from '../components/ui/Button'
import { t } from './i18n'
import { publicUrl } from './public-data'
import { formatStatistic } from './StatisticsChart'

export function isArchiveId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9_-]{1,128}$/i.test(value)
}

export function validArchiveFiles(value: Pick<PublicGameFiles, 'files' | 'nextCursor'>): boolean {
  return (
    Array.isArray(value.files) &&
    value.files.length <= 20 &&
    (value.nextCursor === null || isArchiveId(value.nextCursor)) &&
    value.files.every(
      file =>
        isArchiveId(file.id) &&
        typeof file.fileName === 'string' &&
        file.fileName.length > 0 &&
        file.fileName.length <= 200 &&
        Number.isSafeInteger(file.byteLength) &&
        file.byteLength >= 0 &&
        typeof file.available === 'boolean',
    )
  )
}

export function ArchiveFileList(props: {
  files: PublicGameFiles['files']
  nextCursor: string | null
  basePath: string
  cursor: string
  onPage: (cursor: string | undefined) => void
}) {
  return (
    <>
      <ul class="stats-files">
        <For each={props.files}>
          {file => (
            <li>
              <span>{file.fileName}</span>
              <span>{formatStatistic(file.byteLength / 1_048_576)} MiB</span>
              <Show
                when={file.available && publicUrl(`${props.basePath}/files/${encodeURIComponent(file.id)}`)}
                fallback={<span class="client-muted">{t('stats_unavailable')}</span>}
              >
                <a
                  class={buttonClass()}
                  href={publicUrl(`${props.basePath}/files/${encodeURIComponent(file.id)}`)!}
                  download
                >
                  {t('stats_download')}
                </a>
              </Show>
            </li>
          )}
        </For>
      </ul>
      <Show when={!props.files.length}>
        <p class="client-muted">{t('stats_no_saved_games')}</p>
      </Show>
      <div class="client-actions">
        <Show when={props.cursor}>
          <button type="button" class={buttonClass()} onClick={() => props.onPage(undefined)}>
            {t('stats_first_page')}
          </button>
        </Show>
        <Show when={props.nextCursor}>
          <button type="button" class={buttonClass()} onClick={() => props.onPage(props.nextCursor ?? undefined)}>
            {t('next')}
          </button>
        </Show>
      </div>
    </>
  )
}
