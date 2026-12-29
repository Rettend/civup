import type { MenuItem } from '../components/ui/Menu'
import type { SavedGame, SavedGamePlayer } from '../platform/companion'
import type { PublicMatch } from './public-data'
import type { JSX } from '@solidjs/web'
import { useNavigate } from '@solidjs/router'
import { For, Show } from 'solid-js'
import { KeywordBadges } from '../components/stats/Badge'
import { BuildStrip } from '../components/stats/BuildStrip'
import { RatingChange } from '../components/stats/Figures'
import {
  exactDate,
  matchMapName,
  matchResult,
  matchTeams,
  matchTime,
  modeLine,
  timeAgo,
} from '../components/stats/format'
import { gameIcon } from '../components/stats/game-types'
import { LeaderPortrait, PlayerName } from '../components/stats/Identity'
import { matchHref } from '../components/stats/MatchRow'
import { playerData } from '../components/stats/profile-data'
import { Menu } from '../components/ui/Menu'
import { Tooltip } from '../components/ui/Tooltip'
import { companionBusy } from '../platform/companion'
import { t } from './i18n'
import { leaderIdForType, leaderNameForType } from './leader-types'
import { A } from './Link'
import { savedMapName, savedModeLabel, savedRoster } from './saves-model'
import { formatStatistic } from './StatisticsChart'
import '../components/stats/stats.css'

/** One saved game in the columns of a match row. CivUp's match, when there is one, supplies the result. */
export function SaveRow(props: {
  game: SavedGame
  match: PublicMatch | null
  playerId: string | null
  actions?: JSX.Element
  onExport: () => void
  onExportTurn: () => void
  onDelete: () => void
}) {
  const navigate = useNavigate()
  const own = () => props.match?.participants.find(player => player.playerId === props.playerId) ?? null
  const self = () => props.game.players.find(player => player.slot === props.game.self) ?? null
  const result = () => (props.match && own() ? matchResult(props.match, own()!.playerId) : null)
  const mode = () => (props.match ? modeLine(props.match) : savedModeLabel(props.game))
  const importedName = () => !props.game.matchIds.length && props.game.name
  const title = () => (props.game.playing ? t('saves_playing_now') : (result()?.label ?? (importedName() || mode())))
  const subtitle = () => {
    if (props.game.playing || result()) return mode()
    if (props.game.matchIds.length) return ''
    if (props.game.practice) return t('saves_practice')
    if (importedName()) return mode()
    return props.game.outside ? t('bridge_unknown') : ''
  }
  const time = () => (props.match ? matchTime(props.match) : props.game.at)
  const map = () => (props.match && matchMapName(props.match)) || savedMapName(props.game.mapFile)
  const items = (): MenuItem[] => [
    ...(props.game.matchIds.length
      ? [
          {
            label: t('stats_open_match'),
            icon: 'i-ph:arrow-square-out',
            onSelect: () => navigate(matchHref({ id: props.match?.id ?? props.game.matchIds[0]! })),
          },
        ]
      : []),
    ...(props.game.saves
      ? [
          {
            label: t('saves_export_recording'),
            icon: 'i-ph:export',
            disabled: companionBusy(),
            onSelect: props.onExport,
          },
          { label: t('saves_export_turn'), icon: 'i-ph:floppy-disk', onSelect: props.onExportTurn },
        ]
      : []),
    { label: t('saves_delete'), icon: 'i-ph:trash', tone: 'danger', onSelect: props.onDelete },
  ]
  return (
    <article class="cu-match-row client-save-row" data-result={result()?.kind} aria-label={title() || t('saves')}>
      <div class="cu-match-row-summary">
        <Show when={props.game.reviewId}>
          {id => (
            <A
              class="cu-match-row-link"
              href={`/games/local-${id()}`}
              aria-label={[title(), subtitle(), exactDate(time())].filter(Boolean).join(', ')}
            />
          )}
        </Show>
        <div class="cu-match-row-meta">
          <strong class="cu-match-row-result">{title()}</strong>
          <Show when={subtitle()}>
            <span class="cu-match-row-mode">{subtitle()}</span>
          </Show>
          <Show when={!props.game.playing}>
            <Tooltip content={exactDate(time())}>
              {trigger => (
                <time {...trigger} class="cu-muted" datetime={new Date(time()).toISOString()}>
                  {timeAgo(time())}
                </time>
              )}
            </Tooltip>
          </Show>
          <span class="cu-match-row-facts cu-muted">
            <Show when={props.game.turn != null}>
              <span class="cu-match-row-turns cu-num">
                <img src={gameIcon('ICON_TURN')} alt={t('stats_turn')} />
                {formatStatistic(props.game.turn)}
              </span>
            </Show>
            <Show when={map()}>{name => <span>{name()}</span>}</Show>
          </span>
        </div>
        <div class="cu-match-row-player">
          <Show
            when={own()}
            fallback={
              <Show when={self()?.leader}>
                {leader => (
                  <>
                    <LeaderPortrait leaderId={leaderIdForType(leader())} size={48} />
                    <span class="client-save-leader">{leaderNameForType(leader())}</span>
                  </>
                )}
              </Show>
            }
          >
            {player => (
              <>
                <LeaderPortrait leaderId={player().leaderId} version={props.match!.leaderDataVersion} size={48} />
                <div class="cu-match-row-player-text">
                  <RatingChange rating={player().rating} size="lg" />
                </div>
              </>
            )}
          </Show>
        </div>
        <div class="cu-match-row-build">
          <BuildStrip build={(own() && playerData(own()!).build) || props.game.build} />
        </div>
        <div class="cu-match-row-badges client-save-actions">
          {props.actions}
          <Show when={own()}>{player => <KeywordBadges keywords={playerData(player()).keywords} />}</Show>
        </div>
        <div class="cu-match-row-teams-anchor">
          <div class="cu-match-row-teams">
            <Show
              when={props.match}
              fallback={
                <For each={savedRoster(props.game)}>
                  {column => (
                    <ul data-dense={column.players.length > 4 || undefined}>
                      <For each={column.players}>
                        {player => <SavedPlayer player={player} self={player.slot === props.game.self} />}
                      </For>
                      <Show when={column.more > 0}>
                        <li class="cu-muted cu-num">+{formatStatistic(column.more)}</li>
                      </Show>
                    </ul>
                  )}
                </For>
              }
            >
              {match => (
                <For each={matchColumns(match())}>
                  {column => (
                    <ul data-dense={column.length > 4 || undefined}>
                      <For each={column}>
                        {player => (
                          <li>
                            <LeaderPortrait leaderId={player.leaderId} version={match().leaderDataVersion} size={20} />
                            <PlayerName player={player} avatar={false} strong={player.playerId === props.playerId} />
                          </li>
                        )}
                      </For>
                    </ul>
                  )}
                </For>
              )}
            </Show>
          </div>
        </div>
        <Show when={!props.game.playing} fallback={<span />}>
          <Menu label={t('saves_menu')} items={items()} />
        </Show>
      </div>
    </article>
  )
}

function SavedPlayer(props: { player: SavedGamePlayer; self: boolean }) {
  return (
    <li>
      <Show when={props.player.leader}>
        {leader => <LeaderPortrait leaderId={leaderIdForType(leader())} size={20} />}
      </Show>
      <span class="cu-player" data-strong={props.self || undefined}>
        <span class="cu-player-name">
          {props.player.name ?? (props.player.leader ? leaderNameForType(props.player.leader) : '')}
        </span>
      </span>
    </li>
  )
}

/** A column per team; free-for-all players fill two columns by placement. */
function matchColumns(match: PublicMatch) {
  const groups = matchTeams(match)
  if (groups.length === 2) return groups
  const players = groups.flat().slice(0, 8)
  return [players.slice(0, 4), players.slice(4)].filter(column => column.length)
}
