import type { AnalysisSubject, AnalysisView } from './analysis-view'
import type { JSX } from '@solidjs/web'
import { createMemo, For, Show } from 'solid-js'
import { LeaderPortrait } from '../components/stats/Identity'
import { Tooltip } from '../components/ui/Tooltip'
import { playerOrder } from './analysis-view'

/** The players by team, to switch between them. Shows their names unless given something else to show. */
export function PlayerButtons(props: {
  view: AnalysisView
  selected: AnalysisSubject | null
  update: (value: Record<string, string | undefined>) => void
  value?: (subject: AnalysisSubject) => { label: string; content: JSX.Element } | null
}) {
  const subjects = createMemo(() => playerOrder(props.view))
  return (
    <For each={subjects()}>
      {(subject, index) => {
        const value = createMemo(() => props.value?.(subject))
        return (
          <Tooltip
            content={
              <Show when={value()} fallback={subject.label}>
                {shown => (
                  <span class="ds-tip cu-num">
                    <strong>{subject.label}</strong>
                    <span>{shown().label}</span>
                  </span>
                )}
              </Show>
            }
          >
            {trigger => (
              <button
                {...trigger}
                type="button"
                aria-label={value() ? `${subject.label}, ${value()!.label}` : subject.label}
                aria-pressed={props.selected === subject ? 'true' : 'false'}
                data-team-start={(index() > 0 && subjects()[index() - 1]?.team !== subject.team) || undefined}
                onClick={() => props.update({ pacePlayer: String(subject.slot ?? subject.key) })}
              >
                <LeaderPortrait leaderId={subject.leaderId ?? null} size={32} plain />
                {props.value ? value()?.content : <span class="pg-player-label">{subject.label}</span>}
              </button>
            )}
          </Tooltip>
        )
      }}
    </For>
  )
}
