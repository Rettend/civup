import type { AnalysisView } from '../client/analysis-view'
import { useParams, useSearchParams } from '@solidjs/router'
import { createMemo } from 'solid-js'
import { PaceReview } from '../client/PaceReview'
import { duelView, localGameView, STARTS, uploadedGameView, winChanceView } from './fixtures-game'
import '../client/statistics.css'

const VIEWS: Record<string, () => AnalysisView> = {
  'local': localGameView,
  'duel': duelView,
  'win-chance': winChanceView,
}

export default function PostgameGallery() {
  const params = useParams<{ source?: string }>()
  const [search, setSearch] = useSearchParams()
  const view = createMemo(() => VIEWS[params.source ?? '']?.() ?? { ...uploadedGameView(), starts: STARTS })
  return (
    <div class="stats-page stats-analysis" style={{ 'padding': '0 24px', 'max-width': '1240px' }}>
      <PaceReview
        view={view()}
        cursor={view().coverage.turns.at(-1) ?? 0}
        search={search}
        update={value => setSearch(value)}
      />
    </div>
  )
}
