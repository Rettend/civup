import type { PlayerIdentity, PublicMatch, PublicRead } from './public-data'
import type { JSX } from '@solidjs/web'
import type { ParentProps } from 'solid-js'
import { Show } from 'solid-js'
import { getLeader } from '@civup/game'
import { SkeletonRows } from '../components/stats/Figures'
import { PlayerAvatar, PlayerName } from '../components/stats/Identity'
import { Button } from '../components/ui/Button'
import { t } from './i18n'

export function publicLeader(id: string | null, version?: PublicMatch['leaderDataVersion']) {
  try {
    return id ? getLeader(id, version ?? 'live') : null
  } catch {
    return null
  }
}

export function ReadState<T>(props: ParentProps<{ state: PublicRead<T>; loading?: JSX.Element; retry?: () => void }>) {
  return (
    <Show
      when={props.state.status === 'ready'}
      fallback={
        <Show
          when={props.state.status !== 'loading' && props.state.status !== 'idle'}
          fallback={props.loading ?? <SkeletonRows count={4} height={40} />}
        >
          <div class="cu-list-message" role={props.state.status === 'error' ? 'alert' : 'status'}>
            <p>
              {t(
                props.state.status === 'unconfigured'
                  ? 'stats_service_unavailable'
                  : props.state.status === 'missing'
                    ? 'no_results'
                    : 'load_failed',
              )}
            </p>
            <Show when={props.retry && props.state.status === 'error'}>
              <Button variant="secondary" onClick={() => props.retry?.()}>
                {t('retry')}
              </Button>
            </Show>
          </div>
        </Show>
      }
    >
      {props.children}
    </Show>
  )
}

/** A player's avatar and name, linked to their profile unless the game isn't a CivUp match. */
export function Identity(props: { player: PlayerIdentity; query?: string; linked?: boolean }) {
  return (
    <Show
      when={props.linked !== false}
      fallback={
        <span class="cu-player">
          <PlayerAvatar player={props.player} />
          <span class="cu-player-name">{props.player.displayName}</span>
        </span>
      }
    >
      <PlayerName player={props.player} query={props.query} />
    </Show>
  )
}
