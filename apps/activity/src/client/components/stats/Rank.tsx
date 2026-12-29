import type { PlayerProfile } from '../../client/public-data'
import { Show } from 'solid-js'
import { t } from '../../client/i18n'
import { formatStatistic } from '../../client/StatisticsChart'
import { resolveAssetUrl } from '../../lib/asset-url'
import { RecordText } from './Figures'
import { ladderName, rankCrestUrl, rankEmblem, UNRANKED_COLOR } from './rank-map'
import './stats.css'

export { RankEmblem } from './RankEmblem'

/** The large sculpted emblem for a tier; unranked is a plain disc. */
export function RankCrest(props: {
  tier: string | null | undefined
  label?: string | null
  champion?: boolean
  size?: number
}) {
  const crest = () => rankCrestUrl(props.champion ? 'champion' : props.tier)
  return (
    <span
      class="cu-rank-crest"
      data-unranked={crest() ? undefined : true}
      style={{ '--cu-crest-size': `${props.size ?? 64}px`, '--cu-crest-color': UNRANKED_COLOR }}
      role="img"
      aria-label={props.label || (crest() ? undefined : t('stats_unranked'))}
    >
      <Show when={crest()} fallback={<span class="cu-rank-icon i-ph:minus" aria-hidden="true" />}>
        {url => <img src={resolveAssetUrl(url())} alt="" draggable="false" />}
      </Show>
    </span>
  )
}

export type RatingRow = PlayerProfile['ratings'][number]

/** One ladder: emblem, rank, RP, record and, when known, the season peak. */
export function RankCard(props: {
  row: RatingRow
  ratingsReady: boolean
  rankingsReady: boolean
  peak?: number | null
  selected?: boolean
  onSelect?: () => void
}) {
  const rated = () => props.ratingsReady && props.row.rating != null
  const emblem = () => rankEmblem(props.row.champion ? 'champion' : props.row.tier)
  const content = () => (
    <>
      <span class="cu-rank-card-emblem" data-unranked={!emblem() || undefined}>
        <Show when={emblem()} fallback={<span class="i-ph:minus" aria-hidden="true" />}>
          {value => <span class={['cu-rank-icon', value().icon]} style={{ color: value().color }} aria-hidden="true" />}
        </Show>
      </span>
      <span class="cu-rank-card-main">
        <span class="cu-rank-card-top">
          <span class="cu-rank-card-mode">{ladderName(props.row.mode)}</span>
          <Show when={props.rankingsReady && props.row.rank != null}>
            <span class="cu-muted">#{formatStatistic(props.row.rank)}</span>
          </Show>
        </span>
        <span class="cu-rank-card-label" style={{ color: emblem() ? undefined : UNRANKED_COLOR }}>
          {props.row.champion ? t('stats_champion') : props.row.label || t('stats_unranked')}
        </span>
        <RecordText wins={props.row.wins} games={props.row.games} />
      </span>
      <span class="cu-rank-card-side">
        <Show when={rated()}>
          <span class="cu-rank-card-rating" data-legacy={props.row.system === 'legacy' || undefined}>
            {formatStatistic(props.row.rating)}
            <Show when={props.row.system === 'rp'}>
              <small> RP</small>
            </Show>
          </span>
        </Show>
        <Show when={rated() && props.peak != null}>
          <span class="cu-muted">
            {t('stats_peak')} {formatStatistic(props.peak)}
          </span>
        </Show>
      </span>
    </>
  )
  return (
    <Show when={props.onSelect} fallback={<div class="cu-rank-card">{content()}</div>}>
      <button
        type="button"
        class="cu-rank-card"
        aria-pressed={props.selected ? 'true' : 'false'}
        onClick={() => props.onSelect?.()}
      >
        {content()}
      </button>
    </Show>
  )
}
