import type { PlayerIdentity } from '../../client/public-data'
import type { ScoutingView } from '../../client/scouting'
import type { PublicPlayerSummary } from '@civup/session/public-statistics'
import { For, Show } from 'solid-js'
import { t } from '../../client/i18n'
import { A } from '../../client/Link'
import { scoutingView, useScouting } from '../../client/scouting'
import { formatPercent, formatStatistic } from '../../client/StatisticsChart'
import { TagBadges } from './Badge'
import { FormSquares, Panel, RecordText, Skeleton } from './Figures'
import { winRate } from './format'
import { LeaderPortrait, PlayerAvatar, profileHref } from './Identity'
import { RankEmblem } from './Rank'
import { ladderName } from './rank-map'
import './stats.css'

/** Rank emblem and label on this ladder, then RP. Nothing while the player has no rank here or RP is hidden. */
export function ScoutingRank(props: { card: PublicPlayerSummary; color?: string | null }) {
  return (
    <Show when={props.card.rank}>
      {rank => (
        <span class="cu-scout-rank">
          <RankEmblem tier={rank().tier} label={rank().label} color={props.color} size={14} showLabel />
          <Show when={rank().system === 'rp' && rank().rating != null}>
            <span class="cu-num cu-muted">{formatStatistic(rank().rating)} RP</span>
          </Show>
        </span>
      )}
    </Show>
  )
}

/** Top leaders on this ladder: portrait, win rate and games. */
export function ScoutingLeaders(props: { card: PublicPlayerSummary; plain?: boolean }) {
  return (
    <Show when={props.card.leaders.length}>
      <ul class="cu-scout-leaders">
        <For each={props.card.leaders.slice(0, 3)}>
          {leader => (
            <li>
              <LeaderPortrait leaderId={leader.leaderId} size={24} plain={props.plain} />
              <span class="cu-scout-leader-figures">
                <span class="cu-num">{formatPercent(winRate(leader.wins, leader.games))}</span>
                <span class="cu-num cu-muted">
                  {formatStatistic(leader.games)} {t('stats_games_short')}
                </span>
              </span>
            </li>
          )}
        </For>
      </ul>
    </Show>
  )
}

/** Season record and the last 10 results. */
export function ScoutingForm(props: { card: PublicPlayerSummary }) {
  return (
    <span class="cu-scout-form">
      <RecordText wins={props.card.record.wins} games={props.card.record.games} />
      <Show when={props.card.recent.length}>
        <FormSquares results={props.card.recent.map(result => result.result)} />
      </Show>
    </span>
  )
}

const noGames = () => <span class="cu-scout-empty">{t('scouting_no_games')}</span>

/** The full card: who, rank and RP, season record and form, top leaders and tags. `plain` drops links for hover cards. */
export function ScoutingCard(props: {
  player: PlayerIdentity
  view: ScoutingView
  plain?: boolean
  class?: string
  /** The server's live role color for the card's rank; null for neutral. Leave out to use the emblem's own color. */
  rankColor?: string | null
}) {
  const card = () => (props.view.kind === 'card' ? props.view.card : null)
  return (
    <div class={['cu-scout-card', props.class]}>
      <div class="cu-scout-card-head">
        <Show
          when={!props.plain}
          fallback={
            <>
              <PlayerAvatar player={props.player} size={32} />
              <strong class="cu-scout-card-name">{props.player.displayName}</strong>
            </>
          }
        >
          {/* The card already shows what the name's hover card would. */}
          <span class="cu-player" data-strong>
            <A class="cu-player-link" href={profileHref(props.player.playerId)}>
              <PlayerAvatar player={props.player} size={32} />
              <span class="cu-player-name">{props.player.displayName}</span>
            </A>
          </span>
        </Show>
        <Show when={card()}>{value => <ScoutingRank card={value()} color={props.rankColor} />}</Show>
      </div>
      <Show when={props.view.kind === 'loading'}>
        <Skeleton height={14} width="70%" />
        <Skeleton height={24} />
      </Show>
      <Show when={props.view.kind === 'empty' || (card() && card()!.record.games === 0)}>{noGames()}</Show>
      <Show when={card()?.record.games ? card() : null}>
        {value => (
          <>
            <ScoutingForm card={value()} />
            <ScoutingLeaders card={value()} plain={props.plain} />
          </>
        )}
      </Show>
      <Show when={card()?.tags.length}>
        <TagBadges tags={card()!.tags} limit={3} />
      </Show>
    </div>
  )
}

/** Every player's card, grouped by team when there are teams. */
export function ScoutingRoster(props: { players: readonly (PlayerIdentity & { team: number | null })[] }) {
  const scouting = useScouting()
  const teams = () => {
    const groups = new Map<number | null, PlayerIdentity[]>()
    for (const player of props.players) groups.set(player.team, [...(groups.get(player.team) ?? []), player])
    return [...groups.entries()].sort(([a], [b]) => (a ?? -1) - (b ?? -1))
  }
  return (
    <div class="cu-scout-roster">
      <For each={teams()}>
        {([team, players]) => (
          <section class="cu-scout-team">
            <Show when={team != null}>
              <h3>
                {t('stats_team')} {team! + 1}
              </h3>
            </Show>
            <div class="cu-scout-grid">
              <For each={players}>
                {player => <ScoutingCard player={player} view={scoutingView(scouting, player.playerId)} />}
              </For>
            </div>
          </section>
        )}
      </For>
    </div>
  )
}

/** The Players panel of a match: every player's card, headed by the ladder and season they describe. */
export function ScoutingPlayersPanel(props: { players: readonly (PlayerIdentity & { team: number | null })[] }) {
  const scouting = useScouting()
  const heading = () =>
    [scouting?.ladder() ? ladderName(scouting.ladder()!) : null, scouting?.season()?.label].filter(Boolean).join(', ')
  return (
    <Panel title={t('players')} actions={heading() && <span class="cu-muted">{heading()}</span>} class="cu-scout-panel">
      <ScoutingRoster players={props.players} />
    </Panel>
  )
}
