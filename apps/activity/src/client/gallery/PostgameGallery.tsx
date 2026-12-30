import type { AnalysisView } from '../client/analysis-view'
import { useParams, useSearchParams } from '@solidjs/router'
import { createMemo, Show, untrack } from 'solid-js'
import { t } from '../client/i18n'
import { GameSkeleton } from '../client/LocalGamePage'
import { AnalysisExplorer } from '../client/MatchAnalysis'
import { fixtureVote } from './fixture-vote'
import { MATCH_4V4 } from './fixtures'
import {
  capturesView,
  comparisonView,
  concededView,
  duelView,
  localGameView,
  manyDistrictsView,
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
  'many-districts': manyDistrictsView,
  'unknown-winner': unknownWinnerView,
}

function voteOn(view: AnalysisView, state: unknown) {
  const participants = view.subjects.map(subject => ({
    ...MATCH_4V4.participants[0]!,
    playerId: subject.key,
    displayName: subject.label,
    leaderId: subject.leaderId ?? null,
    team: subject.team,
  }))
  return fixtureVote({ ...MATCH_4V4, id: 'm-vote', participants }, view.subjects[0]!.key, state)
}

export default function PostgameGallery() {
  const params = useParams<{ source?: string }>()
  const [search, setSearch] = useSearchParams()
  const view = createMemo(() => VIEWS[params.source ?? '']?.() ?? comparisonView())
  const vote = createMemo(() =>
    voteOn(
      view(),
      untrack(() => search.vote),
    ),
  )
  return (
    <div class="client-page stats-page">
      <h1>{t('stats_postgame')}</h1>
      <section class="stats-analysis">
        <Show when={params.source !== 'loading'} fallback={<GameSkeleton result />}>
          <AnalysisExplorer
            view={view()}
            vote={vote()}
            teamMode={view().subjects.some(subject => subject.team != null)}
            search={search}
            update={value => setSearch(value)}
          />
        </Show>
      </section>
    </div>
  )
}
