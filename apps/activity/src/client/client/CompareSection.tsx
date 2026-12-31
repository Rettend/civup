import type { AnalysisSubject, AnalysisView } from './analysis-view'
import type { StatisticsSearch } from './public-data'
import type { CivupAnalysisMetric } from '@civup/analyzer/postgame'
import { createMemo, createSignal, For, Show } from 'solid-js'
import { LeaderPortrait } from '../components/stats/Identity'
import { Tooltip } from '../components/ui/Tooltip'
import { AdvantageChart, CivIcon } from '../components/viz'
import { counted, viewSeries } from './analysis-view'
import { CompareChart, compareHeight } from './CompareChart'
import { t } from './i18n'
import { sideName, sidesOf, sideTotals, whole } from './PaceReview'
import { searchValue } from './public-data'
import { STAT_ORDER } from './stat-order'
import { metricLabel } from './statistics-labels'
import { chartDomains } from './StatisticsChart'

/** In the order of `STAT_ORDER`, then the counts that say less. */
export const STATS: readonly { metric: CivupAnalysisMetric; icon: string; label: () => string }[] = [
  { metric: 'production', icon: 'ICON_PRODUCTION', label: () => t('stats_col_production') },
  { metric: 'food', icon: 'ICON_FOOD', label: () => t('stats_pace_food') },
  { metric: 'population', icon: 'ICON_CITIZEN', label: () => t('stats_col_population') },
  { metric: 'culture', icon: 'ICON_CULTURE', label: () => t('stats_col_culture') },
  { metric: 'goldIncome', icon: 'ICON_GOLD', label: () => t('stats_col_gold') },
  { metric: 'science', icon: 'ICON_SCIENCE', label: () => t('stats_col_science') },
  { metric: 'cities', icon: 'ICON_CAPITAL', label: () => t('stats_col_cities') },
  { metric: 'faithIncome', icon: 'ICON_FAITH', label: () => t('stats_pace_faith') },
  { metric: 'militaryStrength', icon: 'ICON_STRENGTH', label: () => metricLabel('militaryStrength') },
  ...(
    [
      ['treasury', 'ICON_YIELD_GOLD_5'],
      ['technologies', 'ICON_TECHBOOSTED'],
      ['civics', 'ICON_CIVICBOOSTED'],
      ['districtsBuilt', 'ICON_DISTRICT'],
      ['improvements', 'ICON_UNIT_BUILDER'],
      ['tradeRoutes', 'ICON_TRADEROUTE'],
      ['wonders', 'ICON_DISTRICT_WONDER'],
    ] as const
  ).map(([metric, icon]) => ({ metric, icon, label: () => metricLabel(metric) })),
]

export const TEAM_METRICS = STATS.slice(0, STAT_ORDER.length).filter(
  ({ metric }) => metric !== 'food' && metric !== 'faithIncome',
)

/** One measure at a time: how far ahead a side was, next to every player's own line. */
export function CompareSection(props: {
  view: AnalysisView
  you: AnalysisSubject | null
  search: StatisticsSearch
  update: (value: Record<string, string | undefined>) => void
}) {
  const [cursor, setCursor] = createSignal<number | null>(null)
  const marked = () => cursor() ?? (Number(searchValue(props.search, 'compareTurn')) || null)
  const options = createMemo(() =>
    STATS.filter(({ metric }) =>
      props.view.subjects.some(subject =>
        subject.turns.some(point => counted(point) && Number.isFinite(point.values[metric]) && point.values[metric]),
      ),
    ),
  )
  const chosen = createMemo(
    () => options().find(({ metric }) => metric === searchValue(props.search, 'metric')) ?? options()[0],
  )
  const series = createMemo(() => {
    const option = chosen()
    return option ? viewSeries(props.view, option.metric).filter(row => row.points.some(point => point.y != null)) : []
  })
  const domain = createMemo(() => chartDomains(series()))
  const totals = createMemo(() => sideTotals(props.view))
  const lead = createMemo(() => {
    const option = chosen()
    const sides = sidesOf(props.view, props.you)
    if (!option || !sides) return null
    const { own, other } = sides
    const points = (series()[0]?.points ?? []).map(({ x: turn }) => {
      const values = [own, other].map(side => totals()(side, option.metric, turn))
      return { turn, values, value: values[0] == null || values[1] == null ? null : values[0] - values[1] }
    })
    const last = points.findLast(point => point.value != null)
    return last && { sides: [own, other], points, last }
  })
  const label = (sides: AnalysisSubject[][]) =>
    t('stats_pace_side_lead', { metric: chosen()!.label(), side: sideName(sides[0]!), other: sideName(sides[1]!) })
  return (
    <Show when={series().length ? chosen() : null}>
      {option => (
        <section class="pg-card pg-compare">
          <div class="pg-card-head">
            <h4>{option().label()}</h4>
            <div class="pg-metrics" role="group" aria-label={t('stats_metric')}>
              <For each={options()}>
                {({ metric, icon, label: name }) => (
                  <Tooltip content={name()}>
                    {trigger => (
                      <button
                        {...trigger}
                        type="button"
                        aria-label={name()}
                        aria-pressed={metric === option().metric ? 'true' : 'false'}
                        onClick={() => props.update({ metric, compareTurn: undefined })}
                      >
                        <CivIcon id={icon} size={22} />
                      </button>
                    )}
                  </Tooltip>
                )}
              </For>
            </div>
          </div>
          <div class="pg-pair">
            <Show when={lead()}>
              {value => {
                const shown = () => value().points.find(point => point.turn === marked()) ?? value().last
                return (
                  <div class="pg-lead">
                    <AdvantageChart
                      points={value().points}
                      from={domain().minX}
                      to={domain().maxX}
                      height={compareHeight(series().length)}
                      cursor={marked()}
                      onCursor={setCursor}
                      label={label(value().sides)}
                    />
                    <div class="pg-lead-sides cu-num">
                      <For each={value().sides}>
                        {(side, index) => (
                          <span style={{ color: `var(--team-${index() + 1})` }}>
                            <Show when={side.length === 1}>
                              <LeaderPortrait leaderId={side[0]!.leaderId ?? null} size={20} plain />
                            </Show>
                            <span>{sideName(side)}</span>
                            <strong>{shown().values[index()] == null ? '-' : whole(shown().values[index()]!)}</strong>
                          </span>
                        )}
                      </For>
                    </div>
                  </div>
                )
              }}
            </Show>
            <CompareChart
              title={option().label()}
              view={props.view}
              series={series()}
              selected={props.you}
              cursor={marked()}
              onCursor={setCursor}
            />
          </div>
        </section>
      )}
    </Show>
  )
}
