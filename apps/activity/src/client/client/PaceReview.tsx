import type { Tone } from '../components/viz'
import type { AnalysisSubject, AnalysisView } from './analysis-view'
import type { BenchmarkData, PaceChartMetric, PaceKeyword, TimingLane } from './pace-review'
import type { BenchmarkCohort, CivupPacePlayer } from '@civup/analyzer/pace'
import type { CivupAnalysisMetric } from '@civup/analyzer/postgame'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { ALL_LEADERS } from '@civup/analyzer/pace/benchmarks'
import { CIV_ICON_FILES } from '../components/icons/civ-icon-manifest'
import { Skeleton } from '../components/stats/Figures'
import { districtType } from '../components/stats/game-types'
import { LeaderPortrait } from '../components/stats/Identity'
import { RankEmblem } from '../components/stats/Rank'
import { Dropdown } from '../components/ui/Dropdown'
import {
  AdvantageChart,
  BandChart,
  CivIcon,
  CohortChip,
  DeltaChip,
  KeywordPill,
  RefBar,
  signedText,
  SplitBar,
  StatCell,
  TurnTimeline,
} from '../components/viz'
import { benchmarkReferences, loadBenchmarks } from './benchmarks'
import { createGoalResults, GoalChip } from './Habits'
import { t } from './i18n'
import { leaderIdForType } from './leader-types'
import {
  citySettled,
  compareValue,
  createCohortFinder,
  findingKeyword,
  findingLine,
  leaderTypeName,
  enough,
  MIN_GAMES,
  reviewKeywords,
  PACE_CHARTS,
  paceBasis,
  paceFindings,
  paceSources,
  paceTarget,
  paceValues,
  pickKeywords,
  referenceFinder,
  TIMING_ART,
  timingRows,
  valueAtTurn,
} from './pace-review'
import { searchValue } from './public-data'
import { Starts } from './StartFacts'
import { formatStatistic } from './StatisticsChart'
import './pace-review.css'

type Search = Record<string, string | string[] | undefined>
interface Entry {
  subject: AnalysisSubject
  player: CivupPacePlayer
}

const RANK_TIERS = { elite: 'tier1', legion: 'tier2', gladiator: 'tier3', squire: 'tier4' } as const
const TONES = { green: 'good', red: 'bad', gray: 'even' } as const satisfies Record<string, Tone>
const round = (value: number) => Math.round(value * 10) / 10

function modeLabel(mode: BenchmarkCohort['mode']) {
  return mode === 'duel'
    ? t('stats_duel')
    : mode === 'duo'
      ? t('stats_duo')
      : mode === 'squad'
        ? t('stats_squad')
        : mode === 'ffa'
          ? t('stats_pace_ffa')
          : null
}

const cohortMode = (cohort: BenchmarkCohort) => (cohort.pooled ? t('pace_team_games') : modeLabel(cohort.mode))

function sourceLabel(source: BenchmarkCohort['source']) {
  return source === 'civgg'
    ? t('stats_pace_source_civgg')
    : source === 'archive'
      ? t('stats_pace_source_archive')
      : t('stats_pace_source_civup')
}

function chartLabel(metric: PaceChartMetric) {
  const labels: Record<PaceChartMetric, () => string> = {
    production: () => t('stats_col_production'),
    science: () => t('stats_col_science'),
    culture: () => t('stats_col_culture'),
    food: () => t('stats_pace_food'),
    gold: () => t('stats_col_gold'),
    faith: () => t('stats_pace_faith'),
    population: () => t('stats_col_population'),
    cities: () => t('stats_col_cities'),
  }
  return labels[metric]()
}

function timingLabel(id: string) {
  const labels: Record<string, () => string> = {
    firstSettler: () => t('stats_timing_first_settler'),
    secondCity: () => t('stats_timing_second_city'),
    thirdCity: () => t('stats_timing_third_city'),
    firstBuilder: () => t('stats_timing_first_builder'),
    firstDistrict: () => t('stats_timing_first_district'),
    firstHut: () => t('stats_timing_first_hut'),
    currency: () => t('stats_timing_currency'),
    campus: () => t('stats_timing_campus'),
    library: () => t('stats_timing_library'),
    university: () => t('stats_timing_university'),
    tier2Government: () => t('stats_timing_tier2_government'),
    governmentPlaza: () => t('stats_timing_government_plaza'),
    industrialization: () => t('stats_timing_industrialization'),
    goldenAge1: () => t('stats_timing_golden_age'),
    eraChange1: () => t('stats_timing_classical'),
    eraChange2: () => t('stats_timing_medieval'),
    eraChange3: () => t('stats_timing_renaissance'),
    eraChange4: () => t('stats_timing_industrial'),
  }
  return labels[id]?.() ?? null
}

const LANES: TimingLane[] = ['expansion', 'districts', 'science', 'government']
const LANE_ICONS: Record<TimingLane, string> = {
  expansion: 'ICON_CAPITAL',
  districts: 'ICON_DISTRICT',
  science: 'ICON_SCIENCE',
  government: 'ICON_GOVERNMENT',
}
function laneLabel(lane: TimingLane) {
  return lane === 'expansion'
    ? t('stats_pace_lane_expansion')
    : lane === 'districts'
      ? t('stats_pace_lane_districts')
      : lane === 'science'
        ? t('stats_pace_lane_science')
        : t('stats_pace_lane_government')
}
const timelineKey = () => ({
  typical: t('stats_pace_typical'),
  early: t('stats_pace_earlier'),
  late: t('stats_pace_later'),
})

const NOUNS: Record<string, () => string> = {
  production: () => t('stats_keyword_production'),
  science: () => t('stats_keyword_science'),
  culture: () => t('stats_keyword_culture'),
  food: () => t('stats_keyword_food'),
  gold: () => t('stats_keyword_gold'),
  faith: () => t('stats_keyword_faith'),
  population: () => t('stats_keyword_population'),
  cities: () => t('stats_keyword_cities'),
  mines: () => t('stats_keyword_mines'),
  buildersBuilt: () => t('stats_keyword_builders'),
  productionPerCitizen: () => t('stats_keyword_production_per_citizen'),
  builderChargesUsed: () => t('stats_keyword_builder_charges'),
}
const COUNTS = new Set(['cities', 'mines', 'buildersBuilt', 'builderChargesUsed'])

function keywordLabel(keyword: PaceKeyword) {
  const turn = String(keyword.turn)
  if (keyword.kind === 'timing') {
    const step = timingLabel(keyword.metric) ?? ''
    return keyword.tone === 'good'
      ? t('stats_keyword_timing_early', { step, turn })
      : t('stats_keyword_timing_late', { step, turn })
  }
  const what = NOUNS[keyword.metric]?.() ?? keyword.metric
  const good = keyword.tone === 'good'
  if (keyword.from != null) {
    const from = String(keyword.from)
    return good
      ? t('stats_keyword_many_range', { what, from, turn })
      : t('stats_keyword_few_range', { what, from, turn })
  }
  if (COUNTS.has(keyword.metric))
    return good ? t('stats_keyword_many', { what, turn }) : t('stats_keyword_few', { what, turn })
  return good ? t('stats_keyword_high', { what, turn }) : t('stats_keyword_low', { what, turn })
}

/** Everyone the recording can review, with their pace data. */
export function reviewEntries(view: AnalysisView): Entry[] {
  return view.subjects.flatMap(subject => {
    const player = view.pace?.players.find(entry => entry.slot === subject.slot)
    return player ? [{ subject, player }] : []
  })
}

/** A player's game against similar games: verdicts, yields, timings, and how the teams compared. */
export function PaceReview(props: {
  view: AnalysisView
  /** One half, for a page whose scoreboard already has the team totals and the table of players. */
  part?: 'player' | 'teams'
  viewerId?: string | null
  cursor: number
  search: Search
  update: (value: Record<string, string | undefined>) => void
}) {
  const subjects = createMemo(() => reviewEntries(props.view))
  const selected = createMemo(() => {
    const list = subjects()
    const requested = searchValue(props.search, 'pacePlayer')
    return (
      list.find(entry => String(entry.player.slot) === requested) ??
      list.find(entry => entry.subject.key === props.viewerId) ??
      list.find(entry => entry.player.isHuman !== false) ??
      list[0] ??
      null
    )
  })
  const [data, setData] = createSignal<BenchmarkData | null | undefined>(undefined)
  createEffect(
    () => {
      const player = selected()?.player
      const pace = props.view.pace
      return props.part !== 'teams' && player?.leader && pace?.speed
        ? {
            leader: player.leader,
            mode: pace.mode,
            speed: pace.speed,
            rankBand: selected()?.subject.rankBand ?? null,
          }
        : null
    },
    query => {
      if (!query) {
        setData(null)
        return
      }
      const controller = new AbortController()
      setData(undefined)
      Promise.all([loadBenchmarks(query), benchmarkReferences()])
        .then(([benchmarks, references]) => !controller.signal.aborted && setData({ benchmarks, references }))
        .catch(error => {
          if (controller.signal.aborted) return
          console.error('Could not load pace benchmarks', error)
          setData(null)
        })
      return () => controller.abort()
    },
  )
  return (
    <div class="pace-review">
      <Show when={props.part !== 'teams' && selected()} keyed>
        {entry => (
          <PlayerPace
            entry={entry}
            entries={subjects()}
            data={data()}
            cursor={props.cursor}
            search={props.search}
            update={props.update}
            view={props.view}
          />
        )}
      </Show>
      <Show when={props.part !== 'player'}>
        <TeamBlocks view={props.view} you={selected()?.subject ?? null} totals={!props.part} />
        <Show when={!props.part}>
          <Board view={props.view} entries={subjects()} you={selected()?.subject ?? null} data={data()} />
        </Show>
        <Starts view={props.view} you={selected()?.subject ?? null} />
      </Show>
    </div>
  )
}

function leaderOf(entry: Entry) {
  return entry.subject.leaderId ?? leaderIdForType(entry.player.leader)
}

function PlayerPace(props: {
  view: AnalysisView
  entry: Entry
  entries: Entry[]
  data: BenchmarkData | null | undefined
  cursor: number
  search: Search
  update: (value: Record<string, string | undefined>) => void
}) {
  const section = () => props.view.pace!
  const player = () => props.entry.player
  const subject = () => props.entry.subject
  const basis = createMemo(() => paceBasis(player()))
  const sources = createMemo(() => {
    const target = paceTarget(section(), player(), basis(), 'civup')
    return props.data ? paceSources(props.data.benchmarks, target) : []
  })
  const source = createMemo(() => {
    const requested = searchValue(props.search, 'paceSource') as BenchmarkCohort['source']
    return sources().includes(requested) ? requested : (sources()[0] ?? null)
  })
  const target = createMemo(() =>
    source() ? paceTarget(section(), player(), basis(), source()!, subject().rankBand ?? null) : null,
  )
  const finder = createMemo(() => createCohortFinder(props.data?.benchmarks ?? []))
  const lastTurn = () => player().turns.at(-1)?.turn ?? props.cursor
  const settled = createMemo(() => citySettled(player(), subject().turns))
  const charts = createMemo(() =>
    PACE_CHARTS.map(chart => {
      const values = paceValues(player(), subject().turns, basis(), chart.metric)
      const turn = Math.min(props.cursor, values.at(-1)?.turn ?? props.cursor)
      const value = valueAtTurn(values, turn)
      const cohort = finder()(target(), chart.metric, turn)
      const comparison = settled()(turn) ? compareValue(value, cohort?.point) : null
      const typical = comparison && Math.round(cohort!.point.p50)
      return {
        ...chart,
        values,
        turn,
        value,
        cohort,
        typical,
        delta: typical == null ? undefined : Math.round(value!) - typical,
        color: comparison?.color,
      }
    }).filter(chart => chart.values.some(point => point.value != null)),
  )
  const cohort = createMemo(() => charts().find(chart => chart.cohort)?.cohort ?? null)
  const references = createMemo(() =>
    referenceFinder(props.data?.references ?? [], section(), props.data?.benchmarks ?? [], target()),
  )
  const timings = createMemo(() => timingRows(player(), references(), lastTurn()))
  /** Only references from enough games may colour a verdict. */
  const judged = createMemo(() => enough(references()))
  const keywords = createMemo(() => reviewKeywords(player(), subject().turns, target(), finder(), judged()))
  const goals = createGoalResults(section, () => player().slot)
  const verdicts = createMemo(() =>
    (['good', 'bad'] as const)
      .map(tone => ({
        label: tone === 'good' ? t('stats_pace_went_well') : t('stats_pace_work_on'),
        goals: goals().filter(({ game }) => game.hit === (tone === 'good')),
        keywords: keywords().filter(entry => entry.tone === tone),
      }))
      .filter(row => row.goals.length || row.keywords.length),
  )
  const [chosen, setChosen] = createSignal<string | null | undefined>(undefined)
  const keyword = () => {
    const id = chosen()
    if (id === null) return null
    return keywords().find(entry => entry.id === id) ?? keywords().find(entry => entry.tone === 'bad') ?? null
  }
  const sides = createMemo(() => sidesOf(props.view, subject()))
  const result = () =>
    subject().placement == null ? null : subject().placement === 1 ? ('win' as const) : ('loss' as const)
  const mode = () => {
    const pair = sides()
    return pair ? `${pair.own.length}v${pair.other.length}` : modeLabel(section().mode)
  }
  return (
    <>
      <div class="pg-bar">
        <Show when={props.entries.length > 1}>
          <Dropdown
            ariaLabel={t('stats_pace_player')}
            value={String(player().slot)}
            options={props.entries.map(({ subject: entry, player: pace }) => ({
              value: String(pace.slot),
              label: entry.player ? entry.label : [entry.label, leaderTypeName(pace.leader)].filter(Boolean).join(', '),
            }))}
            onChange={value => props.update({ pacePlayer: value })}
          />
        </Show>
        <Show when={sources().length > 1}>
          <Dropdown
            ariaLabel={t('stats_pace_compare')}
            value={source() ?? ''}
            options={sources().map(value => ({ value, label: sourceLabel(value) }))}
            onChange={value => props.update({ paceSource: value })}
          />
        </Show>
        <Show
          when={cohort()}
          fallback={
            <Show when={props.data === undefined} fallback={<span class="pg-muted">{t('stats_pace_no_games')}</span>}>
              <Skeleton width="140px" height={16} />
            </Show>
          }
        >
          {value => <Cohort cohort={value().cohort} n={value().point.n} single={sources().length < 2} />}
        </Show>
      </div>

      <header class="pg-head" data-result={result() ?? undefined}>
        <LeaderPortrait leaderId={leaderOf(props.entry)} size={64} plain />
        <div class="pg-title">
          <h3 class="pg-result">
            {result() === 'win' ? t('stats_victory') : result() === 'loss' ? t('stats_defeat') : subject().label}
          </h3>
          <span class="pg-meta cu-num">
            {t('stats_turn')} {lastTurn()}
            <Show when={mode()}>{value => <span class="ml-2">{value()}</span>}</Show>
            <Show when={result()}>
              <span class="ml-2">{subject().label}</span>
            </Show>
          </span>
        </div>
        <Show when={subject().ratingDelta != null}>
          <div class="pg-rp cu-num" data-tone={subject().ratingDelta! >= 0 ? 'good' : 'bad'}>
            {signedText(subject().ratingDelta!)}
            <small>{t('stats_pace_rp')}</small>
          </div>
        </Show>
        <Show when={verdicts().length}>
          <dl class="pg-verdicts">
            <For each={verdicts()}>
              {row => (
                <>
                  <dt>{row.label}</dt>
                  <dd class="cu-kws">
                    <For each={row.goals}>
                      {({ goal, game }) => <GoalChip goal={goal} value={game.value} hit={game.hit} />}
                    </For>
                    <For each={row.keywords}>
                      {entry => (
                        <KeywordPill
                          icon={entry.icon}
                          label={keywordLabel(entry)}
                          tone={entry.tone}
                          selected={keyword()?.id === entry.id}
                          onSelect={() => setChosen(keyword()?.id === entry.id ? null : entry.id)}
                        />
                      )}
                    </For>
                  </dd>
                </>
              )}
            </For>
          </dl>
        </Show>
      </header>

      <Show when={keyword()} keyed>
        {entry => (
          <KeywordDetail
            keyword={entry}
            player={player()}
            subject={subject()}
            basis={basis()}
            lastTurn={lastTurn()}
            band={
              PACE_CHARTS.some(chart => chart.metric === entry.metric)
                ? (finder()(target(), entry.metric as PaceChartMetric, entry.turn)?.points ?? [])
                : []
            }
          />
        )}
      </Show>

      <div class="pg-charts">
        <For each={charts()}>
          {chart => (
            <section class="pg-card pg-chart" data-metric={chart.metric}>
              <StatCell
                icon={chart.icon}
                value={chart.value == null ? '—' : whole(chart.value)}
                delta={chart.delta}
                tone={chart.color && chart.delta ? TONES[chart.color] : 'even'}
                label={chartLabel(chart.metric)}
                caption={
                  chart.typical == null
                    ? chartLabel(chart.metric)
                    : t('stats_pace_yield_typical', {
                        metric: chartLabel(chart.metric),
                        value: formatStatistic(chart.typical),
                      })
                }
                size="sm"
              />
              <BandChart
                lines={[
                  {
                    points: chart.values.flatMap(point =>
                      point.value == null ? [] : [{ turn: point.turn, value: point.value }],
                    ),
                    tone: 'you',
                    label: t('stats_pace_you'),
                  },
                ]}
                band={chart.cohort?.points.filter(point => point.turn <= lastTurn())}
                height={64}
                cursor={chart.turn}
                ticks={3}
                label={t('stats_pace_curve_label', { metric: chartLabel(chart.metric) })}
              />
            </section>
          )}
        </For>
      </div>

      <Show when={timings().length}>
        <section class="pg-card pg-timings">
          <div class="pg-card-head">
            <h4>{t('stats_pace_timings')}</h4>
            <Show when={timings().find(row => row.reference?.cohort)?.reference}>
              {reference => (
                <CohortChip
                  leaderId={
                    reference().cohort!.leader === ALL_LEADERS ? null : leaderIdForType(reference().cohort!.leader)
                  }
                  mode={cohortMode(reference().cohort!) ?? undefined}
                  games={reference().n}
                />
              )}
            </Show>
          </div>
          <TurnTimeline
            items={timings().flatMap(row =>
              row.turn == null
                ? []
                : [
                    {
                      turn: row.turn,
                      icon: TIMING_ART[row.id].icon,
                      label: timingLabel(row.id) ?? row.id,
                      reference: row.reference?.p50,
                      lane: TIMING_ART[row.id].lane,
                      ...(row.reference && row.reference.n < MIN_GAMES && { tone: 'even' as const }),
                    },
                  ],
            )}
            lanes={LANES.filter(lane =>
              timings().some(row => row.turn != null && TIMING_ART[row.id].lane === lane),
            ).map(lane => ({ id: lane, icon: LANE_ICONS[lane], label: laneLabel(lane) }))}
            to={Math.ceil(Math.max(lastTurn(), ...timings().map(row => row.reference?.p50 ?? 0)) / 10) * 10}
            names
            legend={timelineKey()}
            label={t('stats_pace_timeline_label')}
          />
          <Show when={timings().filter(row => row.turn == null).length}>
            <p class="pg-missed">
              <span>{t('stats_pace_not_reached')}</span>
              <For each={timings().filter(row => row.turn == null)}>
                {row => (
                  <span class="pg-missed-item">
                    <CivIcon id={TIMING_ART[row.id].icon} size={18} />
                    {timingLabel(row.id)}
                    <Show when={row.reference}>
                      {reference => (
                        <span class="pg-muted cu-num">
                          {t('stats_pace_typical')} {formatStatistic(reference().p50)}
                        </span>
                      )}
                    </Show>
                  </span>
                )}
              </For>
            </p>
          </Show>
        </section>
      </Show>
    </>
  )
}

function KeywordDetail(props: {
  keyword: PaceKeyword
  player: CivupPacePlayer
  subject: AnalysisSubject
  basis: ReturnType<typeof paceBasis>
  lastTurn: number
  band: { turn: number; n: number; p25: number; p50: number; p75: number }[]
}) {
  const label = () => keywordLabel(props.keyword)
  const timing = () => props.keyword.kind === 'timing'
  const to = () =>
    props.keyword.kind === 'chart' ? props.lastTurn : Math.min(props.lastTurn, Math.max(props.keyword.turn + 15, 30))
  const line = () =>
    (props.keyword.kind === 'chart'
      ? paceValues(props.player, props.subject.turns, props.basis, props.keyword.metric as PaceChartMetric).flatMap(
          point => (point.value == null ? [] : [{ turn: point.turn, value: point.value }]),
        )
      : findingLine(props.player, props.keyword.metric)
    ).filter(point => point.turn <= to())
  const value = (number: number) => (timing() ? `T${number}` : formatStatistic(number))
  return (
    <section class="pg-card pg-detail" aria-label={label()}>
      <div class="pg-detail-figures">
        <span class="pg-detail-title" data-tone={props.keyword.tone}>
          <CivIcon id={props.keyword.icon} size={28} />
          <strong>{label()}</strong>
        </span>
        <span class="pg-figure-line">
          <span class="pg-figure-value cu-num">{value(props.keyword.value)}</span>
          <DeltaChip value={round(props.keyword.value - props.keyword.reference)} tone={props.keyword.tone} />
        </span>
        <RefBar
          value={props.keyword.value}
          median={props.keyword.reference}
          tone={props.keyword.tone}
          higherIsBetter={!timing()}
          thick
        />
        <span class="pg-detail-typical cu-num">
          <i aria-hidden="true" />
          {t('stats_pace_typical')} {value(round(props.keyword.reference))}
        </span>
      </div>
      <Show
        when={!timing()}
        fallback={
          <TurnTimeline
            items={[
              {
                turn: props.keyword.turn,
                icon: props.keyword.icon,
                label: timingLabel(props.keyword.metric) ?? props.keyword.metric,
                reference: props.keyword.reference,
              },
            ]}
            to={Math.ceil(Math.max(props.keyword.turn, props.keyword.reference, 20) / 10) * 10 + 10}
            legend={timelineKey()}
            label={label()}
          />
        }
      >
        <BandChart
          lines={[{ points: line(), tone: 'you', label: t('stats_pace_you') }]}
          band={props.band.filter(point => point.turn <= to())}
          highlight={
            props.keyword.kind === 'chart'
              ? undefined
              : {
                  from: props.keyword.from ?? props.keyword.turn - 1,
                  to: props.keyword.from != null ? props.keyword.turn : props.keyword.turn + 1,
                  tone: props.keyword.tone,
                }
          }
          cursor={props.keyword.kind === 'chart' ? undefined : props.keyword.turn}
          from={1}
          to={to()}
          height={110}
          axis
          ticks={6}
          label={label()}
        />
      </Show>
    </section>
  )
}

const TEAM_METRICS = [
  { metric: 'science', icon: 'ICON_SCIENCE', label: () => t('stats_col_science') },
  { metric: 'culture', icon: 'ICON_CULTURE', label: () => t('stats_col_culture') },
  { metric: 'production', icon: 'ICON_PRODUCTION', label: () => t('stats_col_production') },
  { metric: 'goldIncome', icon: 'ICON_GOLD', label: () => t('stats_col_gold') },
] as const satisfies readonly { metric: CivupAnalysisMetric; icon: string; label: () => string }[]

interface Sides {
  own: AnalysisSubject[]
  other: AnalysisSubject[]
}

/** The two teams, or the two players of a duel, with yours first. Null for free-for-all and other player counts. */
function sidesOf(view: AnalysisView, you: AnalysisSubject | null): Sides | null {
  const lead = you ?? view.subjects.find(subject => subject.placement === 1) ?? view.subjects[0]
  if (!lead) return null
  const teams = new Set(view.subjects.map(subject => subject.team))
  if (teams.size === 2 && !teams.has(null)) {
    return {
      own: view.subjects.filter(subject => subject.team === lead.team),
      other: view.subjects.filter(subject => subject.team !== lead.team),
    }
  }
  if (view.subjects.length !== 2) return null
  return { own: [lead], other: view.subjects.filter(subject => subject !== lead) }
}

type Totals = (side: AnalysisSubject[], metric: CivupAnalysisMetric, turn: number) => number | null

/** Sums a side at a turn. Null when anyone's value is missing; an eliminated player adds nothing. */
function sideTotals(view: AnalysisView): Totals {
  const index = new Map(
    view.subjects.map(subject => [subject.key, new Map(subject.turns.map(point => [point.turn, point]))]),
  )
  return (side, metric, turn) => {
    let total = 0
    for (const subject of side) {
      const point = index.get(subject.key)?.get(turn)
      const value = point?.coverage === 'eliminated' ? 0 : point?.values[metric]
      if (value == null) return null
      total += value
    }
    return total
  }
}

function TeamBlocks(props: { view: AnalysisView; you: AnalysisSubject | null; totals: boolean }) {
  const sides = createMemo(() => sidesOf(props.view, props.you))
  return (
    <Show when={sides()}>
      {value => (
        <>
          <WinChance view={props.view} own={value().own[0]!.team} />
          <TeamSection view={props.view} sides={value()} totals={props.totals} />
        </>
      )}
    </Show>
  )
}

const WIN_TURNS = { from: 40, to: 75 }

/** Never reaches 0 or 100%, also after the game was decided. */
function WinChance(props: { view: AnalysisView; own: number | null }) {
  const points = createMemo(() => {
    const chance = props.view.winChance
    if (!chance || (props.own !== chance.team && props.own !== chance.opponent)) return []
    const sign = props.own === chance.team ? 1 : -1
    return chance.points.map(({ turn, probability }) => ({
      turn,
      value: probability == null ? null : sign * (probability * 100 - 50),
    }))
  })
  return (
    <Show when={points().some(point => point.value != null)}>
      <section class="pg-card">
        <div class="pg-card-head">
          <h4>
            {t('stats_pace_win_chance')} <span class="pg-tag">{t('stats_pace_experimental')}</span>
          </h4>
        </div>
        <AdvantageChart
          points={points()}
          {...WIN_TURNS}
          extent={50}
          yTicks={[
            { value: 40, label: '90%' },
            { value: 0, label: '50%' },
            { value: -40, label: '10%' },
          ]}
          height={120}
          label={t('stats_pace_win_chance_label')}
        />
      </section>
    </Show>
  )
}

const TOTALS = [
  { metric: 'science', icon: 'ICON_SCIENCE', label: () => t('stats_col_science') },
  { metric: 'culture', icon: 'ICON_CULTURE', label: () => t('stats_col_culture') },
  { metric: 'production', icon: 'ICON_PRODUCTION', label: () => t('stats_col_production') },
  { metric: 'cities', icon: 'ICON_CAPITAL', label: () => t('stats_col_cities') },
] as const satisfies readonly { metric: CivupAnalysisMetric; icon: string; label: () => string }[]

function TeamSection(props: { view: AnalysisView; sides: Sides; totals: boolean }) {
  const totals = createMemo(() => sideTotals(props.view))
  const lead = (metric: CivupAnalysisMetric, turn: number) => {
    const own = totals()(props.sides.own, metric, turn)
    const other = totals()(props.sides.other, metric, turn)
    return own == null || other == null ? null : own - other
  }
  const turns = () => props.view.coverage.turns
  const series = createMemo(() =>
    TEAM_METRICS.map(entry => ({
      ...entry,
      points: turns().flatMap((turn, index) => {
        const point = { turn, value: lead(entry.metric, turn) }
        const before = turns()[index - 1]
        return before != null && turn > before + 1 ? [{ turn: before + 1, value: null }, point] : [point]
      }),
    })).filter(entry => entry.points.filter(point => point.value != null).length > 1),
  )
  const [metric, setMetric] = createSignal<CivupAnalysisMetric>('science')
  const current = () => series().find(entry => entry.metric === metric()) ?? series()[0]
  /** The last turn recorded for everyone. */
  const last = createMemo(() => turns().findLast(turn => TOTALS.some(entry => lead(entry.metric, turn) != null)))
  const duel = () => props.sides.own.length === 1 && props.sides.other.length === 1
  return (
    <Show when={last() != null && (props.totals || current())}>
      <div class="pg-teams" data-single={!current() || !props.totals || undefined}>
        <Show when={current()}>
          {entry => (
            <section class="pg-card">
              <div class="pg-card-head">
                <h4>{duel() ? t('stats_pace_lead') : t('stats_pace_team_lead')}</h4>
                <div
                  class="pg-segmented"
                  role="group"
                  aria-label={duel() ? t('stats_pace_lead') : t('stats_pace_team_lead')}
                >
                  <For each={series()}>
                    {option => (
                      <button
                        type="button"
                        aria-pressed={entry().metric === option.metric ? 'true' : 'false'}
                        aria-label={option.label()}
                        onClick={() => setMetric(option.metric)}
                      >
                        <CivIcon id={option.icon} size={16} />
                      </button>
                    )}
                  </For>
                </div>
              </div>
              <AdvantageChart
                points={entry().points}
                height={120}
                label={
                  duel()
                    ? t('stats_pace_lead_label', { metric: entry().label() })
                    : t('stats_pace_team_lead_label', { metric: entry().label() })
                }
              />
            </section>
          )}
        </Show>
        <Show when={props.totals}>
          <section class="pg-card">
            <div class="pg-card-head">
              <h4>{duel() ? t('stats_pace_totals') : t('stats_pace_team_totals')}</h4>
              <Show when={last() !== turns().at(-1)}>
                <span class="pg-muted cu-num">T{last()}</span>
              </Show>
            </div>
            <div class="pg-stack">
              <For each={TOTALS.filter(entry => lead(entry.metric, last()!) != null)}>
                {entry => (
                  <SplitBar
                    left={totals()(props.sides.own, entry.metric, last()!)}
                    right={totals()(props.sides.other, entry.metric, last()!)}
                    icon={entry.icon}
                    label={entry.label()}
                    format={whole}
                  />
                )}
              </For>
            </div>
          </section>
        </Show>
      </div>
    </Show>
  )
}

const whole = (value: number) => formatStatistic(Math.round(value))

const BOARD_METRICS = ['science', 'culture', 'production'] as const

function Board(props: {
  view: AnalysisView
  entries: Entry[]
  you: AnalysisSubject | null
  data: BenchmarkData | null | undefined
}) {
  const sides = createMemo(() => sidesOf(props.view, props.you))
  /** Every row shows the same turn, so a player whose recording stopped earlier has no value. */
  const turn = createMemo(() =>
    props.view.coverage.turns.findLast(turn =>
      props.view.subjects.some(subject =>
        BOARD_METRICS.some(metric => subject.turns.find(point => point.turn === turn)?.values[metric] != null),
      ),
    ),
  )
  const last = (subject: AnalysisSubject, metric: CivupAnalysisMetric) =>
    subject.turns.find(point => point.turn === turn())?.values[metric] ?? null
  const max = (metric: CivupAnalysisMetric) =>
    Math.max(1, ...props.view.subjects.map(subject => last(subject, metric) ?? 0))
  const paceOf = (subject: AnalysisSubject) => props.entries.find(entry => entry.subject.key === subject.key)
  const groups = createMemo(() => {
    const sorted = (list: AnalysisSubject[]) =>
      list.toSorted((a, b) => (a.placement ?? 99) - (b.placement ?? 99) || (a.slot ?? 0) - (b.slot ?? 0))
    const pair = sides()
    if (pair && (pair.own.length > 1 || pair.other.length > 1))
      return [pair.own, pair.other].map(side => ({ team: side[0]!.team, subjects: sorted(side) }))
    const teams = new Set(props.view.subjects.map(subject => subject.team))
    if (teams.size > 2 && teams.size < props.view.subjects.length && !teams.has(null)) {
      const own = props.you?.team
      return [...teams]
        .sort((a, b) => Number(b === own) - Number(a === own) || a! - b!)
        .map(team => ({ team, subjects: sorted(props.view.subjects.filter(subject => subject.team === team)) }))
    }
    return [{ team: null, subjects: sorted(props.view.subjects) }]
  })
  const build = (subject: AnalysisSubject) =>
    props.view.events
      .filter(event => event.subjectKey === subject.key && event.type === 'districtBuilt')
      .sort((a, b) => a.turn - b.turn)
      .flatMap(event => {
        const type = districtType((event.details as { districtType?: number | string }).districtType)
        const icon = type && `ICON_${type.type}`
        return type && icon && icon in CIV_ICON_FILES ? [{ icon, name: type.name }] : []
      })
      .slice(0, 6)
  /** Each player against their own leader's games. Too few games, or an AI, gives no verdict. */
  const verdict = (subject: AnalysisSubject) => {
    const player = paceOf(subject)?.player
    const section = props.view.pace
    if (!player || !section || !props.data || player.isHuman === false) return null
    const target = paceTarget(section, player, paceBasis(player), 'civup', subject.rankBand ?? null)
    const find = enough(referenceFinder(props.data.references, section, props.data.benchmarks, target))
    const [best] = pickKeywords(paceFindings(player, subject.turns, find, 40).map(findingKeyword), 1, 1).sort(
      (a, b) => b.score - a.score,
    )
    return best ?? null
  }
  const groupResult = ({ team, subjects }: { team: number | null; subjects: AnalysisSubject[] }) => {
    const placement = subjects[0]?.placement
    return team == null || placement == null ? null : placement === 1 ? 'win' : 'loss'
  }
  return (
    <section class="pg-card pg-board" aria-label={t('stats_players')}>
      <For each={groups()}>
        {group => (
          <div class="pg-board-team">
            <div class="pg-board-row pg-board-header">
              <span class="pg-board-teamname" data-result={groupResult(group) ?? undefined}>
                {groupResult(group) === 'win'
                  ? t('stats_victory')
                  : groupResult(group) === 'loss'
                    ? t('stats_defeat')
                    : group.team == null
                      ? t('stats_players')
                      : `${t('stats_team')} ${group.team + 1}`}
              </span>
              <span />
              <span>
                <CivIcon id="ICON_CAPITAL" size={16} label={t('stats_col_cities')} tip />
              </span>
              <span>
                <CivIcon id="ICON_SCIENCE" size={16} label={t('stats_col_science')} tip />
              </span>
              <span>
                <CivIcon id="ICON_CULTURE" size={16} label={t('stats_col_culture')} tip />
              </span>
              <span>
                <CivIcon id="ICON_PRODUCTION" size={16} label={t('stats_col_production')} tip />
              </span>
              <span />
              <span class="pg-board-rp">
                {props.view.subjects.some(subject => subject.ratingDelta != null) ? t('stats_pace_rp') : ''}
              </span>
            </div>
            <For each={group.subjects}>
              {subject => (
                <div
                  class="pg-board-row"
                  data-you={subject.key === props.you?.key || undefined}
                  data-result={subject.placement == null ? undefined : subject.placement === 1 ? 'win' : 'loss'}
                >
                  <span class="pg-board-who">
                    <LeaderPortrait
                      leaderId={subject.leaderId ?? leaderIdForType(paceOf(subject)?.player.leader)}
                      size={32}
                      plain
                    />
                    <span class="pg-board-name">{subject.label}</span>
                    <Show when={subject.rankBand}>
                      {band => (
                        <RankEmblem tier={RANK_TIERS[band()]} label={t(`stats_pace_rank_${band()}`)} size={14} />
                      )}
                    </Show>
                  </span>
                  <span class="pg-board-build">
                    <For each={build(subject)}>
                      {item => <CivIcon id={item.icon} size={22} label={item.name} tip />}
                    </For>
                  </span>
                  <span class="pg-board-num cu-num">{formatStatistic(last(subject, 'cities'))}</span>
                  <For each={BOARD_METRICS}>{metric => <NumBar value={last(subject, metric)} max={max(metric)} />}</For>
                  <span class="cu-kws">
                    <Show when={verdict(subject)}>
                      {entry => <KeywordPill icon={entry().icon} label={keywordLabel(entry())} tone={entry().tone} />}
                    </Show>
                  </span>
                  <span
                    class="pg-board-rp cu-num"
                    data-tone={subject.ratingDelta == null ? undefined : subject.ratingDelta >= 0 ? 'good' : 'bad'}
                  >
                    {subject.ratingDelta == null ? '' : signedText(subject.ratingDelta)}
                  </span>
                </div>
              )}
            </For>
          </div>
        )}
      </For>
    </section>
  )
}

function NumBar(props: { value: number | null; max: number }) {
  return (
    <span class="pg-numbar">
      <span class="cu-num">{props.value == null ? '—' : whole(props.value)}</span>
      <span class="pg-numbar-track" aria-hidden="true">
        <span style={{ width: `${((props.value ?? 0) / props.max) * 100}%` }} />
      </span>
    </span>
  )
}

function Cohort(props: { cohort: BenchmarkCohort; n: number; single: boolean }) {
  const all = () => props.cohort.leader === ALL_LEADERS
  const band = () => props.cohort.rankBand
  const label = () =>
    [
      all() ? t('stats_all_leaders') : leaderTypeName(props.cohort.leader),
      cohortMode(props.cohort),
      band() ? t(`stats_pace_rank_${band()!}`) : null,
      props.single ? sourceLabel(props.cohort.source) : null,
      t('stats_pace_games_count', { count: formatStatistic(props.n) }),
      props.cohort.estimate ? t('stats_pace_estimate') : null,
    ]
      .filter(Boolean)
      .join(', ')
  return (
    <span class="pg-cohort">
      <CohortChip
        leaderId={all() ? null : leaderIdForType(props.cohort.leader)}
        tier={band() ? RANK_TIERS[band()!] : null}
        rankLabel={band() ? t(`stats_pace_rank_${band()!}`) : undefined}
        mode={[
          all() ? t('stats_all_leaders') : null,
          cohortMode(props.cohort),
          props.single ? sourceLabel(props.cohort.source) : null,
        ]
          .filter(Boolean)
          .join(', ')}
        games={props.n}
        label={label()}
      />
      <span class="pg-legend">
        <span>
          <i class="pg-swatch-band" aria-hidden="true" />
          {t('stats_pace_band')}
        </span>
        <span>
          <i class="pg-swatch-median" aria-hidden="true" />
          {t('stats_pace_median')}
        </span>
      </span>
    </span>
  )
}
