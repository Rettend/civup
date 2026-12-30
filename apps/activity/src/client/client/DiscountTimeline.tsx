import type { DiscountStory } from './discount-story'
import type { CivupPaceDistrict } from '@civup/analyzer/pace'
import type { JSX } from '@solidjs/web'
import { createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { Tooltip } from '../components/ui/Tooltip'
import { CivIcon } from '../components/viz'
import { DistrictIcon, districtName, iconOf } from './DistrictIcon'
import { t } from './i18n'
import { readableName } from './key-events'

const ICON = 22
const LANE = 26
const CHART = 80

const stepName = (step: string) =>
  readableName(step.replace(/^(TECH|CIVIC)_/, '')).replace(/^(Drama|Games) /, '$1 and ')

/** Icons that would overlap move to the next lane. */
function inLanes<T>(items: T[], position: (item: T) => number, width: number) {
  const ends: number[] = []
  const entries = items.map(item => {
    const x = position(item)
    let lane = ends.findIndex(end => x - end >= ICON + 3)
    if (lane < 0) lane = ends.length
    ends[lane] = x
    return { item, lane, left: (x / width) * 100 }
  })
  return { entries, height: Math.max(1, ends.length) * LANE }
}

function Lane(props: { height: number; children: JSX.Element }) {
  return (
    <div class="ds-lane" style={{ height: `${props.height}px` }}>
      {props.children}
    </div>
  )
}

/** One player's unlocks and placed districts over the game, and when a discount was possible. */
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
  const unlocked = createMemo(() => inLanes(props.story.unlocked, kind => x(kind.turn), width()))
  const placed = createMemo(() => inLanes(props.story.placed, district => x(district.placed), width()))
  const top = createMemo(() => Math.max(...props.story.counts.map(count => Math.max(count.kinds, count.finished))))
  const steps = (key: 'kinds' | 'finished') =>
    props.story.counts
      .map(count => {
        const y = CHART - 3 - (count[key] / top()) * (CHART - 6)
        return `${count.turn === 1 ? 'M' : 'L'}${count.turn - 1},${y}H${count.turn}`
      })
      .join('')
  const possible = createMemo(() => {
    const spans: { from: number; to: number }[] = []
    for (const { turn, kinds, finished } of props.story.counts) {
      if (!kinds || finished < kinds) continue
      const open = spans.at(-1)
      if (open?.to === turn - 1) open.to = turn
      else spans.push({ from: turn - 1, to: turn })
    }
    return spans
  })
  const ticks = () => {
    const step = props.story.last > 60 ? 20 : 10
    return Array.from({ length: Math.floor(props.story.last / step) }, (_, index) => (index + 1) * step)
  }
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
        <span class="ds-story-label">{t('stats_districts_unlocked')}</span>
        <Lane height={unlocked().height}>
          <For each={unlocked().entries}>
            {({ item, lane, left }) => (
              <span
                class="ds-mark"
                data-unused={!item.used || undefined}
                style={{ left: `${left}%`, bottom: `${lane * LANE + 2}px` }}
              >
                <Tooltip
                  content={
                    <span class="ds-tip cu-num">
                      <strong>{districtName(item.type)}</strong>
                      <span>
                        {item.next
                          ? t('stats_districts_needed_for', {
                              step: `${stepName(item.by)} T${item.turn}`,
                              next: `${stepName(item.next.by)} T${item.next.turn}`,
                            })
                          : `${stepName(item.by)} T${item.turn}`}
                      </span>
                    </span>
                  }
                >
                  {trigger => (
                    <span {...trigger} tabindex={0}>
                      <DistrictIcon district={{ type: item.type, discounted: null }} size={ICON} />
                    </span>
                  )}
                </Tooltip>
              </span>
            )}
          </For>
        </Lane>
        <span class="ds-story-label ds-story-lines">
          <span data-line="kinds">{t('stats_districts_kinds_unlocked')}</span>
          <span data-line="finished">{t('stats_districts_finished_total')}</span>
        </span>
        <div
          class="ds-lane"
          ref={element => {
            track = element
          }}
          style={{ height: `${CHART}px` }}
        >
          <svg viewBox={`0 0 ${props.story.last} ${CHART}`} preserveAspectRatio="none" aria-hidden="true">
            <path data-line="kinds" d={steps('kinds')} />
            <path data-line="finished" d={steps('finished')} />
          </svg>
        </div>
        <span class="ds-story-label">{t('stats_districts_placed')}</span>
        <Lane height={placed().height}>
          <For each={placed().entries}>
            {({ item, lane, left }) => (
              <span class="ds-mark" style={{ left: `${left}%`, top: `${lane * LANE + 2}px` }}>
                <Tooltip
                  content={
                    <span class="ds-tip cu-num">
                      <strong>{districtName(item.type)}</strong>
                      <Show when={item.discounted}>
                        <span class="pg-discount">{t('stats_districts_discounted')}</span>
                      </Show>
                      <span>
                        <span>{t('stats_districts_placed')}</span>
                        <span>T{item.placed}</span>
                      </span>
                      <Show when={item.built != null}>
                        <span>
                          <span>{t('stats_districts_finished')}</span>
                          <span>T{item.built}</span>
                        </span>
                      </Show>
                      <span>{counts(item.placed)}</span>
                      <Show when={waiting(item).length}>
                        <span>{t('stats_districts_not_placed_yet')}</span>
                        <span class="ds-waiting">
                          <For each={waiting(item)}>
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
                      <DistrictIcon district={item} size={ICON} />
                    </span>
                  )}
                </Tooltip>
              </span>
            )}
          </For>
        </Lane>
        <span />
        <div class="ds-lane ds-axis cu-num" aria-hidden="true">
          <For each={ticks()}>
            {turn => <span style={{ left: `${((turn - 0.5) / props.story.last) * 100}%` }}>T{turn}</span>}
          </For>
        </div>
        <div class="ds-possible" aria-hidden="true">
          <For each={possible()}>
            {span => (
              <span
                style={{
                  left: `${(span.from / props.story.last) * 100}%`,
                  width: `${((span.to - span.from) / props.story.last) * 100}%`,
                }}
              />
            )}
          </For>
        </div>
      </div>
    </div>
  )
}
