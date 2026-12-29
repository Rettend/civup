// The leader guide with everything, the fallbacks for leaders with few games, and the button that opens it.
import type { LeaderGuideLeader } from '../components/leader-guide'
import { useParams } from '@solidjs/router'
import { Show } from 'solid-js'
import { LeaderGuideButton, LeaderGuidePanel } from '../components/leader-guide'
import { Panel } from '../components/stats/Figures'
import { LEADER_GUIDE_FIXTURE, leaderGuideBenchmarks, leaderGuideFigures } from './fixtures-leader-guide'

const LEADERS: LeaderGuideLeader[] = [
  { leaderId: 'indonesia-gitarja', relation: 'you', rankBand: 'gladiator' },
  { leaderId: 'greece-pericles', relation: 'teammate' },
  { leaderId: 'aztec-montezuma', relation: 'opponent' },
]

function Guide(props: { selected: string }) {
  return (
    <Panel>
      <LeaderGuidePanel
        leaders={LEADERS}
        selected={props.selected}
        mode="squad"
        guide={LEADER_GUIDE_FIXTURE}
        figures={leaderGuideFigures}
        benchmarks={leaderGuideBenchmarks}
      />
    </Panel>
  )
}

/** `/leader-guide/real` opens the dialog with the data shipped in the app. */
export default function LeaderGuideGallery() {
  const params = useParams()
  return (
    <Show
      when={params.source !== 'real'}
      fallback={
        <div class="cu-page">
          <LeaderGuideButton leaders={LEADERS} mode="squad" />
        </div>
      }
    >
      <div
        class="cu-page"
        style={{ 'display': 'grid', 'grid-template-columns': '640px 480px', 'align-items': 'start', 'gap': '16px' }}
      >
        <Guide selected="indonesia-gitarja" />
        <Guide selected="greece-pericles" />
      </div>
    </Show>
  )
}
