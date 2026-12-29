import type { GameType } from './game-types'
import type { PublicBuildSummary } from './profile-data'
import { For, Show } from 'solid-js'
import { t } from '../../client/i18n'
import { formatStatistic } from '../../client/StatisticsChart'
import { Tooltip } from '../ui/Tooltip'
import { districtType, gameIcon, governorType } from './game-types'
import './stats.css'

const DISTRICT_SLOTS = 6
const GOVERNOR_SLOTS = 4

/**
 * A player's build: districts in build order, most cities held and governors appointed. Fixed slots stay dark
 * when the match has no recording, so rows line up.
 */
export function BuildStrip(props: { build: PublicBuildSummary | null | undefined; inline?: boolean }) {
  const districts = () => slots(props.build?.districts ?? [], DISTRICT_SLOTS, districtType)
  const governors = () => slots(props.build?.governors ?? [], GOVERNOR_SLOTS, governorType)
  return (
    <div class="cu-build" data-inline={props.inline || undefined} data-empty={props.build ? undefined : true}>
      <span class="cu-build-row">
        <For each={districts().items}>{item => <BuildSlot item={item} />}</For>
        <Show when={districts().more > 0}>
          <span class="cu-build-slot cu-build-more cu-num">+{districts().more}</span>
        </Show>
      </span>
      <span class="cu-build-row">
        <span class="cu-build-cities cu-num" data-empty={props.build?.maxCities == null || undefined}>
          <img src={gameIcon('ICON_CAPITAL')} alt="" />
          <Show when={props.build?.maxCities != null}>
            <Tooltip content={`${t('build_most_cities')} ${formatStatistic(props.build!.maxCities)}`}>
              {trigger => (
                <span {...trigger} aria-label={`${t('build_most_cities')} ${formatStatistic(props.build!.maxCities)}`}>
                  {formatStatistic(props.build!.maxCities)}
                </span>
              )}
            </Tooltip>
          </Show>
        </span>
        <For each={governors().items}>{item => <BuildSlot item={item} round />}</For>
      </span>
    </div>
  )
}

function slots(types: readonly string[], count: number, resolve: (type: string) => GameType | null) {
  const known = types.map(type => resolve(type)).filter((value): value is GameType => !!value)
  // The last slot becomes "+N" when the build doesn't fit.
  const shown = known.length > count ? known.slice(0, count - 1) : known
  return {
    items: [
      ...shown,
      ...Array.from({ length: Math.max(0, count - shown.length - (known.length > count ? 1 : 0)) }, () => null),
    ],
    more: known.length - shown.length,
  }
}

function BuildSlot(props: { item: GameType | null; round?: boolean }) {
  return (
    <Show when={props.item} fallback={<span class="cu-build-slot" data-round={props.round || undefined} />}>
      {item => (
        <Tooltip content={item().name}>
          {trigger => (
            <img
              {...trigger}
              class="cu-build-slot"
              data-round={props.round || undefined}
              src={item().icon}
              alt={item().name}
            />
          )}
        </Tooltip>
      )}
    </Show>
  )
}
