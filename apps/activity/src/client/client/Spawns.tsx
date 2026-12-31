import type { AnalysisSubject, AnalysisView } from './analysis-view'
import type { PlayerSpawn, SpawnWater } from '@civup/analyzer/postgame'
import type { JSX } from '@solidjs/web'
import { createMemo, For, Show } from 'solid-js'
import { CIV_ICON_FILES } from '../components/icons/civ-icon-manifest'
import { civHash } from '../components/stats/game-types'
import { LeaderPortrait } from '../components/stats/Identity'
import { Tooltip } from '../components/ui/Tooltip'
import { CivIcon } from '../components/viz'
import { playerOrder } from './analysis-view'
import { t } from './i18n'
import { leaderIdForType } from './leader-types'
import { signed } from './PlayerRating'
import { ScoreMark } from './ScoreMark'
import './spawns.css'

type SpawnPart = keyof NonNullable<PlayerSpawn['parts']>

const WATER: Record<SpawnWater, { icon: string; label: () => string }> = {
  fresh: { icon: 'i-ph:drop-fill', label: () => t('stats_spawn_fresh') },
  coast: { icon: 'i-ph:anchor-bold', label: () => t('stats_start_coast') },
  dry: { icon: 'i-ph:drop-slash-bold', label: () => t('stats_start_dry') },
}
/** Small differences stay small when every spawn in the game is close to typical. */
const LEAST_SCALE = 10

const names = new Map(
  Object.keys(CIV_ICON_FILES)
    .filter(icon => /^ICON_(?:RESOURCE|FEATURE)_/.test(icon))
    .map(icon => [civHash(icon.slice('ICON_'.length)), icon]),
)
/** Wonders whose type name is not the name the game shows. */
const WONDER_NAMES: Record<string, string> = {
  ICON_FEATURE_CHOCOLATEHILLS: 'Chocolate Hills',
  ICON_FEATURE_CLIFFS_DOVER: 'Cliffs of Dover',
  ICON_FEATURE_DEVILSTOWER: 'Mato Tipila',
  ICON_FEATURE_WHITEDESERT: 'White Desert',
}
const nameOf = (icon: string) =>
  WONDER_NAMES[icon] ??
  icon
    .replace(/^ICON_(?:RESOURCE|FEATURE)_(?:P0K_|CVS_)?/, '')
    .toLowerCase()
    .split('_')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')

function Glyph(props: { icon: string; label: string; kind?: string }) {
  return (
    <Tooltip content={props.label}>
      {trigger => (
        <span
          {...trigger}
          class={['sw-glyph', props.icon]}
          data-kind={props.kind}
          role="img"
          aria-label={props.label}
          tabindex="0"
        />
      )}
    </Tooltip>
  )
}

function Luxuries(props: { types: number[] }) {
  return (
    <For each={[...new Set(props.types)]}>
      {type => {
        const icon = names.get(type)
        return icon && <CivIcon id={icon} size={24} label={nameOf(icon)} tip />
      }}
    </For>
  )
}

const WaterGlyph = (props: { water: SpawnWater }) => (
  <Glyph icon={WATER[props.water].icon} label={WATER[props.water].label()} kind={props.water} />
)

/** How good the land around each start was, and why. The nearest enemy is a fact beside the score, not part of it. */
export function Spawns(props: { view: AnalysisView; you: AnalysisSubject | null }) {
  const rows = createMemo(() => {
    const spawns = new Map(props.view.spawns?.map(spawn => [spawn.slot, spawn]))
    return playerOrder(props.view).flatMap(subject => {
      const spawn = subject.slot == null ? undefined : spawns.get(subject.slot)
      return spawn ? [{ subject, spawn }] : []
    })
  })
  const leader = (subject: AnalysisSubject) =>
    subject.leaderId ?? leaderIdForType(props.view.pace?.players.find(player => player.slot === subject.slot)?.leader)
  const scored = () => rows().some(({ spawn }) => spawn.score != null)
  const wonders = () => rows().some(({ spawn }) => spawn.wonders.length)
  const full = () =>
    Math.max(LEAST_SCALE, ...rows().flatMap(({ spawn }) => Object.values(spawn.parts ?? {}).map(Math.abs)))
  const reason = (spawn: PlayerSpawn, part: SpawnPart, facts: JSX.Element) => {
    const points = () => spawn.parts?.[part] ?? 0
    const width = () => (50 * Math.abs(points())) / full()
    const tone = () => (points() ? (points() > 0 ? 'good' : 'bad') : undefined)
    return (
      <span class="sw-reason" role="cell">
        <span class="sw-facts">{facts}</span>
        <Show when={spawn.parts}>
          <span class="rt-lane" aria-hidden="true">
            <i data-start style={{ left: '50%' }} />
            <b
              data-tone={tone()}
              style={{ left: `${points() < 0 ? 50 - width() : 50}%`, width: `max(2px, ${width()}%)` }}
            />
          </span>
          <span class="rt-points cu-num" data-tone={tone()}>
            {signed(points())}
          </span>
        </Show>
      </span>
    )
  }
  return (
    <Show when={rows().length}>
      <section class="pg-card pg-starts" aria-label={t('stats_pace_starts')}>
        <div class="pg-card-head">
          <h4>{t('stats_pace_starts')}</h4>
        </div>
        <div
          class="sw-table"
          role="table"
          aria-label={t('stats_pace_starts')}
          data-scored={scored() || undefined}
          data-wonders={wonders() || undefined}
        >
          <div class="sw-row sw-head" role="row">
            <span role="columnheader">{t('stats_pace_player')}</span>
            <Show when={scored()}>
              <span role="columnheader">{t('stats_col_score')}</span>
            </Show>
            <span role="columnheader">{t('stats_districts_capital')}</span>
            <span role="columnheader">{t('stats_spawn_spots')}</span>
            <Show when={wonders()}>
              <span role="columnheader">{t('stats_spawn_wonder')}</span>
            </Show>
            <span role="columnheader" class="sw-enemy">
              {t('stats_start_enemy')}
            </span>
          </div>
          <For each={rows()}>
            {({ subject, spawn }, index) => (
              <div
                class="sw-row"
                role="row"
                data-you={subject.key === props.you?.key || undefined}
                data-team-start={(index() > 0 && rows()[index() - 1]?.subject.team !== subject.team) || undefined}
              >
                <span class="sw-player" role="rowheader">
                  <LeaderPortrait leaderId={leader(subject)} size={32} plain />
                  <span>{subject.label}</span>
                </span>
                <Show when={scored()}>
                  <strong class="sw-score" role="cell">
                    <Show when={spawn.score != null}>
                      <ScoreMark score={spawn.score!} size="row" />
                    </Show>
                  </strong>
                </Show>
                {reason(
                  spawn,
                  'capital',
                  <>
                    <WaterGlyph water={spawn.water} />
                    <span class="sw-hills cu-num">
                      <Glyph icon="i-ph:mountains-fill" label={t('stats_start_hills')} />
                      {spawn.hills}
                    </span>
                    <Luxuries types={spawn.luxuries} />
                  </>,
                )}
                {reason(
                  spawn,
                  'cities',
                  <For each={spawn.spots}>
                    {spot => (
                      <span class="sw-spot">
                        <WaterGlyph water={spot.water} />
                        <Luxuries types={spot.luxuries} />
                      </span>
                    )}
                  </For>,
                )}
                <Show when={wonders()}>
                  <span class="sw-wonders" role="cell">
                    <For each={spawn.wonders}>
                      {type => {
                        const icon = names.get(type)
                        return (
                          icon && (
                            <span>
                              <CivIcon id={icon} size={24} label="" />
                              {nameOf(icon)}
                            </span>
                          )
                        )
                      }}
                    </For>
                  </span>
                </Show>
                <span class="sw-enemy cu-num" role="cell">
                  <Show when={spawn.enemyTiles != null}>{t('stats_spawn_tiles', { count: spawn.enemyTiles! })}</Show>
                </span>
              </div>
            )}
          </For>
        </div>
      </section>
    </Show>
  )
}
