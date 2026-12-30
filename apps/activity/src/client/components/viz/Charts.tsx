import { createUniqueId, For, Show } from 'solid-js'
import { formatStatistic } from '../../client/format-statistic'
import { CivIcon } from '../icons/CivIcon'
import './viz.css'

export interface BandPoint {
  turn: number
  p25: number
  p50: number
  p75: number
}
export interface LinePoint {
  turn: number
  value: number
}
export type LineTone = 'you' | 'other' | 'team-1' | 'team-2' | 'muted'
export interface ChartLine {
  points: LinePoint[]
  tone: LineTone
  label: string
}
export interface ChartMarker {
  turn: number
  icon: string
  label: string
}

const W = 1000

function domain(lines: ChartLine[], band: BandPoint[] | undefined, from?: number, to?: number) {
  const turns = [
    ...lines.flatMap(line => line.points.map(point => point.turn)),
    ...(band ?? []).map(point => point.turn),
  ]
  const values = [
    ...lines.flatMap(line => line.points.map(point => point.value)),
    ...(band ?? []).flatMap(point => [point.p25, point.p75]),
  ]
  const minX = from ?? Math.min(...turns)
  const maxX = to ?? Math.max(...turns)
  const maxY = Math.max(1, ...values) * 1.08
  const minY = Math.min(0, ...values) * 1.08
  return { minX, maxX: maxX > minX ? maxX : minX + 1, minY, maxY }
}

export function niceTicks(min: number, max: number, count: number) {
  const span = max - min
  const raw = span / count
  const step =
    [1, 2, 5, 10, 20, 25, 50, 100].map(value => value * 10 ** Math.floor(Math.log10(raw) - 1)).find(v => v >= raw) ??
    raw
  const ticks: number[] = []
  for (let value = Math.ceil(min / step) * step; value <= max + 1e-9; value += step) ticks.push(Math.round(value))
  return ticks
}

/**
 * Lines against a cohort band. The band spans the 25th to 75th percentile, the dashed line is the median. Markers put
 * game art on the turn axis. Lines keep their width at any size.
 */
export function BandChart(props: {
  lines: ChartLine[]
  band?: BandPoint[]
  markers?: ChartMarker[]
  highlight?: { from: number; to: number; tone: 'good' | 'bad' }
  height?: number
  from?: number
  to?: number
  axis?: boolean
  ticks?: number
  /** A turn to mark with a vertical line, such as the turn picked in a T40/T60/T80 switch. */
  cursor?: number
  label: string
}) {
  const H = () => props.height ?? 120
  const d = () => domain(props.lines, props.band, props.from, props.to)
  const x = (turn: number) => ((turn - d().minX) / (d().maxX - d().minX)) * W
  const y = (value: number) => H() - ((value - d().minY) / (d().maxY - d().minY)) * H()
  const path = (points: LinePoint[]) =>
    points.map((p, i) => `${i ? 'L' : 'M'}${x(p.turn).toFixed(1)},${y(p.value).toFixed(1)}`).join('')
  const bandPath = () => {
    const band = props.band ?? []
    if (!band.length) return ''
    const top = band.map((p, i) => `${i ? 'L' : 'M'}${x(p.turn).toFixed(1)},${y(p.p75).toFixed(1)}`).join('')
    const bottom = band
      .toReversed()
      .map(p => `L${x(p.turn).toFixed(1)},${y(p.p25).toFixed(1)}`)
      .join('')
    return `${top}${bottom}Z`
  }
  const median = () => path((props.band ?? []).map(p => ({ turn: p.turn, value: p.p50 })))
  const pct = (turn: number) => `${(x(turn) / W) * 100}%`
  const xTicks = () => niceTicks(d().minX, d().maxX, props.ticks ?? 5)
  const yTicks = () => niceTicks(d().minY, d().maxY, 3).filter(value => value !== 0)
  const last = (line: ChartLine) => line.points.at(-1)
  return (
    <figure class="cu-chart" data-axis={props.axis || undefined} role="img" aria-label={props.label}>
      <div class="cu-chart-plot" style={{ height: `${H()}px` }}>
        <Show when={props.axis}>
          <For each={yTicks()}>
            {value => (
              <span class="cu-chart-grid" style={{ top: `${(y(value) / H()) * 100}%` }}>
                <span class="cu-num">{formatStatistic(value)}</span>
              </span>
            )}
          </For>
        </Show>
        <Show when={props.highlight}>
          {range => (
            <span
              class="cu-chart-highlight"
              data-tone={range().tone}
              style={{ left: pct(range().from), width: `calc(${pct(range().to)} - ${pct(range().from)})` }}
            />
          )}
        </Show>
        <Show when={props.cursor != null}>
          <span class="cu-chart-cursor" style={{ left: pct(props.cursor!) }} />
          <Show when={props.band?.find(point => point.turn >= props.cursor!)}>
            {point => (
              <span
                class="cu-chart-dot"
                data-tone="median"
                style={{ left: pct(point().turn), top: `${(y(point().p50) / H()) * 100}%` }}
              />
            )}
          </Show>
        </Show>
        <svg viewBox={`0 0 ${W} ${H()}`} preserveAspectRatio="none" aria-hidden="true">
          <Show when={props.band?.length}>
            <path class="cu-chart-band" d={bandPath()} />
            <path class="cu-chart-median" d={median()} vector-effect="non-scaling-stroke" />
          </Show>
          <For each={props.lines}>
            {line => (
              <path
                class="cu-chart-line"
                data-tone={line.tone}
                d={path(line.points)}
                vector-effect="non-scaling-stroke"
              />
            )}
          </For>
        </svg>
        <For each={props.lines}>
          {line => (
            <Show when={last(line)}>
              {point => (
                <span
                  class="cu-chart-dot"
                  data-tone={line.tone}
                  style={{ left: pct(point().turn), top: `${(y(point().value) / H()) * 100}%` }}
                />
              )}
            </Show>
          )}
        </For>
      </div>
      <Show when={props.markers?.length}>
        <div class="cu-chart-markers">
          <For each={props.markers}>
            {marker => (
              <span class="cu-chart-marker" style={{ left: pct(marker.turn) }}>
                <CivIcon id={marker.icon} size={18} label={`${marker.label} T${marker.turn}`} tip />
              </span>
            )}
          </For>
        </div>
      </Show>
      <Show when={props.axis}>
        <div class="cu-chart-xaxis">
          <For each={xTicks()}>
            {turn => (
              <span class="cu-num" style={{ left: pct(turn) }}>
                {turn}
              </span>
            )}
          </For>
        </div>
      </Show>
    </figure>
  )
}

/** A small line, optionally over the cohort band, for a table cell. */
export function Sparkline(props: {
  points: LinePoint[]
  band?: BandPoint[]
  tone?: LineTone
  height?: number
  label: string
}) {
  return (
    <BandChart
      lines={[{ points: props.points, tone: props.tone ?? 'you', label: props.label }]}
      band={props.band}
      height={props.height ?? 28}
      label={props.label}
    />
  )
}

/**
 * The difference between two teams over time: blue above the line when team 1 leads, red below when team 2 does. A null
 * value leaves a gap.
 */
export function AdvantageChart(props: {
  points: { turn: number; value: number | null }[]
  height?: number
  label: string
  markers?: ChartMarker[]
  from?: number
  to?: number
  /** The value at the top and bottom edge, instead of the largest difference. */
  extent?: number
  yTicks?: { value: number; label: string }[]
  /** The turn to mark, and what to do when the pointer or arrow keys pick one. */
  cursor?: number | null
  onCursor?: (turn: number | null) => void
}) {
  const H = () => props.height ?? 120
  const minX = () => props.from ?? props.points[0]?.turn ?? 0
  const maxX = () => props.to ?? props.points.at(-1)?.turn ?? 1
  const extent = () => props.extent ?? Math.max(1, ...props.points.map(point => Math.abs(point.value ?? 0))) * 1.1
  const segments = () => {
    const list: LinePoint[][] = [[]]
    for (const { turn, value } of props.points) {
      if (value != null) list.at(-1)!.push({ turn, value })
      else if (list.at(-1)!.length) list.push([])
    }
    return list.filter(segment => segment.length)
  }
  const x = (turn: number) => ((turn - minX()) / (maxX() - minX() || 1)) * W
  const y = (value: number) => H() / 2 - (value / extent()) * (H() / 2)
  const path = (segment: LinePoint[]) =>
    segment.length === 1
      ? `M${x(segment[0]!.turn).toFixed(1)},${y(segment[0]!.value).toFixed(1)}h0.1`
      : segment.map((p, i) => `${i ? 'L' : 'M'}${x(p.turn).toFixed(1)},${y(p.value).toFixed(1)}`).join('')
  const line = () => segments().map(path).join('')
  const area = () =>
    segments()
      .map(
        segment =>
          `${path(segment)}L${x(segment.at(-1)!.turn).toFixed(1)},${H() / 2}L${x(segment[0]!.turn).toFixed(1)},${H() / 2}Z`,
      )
      .join('')
  const ticks = () => niceTicks(minX(), maxX(), 5)
  const yTicks = () =>
    props.yTicks ??
    [...new Set(niceTicks(-extent(), extent(), 4))]
      .filter(value => value !== 0)
      .map(value => ({ value, label: formatStatistic(Math.abs(value)) }))
  const known = () => props.points.filter((point): point is LinePoint => point.value != null)
  const marked = () => (props.cursor == null ? undefined : known().find(point => point.turn === props.cursor))
  const pick = (event: PointerEvent & { currentTarget: HTMLElement }) => {
    const box = event.currentTarget.getBoundingClientRect()
    const turn = minX() + ((event.clientX - box.left) / (box.width || 1)) * (maxX() - minX())
    const nearest = known().toSorted((a, b) => Math.abs(a.turn - turn) - Math.abs(b.turn - turn))[0]
    if (nearest) props.onCursor?.(nearest.turn)
  }
  const step = (event: KeyboardEvent) => {
    if (event.key === 'Escape') props.onCursor?.(null)
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    const points = known()
    const index = marked() ? points.indexOf(marked()!) : points.length - 1
    const next = points[Math.max(0, Math.min(points.length - 1, index + (event.key === 'ArrowLeft' ? -1 : 1)))]
    if (next) props.onCursor?.(next.turn)
  }
  const id = `adv-${createUniqueId()}`
  return (
    <figure class="cu-chart" data-axis role={props.onCursor ? 'group' : 'img'} aria-label={props.label}>
      <div
        class="cu-chart-plot"
        style={{ height: `${H()}px` }}
        tabindex={props.onCursor ? '0' : undefined}
        onPointerMove={event => props.onCursor && pick(event)}
        onPointerLeave={() => props.onCursor?.(null)}
        onBlur={() => props.onCursor?.(null)}
        onKeyDown={event => props.onCursor && step(event)}
      >
        <For each={yTicks()}>
          {tick => (
            <span
              class="cu-chart-grid"
              data-team={tick.value > 0 ? '1' : tick.value < 0 ? '2' : undefined}
              style={{ top: `${(y(tick.value) / H()) * 100}%` }}
            >
              <span class="cu-num">{tick.label}</span>
            </span>
          )}
        </For>
        <span class="cu-chart-grid" data-zero style={{ top: '50%' }}>
          <Show when={!props.yTicks}>
            <span class="cu-num">0</span>
          </Show>
        </span>
        <svg viewBox={`0 0 ${W} ${H()}`} preserveAspectRatio="none" aria-hidden="true">
          <defs>
            <clipPath id={`${id}-up`}>
              <rect x="0" y="0" width={W} height={H() / 2} />
            </clipPath>
            <clipPath id={`${id}-down`}>
              <rect x="0" y={H() / 2} width={W} height={H() / 2} />
            </clipPath>
          </defs>
          <path class="cu-adv-area" data-team="1" d={area()} clip-path={`url(#${id}-up)`} />
          <path class="cu-adv-area" data-team="2" d={area()} clip-path={`url(#${id}-down)`} />
          <path
            class="cu-adv-line"
            data-team="1"
            d={line()}
            clip-path={`url(#${id}-up)`}
            vector-effect="non-scaling-stroke"
          />
          <path
            class="cu-adv-line"
            data-team="2"
            d={line()}
            clip-path={`url(#${id}-down)`}
            vector-effect="non-scaling-stroke"
          />
        </svg>
        <Show when={marked()}>
          {point => (
            <>
              <span class="cu-chart-cursor" style={{ left: `${(x(point().turn) / W) * 100}%` }} />
              <span
                class="cu-chart-dot"
                data-tone={point().value < 0 ? 'team-2' : 'team-1'}
                style={{ left: `${(x(point().turn) / W) * 100}%`, top: `${(y(point().value) / H()) * 100}%` }}
              />
            </>
          )}
        </Show>
      </div>
      <Show when={props.markers?.length}>
        <div class="cu-chart-markers">
          <For each={props.markers}>
            {marker => (
              <span class="cu-chart-marker" style={{ left: `${(x(marker.turn) / W) * 100}%` }}>
                <CivIcon id={marker.icon} size={18} label={`${marker.label} T${marker.turn}`} tip />
              </span>
            )}
          </For>
        </div>
      </Show>
      <div class="cu-chart-xaxis">
        <For each={ticks()}>
          {turn => (
            <span class="cu-num" style={{ left: `${(x(turn) / W) * 100}%` }}>
              {turn}
            </span>
          )}
        </For>
      </div>
    </figure>
  )
}
