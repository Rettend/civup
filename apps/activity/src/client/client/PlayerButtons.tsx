import type { AnalysisSubject, AnalysisView } from './analysis-view'
import type { GameRating } from './PlayerRating'
import type { JSX } from '@solidjs/web'
import { createMemo, For, Show } from 'solid-js'
import { LeaderPortrait } from '../components/stats/Identity'
import { Tooltip } from '../components/ui/Tooltip'
import { playerOrder } from './analysis-view'
import { RatingChip, ratingOf } from './PlayerRating'
import { gameLevel } from './rank-names'

/** The players by team, to switch between them. Shows their names unless given something else to show. */
export function PlayerButtons(props: {
  view: AnalysisView
  selected: AnalysisSubject | null
  update: (value: Record<string, string | undefined>) => void
  rating?: GameRating | null
  ratingHidden?: boolean
  value?: (subject: AnalysisSubject) => { label: string; content: JSX.Element } | null
}) {
  const subjects = createMemo(() => playerOrder(props.view))
  return (
    <For each={subjects()}>
      {(subject, index) => {
        const value = createMemo(() => props.value?.(subject))
        const rated = () => (props.ratingHidden || props.value ? null : ratingOf(props.rating, subject))
        const level = () => (rated() ? gameLevel(rated()!.score) : null)
        const spoken = () =>
          [subject.label, value()?.label, rated()?.score, level(), rated()?.label].filter(Boolean).join(', ')
        return (
          <Tooltip
            content={
              <Show when={value()?.label ?? level()} fallback={subject.label}>
                {shown => (
                  <span class="ds-tip cu-num">
                    <strong>{subject.label}</strong>
                    <span>{shown()}</span>
                  </span>
                )}
              </Show>
            }
          >
            {trigger => (
              <button
                {...trigger}
                type="button"
                aria-label={spoken()}
                aria-pressed={props.selected === subject ? 'true' : 'false'}
                data-team-start={(index() > 0 && subjects()[index() - 1]?.team !== subject.team) || undefined}
                onClick={() => props.update({ pacePlayer: String(subject.slot ?? subject.key) })}
              >
                <LeaderPortrait leaderId={subject.leaderId ?? null} size={32} plain />
                {props.value ? value()?.content : <span class="pg-player-label">{subject.label}</span>}
                {!props.value && <RatingChip rating={props.rating} subject={subject} hidden={props.ratingHidden} />}
              </button>
            )}
          </Tooltip>
        )
      }}
    </For>
  )
}
