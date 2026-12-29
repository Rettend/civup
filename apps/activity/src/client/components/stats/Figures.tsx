import type { MatchRating } from '../../client/public-data'
import type { JSX } from '@solidjs/web'
import type { ParentProps } from 'solid-js'
import { For, Show } from 'solid-js'
import { t } from '../../client/i18n'
import { formatPercent, formatStatistic } from '../../client/StatisticsChart'
import { Tooltip } from '../ui/Tooltip'
import { ratingReady, signed, winRate } from './format'
import { LeaderPortrait } from './Identity'
import './stats.css'

/** Win rates are only coloured once the sample means something. */
export const MIN_COLOURED_SAMPLE = 10

function rateTone(rate: number | null, games: number) {
  if (rate == null || games < MIN_COLOURED_SAMPLE || rate === 50) return undefined
  return rate > 50 ? 'win' : 'loss'
}

/** "12W 8L (60%)" */
export function RecordText(props: { wins: number; games: number; hideRate?: boolean }) {
  const rate = () => winRate(props.wins, props.games)
  return (
    <span class="cu-record">
      <span>
        {formatStatistic(props.wins)}
        {t('stats_wins_short')} {formatStatistic(props.games - props.wins)}
        {t('stats_losses_short')}
      </span>
      <Show when={!props.hideRate && rate() != null}>
        <span class="cu-record-rate" data-tone={rateTone(rate(), props.games)}>
          {formatPercent(rate())}
        </span>
      </Show>
    </span>
  )
}

/** A value with a thin bar against a maximum. The number is always visible. */
export function StatBar(props: { value: number; max: number; label?: string; tone?: 'win' | 'loss' | 'accent' }) {
  const width = () => (props.max > 0 ? Math.max(0, Math.min(100, (props.value / props.max) * 100)) : 0)
  return (
    <span class="cu-stat-bar" data-tone={props.tone}>
      <span class="cu-stat-bar-value">{props.label ?? formatStatistic(props.value)}</span>
      <span class="cu-stat-bar-track" aria-hidden="true">
        <span style={{ width: `${width()}%` }} />
      </span>
    </span>
  )
}

export function WinRateBar(props: { wins: number; games: number }) {
  const rate = () => winRate(props.wins, props.games) ?? 0
  return (
    <span class="cu-stat-bar" data-tone={rateTone(rate(), props.games)}>
      <span class="cu-stat-bar-value">{formatPercent(rate())}</span>
      <span class="cu-stat-bar-track" aria-hidden="true">
        <span style={{ width: `${rate()}%` }} />
      </span>
    </span>
  )
}

/** Win rate as a ring with the percentage inside. */
export function WinRateRing(props: { wins: number; games: number; size?: number }) {
  const size = () => props.size ?? 64
  const rate = () => winRate(props.wins, props.games) ?? 0
  const radius = () => size() / 2 - 4
  const circumference = () => 2 * Math.PI * radius()
  return (
    <span class="cu-ring" style={{ width: `${size()}px`, height: `${size()}px` }}>
      <svg width={size()} height={size()} viewBox={`0 0 ${size()} ${size()}`} aria-hidden="true">
        <circle class="cu-ring-track" cx={size() / 2} cy={size() / 2} r={radius()} />
        <circle
          class="cu-ring-value"
          cx={size() / 2}
          cy={size() / 2}
          r={radius()}
          stroke-dasharray={`${(rate() / 100) * circumference()} ${circumference()}`}
          transform={`rotate(-90 ${size() / 2} ${size() / 2})`}
        />
      </svg>
      <span class="cu-ring-label cu-num">{formatPercent(rate())}</span>
    </span>
  )
}

/** Signed RP change. Pre-RP ratings show a plain muted number without a unit. */
export function RatingChange(props: { rating: MatchRating; size?: 'lg'; unit?: boolean }) {
  return (
    <Show when={ratingReady(props.rating) ? props.rating : null}>
      {rating => (
        <span
          class="cu-rating-change"
          data-size={props.size}
          data-tone={
            rating().system === 'rp' ? (rating().delta > 0 ? 'win' : rating().delta < 0 ? 'loss' : undefined) : 'legacy'
          }
        >
          {signed(rating().delta)}
          <Show when={rating().system === 'rp' && props.unit !== false}>
            <small> RP</small>
          </Show>
        </span>
      )}
    </Show>
  )
}

/** Banned leaders as portraits with a red slash. Names are in the tooltips. */
export function BanSquares(props: { leaderIds: readonly string[]; version?: string | null; size?: 24 | 32 }) {
  return (
    <Show when={props.leaderIds.length}>
      <div class="cu-bans" role="list" aria-label={t('bans')}>
        <For each={props.leaderIds}>
          {leaderId => (
            <span role="listitem">
              <LeaderPortrait leaderId={leaderId} version={props.version} size={props.size ?? 24} banned />
            </span>
          )}
        </For>
      </div>
    </Show>
  )
}

/** Recent results as win/loss squares, newest first. */
export function FormSquares(props: { results: readonly ('win' | 'loss')[] }) {
  const wins = () => props.results.filter(result => result === 'win').length
  return (
    <span
      class="cu-form"
      role="img"
      aria-label={`${formatStatistic(wins())}${t('stats_wins_short')} ${formatStatistic(props.results.length - wins())}${t('stats_losses_short')}`}
    >
      <For each={props.results}>{result => <span data-tone={result} />}</For>
    </span>
  )
}

export function Panel(
  props: ParentProps<{ title?: JSX.Element; actions?: JSX.Element; class?: string; flush?: boolean }>,
) {
  return (
    <section class={['cu-panel', props.class]}>
      <Show when={props.title || props.actions}>
        <header class="cu-panel-header">
          <h2>{props.title}</h2>
          <Show when={props.actions}>
            <div class="cu-panel-actions">{props.actions}</div>
          </Show>
        </header>
      </Show>
      <div class="cu-panel-body" data-flush={props.flush || undefined}>
        {props.children}
      </div>
    </section>
  )
}

/** An info icon whose tooltip holds an explanation that would otherwise be a paragraph on the page. */
export function InfoTip(props: { text: string }) {
  return (
    <Tooltip content={props.text}>
      {trigger => <span {...trigger} class="cu-info i-ph:info" role="img" aria-label={props.text} tabindex="0" />}
    </Tooltip>
  )
}

export function Skeleton(props: { width?: string; height: number; round?: boolean }) {
  return (
    <span
      class="cu-skeleton"
      data-round={props.round || undefined}
      style={{ width: props.width ?? '100%', height: `${props.height}px` }}
      aria-hidden="true"
    />
  )
}

/** Placeholder rows with the final row height so the page doesn't jump. */
export function SkeletonRows(props: { count: number; height: number }) {
  return (
    <div class="cu-skeleton-rows" role="status" aria-label={t('loading')}>
      <For each={Array.from({ length: props.count })}>{() => <Skeleton height={props.height} />}</For>
    </div>
  )
}
