import type { AnalysisSubject, AnalysisView } from './analysis-view'
import type { CivupAnalysisMetric } from '@civup/analyzer/postgame'
import type { LeaderUnique } from '@civup/game'
import { createMemo, createSignal, For, Show } from 'solid-js'
import { getLeaders } from '@civup/game'
import { CIV_ICON_FILES } from '../components/icons/civ-icon-manifest'
import { teamName } from '../components/stats/format'
import { districtType } from '../components/stats/game-types'
import { LeaderPortrait } from '../components/stats/Identity'
import { CivIcon } from '../components/viz'
import { niceTicks } from '../components/viz/Charts'
import { playerOrder, valueAt, viewSeries } from './analysis-view'
import { CompareChart } from './CompareChart'
import { t } from './i18n'
import { cityChanges, readableName } from './key-events'
import { Who } from './PaceReview'
import { metricLabel } from './statistics-labels'
import { formatStatistic as number } from './StatisticsChart'
import './military-tab.css'

interface TabProps {
  view: AnalysisView
  you: AnalysisSubject | null
}

type Metric = CivupAnalysisMetric

const LOGGED: Metric[] = [
  'damageDealt',
  'damageTaken',
  'kills',
  'unitsLost',
  'citiesConquered',
  'citiesLost',
  'unitsCaptured',
  'damageDealtOther',
  'damageTakenOther',
  'killsOther',
  'unitsLostOther',
  'pillagedImprovements',
  'pillagedBuildings',
  'pillagedDistricts',
]

const total = (subject: AnalysisSubject, metric: Metric) => valueAt(subject.turns, metric, Infinity)

export function hasMilitary(view: AnalysisView) {
  return (
    !!view.military?.players.length ||
    view.subjects.some(
      subject =>
        LOGGED.some(metric => total(subject, metric)) ||
        subject.turns.some(point => point.values.militaryStrength != null),
    )
  )
}

const amount = (value: number | null | undefined) => (value == null ? '—' : number(Math.round(value)))
const share = (value: number | null | undefined, max: number) => `${((value ?? 0) / max) * 100}%`

/** Damage dealt and taken as two bars that start from the same middle line. */
function Pair(props: { dealt: number | null; taken: number | null; max: number }) {
  return (
    <>
      <span role="cell" class="mt-dealt cu-num">
        <span class="mt-number">{amount(props.dealt)}</span>
        <span class="mt-track" aria-hidden="true">
          <span style={{ width: share(props.dealt, props.max) }} />
        </span>
      </span>
      <span role="cell" class="mt-taken cu-num">
        <span class="mt-track" aria-hidden="true">
          <span style={{ width: share(props.taken, props.max) }} />
        </span>
        <span class="mt-number">{amount(props.taken)}</span>
      </span>
    </>
  )
}

function PairHead(props: { dealt?: string; taken?: string }) {
  return (
    <>
      <span role="columnheader" class="mt-dealt">
        {props.dealt ?? metricLabel('damageDealt')}
      </span>
      <span role="columnheader" class="mt-taken">
        {props.taken ?? metricLabel('damageTaken')}
      </span>
    </>
  )
}

function sum(values: (number | null)[]) {
  return values.includes(null) ? null : values.reduce<number>((all, value) => all + value!, 0)
}

const COUNTS: Metric[] = ['kills', 'unitsLost', 'citiesConquered', 'citiesLost']

/** Like the other totals, cities count between players. City-states are listed separately. */
function count(view: AnalysisView, subject: AnalysisSubject, metric: Metric) {
  const logged = total(subject, metric)
  if (logged == null || (metric !== 'citiesConquered' && metric !== 'citiesLost')) return logged
  return cityChanges(view, subject).filter(change => !change.minor && change.lost === (metric === 'citiesLost')).length
}

const military = (view: AnalysisView, subject: AnalysisSubject) =>
  view.military?.players.find(player => player.slot === subject.slot)

function AllPlayers(props: TabProps) {
  const healed = (subject: AnalysisSubject) => {
    const turns = military(props.view, subject)?.healed
    return turns ? turns.reduce((all, entry) => all + entry.hp, 0) : null
  }
  const pillaged = (subject: AnalysisSubject) => {
    const row = military(props.view, subject)?.pillaged
    return row ? row.improvements + row.buildings + row.districts : null
  }
  const known = (read: (subject: AnalysisSubject) => number | null) =>
    props.view.subjects.some(subject => read(subject) != null)
  const damage = createMemo(() => known(subject => total(subject, 'damageDealt') ?? total(subject, 'damageTaken')))
  const columns = createMemo(() => [
    ...(known(healed) ? [{ label: t('military_healed'), value: healed }] : []),
    ...COUNTS.map(metric => ({
      label: metricLabel(metric),
      value: (subject: AnalysisSubject) => count(props.view, subject, metric),
    })).filter(column => known(column.value)),
    ...(known(pillaged) ? [{ label: t('stats_pillaged'), value: pillaged }] : []),
  ])
  const max = createMemo(() =>
    Math.max(
      1,
      ...props.view.subjects.flatMap(subject => [
        total(subject, 'damageDealt') ?? 0,
        total(subject, 'damageTaken') ?? 0,
      ]),
    ),
  )
  const groups = createMemo(() => {
    const sorted = playerOrder(props.view)
    const teams = Map.groupBy(sorted, subject => subject.team)
    if (!teams.has(null) && teams.size > 1 && teams.size < sorted.length) return [...teams.values()]
    return sorted.length === 2 && sorted.every(subject => subject.placement != null)
      ? sorted.map(subject => [subject])
      : [sorted]
  })
  const result = (subjects: AnalysisSubject[]) => {
    const { placement, team } = subjects[0]!
    return placement === 1
      ? t('stats_victory')
      : placement != null
        ? t('stats_defeat')
        : team == null
          ? ''
          : teamName(team)
  }
  const tone = (subjects: AnalysisSubject[]) => {
    const placement = subjects[0]!.placement
    return placement == null ? undefined : placement === 1 ? 'win' : 'loss'
  }
  const template = () => ({
    'grid-template-columns': [
      'var(--mt-who)',
      ...(damage() ? ['minmax(80px, 2fr)', 'minmax(80px, 2fr)'] : []),
      ...columns().map(() => 'minmax(var(--mt-count), 1fr)'),
    ].join(' '),
  })
  return (
    <Show when={damage() || columns().length}>
      <section class="pg-card mt-card" aria-label={t('stats_players')}>
        <div class="mt-table" role="table" aria-label={t('stats_players')}>
          <div class="mt-row mt-head" role="row" style={template()}>
            <span role="columnheader" aria-label={t('player')} />
            <Show when={damage()}>
              <PairHead />
            </Show>
            <For each={columns()}>{column => <span role="columnheader">{column.label}</span>}</For>
          </div>
          <For each={groups()}>
            {subjects => (
              <>
                <Show when={groups().length > 1}>
                  <div class="mt-row mt-side" role="row" data-result={tone(subjects)} style={template()}>
                    <span role="cell">{result(subjects)}</span>
                    <Show when={subjects.length > 1}>
                      <Show when={damage()}>
                        <span role="cell" class="mt-dealt cu-num">
                          {amount(sum(subjects.map(subject => total(subject, 'damageDealt'))))}
                        </span>
                        <span role="cell" class="mt-taken cu-num">
                          {amount(sum(subjects.map(subject => total(subject, 'damageTaken'))))}
                        </span>
                      </Show>
                      <For each={columns()}>
                        {column => (
                          <span role="cell" class="cu-num">
                            {amount(sum(subjects.map(column.value)))}
                          </span>
                        )}
                      </For>
                    </Show>
                  </div>
                </Show>
                <For each={subjects}>
                  {subject => (
                    <div
                      class="mt-row"
                      role="row"
                      data-you={subject.key === props.you?.key || undefined}
                      style={template()}
                    >
                      <Who subject={subject} />
                      <Show when={damage()}>
                        <Pair dealt={total(subject, 'damageDealt')} taken={total(subject, 'damageTaken')} max={max()} />
                      </Show>
                      <For each={columns()}>
                        {column => (
                          <span role="cell" class="cu-num">
                            {amount(column.value(subject))}
                          </span>
                        )}
                      </For>
                    </div>
                  )}
                </For>
              </>
            )}
          </For>
        </div>
      </section>
    </Show>
  )
}

const MIN_MADE = 5
const MIN_PRODUCTION = 100

/** What each player's army cost and did. A small or mostly bought army says nothing about efficiency. */
export function armyValues(view: AnalysisView, subject: AnalysisSubject) {
  const army = military(view, subject)?.army
  if (!army) return null
  const enough = army.made >= MIN_MADE && army.production >= MIN_PRODUCTION
  const dealt = total(subject, 'damageDealt')
  return {
    ...army,
    perUnit: enough ? army.production / army.made : null,
    per100: enough && dealt != null ? (dealt / army.production) * 100 : null,
  }
}

type ArmyValue = keyof NonNullable<ReturnType<typeof armyValues>>

const ARMY: { key: ArmyValue; label: () => string; best?: true; main?: true; worth?: true }[] = [
  { key: 'per100', label: () => t('military_damage_per_100'), best: true, main: true },
  { key: 'perUnit', label: () => t('military_per_unit'), main: true },
  { key: 'production', label: () => t('military_production') },
  { key: 'made', label: () => t('military_made') },
  { key: 'killedWorth', label: () => t('military_killed_worth'), best: true, worth: true },
  { key: 'lostWorth', label: () => t('military_lost_worth'), worth: true },
]

function Army(props: TabProps) {
  const rows = createMemo(() =>
    playerOrder(props.view).flatMap(subject => {
      const values = armyValues(props.view, subject)
      return values?.made ? [{ subject, values }] : []
    }),
  )
  const columns = createMemo(() =>
    ARMY.flatMap(column => {
      const all = rows().flatMap(row => row.values[column.key] ?? [])
      if (!all.length || (column.worth && all.length < rows().length)) return []
      if (column.main && all.length * 2 < props.view.subjects.length) return []
      const [low, high] = [Math.min(...all), Math.max(...all)]
      return [
        {
          ...column,
          max: Math.max(1, ...all),
          bestValue: !column.best || all.length < 2 || low === high ? null : high,
        },
      ]
    }),
  )
  const template = () => ({
    'grid-template-columns': [
      'var(--mt-who)',
      ...columns().map(column =>
        column.key === 'per100'
          ? 'minmax(96px, 2fr)'
          : column.main
            ? 'minmax(72px, 1.2fr)'
            : 'minmax(var(--mt-count), 1fr)',
      ),
    ].join(' '),
  })
  return (
    <Show when={rows().length}>
      <section class="pg-card mt-card" aria-label={t('military_army')}>
        <div class="pg-card-head">
          <h4>{t('military_army')}</h4>
        </div>
        <div class="mt-table" role="table" aria-label={t('military_army')}>
          <div class="mt-row mt-head" role="row" style={template()}>
            <span role="columnheader" aria-label={t('player')} />
            <For each={columns()}>
              {column => (
                <span role="columnheader" class={{ 'mt-worth': !!column.worth }}>
                  <Show when={column.worth}>
                    <CivIcon id="ICON_PRODUCTION" size={14} />
                  </Show>
                  {column.label()}
                </span>
              )}
            </For>
          </div>
          <For each={rows()}>
            {row => (
              <div
                class="mt-row"
                role="row"
                data-you={row.subject.key === props.you?.key || undefined}
                style={template()}
              >
                <Who subject={row.subject} />
                <For each={columns()}>
                  {column => {
                    const value = () => row.values[column.key]
                    const best = () => value() != null && value() === column.bestValue
                    return (
                      <span
                        role="cell"
                        class={['cu-num', { 'mt-main': !!column.main }]}
                        data-best={best() || undefined}
                      >
                        <span class="mt-number">{value() == null ? '' : amount(value())}</span>
                        <Show when={column.key === 'per100' && value() != null}>
                          <span class="mt-track" aria-hidden="true">
                            <span style={{ width: share(value(), column.max) }} />
                          </span>
                        </Show>
                      </span>
                    )
                  }}
                </For>
              </div>
            )}
          </For>
        </div>
      </section>
    </Show>
  )
}

/** Damage on each recorded turn, from running totals. A turn after a gap has none, since it can't be split. */
export function damagePerTurn(view: AnalysisView, subject: AnalysisSubject) {
  const points = new Map(subject.turns.map(point => [point.turn, point.values]))
  return view.coverage.turns.map((turn, index) => {
    const step = (metric: Metric) => {
      const value = points.get(turn)?.[metric]
      if (value == null) return null
      if (!index) return turn <= 1 ? value : null
      const before = view.coverage.turns[index - 1] === turn - 1 ? points.get(turn - 1)?.[metric] : null
      return before == null ? null : Math.max(0, value - before)
    }
    return { turn, dealt: step('damageDealt'), taken: step('damageTaken') }
  })
}

const HEIGHT = 150

function Fighting(props: { view: AnalysisView; you: AnalysisSubject }) {
  const [hover, setHover] = createSignal<number | null>(null)
  const points = createMemo(() => damagePerTurn(props.view, props.you))
  const top = createMemo(() => Math.max(0, ...points().flatMap(point => [point.dealt ?? 0, point.taken ?? 0])))
  const from = () => points()[0]!.turn
  const span = () => Math.max(1, points().at(-1)!.turn - from())
  const x = (turn: number) => (100 * (turn - from())) / span()
  const size = (value: number | null) => ((value ?? 0) / (top() * 1.05)) * (HEIGHT / 2)
  const bar = () => Math.min(14, (1000 / span()) * 0.72)
  const move = (event: PointerEvent & { currentTarget: HTMLElement }) => {
    const box = event.currentTarget.getBoundingClientRect()
    const turn = from() + ((event.clientX - box.left) / box.width) * span()
    let closest = 0
    for (const [index, point] of points().entries())
      if (Math.abs(point.turn - turn) < Math.abs(points()[closest]!.turn - turn)) closest = index
    setHover(closest)
  }
  const current = () => (hover() == null ? undefined : points()[hover()!])
  return (
    <Show when={top()}>
      <figure class="pg-lines cu-num" aria-label={t('military_damage_per_turn')}>
        <figcaption>{t('military_damage_per_turn')}</figcaption>
        <div
          class="pg-plot"
          style={{ height: `${HEIGHT}px` }}
          tabindex="0"
          onPointerMove={move}
          onPointerLeave={() => setHover(null)}
          onFocus={() => setHover(points().length - 1)}
          onBlur={() => setHover(null)}
          onKeyDown={event => {
            if (event.key === 'Escape') setHover(null)
            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
            event.preventDefault()
            const last = points().length - 1
            setHover(value => Math.max(0, Math.min(last, (value ?? last) + (event.key === 'ArrowLeft' ? -1 : 1))))
          }}
        >
          <For each={niceTicks(-top(), top(), 4)}>
            {value => (
              <span class="cu-chart-grid" style={{ top: `${HEIGHT / 2 - Math.sign(value) * size(Math.abs(value))}px` }}>
                <span>{number(Math.abs(value))}</span>
              </span>
            )}
          </For>
          <svg viewBox={`0 0 1000 ${HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
            <For each={points()}>
              {point => (
                <>
                  <rect
                    class="mt-bar-dealt"
                    x={10 * x(point.turn) - bar() / 2}
                    y={HEIGHT / 2 - size(point.dealt)}
                    width={bar()}
                    height={size(point.dealt)}
                  />
                  <rect
                    class="mt-bar-taken"
                    x={10 * x(point.turn) - bar() / 2}
                    y={HEIGHT / 2}
                    width={bar()}
                    height={size(point.taken)}
                  />
                </>
              )}
            </For>
          </svg>
          <span class="mt-legend" data-tone="good">
            {metricLabel('damageDealt')}
          </span>
          <span class="mt-legend" data-tone="bad">
            {metricLabel('damageTaken')}
          </span>
          <div class="cu-chart-xaxis">
            <For each={niceTicks(from(), from() + span(), 6)}>
              {turn => <span style={{ left: `${x(turn)}%` }}>T{turn}</span>}
            </For>
          </div>
          <Show when={current()}>
            {point => (
              <>
                <span class="cu-chart-cursor" style={{ left: `${x(point().turn)}%` }} />
                <div
                  class="pg-hover"
                  role="status"
                  style={{ left: `${x(point().turn)}%` }}
                  data-left={x(point().turn) > 50 || undefined}
                >
                  <strong>
                    {t('stats_turn')} {point().turn}
                  </strong>
                  <div>
                    <span>{metricLabel('damageDealt')}</span>
                    <b class="mt-good">{amount(point().dealt)}</b>
                  </div>
                  <div>
                    <span>{metricLabel('damageTaken')}</span>
                    <b class="mt-bad">{amount(point().taken)}</b>
                  </div>
                </div>
              </>
            )}
          </Show>
        </div>
      </figure>
    </Show>
  )
}

function OverTime(props: TabProps) {
  const strength = createMemo(() =>
    viewSeries(props.view, 'militaryStrength').filter(row => row.points.some(point => point.y != null)),
  )
  const fought = () => !!props.you && !!(total(props.you, 'damageDealt') || total(props.you, 'damageTaken'))
  return (
    <Show when={strength().length || fought()}>
      <section class="pg-card" aria-label={metricLabel('militaryStrength')}>
        <Show when={strength().length}>
          <CompareChart
            title={metricLabel('militaryStrength')}
            view={props.view}
            series={strength()}
            selected={props.you}
          />
        </Show>
        <Show when={fought()}>
          <Fighting view={props.view} you={props.you!} />
        </Show>
      </section>
    </Show>
  )
}

const CIVILIZATION = /^(AMERICAN|EGYPTIAN|GEORGIAN|KONGO|MACEDONIAN|NORWEGIAN|NUBIAN|POLISH|SCYTHIAN)_/

const letters = (name: string) =>
  name
    .normalize('NFD')
    .replace(/[^a-z0-9]/gi, '')
    .toUpperCase()

let uniques: LeaderUnique[] | undefined
/** The game puts the civilization in front of its unique units: UNIT_RUSSIAN_COSSACK. */
function uniqueUnit(type: string) {
  uniques ??= getLeaders().flatMap(leader => leader.uniqueUnits)
  return uniques.find(unit => letters(type).endsWith(letters(unit.name)))
}

export function unitArt(type: string) {
  const district = type.startsWith('DISTRICT_') ? districtType(type) : null
  const unique = type.startsWith('UNIT_') ? uniqueUnit(type) : undefined
  const icon = `ICON_${district?.type ?? type}`
  return {
    icon:
      [`${icon}_PORTRAIT`, icon].find(id => id in CIV_ICON_FILES) ??
      unique?.iconUrl ??
      (district ? 'ICON_DISTRICT' : 'ICON_STRENGTH'),
    name:
      district?.name ?? unique?.name ?? readableName(type.replace(/^(UNIT|DISTRICT)_/, '').replace(CIVILIZATION, '')),
  }
}

const isDefined = (value: number | null) => value != null
const known = (unit: { type: string }) => unit.type !== 'UNKNOWN'

/** What the selected player fought with and against. */
function Selected(props: { view: AnalysisView; you: AnalysisSubject }) {
  const mine = createMemo(() => military(props.view, props.you))
  const units = createMemo(() =>
    (mine()?.units ?? [])
      .filter(unit => known(unit) && (unit.dealt || unit.taken || unit.killed || unit.lost || unit.made))
      .toSorted((a, b) => b.dealt - a.dealt || b.taken - a.taken),
  )
  const best = createMemo(() => {
    const unit = mine()?.bestUnit
    return unit && known(unit) ? unit : null
  })
  const costs = () => units().some(unit => unit.made)
  const opponents = createMemo(() =>
    playerOrder(props.view).flatMap(subject => {
      const row = mine()?.opponents.find(entry => entry.slot === subject.slot)
      return row && (row.dealt || row.taken || row.killed || row.lost) ? [Object.assign({ subject }, row)] : []
    }),
  )
  const max = (rows: { dealt: number; taken: number }[]) => Math.max(1, ...rows.flatMap(row => [row.dealt, row.taken]))
  return (
    <Show when={units().length || opponents().length || best()}>
      <div class="mt-selected">
        <Show when={units().length}>
          <section class="pg-card mt-card" aria-label={t('military_units')}>
            <div class="pg-card-head">
              <LeaderPortrait leaderId={props.you.leaderId ?? null} size={24} plain />
              <h4>{t('military_units')}</h4>
            </div>
            <div
              class="mt-table mt-detail"
              role="table"
              data-costs={costs() || undefined}
              aria-label={t('military_units')}
            >
              <div class="mt-row mt-head" role="row">
                <span role="columnheader" aria-hidden="true" />
                <Show when={costs()}>
                  <span role="columnheader">{t('military_made')}</span>
                  <span role="columnheader">{t('military_production')}</span>
                </Show>
                <PairHead />
                <span role="columnheader">{metricLabel('kills')}</span>
                <span role="columnheader">{metricLabel('unitsLost')}</span>
              </div>
              <For each={units()}>
                {unit => (
                  <div class="mt-row" role="row">
                    <span role="cell" class="mt-unit">
                      <CivIcon id={unitArt(unit.type).icon} size={28} />
                      <span>{unitArt(unit.type).name}</span>
                    </span>
                    <Show when={costs()}>
                      <span role="cell" class="cu-num">
                        {unit.made ? amount(unit.made) : ''}
                      </span>
                      <span role="cell" class="cu-num">
                        {unit.production ? amount(unit.production) : ''}
                      </span>
                    </Show>
                    <Pair dealt={unit.dealt} taken={unit.taken} max={max(units())} />
                    <span role="cell" class="cu-num">
                      {amount(unit.killed)}
                    </span>
                    <span role="cell" class="cu-num">
                      {amount(unit.lost)}
                    </span>
                  </div>
                )}
              </For>
            </div>
          </section>
        </Show>
        <Show when={best() || opponents().length}>
          <div class="mt-column">
            <Show when={best()}>
              {unit => (
                <section class="pg-card mt-best" aria-label={t('military_best_unit')}>
                  <CivIcon id={unitArt(unit().type).icon} size={56} />
                  <span class="mt-best-name">
                    <span class="pg-muted">{t('military_best_unit')}</span>
                    <strong>{unitArt(unit().type).name}</strong>
                  </span>
                  <span class="mt-figure">
                    <strong class="cu-num mt-good">{amount(unit().dealt)}</strong>
                    <span class="pg-muted">{metricLabel('damageDealt')}</span>
                  </span>
                  <Show when={isDefined(unit().kills)}>
                    <span class="mt-figure">
                      <strong class="cu-num">{amount(unit().kills)}</strong>
                      <span class="pg-muted">{metricLabel('kills')}</span>
                    </span>
                  </Show>
                </section>
              )}
            </Show>
            <Show when={opponents().length}>
              <section class="pg-card mt-card" aria-label={t('match_workspace_opponents')}>
                <div class="pg-card-head">
                  <LeaderPortrait leaderId={props.you.leaderId ?? null} size={24} plain />
                  <h4>{t('match_workspace_opponents')}</h4>
                </div>
                <div class="mt-table mt-detail" role="table" aria-label={t('match_workspace_opponents')}>
                  <div class="mt-row mt-head" role="row">
                    <span role="columnheader" aria-hidden="true" />
                    <PairHead dealt={t('military_damage_to')} taken={t('military_damage_from')} />
                    <span role="columnheader">{t('military_units_killed')}</span>
                    <span role="columnheader">{t('military_own_units_lost')}</span>
                  </div>
                  <For each={opponents()}>
                    {row => (
                      <div class="mt-row" role="row">
                        <Who subject={row.subject} />
                        <Pair dealt={row.dealt} taken={row.taken} max={max(opponents())} />
                        <span role="cell" class="cu-num">
                          {amount(row.killed)}
                        </span>
                        <span role="cell" class="cu-num">
                          {amount(row.lost)}
                        </span>
                      </div>
                    )}
                  </For>
                </div>
              </section>
            </Show>
          </div>
        </Show>
      </div>
    </Show>
  )
}

/** Small numbers outside the main totals, shown only above zero. */
function Extras(props: { view: AnalysisView; you: AnalysisSubject }) {
  const own = () =>
    [
      { label: metricLabel('damageDealtCities'), value: total(props.you, 'damageDealtCities') },
      { label: metricLabel('unitsCaptured'), value: total(props.you, 'unitsCaptured') },
      { label: t('military_own_improvements_pillaged'), value: total(props.you, 'pillagedImprovements') },
      { label: t('military_own_buildings_pillaged'), value: total(props.you, 'pillagedBuildings') },
      { label: t('military_own_districts_pillaged'), value: total(props.you, 'pillagedDistricts') },
    ].filter(entry => entry.value)
  const minors = () =>
    [
      { label: metricLabel('damageDealt'), value: total(props.you, 'damageDealtOther') },
      { label: metricLabel('damageTaken'), value: total(props.you, 'damageTakenOther') },
      { label: metricLabel('kills'), value: total(props.you, 'killsOther') },
      { label: metricLabel('unitsLost'), value: total(props.you, 'unitsLostOther') },
      {
        label: metricLabel('citiesConquered'),
        value: cityChanges(props.view, props.you).filter(change => change.minor).length,
      },
    ].filter(entry => entry.value)
  const list = (entries: { label: string; value: number | null }[]) => (
    <For each={entries}>
      {entry => (
        <span>
          {entry.label} <b class="cu-num">{amount(entry.value)}</b>
        </span>
      )}
    </For>
  )
  return (
    <Show when={own().length || minors().length}>
      <div class="mt-extras">
        <Show when={own().length}>
          <p>{list(own())}</p>
        </Show>
        <Show when={minors().length}>
          <p>
            <strong>{t('military_minors')}</strong>
            {list(minors())}
          </p>
        </Show>
      </div>
    </Show>
  )
}

export function MilitaryTab(props: TabProps) {
  return (
    <div class="mt-tab">
      <AllPlayers {...props} />
      <Army {...props} />
      <OverTime {...props} />
      <Show when={props.you}>
        {you => (
          <>
            <Selected view={props.view} you={you()} />
            <Extras view={props.view} you={you()} />
          </>
        )}
      </Show>
    </div>
  )
}
