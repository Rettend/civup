import type { MessageKey } from '../../client/i18n'
import type { PlayStyleAxis, PublicPlayStyle } from './profile-data'
import { createMemo, For, Show } from 'solid-js'
import { t } from '../../client/i18n'
import { ordinal } from './format'
import { PLAY_STYLE_AXES } from './profile-data'
import './stats.css'

const SIZE = 220
const CENTER = SIZE / 2
const RADIUS = 76

const AXIS_LABELS: Record<PlayStyleAxis, MessageKey> = {
  aggression: 'playstyle_aggression',
  expansion: 'playstyle_expansion',
  tempo: 'playstyle_tempo',
  economy: 'playstyle_economy',
  science: 'playstyle_science',
  culture: 'playstyle_culture',
}

export function axisLabel(axis: PlayStyleAxis) {
  return t(AXIS_LABELS[axis])
}

/** The two highest measured axes at or above the 60th percentile, highest first. */
export function strongestAxes(axes: PublicPlayStyle['axes']): PlayStyleAxis[] {
  return PLAY_STYLE_AXES.filter(axis => (axes[axis] ?? -1) >= 60)
    .sort((a, b) => axes[b]! - axes[a]!)
    .slice(0, 2)
}

/**
 * Percentiles against the mode's players on six axes. An axis without a measure yet is drawn dashed and left out
 * of the shape rather than counted as zero.
 */
export function PlaystyleRadar(props: { style: PublicPlayStyle }) {
  const angle = (index: number) => -Math.PI / 2 + (index * 2 * Math.PI) / PLAY_STYLE_AXES.length
  const point = (index: number, ratio: number) => ({
    x: CENTER + Math.cos(angle(index)) * RADIUS * ratio,
    y: CENTER + Math.sin(angle(index)) * RADIUS * ratio,
  })
  const shape = createMemo(() =>
    PLAY_STYLE_AXES.flatMap((axis, index) => {
      const value = props.style.axes[axis]
      return value == null ? [] : [point(index, Math.max(0.04, value / 100))]
    }),
  )
  const strongest = () => strongestAxes(props.style.axes)
  return (
    <div class="cu-radar">
      <svg viewBox={`0 0 ${SIZE} ${SIZE}`} role="img" aria-label={t('playstyle')}>
        <For each={[0.25, 0.5, 0.75, 1]}>
          {ratio => (
            <polygon
              class="cu-radar-ring"
              points={PLAY_STYLE_AXES.map((_, index) => point(index, ratio))
                .map(value => `${value.x},${value.y}`)
                .join(' ')}
            />
          )}
        </For>
        <For each={PLAY_STYLE_AXES}>
          {(axis, index) => {
            const end = () => point(index(), 1)
            const label = () => point(index(), 1.2)
            const measured = () => props.style.axes[axis] != null
            return (
              <g data-missing={measured() ? undefined : true}>
                <line class="cu-radar-spoke" x1={CENTER} y1={CENTER} x2={end().x} y2={end().y} />
                <text
                  class="cu-radar-label"
                  x={label().x}
                  y={label().y + 4}
                  text-anchor={Math.abs(label().x - CENTER) < 4 ? 'middle' : label().x > CENTER ? 'start' : 'end'}
                >
                  {axisLabel(axis)}
                </text>
              </g>
            )
          }}
        </For>
        <Show when={shape().length >= 3}>
          <polygon
            class="cu-radar-shape"
            points={shape()
              .map(value => `${value.x},${value.y}`)
              .join(' ')}
          />
        </Show>
        <For each={shape()}>{value => <circle class="cu-radar-point" cx={value.x} cy={value.y} r="2.5" />}</For>
      </svg>
      <ul class="cu-radar-values">
        <For each={PLAY_STYLE_AXES}>
          {axis => (
            <li data-missing={props.style.axes[axis] == null || undefined}>
              <span>{axisLabel(axis)}</span>
              <span class="cu-num">
                {props.style.axes[axis] == null ? t('playstyle_not_measured') : ordinal(props.style.axes[axis]!)}
              </span>
            </li>
          )}
        </For>
      </ul>
      <Show when={strongest().length}>
        <p class="cu-radar-summary">
          {t('playstyle_strongest')}{' '}
          {strongest()
            .map(axisLabel)
            .join(` ${t('and')} `)}
        </p>
      </Show>
    </div>
  )
}
