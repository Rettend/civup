import type { AnalysisSubject, AnalysisView } from './analysis-view'
import type { CivupPaceDistrict } from '@civup/analyzer/pace'
import { createMemo, For, Show } from 'solid-js'
import { Tooltip } from '../components/ui/Tooltip'
import { CivIcon } from '../components/viz'
import { discountShare, discountStory, placedDistricts } from './discount-story'
import { DiscountTimeline } from './DiscountTimeline'
import { DiscountCount, DistrictIcon, districtName, iconOf } from './DistrictIcon'
import { t } from './i18n'
import { DISTRICT_TIMINGS, districtFamily } from './pace-review'
import { completedDistricts, playerGroups, Who } from './PaceReview'
import { PlayerButtons } from './PlayerButtons'

const FAMILIES: (string | null)[] = Object.values(DISTRICT_TIMINGS)
const FIRST_COUNT = 6
const CITY_HEADINGS = [
  () => t('stats_districts_capital'),
  () => t('stats_districts_second_city'),
  () => t('stats_districts_third_city'),
  () => t('stats_districts_fourth_city'),
  () => t('stats_districts_later_cities'),
]

/** One entry per kind in a fixed order, with unique districts in the place of the one they replace. */
function byKind(districts: CivupPaceDistrict[]) {
  const kinds = Map.groupBy(districts, district => districtFamily(district.type) ?? String(district.type))
  const place = (kind: string) => (FAMILIES.includes(kind) ? FAMILIES.indexOf(kind) : FAMILIES.length)
  return [...kinds].sort(([a], [b]) => place(a) - place(b)).map(([, built]) => built)
}

function districtRow(view: AnalysisView, subject: AnalysisSubject, startsTeam: boolean) {
  const placed: readonly CivupPaceDistrict[] = placedDistricts(view, subject) ?? completedDistricts(view, subject)
  const built = placed.filter(finished).sort((a, b) => a.built! - b.built!)
  const later = byKind(placed.filter(district => district.city != null && district.city > 4))
  return {
    subject,
    startsTeam,
    built,
    kinds: byKind(built),
    discounted: discounts(built),
    share: discountShare(placed),
    placed,
    cities: [1, 2, 3, 4].map(city =>
      placed.filter(district => district.city === city).sort((a, b) => a.placed - b.placed),
    ),
    later: later
      .flatMap(kind => [kind.filter(finished), kind.filter(district => !finished(district))])
      .filter(kind => kind.length),
  }
}

const finished = (district: CivupPaceDistrict) => district.built != null
const discounts = (districts: CivupPaceDistrict[]) => districts.filter(district => district.discounted).length

function TurnOf(props: { district: CivupPaceDistrict }) {
  return (
    <>
      {finished(props.district) ? '' : `${t('stats_districts_placed')} `}T
      {props.district.built ?? props.district.placed}
    </>
  )
}

function DistrictTip(props: { district: CivupPaceDistrict }) {
  return (
    <span class="ds-tip cu-num">
      <span>
        <strong>{districtName(props.district.type)}</strong>
        <span>
          <TurnOf district={props.district} />
        </span>
      </span>
      <Show when={props.district.discounted}>
        <span class="pg-discount">{t('stats_districts_discounted')}</span>
      </Show>
    </span>
  )
}

function LaterKind(props: { districts: CivupPaceDistrict[] }) {
  const name = () => districtName(props.districts[0]!.type)
  return (
    <Tooltip
      content={
        <span class="ds-tip cu-num">
          <strong>{name()}</strong>
          <For each={props.districts}>
            {district => (
              <span>
                <span>{t('stats_districts_city', { number: String(district.city) })}</span>
                <span>
                  <Show when={district.discounted}>
                    <span
                      class="pg-discount i-ph:tag-fill"
                      role="img"
                      aria-label={t('stats_districts_discounted')}
                    />{' '}
                  </Show>
                  <TurnOf district={district} />
                </span>
              </span>
            )}
          </For>
        </span>
      }
    >
      {trigger => (
        <span
          {...trigger}
          tabindex={0}
          class="ds-kind cu-num"
          data-unfinished={!finished(props.districts[0]!) || undefined}
        >
          <CivIcon id={iconOf(props.districts[0]!.type)} size={24} label={name()} />
          {props.districts.length}
          <DiscountCount count={discounts(props.districts)} />
        </span>
      )}
    </Tooltip>
  )
}

/** The first districts and all of them side by side, then what each city built. */
export function DistrictSections(props: {
  view: AnalysisView
  you: AnalysisSubject | null
  update: (value: Record<string, string | undefined>) => void
}) {
  const rows = createMemo(() =>
    playerGroups(props.view, props.you).flatMap((group, team) =>
      group.subjects.map((subject, index) => districtRow(props.view, subject, team > 0 && index === 0)),
    ),
  )
  const story = createMemo(() => discountStory(props.view, props.you))
  const share = (subject: AnalysisSubject) => {
    const known = rows().find(row => row.subject === subject)?.share
    if (!known) return null
    return {
      label: t('stats_discounts_placed', { count: String(known.discounted), total: String(known.placed) }),
      content: (
        <span class="ds-share cu-num">
          <span class="i-ph:tag-fill" aria-hidden="true" />
          {`${known.discounted}/${known.placed}`}
        </span>
      ),
    }
  }
  const rowProps = (row: ReturnType<typeof rows>[number]) => ({
    'class': 'ds-row',
    'role': 'row' as const,
    'data-you': row.subject.key === props.you?.key || undefined,
    'data-team-start': row.startsTeam || undefined,
  })
  return (
    <Show when={rows().some(row => row.built.length)}>
      <div class="ds-pair" style={{ '--ds-rows': rows().length + 1 }}>
        <section class="pg-card ds-card">
          <h4>{t('stats_districts_first')}</h4>
          <div class="ds-table" role="table" aria-label={t('stats_districts_first')}>
            <For each={rows()}>
              {row => (
                <div {...rowProps(row)}>
                  <Who subject={row.subject} />
                  <span class="ds-first" role="cell">
                    <For each={row.built.slice(0, FIRST_COUNT)}>
                      {district => (
                        <span class="ds-turned cu-num">
                          <Tooltip content={<DistrictTip district={district} />}>
                            {trigger => (
                              <span {...trigger} tabindex={0}>
                                <DistrictIcon district={district} />
                              </span>
                            )}
                          </Tooltip>
                          <span>T{district.built}</span>
                        </span>
                      )}
                    </For>
                  </span>
                </div>
              )}
            </For>
          </div>
        </section>
        <section class="pg-card ds-card ds-totals" data-crowded={rows().some(row => row.kinds.length > 6) || undefined}>
          <h4>{t('stats_districts_all')}</h4>
          <div class="ds-table" role="table" aria-label={t('stats_districts_all')}>
            <For each={rows()}>
              {row => (
                <div {...rowProps(row)}>
                  <Who subject={row.subject} />
                  <span class="ds-total cu-num" role="cell">
                    <strong>{row.built.length}</strong>
                    <Show when={row.discounted}>
                      <Tooltip
                        content={t('stats_discounts_finished', {
                          count: String(row.discounted),
                          total: String(row.built.length),
                        })}
                      >
                        {trigger => (
                          <span {...trigger} tabindex={0} class="pg-discount">
                            <span class="i-ph:tag-fill" role="img" aria-label={t('stats_districts_discounted')} />
                            {row.discounted}
                          </span>
                        )}
                      </Tooltip>
                    </Show>
                  </span>
                  <span class="ds-kinds" role="cell">
                    <For each={row.kinds}>
                      {built => (
                        <span class="ds-kind cu-num">
                          <CivIcon id={iconOf(built[0]!.type)} size={24} label={districtName(built[0]!.type)} tip />
                          {built.length}
                          <DiscountCount count={discounts(built)} />
                        </span>
                      )}
                    </For>
                  </span>
                </div>
              )}
            </For>
          </div>
        </section>
      </div>
      <Show when={rows().some(row => row.placed.some(district => district.city != null))}>
        <section class="pg-card ds-card ds-cities">
          <h4>{t('stats_districts_by_city')}</h4>
          <div class="ds-table" role="table" aria-label={t('stats_districts_by_city')}>
            <div class="ds-row ds-head" role="row">
              <span role="columnheader" aria-label={t('player')} />
              <For each={CITY_HEADINGS}>{heading => <span role="columnheader">{heading()}</span>}</For>
            </div>
            <For each={rows()}>
              {row => (
                <div {...rowProps(row)}>
                  <Who subject={row.subject} />
                  <For each={row.cities}>
                    {placed => (
                      <span class="ds-order" role="cell">
                        <For each={placed}>
                          {district => (
                            <Tooltip content={<DistrictTip district={district} />}>
                              {trigger => (
                                <span {...trigger} tabindex={0} data-unfinished={!finished(district) || undefined}>
                                  <DistrictIcon district={district} />
                                </span>
                              )}
                            </Tooltip>
                          )}
                        </For>
                      </span>
                    )}
                  </For>
                  <span class="ds-kinds" role="cell">
                    <For each={row.later}>{districts => <LaterKind districts={districts} />}</For>
                  </span>
                </div>
              )}
            </For>
          </div>
          <Show when={rows().some(row => row.share)}>
            <div class="pg-players ds-shares" role="group" aria-label={t('stats_pace_player')}>
              <PlayerButtons view={props.view} selected={props.you} update={props.update} value={share} />
            </div>
          </Show>
          <Show when={story()}>{value => <DiscountTimeline story={value()} />}</Show>
        </section>
      </Show>
    </Show>
  )
}
