import { Show } from 'solid-js'
import { t } from '../../client/i18n'
import { Tooltip } from '../ui/Tooltip'
import { rankEmblem, UNRANKED_COLOR } from './rank-map'
import './stats.css'

/** Rank icon in its colour, optionally with the server's label ("Gladiator II"). */
export function RankEmblem(props: {
  tier: string | null | undefined
  label?: string | null
  /** The server's live role color; null for neutral. Leave out to use the emblem's own color. */
  color?: string | null
  champion?: boolean
  size?: number
  showLabel?: boolean
}) {
  const emblem = () => rankEmblem(props.champion ? 'champion' : props.tier)
  const label = () => props.label || (emblem() ? null : t('stats_unranked'))
  const icon = () => (
    <Show when={emblem()}>
      {value => (
        <span
          class={['cu-rank-icon', value().icon]}
          style={{
            'color': props.color === undefined ? value().color : (props.color ?? UNRANKED_COLOR),
            '--cu-rank-size': `${props.size ?? 16}px`,
          }}
          aria-hidden="true"
        />
      )}
    </Show>
  )
  return (
    <Show
      when={props.showLabel}
      fallback={
        <Show when={emblem()}>
          <Tooltip content={label() ?? ''} disabled={!label()}>
            {trigger => (
              <span {...trigger} class="cu-rank" role="img" aria-label={label() ?? undefined} tabindex="0">
                {icon()}
              </span>
            )}
          </Tooltip>
        </Show>
      }
    >
      <span class="cu-rank" style={{ color: emblem() ? undefined : UNRANKED_COLOR }}>
        {icon()}
        <span class="cu-rank-label">{label()}</span>
      </span>
    </Show>
  )
}
