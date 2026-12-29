import { Show } from 'solid-js'
import { resolveAssetUrl } from '../../lib/asset-url'
import { Tooltip } from '../ui/Tooltip'
import { CIV_ICON_FILES } from './civ-icon-manifest'
import './icons.css'

/** Game art by its Civ VI icon name, such as ICON_DISTRICT_CAMPUS or ICON_UNIT_SETTLER. */
export function civIconUrl(id: string) {
  const path = id.startsWith('/')
    ? id
    : ((CIV_ICON_FILES as Record<string, string>)[id] ?? `/assets/bbg/icons/${id}.webp`)
  return resolveAssetUrl(path) ?? path
}

export const YIELDS = {
  food: 'ICON_FOOD',
  production: 'ICON_PRODUCTION',
  gold: 'ICON_GOLD',
  science: 'ICON_SCIENCE',
  culture: 'ICON_CULTURE',
  faith: 'ICON_FAITH',
  tourism: 'ICON_TOURISM',
  favor: 'ICON_FAVOR',
  population: 'ICON_CITIZEN',
  cities: 'ICON_CAPITAL',
  housing: 'ICON_HOUSING',
  amenities: 'ICON_AMENITIES',
  power: 'ICON_POWER',
  strength: 'ICON_STRENGTH',
  techs: 'ICON_TECHBOOSTED',
  civics: 'ICON_CIVICBOOSTED',
  greatPeople: 'ICON_GREATPERSON',
  envoys: 'ICON_ENVOY',
  tradeRoutes: 'ICON_TRADEROUTE',
  goldenAge: 'ICON_GLORY_GOLDEN_AGE',
  normalAge: 'ICON_GLORY_NORMAL_AGE',
  turn: 'ICON_TURN',
} as const
export type YieldKind = keyof typeof YIELDS

/**
 * One Civ icon. `label` names it for screen readers and, when `tip` is set, in a tooltip; leave `tip` off when the
 * name is already written next to it.
 */
export function CivIcon(props: {
  id: string
  size?: number
  label?: string
  tip?: boolean
  round?: boolean
  class?: string
}) {
  const image = (extra: Record<string, unknown> = {}) => (
    <img
      {...extra}
      class={['cu-civ-icon', props.class]}
      data-round={props.round || undefined}
      src={civIconUrl(props.id)}
      alt={props.label ?? ''}
      width={props.size ?? 20}
      height={props.size ?? 20}
      style={{ '--cu-icon-size': `${props.size ?? 20}px` }}
      loading="lazy"
      draggable="false"
    />
  )
  return (
    <Show when={props.tip && props.label} fallback={image()}>
      <Tooltip content={props.label}>{trigger => image({ ...trigger, tabindex: 0 })}</Tooltip>
    </Show>
  )
}

export function YieldIcon(props: { kind: YieldKind; size?: number; label?: string; tip?: boolean }) {
  return <CivIcon id={YIELDS[props.kind]} size={props.size ?? 16} label={props.label} tip={props.tip} />
}
