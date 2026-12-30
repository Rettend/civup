import type { CivupPaceDistrict } from '@civup/analyzer/pace'
import { Show } from 'solid-js'
import { districtType } from '../components/stats/game-types'
import { CivIcon } from '../components/viz'
import { t } from './i18n'
import { districtFamily } from './pace-review'
import { districtIcon } from './PaceReview'
import { metricLabel } from './statistics-labels'

export const districtName = (type: number) =>
  (districtType(type) ?? districtType(`DISTRICT_${districtFamily(type)}`))?.name ?? metricLabel('districtsBuilt')

export function iconOf(type: number) {
  const own = districtIcon(type)
  return own === 'ICON_DISTRICT' ? districtIcon(`DISTRICT_${districtFamily(type)}`) : own
}

/** One district, with a tag at the corner when it was discounted. */
export function DistrictIcon(props: { district: Pick<CivupPaceDistrict, 'type' | 'discounted'>; size?: number }) {
  return (
    <span class="ds-icon">
      <CivIcon id={iconOf(props.district.type)} size={props.size ?? 24} label={districtName(props.district.type)} />
      <Show when={props.district.discounted}>
        <span class="ds-tag i-ph:tag-fill" role="img" aria-label={t('stats_districts_discounted')} />
      </Show>
    </span>
  )
}

export function DiscountCount(props: { count: number }) {
  return (
    <Show when={props.count}>
      <span class="pg-discount">
        <span class="i-ph:tag-fill" role="img" aria-label={t('stats_districts_discounted')} />
        {props.count}
      </span>
    </Show>
  )
}
