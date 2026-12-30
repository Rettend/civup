import type { BandPoint, ChartLine } from './Charts'
import type { Tone } from './Figures'
import { createSignal, For, onCleanup, Show } from 'solid-js'
import { CivIcon, civIconUrl } from '../icons/CivIcon'
import { HoverPopover } from '../stats/HoverPopover'
import { Tooltip } from '../ui/Tooltip'
import { BandChart } from './Charts'
import './viz.css'

export interface KeywordCurve {
  lines: ChartLine[]
  band?: BandPoint[]
  highlight?: { from: number; to: number; tone: 'good' | 'bad' }
}

/**
 * A short verdict about a game or player, such as "Fast expansion". Hover or focus shows the fact behind it and, when
 * given, the curve it was read from.
 */
export function KeywordPill(props: {
  icon: string
  label: string
  tone: Tone
  fact?: string
  curve?: KeywordCurve
  title?: string
  /** Makes the pill a toggle that selects it for a detail view elsewhere, instead of a hover card. */
  selected?: boolean
  onSelect?: () => void
}) {
  const art = () => !props.icon.startsWith('i-')
  const pill = (extra: Record<string, unknown> = {}) => (
    <span {...extra} class="cu-kw" data-tone={props.tone} tabindex="0">
      <Show when={art()} fallback={<span class={['cu-kw-icon', props.icon]} aria-hidden="true" />}>
        <img class="cu-kw-icon" src={civIconUrl(props.icon)} alt="" />
      </Show>
      <span>{props.label}</span>
    </span>
  )
  if (props.onSelect) {
    return (
      <button
        type="button"
        class="cu-kw"
        data-tone={props.tone}
        aria-pressed={props.selected ? 'true' : 'false'}
        onClick={() => props.onSelect!()}
      >
        <Show when={art()} fallback={<span class={['cu-kw-icon', props.icon]} aria-hidden="true" />}>
          <img class="cu-kw-icon" src={civIconUrl(props.icon)} alt="" />
        </Show>
        <span>{props.label}</span>
      </button>
    )
  }
  return (
    <Show
      when={props.curve}
      fallback={
        <Show when={props.fact} fallback={pill()}>
          <Tooltip content={props.fact}>{trigger => pill(trigger)}</Tooltip>
        </Show>
      }
    >
      {curve => (
        <HoverPopover
          content={() => (
            <div class="cu-kw-card">
              <div class="cu-kw-card-head" data-tone={props.tone}>
                <Show when={art()} fallback={<span class={['cu-kw-icon', props.icon]} aria-hidden="true" />}>
                  <img class="cu-kw-icon" src={civIconUrl(props.icon)} alt="" />
                </Show>
                <strong>{props.title ?? props.label}</strong>
              </div>
              <BandChart {...curve()} height={72} axis ticks={4} label={props.fact ?? props.label} />
              <Show when={props.fact}>
                <p class="cu-kw-fact">{props.fact}</p>
              </Show>
            </div>
          )}
        >
          {pill()}
        </HoverPopover>
      )}
    </Show>
  )
}

export function KeywordPills(props: { children: any }) {
  return <span class="cu-kws">{props.children}</span>
}

export interface TimelineItem {
  turn: number
  icon: string
  label: string
  /** The typical turn for the same step. The span between it and `turn` is coloured early or late. */
  reference?: number
  /** Lane id from `lanes`; items without a known lane go to the first lane. */
  lane?: string
  round?: boolean
  /** Overrides the colour, such as grey when the typical turn comes from too few games. */
  tone?: Tone
}

export interface TimelineLane {
  id: string
  icon: string
  label: string
}

/** Labels for the key, shown when any item has a typical turn. */
export interface TimelineKey {
  typical: string
  early: string
  late: string
}

const ICON_WIDTH = 24
const NAME_GAP = 6

/** Keeps each name inside its row, and moves one down a line when it would run into another. */
function placeNames(timeline: HTMLElement) {
  for (const row of timeline.querySelectorAll<HTMLElement>('.cu-tl-row')) {
    const ends: number[] = []
    for (const name of row.querySelectorAll<HTMLElement>('.cu-tl-name')) {
      const centred = name.parentElement!.offsetLeft - name.offsetWidth / 2
      const left = Math.max(0, Math.min(row.clientWidth - name.offsetWidth, centred))
      const free = ends.findIndex(end => left - end >= NAME_GAP)
      const line = free < 0 ? ends.length : free
      ends[line] = left + name.offsetWidth
      name.style.setProperty('--shift', `${left - centred}px`)
      name.style.setProperty('--line', String(line))
    }
    row.style.setProperty('--lines', String(ends.length))
  }
}

/**
 * Steps of a game as icons on a turn axis, one row per lane. When a step has a typical turn, a hollow ring marks it and
 * the span to your turn is green when you were earlier and red when later.
 */
export function TurnTimeline(props: {
  items: TimelineItem[]
  lanes?: TimelineLane[]
  from?: number
  to: number
  ticks?: number[]
  label: string
  legend?: TimelineKey
  /** Smallest distance between two icons in a row, as a share of the axis. */
  spacing?: number
  /** Writes each step's name under its icon. */
  names?: boolean
}) {
  const from = () => props.from ?? 0
  const [width, setWidth] = createSignal(0)
  let timeline!: HTMLDivElement
  let axis!: HTMLDivElement
  const observer =
    typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver(() => {
          setWidth(axis.clientWidth)
          placeNames(timeline)
        })
  onCleanup(() => observer?.disconnect())
  const pct = (turn: number) => `${Math.max(0, Math.min(100, ((turn - from()) / (props.to - from())) * 100))}%`
  const lanes = (): (TimelineLane | null)[] => (props.lanes?.length ? props.lanes : [null])
  const rows = () => {
    const gap = (props.to - from()) * (props.names && width() ? ICON_WIDTH / width() : (props.spacing ?? 0.035))
    return lanes().map((lane, index) => {
      const mine = props.items
        .filter(item =>
          lane ? item.lane === lane.id || (index === 0 && !props.lanes!.some(other => other.id === item.lane)) : true,
        )
        .sort((left, right) => left.turn - right.turn)
      const ends: number[] = []
      const placed: TimelineItem[][] = []
      for (const item of mine) {
        const start = Math.min(item.turn, item.reference ?? item.turn)
        const end = Math.max(item.turn, item.reference ?? item.turn)
        let row = ends.findIndex(last => start - last >= gap)
        if (row < 0) row = ends.push(end) - 1
        else ends[row] = end
        ;(placed[row] ??= []).push(item)
      }
      return { lane, rows: placed.length ? placed : [[]] }
    })
  }
  const ticks = () =>
    props.ticks ?? Array.from({ length: Math.floor((props.to - from()) / 10) + 1 }, (_, i) => from() + i * 10)
  const tone = (item: TimelineItem): Tone | undefined => {
    if (item.reference == null) return undefined
    if (item.tone) return item.tone
    const band = Math.abs(item.reference) * 0.075
    return item.turn < item.reference - band ? 'good' : item.turn > item.reference + band ? 'bad' : 'even'
  }
  const tip = (item: TimelineItem) => (
    <span class="cu-tl-tip">
      <strong>{item.label}</strong>
      <span class="cu-tl-tip-turns">
        <span class="cu-num" data-tone={tone(item)}>
          <img src={civIconUrl(item.icon)} alt="" data-round={item.round || undefined} />T{item.turn}
        </span>
        <Show when={item.reference != null}>
          <span>
            <i class="cu-tl-ring" aria-hidden="true" />
            <Show when={props.legend}>{legend => <>{legend().typical} </>}</Show>
            <span class="cu-num">T{item.reference}</span>
          </span>
        </Show>
      </span>
    </span>
  )
  return (
    <div
      ref={timeline}
      class="cu-tl"
      data-plain={props.lanes?.length ? undefined : true}
      data-names={props.names || undefined}
      aria-label={props.label}
      role="group"
    >
      <Show when={props.legend && props.items.some(item => item.reference != null)}>
        <div class="cu-tl-key" aria-hidden="true">
          <span>
            <i data-kind="typical" />
            {props.legend!.typical}
          </span>
          <span>
            <i data-kind="good" />
            {props.legend!.early}
          </span>
          <span>
            <i data-kind="bad" />
            {props.legend!.late}
          </span>
        </div>
      </Show>
      <For each={rows()}>
        {group => (
          <div class="cu-tl-lane" role="list" aria-label={group.lane?.label}>
            <Show when={group.lane}>
              {lane => (
                <span class="cu-tl-lane-icon">
                  <CivIcon id={lane().icon} size={16} label={lane().label} tip />
                </span>
              )}
            </Show>
            <div class="cu-tl-rows">
              <For each={group.rows}>
                {row => (
                  <div class="cu-tl-row">
                    <span class="cu-tl-line" aria-hidden="true" />
                    <For each={row}>
                      {item => (
                        <>
                          <Show when={item.reference != null && item.reference !== item.turn}>
                            <span
                              class="cu-tl-gap"
                              data-tone={tone(item)}
                              aria-hidden="true"
                              style={{
                                left: pct(Math.min(item.turn, item.reference!)),
                                width: `calc(${pct(Math.max(item.turn, item.reference!))} - ${pct(Math.min(item.turn, item.reference!))})`,
                              }}
                            />
                          </Show>
                          <Show when={item.reference != null}>
                            <span class="cu-tl-ref" aria-hidden="true" style={{ left: pct(item.reference!) }} />
                          </Show>
                          <span class="cu-tl-item" role="listitem" style={{ left: pct(item.turn) }}>
                            <Tooltip content={tip(item)}>
                              {trigger => (
                                <img
                                  {...trigger}
                                  tabindex="0"
                                  class="cu-tl-icon"
                                  data-round={item.round || undefined}
                                  src={civIconUrl(item.icon)}
                                  alt={item.label}
                                />
                              )}
                            </Tooltip>
                            <span class="cu-tl-turn cu-num" data-tone={tone(item)}>
                              {item.turn}
                            </span>
                            <Show when={props.names}>
                              <span ref={name => observer?.observe(name)} class="cu-tl-name" aria-hidden="true">
                                {item.label}
                              </span>
                            </Show>
                          </span>
                        </>
                      )}
                    </For>
                  </div>
                )}
              </For>
            </div>
          </div>
        )}
      </For>
      <div class="cu-tl-lane cu-tl-axis" aria-hidden="true">
        <Show when={props.lanes?.length}>
          <span />
        </Show>
        <div
          class="cu-tl-ticks"
          ref={element => {
            axis = element
            if (props.names) observer?.observe(element)
          }}
        >
          <For each={ticks()}>
            {turn => (
              <span class="cu-num" style={{ left: pct(turn) }}>
                {turn}
              </span>
            )}
          </For>
        </div>
      </div>
    </div>
  )
}
