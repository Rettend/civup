import type { MatchPage, PlayerIdentity, PublicRead } from './public-data'
import { useSearchParams } from '@solidjs/router'
import { createMemo, For, Show } from 'solid-js'
import { Panel, Skeleton } from '../components/stats/Figures'
import { PlayerName } from '../components/stats/Identity'
import { SearchField } from '../components/ui/SearchField'
import { t } from './i18n'
import { createPublicRead, searchValue } from './public-data'
import { ReadState } from './StatisticsIdentity'
import './statistics.css'

/** Recent players remain a bounded sample until the public name-search service is available. */
export function RecentPlayers(props: { players: PlayerIdentity[]; query: string }) {
  const players = () =>
    props.players.filter(player => player.displayName.toLocaleLowerCase().includes(props.query.toLocaleLowerCase()))
  return (
    <Show when={players().length} fallback={<p class="cu-list-message">{t('no_results')}</p>}>
      <ul class="cu-player-grid">
        <For each={players()}>
          {player => (
            <li>
              <PlayerName player={player} avatar={32} />
            </li>
          )}
        </For>
      </ul>
    </Show>
  )
}

export default function PlayersPage() {
  const state = createPublicRead<MatchPage>(() => '/matches?limit=20&season=current')
  return <PlayersView state={state()} />
}

export function PlayersView(props: { state: PublicRead<MatchPage> }) {
  const [search, setSearch] = useSearchParams()
  const players = createMemo(() => {
    const value = props.state
    return value.status === 'ready'
      ? [
          ...new Map(
            value.data.items.flatMap(match => match.participants).map(player => [player.playerId, player]),
          ).values(),
        ]
      : []
  })
  return (
    <div class="cu-page stats-page">
      <header class="cu-page-heading">
        <h1>{t('players')}</h1>
        <SearchField
          aria-label={t('search_players')}
          placeholder={t('search_players')}
          value={searchValue(search, 'q')}
          onInput={event => setSearch({ q: event.currentTarget.value || undefined })}
        />
      </header>
      <ReadState
        state={props.state}
        loading={
          <Panel>
            <div class="cu-player-grid" role="status" aria-label={t('loading')}>
              <For each={Array.from({ length: 25 })}>
                {() => (
                  <div class="cu-player">
                    <Skeleton width="32px" height={32} round />
                    <Skeleton width="100px" height={14} />
                  </div>
                )}
              </For>
            </div>
          </Panel>
        }
      >
        <Panel>
          <RecentPlayers players={players()} query={searchValue(search, 'q')} />
        </Panel>
      </ReadState>
    </div>
  )
}
