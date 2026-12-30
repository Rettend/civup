import type { AnalysisView } from '../client/analysis-view'
import { useParams, useSearchParams } from '@solidjs/router'
import { createMemo, Show } from 'solid-js'
import { t } from '../client/i18n'
import { GameSkeleton } from '../client/LocalGamePage'
import { AnalysisExplorer } from '../client/MatchAnalysis'
import {
  capturesView,
  comparisonView,
  concededView,
  duelView,
  localGameView,
  unknownWinnerView,
  winChanceView,
  wonDuelView,
} from './fixtures-game'
import '../client/statistics.css'

const VIEWS: Record<string, () => AnalysisView> = {
  'local': localGameView,
  'conceded': concededView,
  'won-duel': wonDuelView,
  'captures': capturesView,
  'duel': duelView,
  'win-chance': winChanceView,
  'unknown-winner': unknownWinnerView,
}

export default function PostgameGallery() {
  const params = useParams<{ source?: string }>()
  const [search, setSearch] = useSearchParams()
  const view = createMemo(() => VIEWS[params.source ?? '']?.() ?? comparisonView())
  return (
    <div class="client-page stats-page">
      <h1>{t('stats_postgame')}</h1>
      <section class="stats-analysis">
        <Show when={params.source !== 'loading'} fallback={<GameSkeleton />}>
          <AnalysisExplorer
            view={view()}
            teamMode={view().subjects.some(subject => subject.team != null)}
            search={search}
            update={value => setSearch(value)}
          />
        </Show>
      </section>
    </div>
  )
}
