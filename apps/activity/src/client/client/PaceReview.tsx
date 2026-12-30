import type { Tone } from '../components/viz'
import type { AnalysisSubject, AnalysisView } from './analysis-view'
import type { BenchmarkData, PaceChartMetric, PaceKeyword, TimingLane } from './pace-review'
import type { BenchmarkCohort, CivupPacePlayer, CivupPaceSection } from '@civup/analyzer/pace'
import type { CivupAnalysisMetric } from '@civup/analyzer/postgame'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { ALL_LEADERS, isTeamMode } from '@civup/analyzer/pace/benchmarks'
import { CIV_ICON_FILES } from '../components/icons/civ-icon-manifest'
import { Skeleton } from '../components/stats/Figures'
import { teamName } from '../components/stats/format'
import { districtType } from '../components/stats/game-types'
import { LeaderPortrait, PlayerName } from '../components/stats/Identity'
import { RankEmblem } from '../components/stats/Rank'
import { Dropdown } from '../components/ui/Dropdown'
import { Tooltip } from '../components/ui/Tooltip'
import {
  AdvantageChart,
  BandChart,
  CivIcon,
  CohortChip,
  DeltaChip,
  KeywordPill,
  RefBar,
  signedText,
  StatCell,
  TurnTimeline,
} from '../components/viz'
import { isEmbedded } from '../platform/desktop-platform'
import { playerOrder } from './analysis-view'
import { benchmarkReferences, loadBenchmarks } from './benchmarks'
import { discountShare, discountTone, placedDistricts } from './discount-story'
import { DistrictSections } from './DistrictSections'
import { createGoalResults, GoalChip } from './Habits'
import { t } from './i18n'
import { leaderIdForType } from './leader-types'
import {
  citySettled,
  compareValue,
  createCohortFinder,
  DISTRICT_TIMINGS,
  districtFamily,
  findingKeyword,
  findingLine,
  isTiming,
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
import { PlayerFacts } from './PlayerFacts'
import { searchValue } from './public-data'
import { Starts } from './StartFacts'
import { metricLabel } from './statistics-labels'
import { formatStatistic } from './StatisticsChart'
import './pace-review.css'
import './district-sections.css'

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
    fourthCity: () => t('stats_timing_fourth_city'),
    feudalism: () => t('stats_timing_feudalism'),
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
  if (labels[id]) return labels[id]()
  return isTiming(id) ? (districtType(TIMING_ART[id].icon.slice(5))?.name ?? null) : null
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

export function selectedSubject(view: AnalysisView, search: Search, viewerId?: string | null) {
  const requested = searchValue(search, 'pacePlayer')
  const entries = reviewEntries(view)
  const subjects = isEmbedded() ? entries.map(entry => entry.subject) : view.subjects
  return (
    subjects.find(subject => String(subject.slot ?? subject.key) === requested) ??
    subjects.find(subject => subject.key === viewerId) ??
    entries.find(entry => entry.player.isHuman !== false)?.subject ??
    entries[0]?.subject ??
    subjects[0] ??
    null
  )
}

function benchmarkQuery(section: CivupPaceSection | undefined, entry: Entry | undefined) {
  return entry?.player.leader && section?.speed
    ? {
        leader: entry.player.leader,
        mode: section.mode,
        speed: section.speed,
        rankBand: entry.subject.rankBand ?? null,
      }
    : null
}

async function loadReview(query: NonNullable<ReturnType<typeof benchmarkQuery>>): Promise<BenchmarkData> {
  const [benchmarks, references] = await Promise.all([loadBenchmarks(query), benchmarkReferences()])
  return !isEmbedded() && isTeamMode(query.mode)
    ? {
        benchmarks: benchmarks.filter(row => row.cohort.pooled),
        references: references.filter(row => row.cohort.mode === 'team'),
      }
    : { benchmarks, references }
}

type Source = BenchmarkCohort['source']

const gameSources = (section: CivupPaceSection, player: CivupPacePlayer, data: BenchmarkData | null | undefined) =>
  data ? paceSources(data.benchmarks, paceTarget(section, player, paceBasis(player), 'civup')) : []

function pickSource(sources: Source[], search: Search) {
  const requested = searchValue(search, 'paceSource') as Source
  return sources.includes(requested) ? requested : (sources[0] ?? null)
}

const reviewTarget = (section: CivupPaceSection, { player, subject }: Entry, source: Source | null) =>
  source ? paceTarget(section, player, paceBasis(player), source, subject.rankBand ?? null) : null

const reviewReferences = (
  section: CivupPaceSection,
  data: BenchmarkData | null | undefined,
  target: BenchmarkCohort | null,
) => findOtherGames(referenceFinder(data?.references ?? [], section, data?.benchmarks ?? [], target))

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
  const you = createMemo(() => selectedSubject(props.view, props.search, props.viewerId))
  const selected = createMemo(() => subjects().find(entry => entry.subject === you()))
  const [data, setData] = createSignal<BenchmarkData | null | undefined>(undefined)
  createEffect(
    () => (props.part === 'teams' ? null : benchmarkQuery(props.view.pace, selected())),
    query => {
      if (!query) {
        setData(null)
        return
      }
      const controller = new AbortController()
      setData(undefined)
      loadReview(query)
        .then(loaded => {
          if (!controller.signal.aborted) setData(loaded)
        })
        .catch(error => {
          if (controller.signal.aborted) return
          console.error('Could not load pace benchmarks', error)
          setData(null)
        })
      return () => controller.abort()
    },
  )
  return (
    <div class="pace-review" data-game-review={!isEmbedded() || undefined}>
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
            named={props.part === 'player'}
          />
        )}
      </Show>
      <Show when={props.part !== 'player'}>
        <TeamBlocks view={props.view} you={you()} />
        <Show when={isEmbedded()} fallback={<DistrictSections view={props.view} you={you()} update={props.update} />}>
          <Districts view={props.view} you={you()} />
        </Show>
        <Show when={!props.part}>
          <Board view={props.view} entries={subjects()} you={you()} data={data()} search={props.search} />
        </Show>
        <Starts view={props.view} you={you()} />
      </Show>
    </div>
  )
}

export function districtIcon(type: number | string | null | undefined) {
  const icon = `ICON_${districtType(type)?.type}`
  return icon in CIV_ICON_FILES ? icon : 'ICON_DISTRICT'
}

/** Gives the first district its own icon and the eras their age, and leaves out steps that repeat those. */
function shownTimings(rows: ReturnType<typeof timingRows>, player: CivupPacePlayer, view: AnalysisView) {
  const { firstDistrict, goldenAge1 } = player.timings
  const first = player.districts?.find(district => district.built != null && district.built === firstDistrict)
  const repeated = first && districtFamily(first.type)
  const own = view.subjects.find(subject => subject.slot === player.slot)?.key
  const ages = view.events
    .filter(event => event.type === 'ageChanged' && event.subjectKey === own)
    .toSorted((a, b) => a.turn - b.turn)
  const golden = (turn: number) =>
    turn === goldenAge1 || ages.findLast(event => event.turn <= turn)?.details.currentHasGoldenAge === true
  const eras = new Set(rows.filter(row => row.id.startsWith('eraChange') && row.turn != null).map(row => row.turn))
  return rows
    .filter(row => {
      if (row.id === 'goldenAge1') return row.turn == null || !eras.has(row.turn)
      const family = row.id in DISTRICT_TIMINGS && DISTRICT_TIMINGS[row.id as keyof typeof DISTRICT_TIMINGS]
      return !(repeated && row.turn === firstDistrict && family === repeated)
    })
    .map(row => ({
      ...row,
      icon:
        row.id === 'firstDistrict' && first
          ? districtIcon(first.type)
          : row.id.startsWith('eraChange') && row.turn != null && golden(row.turn)
            ? TIMING_ART.goldenAge1.icon
            : TIMING_ART[row.id].icon,
    }))
}

function leaderOf(entry: Entry) {
  return entry.subject.leaderId ?? leaderIdForType(entry.player.leader)
}

/** Drops the finder's fallback to the players of the same match, which the page can't name. */
function findOtherGames(find: ReturnType<typeof referenceFinder>): ReturnType<typeof referenceFinder> {
  if (isEmbedded()) return find
  return (metric, turn) => {
    const reference = find(metric, turn)
    return reference?.cohort ? reference : null
  }
}

/** The selected player, whether they won, and their rating change. */
export function PlayerResult(props: { subject: AnalysisSubject }) {
  const won = () => props.subject.placement === 1
  return (
    <span class="pg-player-result">
      <span class="pg-player-name">
        <Show when={props.subject.player} fallback={props.subject.label}>
          {player => <PlayerName player={player()} avatar={false} />}
        </Show>
      </span>
      <Show when={props.subject.placement != null}>
        <strong data-result={won() ? 'win' : 'loss'}>{won() ? t('stats_victory') : t('stats_defeat')}</strong>
      </Show>
      <Show when={props.subject.ratingDelta != null}>
        <span class="pg-player-rp cu-num" data-tone={props.subject.ratingDelta! >= 0 ? 'good' : 'bad'}>
          {signedText(props.subject.ratingDelta!)} {t('stats_pace_rp')}
        </span>
      </Show>
    </span>
  )
}

function PlayerPace(props: {
  /** Names the player and their result, for a page whose header has neither. */
  named?: boolean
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
  const sources = createMemo(() => gameSources(section(), player(), props.data))
  const source = createMemo(() => pickSource(sources(), props.search))
  const target = createMemo(() => reviewTarget(section(), props.entry, source()))
  const finder = createMemo(() => createCohortFinder(props.data?.benchmarks ?? []))
  const lastTurn = () => player().turns.at(-1)?.turn ?? props.cursor
  const settled = createMemo(() => citySettled(player(), subject().turns))
  /** Long games outlast the similar ones, so this looks back to the last turn both have. */
  const similarUntil = (metric: PaceChartMetric, end: number) => {
    for (let turn = end; turn > 0; turn--) {
      const found = finder()(target(), metric, turn)
      if (found) return found
    }
    return null
  }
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
        similar: cohort ?? similarUntil(chart.metric, turn),
        typical,
        delta: typical == null ? undefined : Math.round(value!) - typical,
        color: comparison?.color,
      }
    }).filter(chart => chart.values.some(point => point.value != null)),
  )
  const cohort = createMemo(() => charts().find(chart => chart.similar)?.similar ?? null)
  const references = createMemo(() => reviewReferences(section(), props.data, target()))
  const comparedWith = (entry: PaceKeyword) => {
    const found =
      entry.kind === 'chart'
        ? finder()(target(), entry.metric as PaceChartMetric, entry.turn)
        : references()(entry.metric, entry.kind === 'timing' ? null : entry.turn)
    if (!found?.cohort) return null
    return { cohort: found.cohort, n: 'point' in found ? found.point.n : found.n }
  }
  const timings = createMemo(() => shownTimings(timingRows(player(), references(), lastTurn()), player(), props.view))
  const timingGames = () => {
    const games: { cohort: BenchmarkCohort; n: number }[] = []
    for (const { reference } of timings()) {
      if (!reference?.cohort || games.some(entry => sameGames(entry.cohort, reference.cohort!))) continue
      games.push({ cohort: reference.cohort, n: reference.n })
      if (isEmbedded()) break
    }
    return games
  }
  const timelineEnd = () => {
    if (isEmbedded()) return Math.ceil(Math.max(lastTurn(), ...timings().map(row => row.reference?.p50 ?? 0)) / 10) * 10
    const shown = timings().flatMap(row => (row.turn == null ? [] : [row.turn, row.reference?.p50 ?? 0]))
    return Math.ceil(Math.max(10, ...shown) * 1.05) + 1
  }
  /** Only references from enough games may colour a verdict. */
  const judged = createMemo(() => enough(references()))
  const keywords = createMemo(() => reviewKeywords(player(), subject().turns, target(), finder(), judged()))
  const goals = createGoalResults(section, () => player().slot)
  const discounts = createMemo(() => {
    const share = isEmbedded() ? null : discountShare(placedDistricts(props.view, subject()) ?? [])
    const tone: Tone | null = share && discountTone(share)
    if (!share || !tone) return null
    const value = { count: String(share.discounted), total: String(share.placed) }
    return {
      tone,
      label: tone === 'bad' ? t('stats_discounts_few', value) : t('stats_discounts_many', value),
      fact: t('stats_discounts_placed', value),
    }
  })
  const verdicts = createMemo(() =>
    (['good', 'bad'] as const)
      .map(tone => ({
        label: tone === 'good' ? t('stats_pace_went_well') : t('stats_pace_work_on'),
        goals: goals().filter(({ game }) => game.hit === (tone === 'good')),
        keywords: keywords().filter(entry => entry.tone === tone),
        discounts: discounts()?.tone === tone ? discounts() : null,
      }))
      .filter(row => row.goals.length || row.keywords.length || row.discounts),
  )
  const [chosen, setChosen] = createSignal<string | null | undefined>(undefined)
  const keyword = () => {
    const id = chosen()
    if (id === null) return null
    return (
      keywords().find(entry => entry.id === id) ??
      (isEmbedded() ? keywords().find(entry => entry.tone === 'bad') : null) ??
      null
    )
  }
  const sides = createMemo(() => sidesOf(props.view, subject()))
  const result = () =>
    subject().placement == null ? null : subject().placement === 1 ? ('win' as const) : ('loss' as const)
  const mode = () => {
    const pair = sides()
    return pair ? `${pair.own.length}v${pair.other.length}` : modeLabel(section().mode)
  }
  const comparison = () => (
    <>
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
    </>
  )
  const verdictList = () => (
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
                <Show when={row.discounts}>
                  {entry => (
                    <KeywordPill icon="i-ph:tag-fill" label={entry().label} tone={entry().tone} fact={entry().fact} />
                  )}
                </Show>
              </dd>
            </>
          )}
        </For>
      </dl>
    </Show>
  )
  return (
    <>
      <Show
        when={isEmbedded()}
        fallback={
          <div class="pg-strip">
            <div class="pg-bar">
              <Show when={props.named}>
                <PlayerResult subject={subject()} />
              </Show>
              {comparison()}
            </div>
            {verdictList()}
            <Show when={props.named && !isEmbedded()}>
              <PlayerFacts view={props.view} subject={subject()} />
            </Show>
          </div>
        }
      >
        <div class="pg-bar">
          <Show when={props.entries.length > 1}>
            <Dropdown
              ariaLabel={t('stats_pace_player')}
              value={String(player().slot)}
              options={props.entries.map(({ subject: entry, player: pace }) => ({
                value: String(pace.slot),
                label: entry.player
                  ? entry.label
                  : [entry.label, leaderTypeName(pace.leader)].filter(Boolean).join(', '),
              }))}
              onChange={value => props.update({ pacePlayer: value })}
            />
          </Show>
          {comparison()}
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
          {verdictList()}
        </header>
      </Show>

      <Show when={keyword()} keyed>
        {entry => (
          <KeywordDetail
            keyword={entry}
            player={player()}
            subject={subject()}
            basis={basis()}
            lastTurn={lastTurn()}
            compared={isEmbedded() ? null : comparedWith(entry)}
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
                band={chart.similar?.points.filter(point => point.turn <= lastTurn())}
                height={64}
                cursor={chart.turn}
                ticks={3}
                label={t('stats_pace_curve_label', { metric: chartLabel(chart.metric) })}
              />
              <Show when={!isEmbedded() && chart.similar && !sameGames(chart.similar.cohort, cohort()?.cohort)}>
                <GamesChip cohort={chart.similar!.cohort} n={chart.similar!.point.n} />
              </Show>
            </section>
          )}
        </For>
      </div>

      <Show when={timings().length}>
        <section class="pg-card pg-timings">
          <div class="pg-card-head">
            <h4>{t('stats_pace_timings')}</h4>
            <For each={timingGames()}>{games => <GamesChip cohort={games.cohort} n={games.n} />}</For>
          </div>
          <TurnTimeline
            items={timings().flatMap(row =>
              row.turn == null
                ? []
                : [
                    {
                      turn: row.turn,
                      icon: row.icon,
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
            to={timelineEnd()}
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
                    <CivIcon id={row.icon} size={18} />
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
  compared: { cohort: BenchmarkCohort; n: number } | null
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
        <Show when={props.compared}>{found => <GamesChip cohort={found().cohort} n={found().n} />}</Show>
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
  { metric: 'cities', icon: 'ICON_CAPITAL', label: () => t('stats_col_cities') },
  { metric: 'population', icon: 'ICON_CITIZEN', label: () => t('stats_col_population') },
  { metric: 'militaryStrength', icon: 'ICON_STRENGTH', label: () => metricLabel('militaryStrength') },
] as const satisfies readonly { metric: CivupAnalysisMetric; icon: string; label: () => string }[]

interface Sides {
  own: AnalysisSubject[]
  other: AnalysisSubject[]
}

/**
 * The two teams, or the two players of a duel. Null for free-for-all and other player counts.
 * Yours is first in Discord. The game page keeps the order of its player buttons.
 */
function sidesOf(view: AnalysisView, you: AnalysisSubject | null): Sides | null {
  const lead = isEmbedded()
    ? (you ?? view.subjects.find(subject => subject.placement === 1) ?? view.subjects[0])
    : playerOrder(view)[0]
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

function TeamBlocks(props: { view: AnalysisView; you: AnalysisSubject | null }) {
  const sides = createMemo(() => sidesOf(props.view, props.you))
  return (
    <Show when={sides()}>
      {value => (
        <>
          <WinChance view={props.view} own={value().own} />
          <TeamSection view={props.view} sides={value()} />
        </>
      )}
    </Show>
  )
}

const WIN_TURNS = { from: 40, to: 75 }

/** Never reaches 0 or 100%, also after the game was decided. */
function WinChance(props: { view: AnalysisView; own: AnalysisSubject[] }) {
  const team = () => props.own[0]!.team
  const points = createMemo(() => {
    const chance = props.view.winChance
    if (!chance || (team() !== chance.team && team() !== chance.opponent)) return []
    const sign = team() === chance.team ? 1 : -1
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
          label={
            isEmbedded()
              ? t('stats_pace_win_chance_label')
              : t('stats_pace_side_win_chance', { side: sideName(props.own) })
          }
        />
      </section>
    </Show>
  )
}

const sideName = (side: AnalysisSubject[]) => (side.length > 1 ? teamName(side[0]!.team ?? 0) : side[0]!.label)

function SideValue(props: { side: AnalysisSubject[]; value: number | null; color: string }) {
  return (
    <span class="pg-side">
      <span class="pg-side-leaders" aria-hidden="true">
        <For each={props.side}>{subject => <LeaderPortrait leaderId={subject.leaderId ?? null} size={20} plain />}</For>
      </span>
      <span class="pg-side-name">{sideName(props.side)}</span>
      <strong class="cu-num" style={{ color: props.color }}>
        {props.value == null ? '—' : whole(props.value)}
      </strong>
    </span>
  )
}

function TeamSection(props: { view: AnalysisView; sides: Sides }) {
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
  const [hover, setHover] = createSignal<number | null>(null)
  const current = () => series().find(entry => entry.metric === metric()) ?? series()[0]
  const duel = () => props.sides.own.length === 1 && props.sides.other.length === 1
  const title = () => (duel() ? t('stats_pace_lead') : t('stats_pace_team_lead'))
  return (
    <Show when={current()}>
      {entry => {
        const turn = () => hover() ?? entry().points.findLast(point => point.value != null)!.turn
        return (
          <section class="pg-card">
            <div class="pg-card-head">
              <h4>{title()}</h4>
              <div class="pg-segmented" role="group" aria-label={title()}>
                <For each={series()}>
                  {option => (
                    <Tooltip content={option.label()}>
                      {trigger => (
                        <button
                          {...trigger}
                          type="button"
                          aria-pressed={entry().metric === option.metric ? 'true' : 'false'}
                          aria-label={option.label()}
                          onClick={() => setMetric(option.metric)}
                        >
                          <CivIcon id={option.icon} size={16} />
                        </button>
                      )}
                    </Tooltip>
                  )}
                </For>
              </div>
            </div>
            <div class="pg-sides">
              <SideValue
                side={props.sides.own}
                value={totals()(props.sides.own, entry().metric, turn())}
                color="var(--team-1)"
              />
              <SideValue
                side={props.sides.other}
                value={totals()(props.sides.other, entry().metric, turn())}
                color="var(--team-2)"
              />
              <span class="pg-muted cu-num">
                {t('stats_turn')} {turn()}
              </span>
            </div>
            <AdvantageChart
              points={entry().points}
              height={120}
              cursor={hover()}
              onCursor={setHover}
              label={
                !isEmbedded()
                  ? t('stats_pace_side_lead', {
                      metric: entry().label(),
                      side: sideName(props.sides.own),
                      other: sideName(props.sides.other),
                    })
                  : duel()
                    ? t('stats_pace_lead_label', { metric: entry().label() })
                    : t('stats_pace_team_lead_label', { metric: entry().label() })
              }
            />
          </section>
        )
      }}
    </Show>
  )
}

const whole = (value: number) => formatStatistic(Math.round(value))

/** The districts a player completed, in the order they placed them. */
export function completedDistricts(view: AnalysisView, subject: AnalysisSubject) {
  const recorded = view.pace?.players.find(player => player.slot === subject.slot)?.districts
  const placed =
    recorded ??
    view.events
      .filter(event => event.subjectKey === subject.key && event.type === 'districtBuilt')
      .toSorted((a, b) => a.turn - b.turn)
      .flatMap(event => {
        const type = event.details.districtType
        return typeof type === 'number' && districtType(type)
          ? [{ type, placed: event.turn, built: event.turn, discounted: null }]
          : []
      })
  return placed.flatMap(district => (district.built == null ? [] : [{ ...district, built: district.built }]))
}

/** Everything a player built, by district, and how many they placed at the discounted price. */
function districtSummary(view: AnalysisView, subject: AnalysisSubject) {
  const completed = completedDistricts(view, subject)
  const types = new Map<number, typeof completed>()
  for (const district of completed) types.set(district.type, [...(types.get(district.type) ?? []), district])
  return {
    subject,
    total: completed.length,
    discounted: completed.filter(district => district.discounted === true).length,
    full: completed.filter(district => district.discounted === false).length,
    types: [...types].map(([type, built]) => ({
      icon: districtIcon(type),
      name: districtType(type)?.name ?? metricLabel('districtsBuilt'),
      count: built.length,
      discounted: built.filter(district => district.discounted === true).length,
    })),
  }
}

function Districts(props: { view: AnalysisView; you: AnalysisSubject | null }) {
  const rows = createMemo(() =>
    props.view.subjects
      .toSorted((a, b) => (a.team ?? -1) - (b.team ?? -1) || (a.slot ?? 0) - (b.slot ?? 0))
      .map(subject => districtSummary(props.view, subject)),
  )
  const priced = () => rows().some(row => row.discounted || row.full)
  return (
    <Show when={rows().some(row => row.total)}>
      <section class="pg-card pg-districts" aria-label={metricLabel('districtsBuilt')}>
        <div class="pg-district-row pg-district-header" data-priced={priced() || undefined}>
          <h4>{metricLabel('districtsBuilt')}</h4>
          <span>{t('stats_districts_total')}</span>
          <Show when={priced()}>
            <span>{t('stats_districts_discounted')}</span>
            <span>{t('stats_districts_full_price')}</span>
          </Show>
          <span />
        </div>
        <For each={rows()}>
          {row => (
            <div
              class="pg-district-row"
              data-you={row.subject.key === props.you?.key || undefined}
              data-priced={priced() || undefined}
            >
              <span class="pg-board-who">
                <LeaderPortrait leaderId={row.subject.leaderId ?? null} size={32} plain />
                <span class="pg-board-name">
                  <Show when={row.subject.player} fallback={row.subject.label}>
                    {player => <PlayerName player={player()} avatar={false} />}
                  </Show>
                </span>
              </span>
              <strong class="cu-num">{formatStatistic(row.total)}</strong>
              <Show when={priced()}>
                <span class="cu-num">{row.discounted || row.full ? formatStatistic(row.discounted) : '—'}</span>
                <span class="cu-num">{row.discounted || row.full ? formatStatistic(row.full) : '—'}</span>
              </Show>
              <span class="pg-district-types">
                <For each={row.types}>
                  {type => (
                    <span class="pg-district-type cu-num">
                      <CivIcon id={type.icon} size={24} label={type.name} tip />
                      {formatStatistic(type.count)}
                      <Show when={type.discounted}>
                        <span class="pg-discount">
                          <span class="i-ph:tag-fill" role="img" aria-label={t('stats_districts_discounted')} />
                          {formatStatistic(type.discounted)}
                        </span>
                      </Show>
                    </span>
                  )}
                </For>
              </span>
            </div>
          )}
        </For>
      </section>
    </Show>
  )
}

/** Players by team, or one group when nobody shares a team. Yours is first in Discord. */
export function playerGroups(
  view: AnalysisView,
  you: AnalysisSubject | null,
): { team: number | null; subjects: AnalysisSubject[] }[] {
  if (!isEmbedded()) {
    const subjects = playerOrder(view)
    const byTeam = Map.groupBy(subjects, subject => subject.team)
    if (byTeam.has(null) || byTeam.size < 2 || byTeam.size === subjects.length) return [{ team: null, subjects }]
    return [...byTeam].map(([team, members]) => ({ team, subjects: members }))
  }
  const sorted = (list: AnalysisSubject[]) =>
    list.toSorted((a, b) => (a.placement ?? 99) - (b.placement ?? 99) || (a.slot ?? 0) - (b.slot ?? 0))
  const pair = sidesOf(view, you)
  if (pair && (pair.own.length > 1 || pair.other.length > 1))
    return [pair.own, pair.other].map(side => ({ team: side[0]!.team, subjects: sorted(side) }))
  const teams = new Set(view.subjects.map(subject => subject.team))
  if (teams.size > 2 && teams.size < view.subjects.length && !teams.has(null)) {
    const own = you?.team
    return [...teams]
      .sort((a, b) => Number(b === own) - Number(a === own) || a! - b!)
      .map(team => ({ team, subjects: sorted(view.subjects.filter(subject => subject.team === team)) }))
  }
  return [{ team: null, subjects: sorted(view.subjects) }]
}
type PlayerGroup = ReturnType<typeof playerGroups>[number]

function groupResult({ team, subjects }: PlayerGroup) {
  const placement = subjects[0]?.placement
  return team == null || placement == null ? null : placement === 1 ? 'win' : 'loss'
}

function groupName(group: PlayerGroup) {
  const result = groupResult(group)
  if (result) return t(result === 'win' ? 'stats_victory' : 'stats_defeat')
  return group.team == null ? t('stats_players') : `${t('stats_team')} ${group.team + 1}`
}

const BOARD_METRICS = ['science', 'culture', 'production'] as const

function Board(props: {
  view: AnalysisView
  entries: Entry[]
  you: AnalysisSubject | null
  data: BenchmarkData | null | undefined
  search: Search
}) {
  const [reviews, setReviews] = createSignal<ReadonlyMap<string, BenchmarkData>>(new Map())
  createEffect(
    () => (isEmbedded() ? null : { entries: props.entries, section: props.view.pace }),
    input => {
      if (!input) return
      let current = true
      setReviews(new Map())
      for (const entry of input.entries) {
        const query = entry.player.isHuman === false ? null : benchmarkQuery(input.section, entry)
        if (!query) continue
        loadReview(query)
          .then(loaded => {
            if (current) setReviews(known => new Map(known).set(entry.subject.key, loaded))
          })
          .catch(error => console.error('Could not load pace benchmarks', error))
      }
      return () => {
        current = false
      }
    },
  )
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
  const groups = createMemo(() => playerGroups(props.view, props.you))
  /** The strongest of the chips this player has at the top when selected. */
  const strongest = (subject: AnalysisSubject) => {
    const entry = paceOf(subject)
    const section = props.view.pace
    const data = reviews().get(subject.key)
    if (!entry || !section || !data) return null
    const source = pickSource(gameSources(section, entry.player, data), props.search)
    const target = reviewTarget(section, entry, source)
    const judged = enough(reviewReferences(section, data, target))
    const chips = reviewKeywords(entry.player, subject.turns, target, createCohortFinder(data.benchmarks), judged)
    return chips.toSorted((a, b) => b.score - a.score)[0] ?? null
  }
  /** Each player against their own leader's games. Too few games, or an AI, gives no verdict. */
  const verdict = (subject: AnalysisSubject) => {
    if (!isEmbedded()) return strongest(subject)
    const player = paceOf(subject)?.player
    const section = props.view.pace
    if (!player || !section || !props.data || player.isHuman === false) return null
    const target = paceTarget(section, player, paceBasis(player), 'civup', subject.rankBand ?? null)
    const find = enough(findOtherGames(referenceFinder(props.data.references, section, props.data.benchmarks, target)))
    const [best] = pickKeywords(paceFindings(player, subject.turns, find, 40).map(findingKeyword), 1, 1).sort(
      (a, b) => b.score - a.score,
    )
    return best ?? null
  }
  return (
    <section class="pg-card pg-board" aria-label={t('stats_players')}>
      <For each={groups()}>
        {group => (
          <div class="pg-board-team">
            <div class="pg-board-row pg-board-header">
              <span class="pg-board-teamname" data-result={groupResult(group) ?? undefined}>
                {groupName(group)}
              </span>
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
                    <span class="pg-board-name">
                      <Show when={subject.player} fallback={subject.label}>
                        {player => <PlayerName player={player()} avatar={false} />}
                      </Show>
                    </span>
                    <Show when={subject.rankBand}>
                      {band => (
                        <RankEmblem tier={RANK_TIERS[band()]} label={t(`stats_pace_rank_${band()}`)} size={14} />
                      )}
                    </Show>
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

/** A player's portrait and name in the first cell of a table row. */
export function Who(props: { subject: AnalysisSubject }) {
  return (
    <span class="pg-board-who" role="cell">
      <LeaderPortrait leaderId={props.subject.leaderId ?? null} size={32} plain />
      <span class="pg-board-name">
        <Show when={props.subject.player} fallback={props.subject.label}>
          {player => <PlayerName player={player()} avatar={false} />}
        </Show>
      </span>
    </span>
  )
}

export function NumBar(props: { value: number | null; max: number }) {
  return (
    <span class="pg-numbar">
      <span class="cu-num">{props.value == null ? '—' : whole(props.value)}</span>
      <span class="pg-numbar-track" aria-hidden="true">
        <span style={{ width: `${((props.value ?? 0) / props.max) * 100}%` }} />
      </span>
    </span>
  )
}

const sameGames = (a: BenchmarkCohort, b: BenchmarkCohort | undefined) =>
  a.leader === b?.leader && a.mode === b.mode && a.rankBand === b.rankBand && a.source === b.source

/** Whose games typical values come from. */
function GamesChip(props: { cohort: BenchmarkCohort; n: number; source?: boolean }) {
  const all = () => props.cohort.leader === ALL_LEADERS
  const band = () => props.cohort.rankBand
  const text = (parts: (string | null)[]) => parts.filter(Boolean).join(', ')
  return (
    <CohortChip
      leaderId={all() ? null : leaderIdForType(props.cohort.leader)}
      tier={band() ? RANK_TIERS[band()!] : null}
      rankLabel={band() ? t(`stats_pace_rank_${band()!}`) : undefined}
      mode={text([
        all() ? t('stats_all_leaders') : null,
        cohortMode(props.cohort),
        props.source ? sourceLabel(props.cohort.source) : null,
      ])}
      games={props.n}
      label={text([
        all() ? t('stats_all_leaders') : leaderTypeName(props.cohort.leader),
        cohortMode(props.cohort),
        band() ? t(`stats_pace_rank_${band()!}`) : null,
        props.source ? sourceLabel(props.cohort.source) : null,
        t('stats_pace_games_count', { count: formatStatistic(props.n) }),
        props.cohort.estimate ? t('stats_pace_estimate') : null,
      ])}
    />
  )
}

function Cohort(props: { cohort: BenchmarkCohort; n: number; single: boolean }) {
  return (
    <span class="pg-cohort">
      <GamesChip cohort={props.cohort} n={props.n} source={props.single && isEmbedded()} />
      <span class="pg-legend">
        <span>
          <i class="pg-swatch-band" aria-hidden="true" />
          {t('stats_pace_band')}
        </span>
        <span>
          <i class="pg-swatch-median" aria-hidden="true" />
          {t('stats_pace_typical')}
        </span>
      </span>
    </span>
  )
}
