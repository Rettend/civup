import type { CohortLineProps } from './CohortLine'
import { Show } from 'solid-js'
import { LeaderPortrait } from '../stats/Identity'
import { CohortLine } from './CohortLine'

/** Who a player is compared with: leader portrait, rank emblem and the number of games behind the numbers. */
export function CohortChip(props: Omit<CohortLineProps, 'portrait'> & { leaderId?: string | null }) {
  return (
    <CohortLine
      {...props}
      portrait={
        <Show when={props.leaderId}>
          <LeaderPortrait leaderId={props.leaderId!} size={20} plain />
        </Show>
      }
    />
  )
}
