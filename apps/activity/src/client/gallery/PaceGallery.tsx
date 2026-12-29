import type { Benchmark, BenchmarkMode, LivePace, RankBand } from '../client/pace/types'
import type { JSX } from '@solidjs/web'
import { paceLeader } from '../client/leader-types'
import { PaceCard } from '../client/pace/PaceCard'
import { IconButton } from '../components/ui/IconButton'
import { bundledBenchmarks, liveRows, YOU_LEADER } from './fixtures-game'

const SQUAD = bundledBenchmarks(YOU_LEADER, 'squad')
const LEADER_ONLY = bundledBenchmarks(YOU_LEADER, null)
/** The same leader with only a handful of games, so nothing is coloured. */
const FEW: Benchmark[] = LEADER_ONLY.filter(benchmark => benchmark.cohort.leader !== '*').map(benchmark => ({
  ...benchmark,
  points: benchmark.points.map(point => ({ ...point, n: Math.min(point.n, 6) })),
}))
const status = (value: LivePace['status']): LivePace => ({ ...liveRows(0), status: value, rows: [] })

const overlayButton = () => (
  <IconButton label="Open overlay" size="sm" side="left">
    <span class="i-ph:picture-in-picture" aria-hidden="true" />
  </IconButton>
)
const closeButton = () => (
  <IconButton label="Close" size="sm">
    <span class="i-ph:x" aria-hidden="true" />
  </IconButton>
)

function Card(props: {
  pace: LivePace
  benchmarks: readonly Benchmark[]
  mode?: BenchmarkMode | null
  rank?: RankBand | null
}) {
  return (
    <PaceCard
      pace={props.pace}
      benchmarks={props.benchmarks}
      mode={props.mode === undefined ? 'squad' : props.mode}
      rankBand={props.rank ?? null}
      leader={paceLeader}
      actions={overlayButton()}
    />
  )
}

function Overlay(props: {
  pace: LivePace
  benchmarks: readonly Benchmark[]
  mode: BenchmarkMode | null
  title: string
}) {
  return (
    <figure class="pace-gallery-overlay">
      <figcaption>{props.title}</figcaption>
      <div class="pace-gallery-game">
        <main class="pace-overlay">
          <PaceCard
            compact
            pace={props.pace}
            benchmarks={props.benchmarks}
            mode={props.mode}
            rankBand={null}
            leader={paceLeader}
            actions={closeButton()}
          />
        </main>
      </div>
    </figure>
  )
}

function Column(props: { children: JSX.Element }) {
  return <div class="pace-gallery-column">{props.children}</div>
}

export default function PaceGallery() {
  return (
    <div class="pace-gallery">
      <style>{`
        .pace-gallery { display: flex; gap: 16px; align-items: flex-start; padding: 24px; }
        .pace-gallery-column { display: flex; flex-direction: column; gap: 16px; width: 440px; }
        .pace-gallery-column:last-child { width: 300px; }
        .pace-gallery-overlay { margin: 0; display: flex; flex-direction: column; gap: 4px; }
        .pace-gallery-game { width: 300px; height: 230px; background: linear-gradient(120deg, #7d9a4a, #d9c88c 45%, #3f7fa6); }
        .pace-gallery-overlay figcaption { font-size: 11px; color: var(--fg-subtle); }
      `}</style>
      <Column>
        <Card pace={liveRows(45)} benchmarks={SQUAD} />
        <Card pace={status('noLogs')} benchmarks={[]} />
      </Column>
      <Column>
        <Card pace={liveRows(8)} benchmarks={SQUAD} />
        <Card pace={liveRows(45)} benchmarks={FEW} mode={null} />
      </Column>
      <Column>
        <Overlay title="Ranked game" pace={liveRows(45)} benchmarks={SQUAD} mode="squad" />
        <Overlay title="Practice game" pace={liveRows(30)} benchmarks={LEADER_ONLY} mode={null} />
      </Column>
    </div>
  )
}
