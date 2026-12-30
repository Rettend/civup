import type { PublicRead } from './public-data'
import type { PublicExternalGameAnalysisResponse, PublicExternalGameFiles } from '@civup/session/game-archive'
import { useParams, useSearchParams } from '@solidjs/router'
import { createMemo, createSignal, Show } from 'solid-js'
import { buttonClass } from '../components/ui/Button'
import { isEmbedded } from '../platform/desktop-platform'
import { externalAnalysisView, validExternalMetadata } from './analysis-view'
import { ArchiveFileList, isArchiveId, validArchiveFiles } from './ArchiveFiles'
import { t } from './i18n'
import { AnalysisExplorer } from './MatchAnalysis'
import { locale } from './preferences'
import { createPublicRead, searchValue } from './public-data'
import { formatStatistic } from './StatisticsChart'
import { ReadState } from './StatisticsIdentity'
import './statistics.css'

export function ExternalGamePage(props: { gameId?: string } = {}) {
  const params = useParams()
  const [search, setSearch] = useSearchParams()
  const [reload, setReload] = createSignal(0)
  const gameId = () => props.gameId ?? params.gameId ?? ''
  const validId = () => isArchiveId(gameId())
  const cursor = () => searchValue(search, 'after')
  const validCursor = () => !cursor() || isArchiveId(cursor())
  const base = () => `/api/public/external-games/${encodeURIComponent(gameId())}`
  const analysis = createPublicRead<PublicExternalGameAnalysisResponse>(() => {
    reload()
    return validId() ? `${base()}/analysis` : null
  }, '')
  const files = createPublicRead<PublicExternalGameFiles>(() => {
    reload()
    return validId() && validCursor()
      ? `${base()}/files${cursor() ? `?after=${encodeURIComponent(cursor())}` : ''}`
      : null
  }, '')
  const analysisState = (): PublicRead<PublicExternalGameAnalysisResponse> => {
    const value = analysis()
    return value.status === 'ready' && !validExternalMetadata(value.data, gameId()) ? { status: 'error' } : value
  }
  const fileState = (): PublicRead<PublicExternalGameFiles> => {
    const value = files()
    return value.status === 'ready' && (!validExternalMetadata(value.data, gameId()) || !validArchiveFiles(value.data))
      ? { status: 'error' }
      : value
  }
  const data = () => {
    const value = analysisState()
    return value.status === 'ready' ? value.data : null
  }
  const fileData = () => {
    const value = fileState()
    return value.status === 'ready' ? value.data : null
  }
  const metadata = () => data() ?? fileData()
  const view = createMemo(() => {
    const value = data()
    return value?.status === 'completed'
      ? externalAnalysisView(
          value,
          gameId(),
          slot => `${t('stats_external_player')} ${formatStatistic(slot + 1)}`,
          !isEmbedded(),
        )
      : null
  })
  const contributedDate = (at: number) =>
    new Intl.DateTimeFormat(locale(), { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(at))
  return (
    <div class="client-page stats-page">
      <Show when={validId()} fallback={<p>{t('no_results')}</p>}>
        <header class="stats-match-header">
          <div>
            <h1>{t('stats_external_title')}</h1>
            <Show when={metadata()}>
              {value => (
                <p>
                  {t('stats_external_contributed')}{' '}
                  <time datetime={new Date(value().contributedAt).toISOString()}>
                    {contributedDate(value().contributedAt)}
                  </time>
                </p>
              )}
            </Show>
          </div>
        </header>
        <p class="client-muted">{t('stats_external_notice')}</p>
        <section class="stats-analysis">
          <div class="stats-list-heading">
            <h2>{t('stats_postgame')}</h2>
            <button type="button" class={buttonClass()} onClick={() => setReload(value => value + 1)}>
              {t('refresh')}
            </button>
          </div>
          <ReadState state={analysisState()} retry={() => setReload(value => value + 1)}>
            <Show
              when={view()}
              fallback={
                <p role="status">
                  {data()?.status === 'pending'
                    ? t('stats_external_pending')
                    : data()?.status === 'failed'
                      ? t('stats_external_failed')
                      : t('stats_external_unavailable')}
                </p>
              }
            >
              {value => (
                <AnalysisExplorer
                  view={value()}
                  teamMode={value().subjects.some(subject => subject.team != null)}
                  search={search}
                  update={setSearch}
                />
              )}
            </Show>
          </ReadState>
        </section>
        <section class="stats-panel">
          <h2>{t('stats_saved_games')}</h2>
          <Show
            when={validCursor()}
            fallback={
              <button type="button" class={buttonClass()} onClick={() => setSearch({ after: undefined })}>
                {t('stats_first_page')}
              </button>
            }
          >
            <ReadState state={fileState()} retry={() => setReload(value => value + 1)}>
              <Show when={fileData()}>
                {value => (
                  <ArchiveFileList
                    files={value().files}
                    nextCursor={value().nextCursor}
                    basePath={base()}
                    cursor={cursor()}
                    onPage={after => setSearch({ after })}
                  />
                )}
              </Show>
            </ReadState>
          </Show>
        </section>
      </Show>
    </div>
  )
}

export default ExternalGamePage
