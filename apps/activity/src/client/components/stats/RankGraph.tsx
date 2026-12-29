import type { PublicRatingHistory } from './profile-data'
import type { RatingPathPoint } from './rank-graph'
import { useNavigate } from '@solidjs/router'
import { createMemo, createSignal, createUniqueId, For, onSettled, Show } from 'solid-js'
import { t } from '../../client/i18n'
import { formatStatistic } from '../../client/StatisticsChart'
import { exactDate, ordinal, shortDate, signed } from './format'
import { LeaderPortrait } from './Identity'
import { matchHref } from './MatchRow'
import { bandSegments, gameTicks, ratingPath, ratingScale, ratingTicks } from './rank-graph'
import { rankEmblem, UNRANKED_COLOR } from './rank-map'
import './stats.css'

const HEIGHT = 240
const PAD = { top: 10, right: 12, bottom: 26, left: 48 }

export type RankGraphAxis = 'games' | 'dates'

/**
 * RP after each match over tier bands. The line takes the colour of the band it is in; legacy seasons have no
 * bands and draw a plain line. Hovering a match shows the leader, result and RP change; clicking opens it.
 */
export function RankGraph(props: { history: PublicRatingHistory; axis?: RankGraphAxis }) {
  const id = createUniqueId()
  const navigate = useNavigate()
  let figure: HTMLDivElement | undefined
  const [width, setWidth] = createSignal(720)
  const [active, setActive] = createSignal<number | null>(null)
  onSettled(() => {
    if (!figure || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(entries => {
      const measured = entries[0]?.contentRect.width
      if (measured && Number.isFinite(measured)) setWidth(Math.max(280, Math.min(1600, measured)))
    })
    observer.observe(figure)
    return () => observer.disconnect()
  })
  const dates = () => props.axis === 'dates'
  const path = createMemo(() => ratingPath(props.history))
  const scale = createMemo(() => ratingScale(props.history))
  const bands = createMemo(() => bandSegments(props.history.bands, scale()))
  const domain = createMemo(() => {
    const values = path().map(point => (dates() ? point.at : point.x))
    const min = Math.min(...values)
    const max = Math.max(...values)
    return { min, max: max > min ? max : min + 1 }
  })
  const plotWidth = () => width() - PAD.left - PAD.right
  const plotHeight = HEIGHT - PAD.top - PAD.bottom
  const x = (point: Pick<RatingPathPoint, 'x' | 'at'>) =>
    PAD.left + (((dates() ? point.at : point.x) - domain().min) / (domain().max - domain().min)) * plotWidth()
  const y = (rating: number) => PAD.top + ((scale().max - rating) / (scale().max - scale().min)) * plotHeight
  const line = () =>
    path()
      .map((point, index) => `${index ? 'L' : 'M'}${x(point).toFixed(1)},${y(point.rating).toFixed(1)}`)
      .join(' ')
  const matches = createMemo(() => path().filter(point => point.index != null))
  const color = (tier: string | null) => rankEmblem(tier)?.color ?? UNRANKED_COLOR
  const bandColor = (rating: number) =>
    bands().length ? color(bands().find(band => rating >= band.lower && rating <= band.upper)?.tier ?? null) : null
  const xTicks = createMemo(() => {
    if (!dates()) {
      const first = path()[0]?.x ?? 0
      return gameTicks(Math.round(domain().max - first)).map(value => ({
        position: { x: value + first, at: 0 },
        label: formatStatistic(value + first),
      }))
    }
    const { min, max } = domain()
    return [0, 1 / 3, 2 / 3, 1].map(ratio => {
      const at = min + (max - min) * ratio
      return { position: { x: 0, at }, label: shortDate(at) }
    })
  })
  const nearest = (clientX: number) => {
    const rect = figure?.querySelector('svg')?.getBoundingClientRect()
    if (!rect || !matches().length) return null
    const scaleX = width() / rect.width
    const pointer = (clientX - rect.left) * scaleX
    let best = matches()[0]!
    for (const point of matches()) if (Math.abs(x(point) - pointer) < Math.abs(x(best) - pointer)) best = point
    return best.index
  }
  const activePoint = () => {
    const index = active()
    return index == null ? null : (matches().find(point => point.index === index) ?? null)
  }
  const open = (index: number | null) => {
    const point = index == null ? null : props.history.points[index]
    if (point) navigate(matchHref({ id: point.matchId }))
  }
  const move = (step: number) => {
    const count = props.history.points.length
    if (!count) return
    setActive(value => Math.max(0, Math.min(count - 1, (value ?? count - 1) + step)))
  }
  return (
    <div class="cu-rank-graph" ref={figure}>
      <Show when={path().length > 1} fallback={<p class="cu-list-message">{t('stats_no_rating_history')}</p>}>
        <svg
          viewBox={`0 0 ${width()} ${HEIGHT}`}
          role="img"
          aria-labelledby={`${id}-desc`}
          tabindex="0"
          onPointerMove={event => setActive(nearest(event.clientX))}
          onPointerLeave={() => setActive(null)}
          onClick={event => open(nearest(event.clientX))}
          onKeyDown={event => {
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
              event.preventDefault()
              move(event.key === 'ArrowLeft' ? -1 : 1)
            } else if (event.key === 'Enter') open(active())
            else if (event.key === 'Escape') setActive(null)
          }}
          onBlur={() => setActive(null)}
        >
          <desc id={`${id}-desc`}>{t('stats_rank_graph_description')}</desc>
          <defs>
            <For each={bands()}>
              {(band, index) => (
                <clipPath id={`${id}-band-${index()}`}>
                  <rect x="0" y={y(band.upper) - 1} width={width()} height={y(band.lower) - y(band.upper) + 2} />
                </clipPath>
              )}
            </For>
          </defs>
          <For each={bands()}>
            {band => (
              <g class="cu-rank-graph-band" style={{ color: color(band.tier) }}>
                <rect x={PAD.left} y={y(band.upper)} width={plotWidth()} height={y(band.lower) - y(band.upper)} />
                <Show when={band.upper < scale().max}>
                  <line x1={PAD.left} x2={PAD.left + plotWidth()} y1={y(band.upper)} y2={y(band.upper)} />
                </Show>
                <Show when={band.label && y(band.lower) - y(band.upper) >= 16}>
                  <text x={PAD.left + plotWidth() - 6} y={y(band.upper) + 13} text-anchor="end">
                    {band.label}
                  </text>
                </Show>
              </g>
            )}
          </For>
          <For each={ratingTicks(scale())}>
            {tick => (
              <text class="cu-rank-graph-tick" x={PAD.left - 8} y={y(tick) + 4} text-anchor="end">
                {formatStatistic(tick)}
              </text>
            )}
          </For>
          <For each={xTicks()}>
            {(tick, index) => (
              <text
                class="cu-rank-graph-tick"
                x={x(tick.position)}
                y={HEIGHT - 8}
                text-anchor={index() === 0 ? 'start' : index() === xTicks().length - 1 ? 'end' : 'middle'}
              >
                {tick.label}
              </text>
            )}
          </For>
          <Show
            when={bands().length}
            fallback={<path class="cu-rank-graph-line" d={line()} style={{ stroke: 'var(--fg-muted)' }} />}
          >
            <For each={bands()}>
              {(band, index) => (
                <path
                  class="cu-rank-graph-line"
                  d={line()}
                  clip-path={`url(#${id}-band-${index()})`}
                  style={{ stroke: color(band.tier) }}
                />
              )}
            </For>
          </Show>
          <Show when={matches().length <= 60}>
            <For each={matches()}>
              {point => (
                <circle
                  class="cu-rank-graph-point"
                  cx={x(point)}
                  cy={y(point.rating)}
                  r="2.5"
                  style={{ fill: bandColor(point.rating) ?? 'var(--fg-muted)' }}
                />
              )}
            </For>
          </Show>
          <Show when={activePoint()}>
            {point => (
              <g class="cu-rank-graph-active">
                <line x1={x(point())} x2={x(point())} y1={PAD.top} y2={PAD.top + plotHeight} />
                <circle
                  cx={x(point())}
                  cy={y(point().rating)}
                  r="5"
                  style={{ fill: bandColor(point().rating) ?? 'var(--fg)' }}
                />
              </g>
            )}
          </Show>
        </svg>
        <Show when={activePoint()}>
          {point => {
            const match = () => props.history.points[point().index!]!
            const left = () => (x(point()) / width()) * 100
            return (
              <div
                class="cu-rank-graph-tip"
                role="status"
                style={{
                  'left': `${left()}%`,
                  'top': `${(y(point().rating) / HEIGHT) * 100}%`,
                  '--cu-tip-shift': left() > 70 ? '-100%' : left() < 30 ? '0%' : '-50%',
                }}
              >
                <LeaderPortrait leaderId={match().leaderId} size={32} plain />
                <div>
                  <strong data-result={match().result}>
                    {match().placement != null && match().placement! > 1 && match().result === 'loss'
                      ? ordinal(match().placement!)
                      : t(match().result === 'win' ? 'stats_victory' : 'stats_defeat')}
                  </strong>
                  <span class="cu-num">
                    <span data-tone={match().change > 0 ? 'win' : match().change < 0 ? 'loss' : undefined}>
                      {signed(match().change)} RP
                    </span>{' '}
                    <span class="cu-muted">→ {formatStatistic(match().rating)}</span>
                  </span>
                  <Show when={match().decay < 0}>
                    <span class="cu-muted cu-num">
                      {t('stats_inactivity')} {signed(match().decay)} RP
                    </span>
                  </Show>
                  <span class="cu-muted">{exactDate(match().at)}</span>
                </div>
              </div>
            )
          }}
        </Show>
      </Show>
    </div>
  )
}
