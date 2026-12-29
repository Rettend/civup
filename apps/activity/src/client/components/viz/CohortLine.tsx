import type { JSX } from '@solidjs/web'
import { Show } from 'solid-js'
import { formatStatistic } from '../../client/format-statistic'
import { RankEmblem } from '../stats/RankEmblem'
import './viz.css'

export interface CohortLineProps {
  portrait?: JSX.Element
  tier?: string | null
  rankLabel?: string
  games: number
  mode?: string
  /** Read out in place of the pictures, such as "Gitarja · Squad · 16 games". */
  label?: string
}

/** The layout of a `CohortChip`, for a window that brings its own leader portrait. */
export function CohortLine(props: CohortLineProps) {
  return (
    <span class="cu-cohort" role={props.label ? 'img' : undefined} aria-label={props.label}>
      {props.portrait}
      <Show when={props.tier}>
        <RankEmblem tier={props.tier} label={props.rankLabel} size={14} />
      </Show>
      <Show when={props.mode}>
        <span>{props.mode}</span>
      </Show>
      <span class="cu-num">
        <span
          class="i-ph:users-three-duotone"
          aria-hidden="true"
          style={{ 'vertical-align': '-2px', 'margin-right': '3px' }}
        />
        {formatStatistic(props.games)}
      </span>
    </span>
  )
}
