import type { PlayerIdentity, PublicMatch } from '../../client/public-data'
import type { PlayerSummary } from './context'
import type { RankInfo } from './rank-map'
import type { JSX } from '@solidjs/web'
import { For, Show } from 'solid-js'
import { t } from '../../client/i18n'
import { A } from '../../client/Link'
import { formatPercent, formatStatistic } from '../../client/StatisticsChart'
import { Tooltip } from '../ui/Tooltip'
import { TagBadges } from './Badge'
import { useStatsData } from './context'
import { FormSquares } from './Figures'
import { leaderInfo, winRate } from './format'
import { HoverPopover } from './HoverPopover'
import { Portrait, PortraitImage } from './Portrait'
import { RankEmblem } from './Rank'
import { ladderName } from './rank-map'
import './stats.css'

export function profileHref(playerId: string, tab?: string, query = '') {
  return `/p/${encodeURIComponent(playerId)}${tab ? `/${tab}` : ''}${query}`
}

export function PlayerAvatar(props: {
  player: Pick<PlayerIdentity, 'displayName' | 'avatarUrl'>
  size?: 20 | 32 | 72
}) {
  const size = () => props.size ?? 20
  return (
    <Show
      when={props.player.avatarUrl}
      fallback={
        <span class="cu-avatar" data-size={size()} aria-hidden="true">
          {[...props.player.displayName][0]?.toLocaleUpperCase()}
        </span>
      }
    >
      <img
        class="cu-avatar"
        data-size={size()}
        src={props.player.avatarUrl!}
        alt=""
        loading="lazy"
        referrerpolicy="no-referrer"
      />
    </Show>
  )
}

/** Leader portrait that opens the leader page. */
export function LeaderPortrait(props: {
  leaderId: string | null
  version?: PublicMatch['leaderDataVersion'] | string | null
  size: 20 | 24 | 32 | 48 | 64
  href?: string
  banned?: boolean
  /** Inside hover cards, which cannot hold links. */
  plain?: boolean
}) {
  const leader = () => leaderInfo(props.leaderId, props.version)
  const name = () => leader()?.name ?? props.leaderId ?? ''
  const label = () => (props.banned ? `${t('stats_banned')}: ${name()}` : name())
  return (
    <Show when={props.leaderId}>
      <Show
        when={!props.plain}
        fallback={
          <Portrait
            name={name()}
            portraitUrl={leader()?.portraitUrl}
            size={props.size}
            label={label()}
            banned={props.banned}
          />
        }
      >
        <Tooltip content={label()}>
          {trigger => (
            <A
              {...trigger}
              class="cu-portrait"
              data-size={props.size}
              data-banned={props.banned || undefined}
              href={props.href ?? `/leaders/${encodeURIComponent(props.leaderId!)}`}
              aria-label={label()}
            >
              <PortraitImage name={name()} portraitUrl={leader()?.portraitUrl} />
            </A>
          )}
        </Tooltip>
      </Show>
    </Show>
  )
}

/** Player link with avatar, optional rank emblem and the hover card when its facts are known. */
export function PlayerName(props: {
  player: PlayerIdentity
  avatar?: 20 | 32 | false
  rank?: RankInfo | null
  strong?: boolean
  query?: string
  class?: string
  /** Opens the hover card to the right, so the names below stay free. */
  cardBeside?: boolean
}) {
  return (
    <span class={['cu-player', props.class]} data-strong={props.strong || undefined}>
      <PlayerHoverCard player={props.player} beside={props.cardBeside}>
        <A class="cu-player-link" href={profileHref(props.player.playerId, undefined, props.query)}>
          <Show when={props.avatar !== false}>
            <PlayerAvatar player={props.player} size={props.avatar || 20} />
          </Show>
          <span class="cu-player-name">{props.player.displayName}</span>
        </A>
      </PlayerHoverCard>
      <Show when={props.rank?.tier}>
        <RankEmblem tier={props.rank!.tier} label={props.rank!.label} size={14} />
      </Show>
    </span>
  )
}

/**
 * Wraps the name in a hover card when the page can provide the player's facts. A page that loads them on
 * demand (`requestSummary`) always gets the wrapper, so the pointer or focus can start the load; the card
 * opens once the facts are there.
 */
export function PlayerHoverCard(props: { player: PlayerIdentity; beside?: boolean; children: JSX.Element }) {
  const data = useStatsData()
  const summary = () => data.summary?.(props.player.playerId) ?? null
  const available = () => !!data.requestSummary || !!summary()
  return (
    <Show when={available()} fallback={props.children}>
      <HoverCard
        summary={summary()}
        player={props.player}
        beside={props.beside}
        onIntent={() => data.requestSummary?.(props.player.playerId)}
      >
        {props.children}
      </HoverCard>
    </Show>
  )
}

function HoverCard(props: {
  player: PlayerIdentity
  summary: PlayerSummary | null
  beside?: boolean
  onIntent: () => void
  children: JSX.Element
}) {
  return (
    <HoverPopover
      enabled={!!props.summary}
      onIntent={props.onIntent}
      side={props.beside ? 'right' : undefined}
      beside={props.beside}
      content={() => (
        <Show when={props.summary}>{summary => <HoverCardBody player={props.player} summary={summary()} />}</Show>
      )}
    >
      {props.children}
    </HoverPopover>
  )
}

function HoverCardBody(props: { player: PlayerIdentity; summary: PlayerSummary }) {
  return (
    <>
      <div class="cu-hover-card-head">
        <PlayerAvatar player={props.player} size={32} />
        <div>
          <strong>{props.player.displayName}</strong>
          <Show when={props.summary.username}>
            <span class="cu-muted">@{props.summary.username}</span>
          </Show>
        </div>
      </div>
      <Show when={props.summary.tags?.length}>
        <TagBadges tags={props.summary.tags} />
      </Show>
      <Show when={props.summary.ranks.length}>
        <ul class="cu-hover-card-ranks">
          <For each={props.summary.ranks}>
            {rank => (
              <li>
                <span class="cu-muted">{ladderName(rank.mode)}</span>
                <RankEmblem
                  tier={rank.tier}
                  champion={rank.champion}
                  label={rank.champion ? t('stats_champion') : rank.label}
                  showLabel
                />
                <Show when={rank.rating != null}>
                  <span class="cu-num">{formatStatistic(rank.rating)} RP</span>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show when={props.summary.recent.length}>
        <FormSquares results={props.summary.recent} />
      </Show>
      <Show when={props.summary.leaders.length}>
        <ul class="cu-hover-card-leaders">
          <For each={props.summary.leaders.slice(0, 3)}>
            {leader => (
              <li>
                <LeaderPortrait leaderId={leader.leaderId} size={20} plain />
                <span class="cu-num">
                  {formatStatistic(leader.games)} {t('stats_games_short')}
                </span>
                <span class="cu-num cu-muted">{formatPercent(winRate(leader.wins, leader.games))}</span>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </>
  )
}
