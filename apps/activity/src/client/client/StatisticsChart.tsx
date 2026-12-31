import type { ChartPoint, ChartSeries } from './statistics-model'
import { createMemo, createSignal, createUniqueId, For, onSettled, Show } from 'solid-js'
import { formatPercent, formatStatistic } from './format-statistic'
import { t } from './i18n'
import { chartSegments, samplePoints } from './statistics-model'

const colors = [
  '#73c7ff',
  '#f5b972',
  '#a8db8f',
  '#d2a9ff',
  '#fa98ae',
  '#77d9cb',
  '#e2d67c',
  '#b5c5df',
  '#f3a2e4',
  '#9ca8ff',
  '#e6ad8b',
  '#96d4ae',
]
export { formatPercent, formatStatistic }
export function chartColor(index: number) {
  return colors[index % colors.length]!
}
/** Leaves out the colours close to the gold of the highlighted line. */
const otherColors = colors.filter(color => !['#f5b972', '#e2d67c', '#e6ad8b'].includes(color))
export function otherColor(index: number) {
  return otherColors[index % otherColors.length]!
}
export function chartDomains(series: readonly ChartSeries[]) {
  let minX = Infinity
  let maxX = -Infinity
  let minY = 0
  let maxY = 1
  let hasX = false
  let hasY = false
  for (const row of series) {
    for (const point of row.points) {
      if (Number.isFinite(point.x)) {
        minX = Math.min(minX, point.x)
        maxX = Math.max(maxX, point.x)
        hasX = true
      }
      if (point.y != null && Number.isFinite(point.y)) {
        minY = Math.min(minY, point.y)
        maxY = Math.max(maxY, point.y)
        hasY = true
      }
    }
  }
  return {
    minX,
    maxX: maxX > minX ? maxX : minX + 1,
    minY,
    maxY: maxY > minY ? maxY : minY + 1,
    available: hasX && hasY,
  }
}

export function StatisticsChart(props: {
  title: string
  unit: string
  series: ChartSeries[]
  milestones?: number[]
  cursor?: number
  formatX?: (value: number) => string
}) {
  const id = createUniqueId()
  let figure: HTMLElement | undefined
  const [width, setWidth] = createSignal(920)
  onSettled(() => {
    if (!figure || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(entries => {
      const measured = entries[0]?.contentRect.width
      if (measured && Number.isFinite(measured)) setWidth(Math.max(280, Math.min(1600, measured)))
    })
    observer.observe(figure)
    return () => observer.disconnect()
  })
  const domains = createMemo(() => chartDomains(props.series))
  const x = (value: number) => 68 + ((value - domains().minX) / (domains().maxX - domains().minX)) * (width() - 92)
  const y = (value: number) => 242 - ((value - domains().minY) / (domains().maxY - domains().minY)) * 216
  const line = (points: ChartPoint[]) =>
    points.map((point, index) => `${index ? 'L' : 'M'}${x(point.x).toFixed(2)},${y(point.y!).toFixed(2)}`).join(' ')
  const formatX = (value: number) => props.formatX?.(value) ?? formatStatistic(value)
  const milestones = createMemo(() => new Set(props.milestones ?? []))
  const plotted = createMemo(() =>
    props.series.map(series => ({ ...series, sampled: samplePoints(series.points, milestones()) })),
  )
  return (
    <figure
      class="stats-chart"
      aria-labelledby={`${id}-title`}
      ref={element => {
        figure = element
      }}
    >
      <figcaption id={`${id}-title`}>
        <strong>{props.title}</strong>
        <span>{props.unit}</span>
      </figcaption>
      <Show when={domains().available} fallback={<p class="client-muted">{t('stats_no_observations')}</p>}>
        <svg viewBox={`0 0 ${width()} 288`} role="img" aria-labelledby={`${id}-title ${id}-description`}>
          <desc id={`${id}-description`}>{t('stats_chart_description')}</desc>
          <For each={[0, 0.5, 1]}>
            {ratio => (
              <g>
                <line x1="68" x2={width() - 24} y1={26 + ratio * 216} y2={26 + ratio * 216} class="stats-gridline" />
                <text x="58" y={30 + ratio * 216} text-anchor="end">
                  {formatStatistic(domains().maxY - ratio * (domains().maxY - domains().minY))}
                </text>
              </g>
            )}
          </For>
          <text x="68" y="271">
            {formatX(domains().minX)}
          </text>
          <text x={width() - 24} y="271" text-anchor="end">
            {formatX(domains().maxX)}
          </text>
          <Show when={props.cursor != null && props.cursor >= domains().minX && props.cursor <= domains().maxX}>
            <line x1={x(props.cursor!)} x2={x(props.cursor!)} y1="20" y2="246" class="stats-cursor" />
          </Show>
          <For each={plotted()}>
            {(series, index) => (
              <g data-series={series.id}>
                <For each={chartSegments(series.sampled)}>
                  {segment => (
                    <path
                      d={line(segment)}
                      fill="none"
                      stroke={series.color ?? chartColor(index())}
                      stroke-width="2.5"
                      stroke-dasharray={index() % 3 === 1 ? '7 3' : index() % 3 === 2 ? '2 3' : undefined}
                    />
                  )}
                </For>
                <For
                  each={series.sampled.filter(
                    (point, pointIndex) =>
                      point.y != null &&
                      (point.href ||
                        point.x === props.cursor ||
                        milestones().has(point.x) ||
                        pointIndex === 0 ||
                        pointIndex === series.sampled.length - 1 ||
                        series.sampled[pointIndex - 1]?.y == null ||
                        series.sampled[pointIndex + 1]?.y == null),
                  )}
                >
                  {point => (
                    <Show
                      when={point.href}
                      fallback={
                        <ChartMarker
                          x={x(point.x)}
                          y={y(point.y!)}
                          color={series.color ?? chartColor(index())}
                          shape={index() % 3}
                        />
                      }
                    >
                      <a
                        href={point.href}
                        aria-label={`${series.label}, ${formatX(point.x)}, ${formatStatistic(point.y)} ${props.unit}`}
                      >
                        <ChartMarker
                          x={x(point.x)}
                          y={y(point.y!)}
                          color={series.color ?? chartColor(index())}
                          shape={index() % 3}
                        />
                      </a>
                    </Show>
                  )}
                </For>
              </g>
            )}
          </For>
        </svg>
        <ul class="stats-chart-legend">
          <For each={props.series}>
            {(series, index) => (
              <li>
                <span style={{ color: series.color ?? chartColor(index()) }} aria-hidden="true">
                  {index() % 3 === 0 ? '●' : index() % 3 === 1 ? '■' : '▲'} {index() + 1}
                </span>
                {series.label}
              </li>
            )}
          </For>
        </ul>
        <Show when={props.cursor != null}>
          <div class="client-table-scroll">
            <table class="client-table stats-values">
              <caption>
                {t('stats_turn')} {formatX(props.cursor!)}
              </caption>
              <thead>
                <tr>
                  <th>{t('players')}</th>
                  <th>{props.unit}</th>
                  <th>{t('stats_coverage')}</th>
                </tr>
              </thead>
              <tbody>
                <For each={props.series}>
                  {series => {
                    const point = () => series.points.find(sample => sample.x === props.cursor)
                    return (
                      <tr>
                        <td>{series.label}</td>
                        <td>{formatStatistic(point()?.y)}</td>
                        <td>
                          {point()?.y == null
                            ? t('stats_unavailable')
                            : point()?.status === 'partial'
                              ? t('stats_partial')
                              : point()?.status === 'inferred'
                                ? t('stats_inferred')
                                : t('stats_observed')}
                        </td>
                      </tr>
                    )
                  }}
                </For>
              </tbody>
            </table>
          </div>
        </Show>
      </Show>
    </figure>
  )
}

function ChartMarker(props: { x: number; y: number; color: string; shape: number }) {
  return (
    <Show when={props.shape !== 0} fallback={<circle cx={props.x} cy={props.y} r="4" fill={props.color} />}>
      <Show
        when={props.shape === 1}
        fallback={
          <polygon
            points={`${props.x},${props.y - 5} ${props.x + 5},${props.y + 4} ${props.x - 5},${props.y + 4}`}
            fill={props.color}
          />
        }
      >
        <rect x={props.x - 4} y={props.y - 4} width="8" height="8" fill={props.color} />
      </Show>
    </Show>
  )
}
