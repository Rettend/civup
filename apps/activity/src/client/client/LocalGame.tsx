import type { AnalysisView } from './analysis-view'
import type { LocalAnalysisFailure } from './local-analysis'
import { useSearchParams } from '@solidjs/router'
import { createSignal, Show } from 'solid-js'
import { parseLocalPostgameReport } from '@civup/analyzer/postgame'
import { SkeletonRows } from '../components/stats/Figures'
import { Button } from '../components/ui/Button'
import { localAnalysisView } from './analysis-view'
import { localRating } from './game-outcome'
import { t } from './i18n'
import { analyzeLocalGame } from './local-analysis'
import { AnalysisExplorer } from './MatchAnalysis'
import { formatStatistic } from './StatisticsChart'
import './statistics.css'

const [game, setGame] = createSignal<{
  name: string
  view: AnalysisView
  rating: ReturnType<typeof localRating>
} | null>(null)
const [status, setStatus] = createSignal<'idle' | 'reading' | LocalAnalysisFailure>('idle')

function showGame(name: string, report: ReturnType<typeof parseLocalPostgameReport>) {
  setGame({
    name,
    rating: localRating(report, []),
    view: localAnalysisView(report, slot => `${t('stats_external_player')} ${formatStatistic(slot + 1)}`),
  })
}

async function open(files: File[], folder: boolean) {
  if (!files.length) return
  setStatus('reading')
  const result = await analyzeLocalGame(folder ? files : files[0]!)
  if (!result.ok) {
    setStatus(result.code)
    return
  }
  try {
    const report = parseLocalPostgameReport(result.report)
    const name = folder ? (files[0]!.webkitRelativePath.split('/')[0] ?? files[0]!.name) : files[0]!.name
    showGame(name, report)
    setStatus('idle')
  } catch (error) {
    console.error('The local game analysis could not be read', error)
    setStatus('unreadable')
  }
}

/** Pick a recording ZIP, a save, or a folder of saves and logs to review it here without uploading. */
export function OpenLocalGame() {
  let file: HTMLInputElement | undefined
  let folder: HTMLInputElement | undefined
  const pick = (input: HTMLInputElement, isFolder: boolean) => {
    const files = [...(input.files ?? [])]
    input.value = ''
    void open(files, isFolder)
  }
  return (
    <>
      <input
        ref={element => (file = element)}
        type="file"
        accept=".zip,.Civ6Save"
        hidden
        onChange={event => pick(event.currentTarget, false)}
      />
      <input
        ref={element => {
          folder = element
          element.webkitdirectory = true
        }}
        type="file"
        hidden
        onChange={event => pick(event.currentTarget, true)}
      />
      <Button variant="secondary" disabled={status() === 'reading'} onClick={() => file?.click()}>
        <span class="i-ph-chart-line" aria-hidden="true" />
        {t('local_game_open')}
      </Button>
      <Button variant="quiet" disabled={status() === 'reading'} onClick={() => folder?.click()}>
        {t('local_game_open_folder')}
      </Button>
    </>
  )
}

export function LocalGame() {
  const [search, setSearch] = useSearchParams()
  return (
    <>
      <Show when={status() === 'reading'}>
        <SkeletonRows count={1} height={320} />
      </Show>
      <Show when={status() !== 'idle' && status() !== 'reading'}>
        <p role="alert">
          {status() === 'too-large'
            ? t('local_game_too_large')
            : status() === 'no-saves'
              ? t('local_game_no_saves')
              : t('local_game_unreadable')}
        </p>
      </Show>
      <Show when={game()}>
        {value => (
          <section class="stats-page stats-analysis local-game">
            <div class="stats-list-heading">
              <h2>{value().name}</h2>
              <Button variant="quiet" onClick={() => setGame(null)}>
                {t('close')}
              </Button>
            </div>
            <AnalysisExplorer
              view={value().view}
              rating={value().rating}
              teamMode={value().view.subjects.some(subject => subject.team != null)}
              search={search}
              update={setSearch}
            />
          </section>
        )}
      </Show>
    </>
  )
}
