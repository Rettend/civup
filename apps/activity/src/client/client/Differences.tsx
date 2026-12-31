import type { AnalysisSubject, AnalysisView } from './analysis-view'
import type { CivupAnalysisMetric } from '@civup/analyzer/postgame'
import { createMemo, For, Show } from 'solid-js'
import { CivIcon } from '../components/viz'
import { differences, statOf } from './biggest-gaps'
import { STATS } from './CompareSection'
import { t } from './i18n'
import { sideName, sidesOf, sideTotals, whole } from './PaceReview'
import { metricLabel } from './statistics-labels'
import './differences.css'

/** The two or three largest lasting gaps between the sides. Each opens its stat at that turn. */
export function Differences(props: {
  view: AnalysisView
  you: AnalysisSubject | null
  update: (value: Record<string, string | undefined>) => void
}) {
  const sides = createMemo(() => sidesOf(props.view, props.you))
  const gaps = createMemo(() => {
    const value = sides()
    return value ? differences(props.view, [value.own, value.other], sideTotals(props.view)) : []
  })
  const open = (metric: CivupAnalysisMetric, turn: number) => {
    props.update({ metric: statOf(metric), compareTurn: String(turn) })
    document.querySelector('.pg-compare')?.scrollIntoView({ block: 'start' })
  }
  return (
    <Show when={gaps().length}>
      <section class="df-row" aria-label={t('stats_biggest_gaps')}>
        <h4>{t('stats_biggest_gaps')}</h4>
        <For each={gaps()}>
          {gap => {
            const stat = STATS.find(entry => entry.metric === gap.metric)
            const label = stat?.label() ?? metricLabel(gap.metric)
            const by = `+${whole(Math.abs(gap.values[0] - gap.values[1]))}`
            const side = sideName(gap.ahead ? sides()!.other : sides()!.own)
            return (
              <button
                type="button"
                class="df-gap"
                data-team={gap.ahead + 1}
                aria-label={`${label}, ${side} ${by}, ${t('stats_turn')} ${gap.turn}`}
                onClick={() => open(gap.metric, gap.turn)}
              >
                <CivIcon id={stat?.icon ?? 'ICON_CAPITAL'} size={28} label="" />
                <strong class="cu-num">{by}</strong>
                <span class="df-label">{label}</span>
                <span class="df-turn cu-num">T{gap.turn}</span>
                <span class="df-share" aria-hidden="true">
                  <i style={{ 'flex-grow': gap.values[0] }} />
                  <i style={{ 'flex-grow': gap.values[1] }} />
                </span>
              </button>
            )
          }}
        </For>
      </section>
    </Show>
  )
}
