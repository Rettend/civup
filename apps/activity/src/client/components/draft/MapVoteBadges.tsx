import type { MapVotePosition } from '@civup/game'
import { Show } from 'solid-js'
import { MAP_VOTE_POSITIONS } from '@civup/game'

export function mapVotePositionBadge(position?: MapVotePosition) {
  return position && position !== 'standard'
    ? MAP_VOTE_POSITIONS.find(option => option.id === position)?.badge
    : undefined
}

export function MapVoteBadges(props: { rank: number; position?: MapVotePosition; hint?: string }) {
  return (
    <>
      <Show when={props.rank > 0}>
        <span class="map-vote-badge text-accent rounded-br-lg left-0 top-0">{props.rank}</span>
      </Show>
      <Show when={props.hint}>
        {value => (
          <span
            class={['map-vote-badge rounded-tr-lg bottom-0 left-0', props.rank ? 'text-accent' : 'text-fg-muted/90']}
          >
            {value()}
          </span>
        )}
      </Show>
      <Show when={mapVotePositionBadge(props.position)}>
        {value => <span class="map-vote-badge text-accent rounded-bl-lg right-0 top-0">{value()}</span>}
      </Show>
    </>
  )
}
