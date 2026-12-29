import type { JSX } from '@solidjs/web'
import { For, Show } from 'solid-js'
import { formatStatistic } from '../../client/format-statistic'
import { CivIcon } from '../icons/CivIcon'
import './viz.css'

export type Tone = 'good' | 'bad' | 'even'

/** Good or bad depending on which direction helps. Values inside `even` of zero count as even. */
export function deltaTone(delta: number, higherIsBetter = true, even = 0): Tone {
  if (Math.abs(delta) <= even) return 'even'
  return delta > 0 === higherIsBetter ? 'good' : 'bad'
}

const MINUS = '\u2212'

export function signedText(value: number, format: (value: number) => string = formatStatistic) {
  if (value === 0) return format(0)
  return `${value > 0 ? '+' : MINUS}${format(Math.abs(value))}`
}

/** A signed difference in a small tinted chip, such as "+6" or "−4". */
export function DeltaChip(props: {
  value: number
  higherIsBetter?: boolean
  even?: number
  format?: (value: number) => string
  suffix?: string
  label?: string
  /** Overrides the computed tone, such as grey when there are too few games to judge. */
  tone?: Tone
}) {
  const tone = () => props.tone ?? deltaTone(props.value, props.higherIsBetter ?? true, props.even ?? 0)
  return (
    <span class="cu-delta cu-num" data-tone={tone()} aria-label={props.label}>
      {signedText(props.value, props.format)}
      {props.suffix}
    </span>
  )
}

/**
 * A value as a bar against the typical range: the shaded band runs from the 25th to the 75th percentile and the
 * tick marks the median.
 */
export function RefBar(props: {
  value: number
  median: number
  low?: number
  high?: number
  max?: number
  higherIsBetter?: boolean
  tone?: Tone
  thick?: boolean
}) {
  // The scale starts below zero for negative numbers, so a lower value is always a shorter bar.
  const min = () => Math.min(0, props.value, props.low ?? 0, props.median) * 1.15
  const max = () =>
    props.max ?? (Math.max(0, props.value, props.high ?? props.median, props.median) * 1.15 || (min() < 0 ? 0 : 1))
  const pct = (value: number) => `${Math.max(0, Math.min(100, ((value - min()) / (max() - min())) * 100))}%`
  const tone = () => props.tone ?? deltaTone(props.value - props.median, props.higherIsBetter ?? true)
  return (
    <span class="cu-refbar" data-tone={tone()} data-thick={props.thick || undefined} aria-hidden="true">
      <Show when={props.low != null && props.high != null}>
        <span
          class="cu-refbar-band"
          style={{ left: pct(props.low!), width: `calc(${pct(props.high!)} - ${pct(props.low!)})` }}
        />
      </Show>
      <span class="cu-refbar-fill" style={{ width: pct(props.value) }} />
      <span class="cu-refbar-mark" style={{ left: pct(props.median) }} />
    </span>
  )
}

/** Two teams' totals as one bar split in their colours, with the numbers at the ends. */
export function SplitBar(props: {
  left: number | null
  right: number | null
  icon?: string
  label?: string
  /** Grey, with no leading side, when the numbers come from too few games. */
  muted?: boolean
  format?: (value: number) => string
}) {
  const format = (value: number | null) => (value == null ? '—' : (props.format ?? formatStatistic)(value))
  const top = () => Math.max(props.left ?? 0, props.right ?? 0) || 1
  const width = (value: number | null) => `${(Math.max(0, value ?? 0) / top()) * 100}%`
  const lead = () =>
    props.muted || props.left == null || props.right == null
      ? null
      : props.left > props.right
        ? 'left'
        : props.right > props.left
          ? 'right'
          : null
  return (
    <div
      class="cu-split"
      data-muted={props.muted || undefined}
      role="img"
      aria-label={`${props.label ?? ''} ${format(props.left)} – ${format(props.right)}`}
    >
      <span class="cu-split-value cu-num" data-side="left" data-lead={lead() === 'left' || undefined}>
        {format(props.left)}
      </span>
      <span class="cu-split-track">
        <span class="cu-split-half" data-side="left">
          <span class="cu-split-left" data-lead={lead() === 'left' || undefined} style={{ width: width(props.left) }} />
        </span>
        <span class="cu-split-icon">
          <Show when={props.icon}>
            <CivIcon id={props.icon!} size={18} />
          </Show>
        </span>
        <span class="cu-split-half" data-side="right">
          <span
            class="cu-split-right"
            data-lead={lead() === 'right' || undefined}
            style={{ width: width(props.right) }}
          />
        </span>
      </span>
      <span class="cu-split-value cu-num" data-side="right" data-lead={lead() === 'right' || undefined}>
        {format(props.right)}
      </span>
    </div>
  )
}

/** Icon, number and difference: the basic unit of a stats row. */
export function StatCell(props: {
  icon: string
  value: JSX.Element
  delta?: number
  higherIsBetter?: boolean
  even?: number
  caption?: JSX.Element
  label: string
  size?: 'sm' | 'lg'
  /** Overrides the delta's computed tone. */
  tone?: Tone
}) {
  return (
    <span class="cu-cell" data-size={props.size} aria-label={props.label}>
      <CivIcon id={props.icon} size={props.size === 'lg' ? 28 : 20} label={props.label} tip />
      <span class="cu-cell-body">
        <span class="cu-cell-line">
          <span class="cu-cell-value cu-num">{props.value}</span>
          <Show when={props.delta != null}>
            <DeltaChip value={props.delta!} higherIsBetter={props.higherIsBetter} even={props.even} tone={props.tone} />
          </Show>
        </span>
        <Show when={props.caption}>
          <span class="cu-cell-caption">{props.caption}</span>
        </Show>
      </span>
    </span>
  )
}

/** Strength in each phase of the game, as bars above or below the average line. Values run from −1 to 1. */
/** Win rate by game phase: one bar per phase with a tick at the baseline (50% by default) and the difference. */
export function PhaseStrength(props: {
  /** `tone` overrides the colour, such as grey when there are too few games to judge. */
  phases: { label: string; winRate: number; tone?: Tone }[]
  baseline?: number
}) {
  const baseline = () => props.baseline ?? 50
  return (
    <div class="cu-phases">
      <For each={props.phases}>
        {phase => {
          const delta = () => Math.round(phase.winRate - baseline())
          return (
            <div class="cu-phase" role="img" aria-label={`${phase.label} ${Math.round(phase.winRate)}%`}>
              <span class="cu-phase-label">{phase.label}</span>
              <span class="cu-phase-value cu-num">{Math.round(phase.winRate)}%</span>
              <RefBar
                value={phase.winRate}
                median={baseline()}
                max={100}
                tone={phase.tone ?? deltaTone(delta(), true, 1.5)}
              />
              <DeltaChip value={delta()} suffix="%" even={1.5} tone={phase.tone} />
            </div>
          )
        }}
      </For>
    </div>
  )
}

/** One option with its share of games, win rate and typical turn, as in a build guide. */
export function ChoiceTile(props: {
  icon?: string
  /** A sequence, such as a build order, drawn as icons with arrows instead of one icon and a name. */
  icons?: string[]
  /** Tooltips for `icons`, in the same order. */
  iconNames?: string[]
  name: string
  share: number
  winRate?: number | null
  baseline?: number
  /** Overrides the win rate's colour, such as grey when there are too few games to judge. */
  tone?: Tone
  turn?: number | null
  top?: boolean
  round?: boolean
}) {
  return (
    <div
      class="cu-choice"
      data-top={props.top || undefined}
      data-path={props.icons ? true : undefined}
      role="group"
      aria-label={props.name}
    >
      <Show
        when={props.icons}
        fallback={
          <>
            <CivIcon id={props.icon ?? ''} size={props.top ? 40 : 32} label={props.name} round={props.round} />
            <span class="cu-choice-name">{props.name}</span>
          </>
        }
      >
        {icons => (
          <span class="cu-choice-path">
            <For each={icons()}>
              {(id, index) => (
                <>
                  <Show when={index() > 0}>
                    <span class="cu-choice-arrow i-ph:caret-right-bold" aria-hidden="true" />
                  </Show>
                  <CivIcon id={id} size={props.top ? 28 : 24} label={props.iconNames?.[index()] ?? id} tip />
                </>
              )}
            </For>
          </span>
        )}
      </Show>
      <span class="cu-choice-share cu-num">{Math.round(props.share)}%</span>
      <span class="cu-choice-bar" aria-hidden="true">
        <span style={{ width: `${Math.min(100, props.share)}%` }} />
      </span>
      <span class="cu-choice-meta">
        <Show when={props.winRate != null}>
          <span
            class="cu-choice-wr cu-num"
            data-tone={props.tone ?? deltaTone(props.winRate! - (props.baseline ?? 50), true, 1.5)}
          >
            {Math.round(props.winRate!)}%
          </span>
        </Show>
        <Show when={props.turn != null}>
          <span class="cu-choice-turn cu-num">T{props.turn}</span>
        </Show>
      </span>
    </div>
  )
}
