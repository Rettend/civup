import type { DiscountStory } from './discount-story'
import type { CivupPaceDistrict } from '@civup/analyzer/pace'
import { createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { Tooltip } from '../components/ui/Tooltip'
import { CivIcon } from '../components/viz'
import { DistrictIcon, districtName, iconOf } from './DistrictIcon'
import { t } from './i18n'
import { readableName } from './key-events'

const ICON = 18
/** How much of each icon stays visible when districts of one kind were placed on the same or the next turn. */
const STEP = 12
const COUNTS = 80

const stepName = (step: string) =>
  readableName(step.replace(/^(TECH|CIVIC)_/, '')).replace(/^(Drama|Games) /, '$1 and ')

/** Spreads out icons that would cover each other, keeping each group centred on its turns. */
function spread(districts: readonly CivupPaceDistrict[], x: (turn: number) => number, width: number) {
  const groups: { district: CivupPaceDistrict; wanted: number; at: number }[][] = []
  for (const district of districts) {
    const wanted = x(district.placed)
    const before = groups.at(-1)?.at(-1)
    if (before && wanted - before.at < STEP) groups.at(-1)!.push({ district, wanted, at: before.at + STEP })
    else groups.push([{ district, wanted, at: wanted }])
  }
  return groups.flatMap(group => {
    const shift = group.reduce((sum, { at, wanted }) => sum + at - wanted, 0) / group.length
    return group.map(({ district, at }, index) => ({
      district,
      left: ((at - shift) / width) * 100,
      layer: group.length - index,
    }))
  })
}

/** One row per kind of district: when it was unlocked and placed, and when the next one would be discounted. */
export function DiscountTimeline(props: { story: DiscountStory }) {
  let track: HTMLElement | undefined
  const [width, setWidth] = createSignal(1000)
  onSettled(() => {
    if (!track || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(entries => {
      const measured = entries[0]?.contentRect.width
      if (measured) setWidth(measured)
    })
    observer.observe(track)
    return () => observer.disconnect()
  })
  const x = (turn: number) => ((turn - 0.5) / props.story.last) * width()
  const top = createMemo(() => Math.max(...props.story.counts.map(count => Math.max(count.kinds, count.finished))))
  const steps = (key: 'kinds' | 'finished') =>
    props.story.counts
      .map(count => {
        const y = COUNTS - 2 - (count[key] / top()) * (COUNTS - 4)
        return `${count.turn === 1 ? 'M' : 'L'}${count.turn - 1},${y}H${count.turn}`
      })
      .join('')
  const ticks = () => {
    const step = props.story.last > 60 ? 20 : 10
    return Array.from({ length: Math.floor(props.story.last / step) }, (_, index) => (index + 1) * step)
  }
  const stretch = (from: number, to: number) => ({
    left: `${((from - 1) / props.story.last) * 100}%`,
    width: `${((to - from + 1) / props.story.last) * 100}%`,
  })
  const counts = (turn: number) => {
    const { finished, kinds } = props.story.counts[turn - 1]!
    return kinds === 1
      ? t('stats_districts_counts_one_kind', { finished: String(finished) })
      : t('stats_districts_counts', { finished: String(finished), kinds: String(kinds) })
  }
  const waiting = (district: CivupPaceDistrict) => {
    const { finished, kinds } = props.story.counts[district.placed - 1]!
    return district.discounted === false && finished < kinds ? props.story.waiting(district.placed) : []
  }
  return (
    <div class="ds-story">
      <div class="ds-story-grid">
        <span class="ds-story-label ds-story-lines">
          <span data-line="kinds">{t('stats_districts_kinds_unlocked')}</span>
          <span data-line="finished">{t('stats_districts_finished_total')}</span>
        </span>
        <div
          class="ds-lane ds-counts"
          ref={element => {
            track = element
          }}
          style={{ height: `${COUNTS}px` }}
        >
          <svg viewBox={`0 0 ${props.story.last} ${COUNTS}`} preserveAspectRatio="none" aria-hidden="true">
            <path data-line="kinds" d={steps('kinds')} />
            <path data-line="finished" d={steps('finished')} />
          </svg>
        </div>
        <For each={props.story.rows}>
          {row => (
            <>
              <Tooltip
                content={
                  <span class="ds-tip cu-num">
                    <strong>{districtName(row.type)}</strong>
                    <Show when={row.unlock}>
                      {unlock => (
                        <span>
                          {unlock().next
                            ? t('stats_districts_needed_for', {
                                step: `${stepName(unlock().by)} T${unlock().turn}`,
                                next: `${stepName(unlock().next!.by)} T${unlock().next!.turn}`,
                              })
                            : `${stepName(unlock().by)} T${unlock().turn}`}
                        </span>
                      )}
                    </Show>
                  </span>
                }
              >
                {trigger => (
                  <span
                    {...trigger}
                    tabindex={0}
                    class="ds-story-label ds-story-kind"
                    data-unused={row.unlock?.used === false || undefined}
                  >
                    <CivIcon id={iconOf(row.type)} size={ICON} label="" />
                    <span>{districtName(row.type)}</span>
                  </span>
                )}
              </Tooltip>
              <div class="ds-lane ds-kind-lane">
                <span class="ds-line" style={stretch(row.from, props.story.last)} />
                <For each={row.possible}>
                  {span => <span class="ds-possible" style={stretch(span.from, span.to)} />}
                </For>
                <For each={spread(row.placed, x, width())}>
                  {({ district, left, layer }) => (
                    <span class="ds-mark" style={{ 'left': `${left}%`, '--ds-layer': layer }}>
                      <Tooltip
                        content={
                          <span class="ds-tip cu-num">
                            <strong>{districtName(district.type)}</strong>
                            <Show when={district.discounted}>
                              <span class="pg-discount">{t('stats_districts_discounted')}</span>
                            </Show>
                            <span>
                              <span>{t('stats_districts_placed')}</span>
                              <span>T{district.placed}</span>
                            </span>
                            <Show when={district.built != null}>
                              <span>
                                <span>{t('stats_districts_finished')}</span>
                                <span>T{district.built}</span>
                              </span>
                            </Show>
                            <span>{counts(district.placed)}</span>
                            <Show when={waiting(district).length}>
                              <span>{t('stats_districts_not_placed_yet')}</span>
                              <span class="ds-waiting">
                                <For each={waiting(district)}>
                                  {kind => (
                                    <span>
                                      <CivIcon id={iconOf(kind.type)} size={20} label={districtName(kind.type)} />
                                      {`T${kind.turn}`}
                                    </span>
                                  )}
                                </For>
                              </span>
                            </Show>
                          </span>
                        }
                      >
                        {trigger => (
                          <span {...trigger} tabindex={0}>
                            <DistrictIcon district={district} size={ICON} />
                          </span>
                        )}
                      </Tooltip>
                    </span>
                  )}
                </For>
              </div>
            </>
          )}
        </For>
        <span />
        <div class="ds-lane ds-axis cu-num" aria-hidden="true">
          <For each={ticks()}>
            {turn => <span style={{ left: `${((turn - 0.5) / props.story.last) * 100}%` }}>T{turn}</span>}
          </For>
        </div>
      </div>
    </div>
  )
}
