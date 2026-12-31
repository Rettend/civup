import type { AnalysisSubject, AnalysisView } from './analysis-view'
import type { ChartSeries } from './statistics-model'
import { createMemo, createSignal, For, Show } from 'solid-js'
import { LeaderPortrait } from '../components/stats/Identity'
import { niceTicks } from '../components/viz/Charts'
import { playerOrder } from './analysis-view'
import { formatStatistic } from './format-statistic'
import { t } from './i18n'
import { chartSegments } from './statistics-model'
import { chartDomains, otherColor } from './StatisticsChart'

/** One colour per team, or per player without teams. A chart shows the selected player in gold instead. */
export function playerColors(view: AnalysisView) {
  const subjects = playerOrder(view)
  const sides = [...new Set(subjects.map(subject => subject.team ?? subject.key))]
  return new Map(
    subjects.map(subject => {
      const side = sides.indexOf(subject.team ?? subject.key)
      return [subject.key, sides.length === 2 ? `var(--team-${side + 1})` : otherColor(side)]
    }),
  )
}

export const compareHeight = (players: number) => Math.max(204, players * 26)

export function CompareChart(props: {
  title: string
  view: AnalysisView
  series: ChartSeries[]
  selected?: AnalysisSubject | null
  /** The turn to mark, for a page that shares it with another chart. */
  cursor?: number | null
  onCursor?: (turn: number | null) => void
}) {
  const [own, setOwn] = createSignal<number | null>(null)
  const hover = () => {
    if (!props.onCursor) return own()
    const index = turns().findIndex(point => point.x === props.cursor)
    return index < 0 ? null : index
  }
  const setHover = (index: number | null) => {
    setOwn(index)
    props.onCursor?.(index == null ? null : (turns()[index]?.x ?? null))
  }
  const domain = createMemo(() => chartDomains(props.series))
  const height = () => compareHeight(props.series.length)
  const x = (turn: number) => (100 * (turn - domain().minX)) / (domain().maxX - domain().minX)
  const y = (value: number) => (height() * (domain().maxY - value)) / (domain().maxY - domain().minY)
  const ticks = (low: number, high: number) => [...new Set(niceTicks(low, high, 6))]
  const colors = createMemo(() => playerColors(props.view))
  const paths = createMemo(() =>
    props.series
      .map(series => {
        const active = series.id === props.selected?.key
        const color = active ? 'var(--accent)' : colors().get(series.id)
        const segments = chartSegments(series.points)
        const last = segments.at(-1)?.at(-1)
        return {
          series,
          active,
          color,
          end: last ? y(last.y!) : 0,
          lastTurn: last?.x,
          paths: segments.map(
            points =>
              points
                .map((point, i) => `${i ? 'L' : 'M'}${(10 * x(point.x)).toFixed(2)},${y(point.y!).toFixed(2)}`)
                .join('') + (points.length === 1 ? 'h0.01' : ''),
          ),
        }
      })
      .sort((a, b) => Number(a.active) - Number(b.active)),
  )
  const ends = createMemo(() => {
    const sorted = paths()
      .filter(row => row.lastTurn != null)
      .sort((a, b) => a.end - b.end)
    let top = 0
    return sorted.map((row, index) => {
      const position = Math.min(height() - 26 * (sorted.length - 1 - index), Math.max(top, row.end))
      top = position + 26
      return { ...row, position }
    })
  })
  const turns = () => props.series[0]?.points ?? []
  const cursor = createMemo(() => {
    const index = hover()
    const turn = index == null ? null : turns()[index]?.x
    if (index == null || turn == null) return null
    const rows = paths().map(row => ({ color: row.color, value: row.series.points[index]?.y }))
    return { turn, rows, left: x(turn) }
  })
  const valueAt = (series: ChartSeries) => {
    const value = series.points[hover() ?? series.points.length - 1]?.y
    return value == null ? '—' : formatStatistic(value)
  }
  const move = (event: PointerEvent & { currentTarget: HTMLElement }) => {
    const box = event.currentTarget.getBoundingClientRect()
    const turn = domain().minX + ((event.clientX - box.left) / box.width) * (domain().maxX - domain().minX)
    let closest = 0
    for (const [index, point] of turns().entries())
      if (Math.abs(point.x - turn) < Math.abs(turns()[closest]!.x - turn)) closest = index

    setHover(closest)
  }
  return (
    <figure class="pg-lines cu-num" aria-label={props.title}>
      <figcaption>{props.title}</figcaption>
      <div
        class="pg-plot"
        style={{ height: `${height()}px` }}
        tabindex="0"
        onPointerMove={move}
        onPointerLeave={() => setHover(null)}
        onFocus={() => setHover(turns().length - 1)}
        onBlur={() => setHover(null)}
        onKeyDown={event => {
          if (event.key === 'Escape') setHover(null)
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          event.preventDefault()
          const last = turns().length - 1
          setHover(Math.max(0, Math.min(last, (hover() ?? last) + (event.key === 'ArrowLeft' ? -1 : 1))))
        }}
      >
        <For each={ticks(domain().minY, domain().maxY)}>
          {value => (
            <span class="cu-chart-grid" style={{ top: `${y(value)}px` }}>
              <span>{formatStatistic(value)}</span>
            </span>
          )}
        </For>
        <svg viewBox={`0 0 1000 ${height()}`} preserveAspectRatio="none" aria-hidden="true">
          <For each={paths()}>
            {row => (
              <g
                data-series={row.series.id}
                stroke={row.color}
                stroke-width={row.active ? 2.5 : 1.6}
                opacity={row.active ? 1 : 0.6}
              >
                <For each={row.paths}>{path => <path d={path} vector-effect="non-scaling-stroke" />}</For>
              </g>
            )}
          </For>
        </svg>
        <For each={ends()}>
          {row => (
            <>
              <svg class="pg-connector" style={{ left: `${x(row.lastTurn!)}%` }} aria-hidden="true">
                <line x1="7" x2="20" y1={row.end} y2={row.position} />
              </svg>
              <span
                class="cu-chart-dot pg-last"
                style={{ left: `${x(row.lastTurn!)}%`, top: `${row.end}px`, background: row.color }}
              />
              <span
                class="pg-end"
                data-active={row.active || undefined}
                style={{ top: `${row.position}px`, color: row.color, left: `calc(${x(row.lastTurn!)}% + 23px)` }}
              >
                <LeaderPortrait leaderId={row.series.leaderId ?? null} size={20} plain />
                <span>{row.series.label}</span>
                <b>{valueAt(row.series)}</b>
              </span>
            </>
          )}
        </For>
        <div class="cu-chart-xaxis">
          <For each={ticks(domain().minX, domain().maxX)}>
            {turn => <span style={{ left: `${x(turn)}%` }}>T{turn}</span>}
          </For>
        </div>
        <Show when={cursor()}>
          {point => (
            <>
              <span class="cu-chart-cursor" style={{ left: `${point().left}%` }} />
              <For each={point().rows}>
                {row => (
                  <Show when={row.value != null}>
                    <span
                      class="cu-chart-dot"
                      style={{ left: `${point().left}%`, top: `${y(row.value!)}px`, background: row.color }}
                    />
                  </Show>
                )}
              </For>
              <span class="pg-turn" role="status" style={{ left: `${point().left}%` }}>
                {t('stats_turn')} {point().turn}
              </span>
            </>
          )}
        </Show>
      </div>
    </figure>
  )
}
