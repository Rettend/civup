import type { AnalysisSubject, AnalysisView } from './analysis-view'
import type { StartFacts } from '@civup/analyzer/postgame'
import { createMemo, For, Show } from 'solid-js'
import { CIV_ICON_FILES } from '../components/icons/civ-icon-manifest'
import { LeaderPortrait } from '../components/stats/Identity'
import { Tooltip } from '../components/ui/Tooltip'
import { CivIcon, RefBar } from '../components/viz'
import { isEmbedded } from '../platform/desktop-platform'
import { playerOrder } from './analysis-view'
import { t } from './i18n'
import { leaderIdForType } from './leader-types'
import { formatStatistic } from './StatisticsChart'
import './pace-review.css'

const WATER: Record<StartFacts['water'], { icon: string; label: () => string }> = {
  river: { icon: 'i-ph:waves-bold', label: () => t('stats_start_river') },
  lake: { icon: 'i-ph:drop-fill', label: () => t('stats_start_lake') },
  oasis: { icon: 'i-ph:tree-palm-fill', label: () => t('stats_start_oasis') },
  coast: { icon: 'i-ph:anchor-bold', label: () => t('stats_start_coast') },
  none: { icon: 'i-ph:drop-slash-bold', label: () => t('stats_start_dry') },
}
const MAX_RESOURCES = 8

/** "Crater Lake" from "FEATURE_CRATER_LAKE", without the prefix a mod adds to its own types. */
function typeName(type: string) {
  return type
    .replace(/^(?:RESOURCE|FEATURE)_(?:P0K_|CVS_)?/, '')
    .toLowerCase()
    .split('_')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

function median(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b)
  const middle = sorted.length >> 1
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

const resourceLabel = (resource: StartFacts['resources'][number]) => `${typeName(resource.type)}, ${resource.distance}`

function Glyph(props: { icon: string; label: string; kind?: string }) {
  return (
    <Tooltip content={props.label}>
      {trigger => (
        <span
          {...trigger}
          class={['pg-start-glyph', props.icon]}
          data-kind={props.kind}
          role="img"
          aria-label={props.label}
          tabindex="0"
        />
      )}
    </Tooltip>
  )
}

function Art(props: { type: string; label: string }) {
  const icon = () => `ICON_${props.type}`
  return (
    <Show
      when={icon() in CIV_ICON_FILES}
      fallback={<Glyph icon="i-ph:hexagon-fill" label={props.label} kind="unknown" />}
    >
      <CivIcon id={icon()} size={24} label={props.label} tip />
    </Show>
  )
}

/** Where each player started. Facts only: the tick on a bar is the median of this game's starts. */
export function Starts(props: { view: AnalysisView; you: AnalysisSubject | null }) {
  const rows = createMemo(() => {
    const starts = new Map(props.view.starts?.map(start => [start.seat, start]))
    const known = playerOrder(props.view).flatMap(subject => {
      const start = subject.slot == null ? undefined : starts.get(subject.slot)
      return start ? [{ subject, start }] : []
    })
    if (!isEmbedded()) return known
    return known.sort(
      (a, b) =>
        Number(b.subject.team === props.you?.team) - Number(a.subject.team === props.you?.team) ||
        (a.subject.team == null
          ? Number(b.subject.key === props.you?.key) - Number(a.subject.key === props.you?.key)
          : 0) ||
        (a.subject.team ?? 0) - (b.subject.team ?? 0) ||
        a.start.seat - b.start.seat,
    )
  })
  const leader = (subject: AnalysisSubject) =>
    subject.leaderId ?? leaderIdForType(props.view.pace?.players.find(player => player.slot === subject.slot)?.leader)
  const scale = (key: 'food' | 'production') => {
    const values = rows().map(row => row.start[key])
    return { median: median(values), max: Math.max(1, ...values) }
  }
  return (
    <Show when={rows().length}>
      <section class="pg-card pg-starts" aria-label={t('stats_pace_starts')}>
        <div class="pg-card-head">
          <h4>{t('stats_pace_starts')}</h4>
        </div>
        <div class="pg-start-grid">
          <For each={rows()}>
            {({ subject, start }) => {
              const resources = start.resources.toSorted((a, b) => a.distance - b.distance)
              const more = resources.slice(MAX_RESOURCES).map(resourceLabel).join(', ')
              return (
                <div
                  class="pg-start"
                  role="group"
                  aria-label={subject.label}
                  data-you={subject.key === props.you?.key || undefined}
                >
                  <LeaderPortrait leaderId={leader(subject)} size={32} plain />
                  <span class="pg-start-place">
                    <Glyph icon={WATER[start.water].icon} label={WATER[start.water].label()} kind={start.water} />
                    <Show when={start.hills}>
                      <Glyph icon="i-ph:mountains-fill" label={t('stats_start_hills')} />
                    </Show>
                  </span>
                  <span class="pg-start-yields">
                    <For each={['food', 'production'] as const}>
                      {key => (
                        <span>
                          <CivIcon
                            id={key === 'food' ? 'ICON_FOOD' : 'ICON_PRODUCTION'}
                            size={16}
                            label={key === 'food' ? t('stats_pace_food') : t('stats_col_production')}
                          />
                          <span class="cu-num">{formatStatistic(start[key])}</span>
                          <RefBar value={start[key]} median={scale(key).median} max={scale(key).max} tone="even" />
                        </span>
                      )}
                    </For>
                  </span>
                  <span class="pg-start-resources">
                    <For each={resources.slice(0, MAX_RESOURCES)}>
                      {resource => <Art type={resource.type} label={resourceLabel(resource)} />}
                    </For>
                    <Show when={more}>
                      <Tooltip content={more}>
                        {trigger => (
                          <span {...trigger} class="pg-muted cu-num" role="img" aria-label={more} tabindex="0">
                            +{resources.length - MAX_RESOURCES}
                          </span>
                        )}
                      </Tooltip>
                    </Show>
                    <Show when={start.naturalWonder}>
                      {wonder => (
                        <span class="pg-start-wonder">
                          <Art type={wonder()} label={typeName(wonder())} />
                        </span>
                      )}
                    </Show>
                  </span>
                  <span class="pg-start-near cu-num">
                    <Show when={start.nearestAlly != null}>
                      <span>
                        <Glyph icon="i-ph:handshake-fill" label={t('stats_start_ally')} kind="ally" />
                        {start.nearestAlly}
                      </span>
                    </Show>
                    <Show when={start.nearestEnemy != null}>
                      <span>
                        <Glyph icon="i-ph:sword-fill" label={t('stats_start_enemy')} kind="enemy" />
                        {start.nearestEnemy}
                      </span>
                    </Show>
                  </span>
                </div>
              )
            }}
          </For>
        </div>
      </section>
    </Show>
  )
}
