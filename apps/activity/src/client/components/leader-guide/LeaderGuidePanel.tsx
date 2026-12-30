import type { BenchmarkMode, PaceMetric, RankBand } from '../../client/pace/types'
import type { Tone } from '../viz'
import type { LeaderFigures } from './leader-guide-data'
import type {
  LeaderGuideChoice,
  LeaderGuideData,
  LeaderGuideEntry,
  LeaderGuideOpener,
  LeaderGuideTiming,
} from '@civup/analyzer/leader-guide'
import type { Benchmark } from '@civup/analyzer/pace/benchmarks'
import type { Leader } from '@civup/game'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { selectLeaderGuide } from '@civup/analyzer/leader-guide'
import { formatLeaderboardModeLabel, getLeader } from '@civup/game'
import { t } from '../../client/i18n'
import { leaderIdForType, leaderNameForType, leaderTypeForId, paceLeader } from '../../client/leader-types'
import { ALL_LEADERS, cohortSeries, MIN_COHORT, pickCohort, pointAt } from '../../client/pace/benchmarks'
import { CARD_METRICS, PACE_METRICS, PaceCohort } from '../../client/pace/PaceCard'
import { formatPercent, formatStatistic } from '../../client/StatisticsChart'
import { Panel, Skeleton } from '../stats/Figures'
import { LeaderPortrait } from '../stats/Identity'
import { BandChart, ChoiceTile, CivIcon, CohortChip, DeltaChip, PhaseStrength, RefBar, TurnTimeline } from '../viz'
import {
  createLeaderBenchmarks,
  createLeaderGuideRead,
  guideItem,
  leaderStatsScope,
  loadLeaderFigures,
} from './leader-guide-data'
import './leader-guide.css'

export interface LeaderGuideLeader {
  leaderId: string
  relation?: 'you' | 'teammate' | 'opponent'
  /** Narrows the targets; leave empty for other players' leaders. */
  rankBand?: RankBand | null
}
/** Data for tests and the gallery; leave out to load it. */
export interface LeaderGuideOverrides {
  guide?: LeaderGuideData
  figures?: (leaderId: string) => LeaderFigures | null
  benchmarks?: (leaderType: string) => Benchmark[]
}

const RELATIONS = {
  you: 'match_workspace_you',
  teammate: 'leader_guide_teammate',
  opponent: 'leader_guide_opponent',
} as const
const OPENERS = {
  firstDistrict: 'leader_guide_district',
  districtOrder: 'leader_guide_district_order',
  pantheon: 'leader_guide_pantheon',
  firstGovernment: 'leader_guide_government',
  firstGovernor: 'overview_governor',
} as const
const PHASES = { early: 'leader_guide_early', mid: 'leader_guide_mid', late: 'leader_guide_late' } as const
const TIMINGS = {
  secondCity: { label: 'stats_timing_second_city', icon: 'ICON_UNIT_SETTLER_PORTRAIT', lane: 'expansion' },
  firstDistrict: { label: 'stats_timing_first_district', icon: 'ICON_DISTRICT', lane: 'districts' },
  governmentPlaza: { label: 'stats_timing_government_plaza', icon: 'ICON_DISTRICT_GOVERNMENT', lane: 'districts' },
  earlyEmpire: { label: 'leader_guide_early_empire', icon: 'ICON_CIVIC_EARLY_EMPIRE', lane: 'government' },
  firstGovernment: { label: 'leader_guide_first_government', icon: 'ICON_GOVERNMENT', lane: 'government' },
  politicalPhilosophy: {
    label: 'leader_guide_political_philosophy',
    icon: 'ICON_CIVIC_POLITICAL_PHILOSOPHY',
    lane: 'government',
  },
  pantheon: { label: 'leader_guide_pantheon', icon: 'ICON_FAITH', lane: 'religion' },
  religion: { label: 'leader_guide_religion', icon: 'ICON_RELIGION', lane: 'religion' },
} as const satisfies Record<LeaderGuideTiming, unknown>
const LANES = [
  { id: 'expansion', icon: 'ICON_CAPITAL', label: 'stats_pace_lane_expansion' },
  { id: 'districts', icon: 'ICON_DISTRICT', label: 'stats_pace_lane_districts' },
  { id: 'government', icon: 'ICON_GOVERNMENT', label: 'stats_pace_lane_government' },
  { id: 'religion', icon: 'ICON_RELIGION', label: 'leader_guide_religion' },
] as const
const DEFAULT_TURN = 60

export function guideLeader(id: string): Leader | null {
  try {
    return getLeader(id)
  } catch {
    return null
  }
}

/** Win rates are only coloured with enough games in a mode where half of the players win. */
function rateTone(mode: BenchmarkMode | null, games: number): Tone | undefined {
  return mode && mode !== 'ffa' && games >= MIN_COHORT ? undefined : 'even'
}

/**
 * Openers, win rate, strength, targets and typical timings for a leader, from past games only. With several leaders,
 * the portraits above switch between them.
 */
export function LeaderGuidePanel(
  props: {
    leaders: LeaderGuideLeader[]
    mode: BenchmarkMode | null
    /** The leader to show first, or always with `onSelect`; leave out to start on yours. */
    selected?: string | null
    onSelect?: (leaderId: string) => void
    /** Leave out the name and win rate where the page already shows them. */
    header?: boolean
    /** False leaves an empty panel out instead of saying there are no games. */
    noGames?: boolean
  } & LeaderGuideOverrides,
) {
  const [chosen, setChosen] = createSignal<string | null>(null)
  const current = () =>
    props.leaders.find(
      leader => leader.leaderId === (props.onSelect ? props.selected : (chosen() ?? props.selected)),
    ) ??
    props.leaders.find(leader => leader.relation === 'you') ??
    props.leaders[0]
  const leaderId = createMemo(() => current()?.leaderId ?? null)
  const rankBand = createMemo(() => current()?.rankBand ?? null)
  const leaderType = createMemo(() => leaderTypeForId(leaderId()))
  const guide = createLeaderGuideRead(() => props.guide)
  const data = () => {
    const read = guide()
    return read.status === 'ready' ? read.data : null
  }
  const target = createMemo(() => {
    const type = leaderType()
    const speed = data()?.speed
    return type && speed ? { leader: type, mode: props.mode, rankBand: rankBand(), speed } : null
  })
  const benchmarks = createLeaderBenchmarks(target, () => {
    const type = leaderType()
    return type && props.benchmarks ? props.benchmarks(type) : undefined
  })
  const selection = createMemo(() => {
    const guideData = data()
    const type = leaderType()
    return guideData && type !== undefined ? selectLeaderGuide(guideData, { leader: type, mode: props.mode }) : null
  })
  const cohort = createMemo(() => {
    const query = target()
    if (!query) return null
    const all = benchmarks() ?? []
    const own = pickCohort(
      all.filter(entry => entry.cohort.leader !== ALL_LEADERS),
      query,
      CARD_METRICS,
      DEFAULT_TURN,
    )
    return own && own.n >= MIN_COHORT
      ? own
      : pickCohort(all, { ...query, leader: ALL_LEADERS }, CARD_METRICS, DEFAULT_TURN)
  })
  const targets = createMemo(() =>
    CARD_METRICS.flatMap(metric => {
      const band = cohortSeries(benchmarks() ?? [], cohort()?.cohort ?? null, metric)
      return band.length > 1 ? [{ metric, band }] : []
    }),
  )
  const [figures, setFigures] = createSignal<LeaderFigures | null>(null)
  createEffect(
    () => ({
      id: props.header === false ? null : leaderId(),
      scope: leaderStatsScope(props.mode),
      given: props.figures,
    }),
    ({ id, scope, given }) => {
      setFigures(given && id ? given(id) : null)
      if (!id || given) return
      let active = true
      loadLeaderFigures(scope, id).then(
        value => active && setFigures(value),
        error => console.error('Leader figures failed to load', error),
      )
      return () => {
        active = false
      }
    },
  )
  const loading = () => guide().status === 'loading' || (guide().status === 'ready' && !selection())
  const empty = () => {
    const value = selection()
    const loaded = leaderType() === null || benchmarks() !== undefined
    return !!value && loaded && !value.openers && !value.timings && !targets().length && !figures()
  }
  const scopeMode = () => (leaderStatsScope(props.mode) === 'all' ? null : props.mode)

  const content = () => (
    <section class="leader-guide" aria-label={t('leader_guide')}>
      <Show when={props.leaders.length > 1}>
        <div class="leader-guide-people" role="group" aria-label={t('leaders')}>
          <For each={props.leaders}>
            {leader => (
              <button
                type="button"
                class="leader-guide-person"
                aria-pressed={leaderId() === leader.leaderId ? 'true' : 'false'}
                aria-label={[
                  guideLeader(leader.leaderId)?.name ?? leader.leaderId,
                  leader.relation ? t(RELATIONS[leader.relation]) : null,
                ]
                  .filter(Boolean)
                  .join(', ')}
                data-relation={leader.relation}
                onClick={() => {
                  setChosen(leader.leaderId)
                  props.onSelect?.(leader.leaderId)
                }}
              >
                <LeaderPortrait leaderId={leader.leaderId} size={32} plain />
              </button>
            )}
          </For>
        </div>
      </Show>
      <Show when={leaderId()}>
        {id => (
          <>
            <Show when={props.header !== false}>
              <header class="leader-guide-head">
                <LeaderPortrait leaderId={id()} size={64} plain />
                <div class="leader-guide-name">
                  <h3>{guideLeader(id())?.name ?? id()}</h3>
                  <span>{guideLeader(id())?.civilization}</span>
                </div>
                <Show when={figures()}>{value => <Figures figures={value()} mode={scopeMode()} />}</Show>
              </header>
            </Show>
            <Show when={guide().status === 'error'}>
              <p class="cu-list-message">{t('leader_guide_failed')}</p>
            </Show>
            <Show when={empty()}>
              <p class="cu-list-message">{t('leader_guide_empty')}</p>
            </Show>
            <Show when={loading()}>
              <div role="status" aria-label={t('loading')} class="leader-guide-loading">
                <Skeleton height={52} />
                <Skeleton height={52} />
                <Skeleton height={52} />
              </div>
            </Show>
            <Show when={selection()?.openers}>
              {entry => <Openers entry={entry()} phases={selection()?.phases ?? null} mode={props.mode} />}
            </Show>
            <Show when={targets().length > 0 ? cohort() : null}>
              {picked => <Targets rows={targets()} cohort={picked()} />}
            </Show>
            <Show when={selection()?.timings}>
              {entry => <Timings entry={entry()} openers={selection()?.openers ?? null} />}
            </Show>
          </>
        )}
      </Show>
    </section>
  )
  return (
    <Show when={props.header === false} fallback={content()}>
      <Show when={!empty() || props.noGames !== false}>
        <Panel title={t('leader_guide')}>{content()}</Panel>
      </Show>
    </Show>
  )
}

function Figures(props: { figures: LeaderFigures; mode: BenchmarkMode | null }) {
  const tone = () => rateTone(props.mode, props.figures.picks)
  return (
    <div class="leader-guide-figures">
      <Show when={props.figures.winRate != null}>
        <div class="leader-guide-figure">
          <span>{t(props.mode ? 'win_rate' : 'first_place_rate')}</span>
          <span class="leader-guide-value cu-num">
            {formatPercent(props.figures.winRate)}
            <Show when={props.mode}>
              <DeltaChip value={Math.round(props.figures.winRate! - 50)} suffix="%" even={1.5} tone={tone()} />
            </Show>
          </span>
          <Show when={props.mode}>
            <RefBar value={props.figures.winRate!} median={50} max={100} tone={tone()} />
          </Show>
        </div>
      </Show>
      <Show when={props.figures.pickRate != null}>
        <div class="leader-guide-figure">
          <span>{t('leader_guide_pick_rate')}</span>
          <span class="leader-guide-value cu-num">{formatPercent(props.figures.pickRate)}</span>
          <Show when={props.figures.medianPickRate != null}>
            <RefBar value={props.figures.pickRate!} median={props.figures.medianPickRate!} tone="even" />
          </Show>
        </div>
      </Show>
      <div class="leader-guide-figure">
        <span>{t('games')}</span>
        <span class="leader-guide-value cu-num">{formatStatistic(props.figures.picks)}</span>
        <span>{props.mode ? formatLeaderboardModeLabel(props.mode) : t('all_modes')}</span>
      </div>
    </div>
  )
}

function GuideCohort(props: { entry: LeaderGuideEntry }) {
  const all = () => props.entry.leader === ALL_LEADERS
  const mode = () => (props.entry.mode ? formatLeaderboardModeLabel(props.entry.mode) : t('all_modes'))
  const text = () => (all() ? `${t('pace_all_leaders')}, ${mode()}` : mode())
  return (
    <CohortChip
      leaderId={all() ? null : leaderIdForType(props.entry.leader)}
      mode={text()}
      games={props.entry.games}
      label={[
        all() ? t('pace_all_leaders') : leaderNameForType(props.entry.leader),
        mode(),
        t('pace_games', { count: String(props.entry.games) }),
      ].join(', ')}
    />
  )
}

function Openers(props: { entry: LeaderGuideEntry; phases: LeaderGuideEntry | null; mode: BenchmarkMode | null }) {
  const tile = (id: LeaderGuideOpener, choice: LeaderGuideChoice, top: boolean) => {
    const items = choice.keys.map(guideItem)
    return (
      <ChoiceTile
        icon={items[0]!.icon}
        icons={id === 'districtOrder' ? items.map(item => item.icon) : undefined}
        iconNames={items.map(item => item.name)}
        name={items.map(item => item.name).join(', ')}
        share={choice.share * 100}
        winRate={choice.winRate == null ? null : choice.winRate * 100}
        tone={rateTone(props.entry.mode, choice.decided)}
        turn={choice.medianTurn == null ? null : Math.round(choice.medianTurn)}
        top={top}
        round={id === 'firstGovernor'}
      />
    )
  }
  return (
    <section class="leader-guide-section">
      <header>
        <h4>{t('leader_guide_openers')}</h4>
        <GuideCohort entry={props.entry} />
      </header>
      <div class="leader-guide-openers">
        <For each={props.entry.openers}>
          {opener => (
            <>
              <span class="leader-guide-label">{t(OPENERS[opener.id])}</span>
              <div class="leader-guide-choices">
                <For each={opener.choices}>{(choice, index) => tile(opener.id, choice, index() === 0)}</For>
              </div>
            </>
          )}
        </For>
        <Show when={props.mode !== 'ffa' && props.phases}>
          {entry => (
            <>
              <span class="leader-guide-label">{t('leader_guide_strength')}</span>
              <PhaseStrength
                phases={entry().phases.map(phase => ({
                  label: t(PHASES[phase.id]),
                  winRate: phase.winRate * 100,
                  tone: rateTone(entry().mode, phase.n),
                }))}
              />
            </>
          )}
        </Show>
      </div>
    </section>
  )
}

function Targets(props: {
  rows: { metric: PaceMetric; band: Benchmark['points'] }[]
  cohort: NonNullable<ReturnType<typeof pickCohort>>
}) {
  const turns = createMemo(() =>
    [...new Set(props.rows.flatMap(row => row.band.map(point => point.turn)))]
      .filter(turn => turn % 10 === 0)
      .sort((a, b) => a - b),
  )
  const [chosen, setChosen] = createSignal(DEFAULT_TURN)
  const turn = () => turns().findLast(value => value <= chosen()) ?? turns()[0] ?? chosen()
  const number = (value: number) => formatStatistic(value < 20 ? Math.round(value * 10) / 10 : Math.round(value))
  return (
    <section class="leader-guide-section">
      <header>
        <h4>{t('leader_guide_targets')}</h4>
        <PaceCohort {...props.cohort} leader={paceLeader} />
        <div class="leader-guide-turns" role="group" aria-label={t('stats_turn')}>
          <For each={turns()}>
            {value => (
              <button
                type="button"
                class="cu-num"
                aria-pressed={turn() === value ? 'true' : 'false'}
                onClick={() => setChosen(value)}
              >
                {t('pace_turn_short', { turn: String(value) })}
              </button>
            )}
          </For>
        </div>
      </header>
      <div class="leader-guide-targets">
        <For each={props.rows}>
          {row => {
            const metric = PACE_METRICS[row.metric as keyof typeof PACE_METRICS]
            const point = () => pointAt(row.band, turn())
            const band = createMemo(() => {
              const first = turns()[0] ?? 0
              return row.band.filter(entry => entry.turn >= first)
            })
            return (
              <div class="leader-guide-target">
                <div class="leader-guide-target-line">
                  <CivIcon id={metric.icon} size={18} label={t(metric.label)} tip />
                  <span class="cu-num">{point() ? number(point()!.p50) : '–'}</span>
                </div>
                <BandChart
                  lines={[]}
                  band={band()}
                  height={34}
                  from={turns()[0]}
                  cursor={turn()}
                  label={t(metric.label)}
                />
                <span class="leader-guide-range cu-num">
                  {point() ? `${number(point()!.p25)}–${number(point()!.p75)}` : '–'}
                </span>
              </div>
            )
          }}
        </For>
      </div>
    </section>
  )
}

function Timings(props: { entry: LeaderGuideEntry; openers: LeaderGuideEntry | null }) {
  const own = () => props.entry === props.openers
  const icon = (id: LeaderGuideTiming) => {
    const choice = own() ? props.openers?.openers.find(opener => opener.id === id)?.choices[0] : null
    return choice ? guideItem(choice.keys[0]!).icon : TIMINGS[id].icon
  }
  const items = () =>
    props.entry.timings.map(timing => ({
      turn: Math.round(timing.p50),
      icon: icon(timing.id),
      label: t(TIMINGS[timing.id].label),
      lane: TIMINGS[timing.id].lane,
    }))
  const lanes = () => LANES.filter(lane => items().some(item => item.lane === lane.id))
  return (
    <section class="leader-guide-section">
      <header>
        <h4>{t('stats_pace_timings')}</h4>
        <Show when={!own()}>
          <GuideCohort entry={props.entry} />
        </Show>
      </header>
      <TurnTimeline
        items={items()}
        lanes={lanes().map(lane => ({ ...lane, label: t(lane.label) }))}
        to={Math.ceil((Math.max(...items().map(item => item.turn)) + 2) / 10) * 10}
        spacing={0.05}
        label={t('stats_pace_timings')}
      />
    </section>
  )
}
