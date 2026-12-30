import type { PlayerIdentity } from '../../client/public-data'
import type { PublicExpectedRecord, PublicLeaderTier } from '@civup/session/public-statistics'
import type { JSX } from '@solidjs/web'
import { For, Show } from 'solid-js'
import { t } from '../../client/i18n'
import { A } from '../../client/Link'
import { formatPercent, formatStatistic } from '../../client/StatisticsChart'
import { DeltaChip, deltaTone, RefBar } from '../viz/Figures'
import { MIN_COLOURED_SAMPLE, Panel, Skeleton, SkeletonRows } from './Figures'
import { leaderInfo, winRate } from './format'
import { LeaderPortrait, PlayerAvatar, profileHref } from './Identity'
import './stats.css'

const tone = (delta: number, games: number) => (games < MIN_COLOURED_SAMPLE ? 'even' : deltaTone(delta, true, 0.5))

/** Percentage points above or below the expected rate, grey for small samples. */
export function ExpectedChip(props: { delta: number; games: number }) {
  return <DeltaChip value={Math.round(props.delta)} tone={tone(props.delta, props.games)} />
}

/** Win rate, a bar with a tick at the expected rate, and the difference. */
export function RateCell(props: { wins: number; games: number; expected?: number | null; delta: number | null }) {
  const rate = () => winRate(props.wins, props.games) ?? 0
  return (
    <span class="cu-rate" data-plain={props.delta == null || undefined}>
      <span class="cu-rate-value cu-num">{formatPercent(rate())}</span>
      <RefBar
        value={rate()}
        median={props.expected ?? 50}
        max={100}
        tone={props.delta == null ? 'even' : tone(props.delta, props.games)}
      />
      <Show when={props.delta != null}>
        <ExpectedChip delta={props.delta!} games={props.games} />
      </Show>
    </span>
  )
}

export function TierBadge(props: { tier: PublicLeaderTier | null }) {
  return (
    <span class="cu-tier-badge" data-tier={props.tier ?? undefined}>
      {props.tier ?? '–'}
    </span>
  )
}

export function SortHeader(props: { active: boolean; onSort: () => void; left?: boolean; children: JSX.Element }) {
  return (
    <th scope="col" class={props.left ? undefined : 'cu-num'} aria-sort={props.active ? 'descending' : 'none'}>
      <button type="button" class="cu-sort" onClick={() => props.onSort()}>
        {props.children}
        <span class={props.active ? 'i-ph:caret-down-fill' : 'i-ph:caret-down'} aria-hidden="true" />
      </button>
    </th>
  )
}

/** One leader, a pair of leaders, or a player, with the record in those games. */
export interface MatchupRow {
  record: PublicExpectedRecord
  leaderIds?: string[]
  player?: PlayerIdentity
  href?: string
}

const SHOWN = 5

/** The rows with the biggest difference in one direction. Rows without a difference belong to neither side. */
export function strongest<T extends { record: PublicExpectedRecord }>(rows: readonly T[], side: 'best' | 'worst'): T[] {
  const sign = side === 'best' ? 1 : -1
  return rows
    .filter(row => Math.round(row.record.delta) * sign > 0)
    .sort((a, b) => (b.record.delta - a.record.delta) * sign || b.record.games - a.record.games)
    .slice(0, SHOWN)
}

/** Side-by-side lists. A list without rows is left out. */
export function MatchupPanels(props: { panels: { title: string; rows: MatchupRow[] }[] }) {
  const shown = () => props.panels.filter(panel => panel.rows.length)
  return (
    <Show when={shown().length}>
      <div class="cu-matchups">
        <For each={shown()}>
          {panel => (
            <Panel title={panel.title} flush>
              <ul class="cu-matchup-list">
                <For each={panel.rows}>{row => <Matchup row={row} />}</For>
              </ul>
            </Panel>
          )}
        </For>
      </div>
    </Show>
  )
}

export function MatchupsSkeleton() {
  return (
    <div class="cu-matchups">
      <For each={[0, 1, 2]}>
        {() => (
          <Panel title={<Skeleton width="110px" height={16} />}>
            <SkeletonRows count={5} height={47} />
          </Panel>
        )}
      </For>
    </div>
  )
}

function Matchup(props: { row: MatchupRow }) {
  const leaders = () => props.row.leaderIds ?? []
  const record = () => props.row.record
  const href = () =>
    props.row.href ??
    (props.row.player ? profileHref(props.row.player.playerId) : `/leaders/${encodeURIComponent(leaders()[0] ?? '')}`)
  return (
    <li>
      <A href={href()}>
        <span class="cu-matchup-faces">
          <Show when={props.row.player}>{player => <PlayerAvatar player={player()} size={32} />}</Show>
          <For each={leaders()}>{id => <LeaderPortrait leaderId={id} size={32} plain />}</For>
        </span>
        <span class="cu-matchup-name">
          <Show when={props.row.player}>{player => <span>{player().displayName}</span>}</Show>
          <For each={leaders()}>{id => <span>{leaderInfo(id)?.name ?? id}</span>}</For>
        </span>
        <span class="cu-matchup-rate cu-num">{formatPercent(winRate(record().wins, record().games))}</span>
        <ExpectedChip delta={record().delta} games={record().games} />
        <RefBar
          value={winRate(record().wins, record().games) ?? 0}
          median={record().expectedRate ?? 50}
          max={100}
          tone={tone(record().delta, record().games)}
        />
        <span class="cu-matchup-games cu-num">
          {formatStatistic(record().games)} {t('stats_games_short')}
        </span>
      </A>
    </li>
  )
}
