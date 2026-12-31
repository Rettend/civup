import type { AnalysisView } from './analysis-view'
import type { ExplorerProps } from './GameReview'
import type { SavedDetails } from './match-details'
import type { MatchVote } from './match-votes'
import type { PublicMatch, PublicRead } from './public-data'
import type { CivupAnalysisMetric } from '@civup/analyzer/postgame'
import type { PublicGameAnalysisResponse, PublicGameFiles } from '@civup/session/game-archive'
import { useSearchParams } from '@solidjs/router'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { CIVUP_ANALYSIS_METRICS, CIVUP_DEAL_METRICS, CIVUP_MAYHEM_METRICS } from '@civup/analyzer/postgame'
import { InfoTip, Panel } from '../components/stats/Figures'
import { Button } from '../components/ui/Button'
import { Dropdown } from '../components/ui/Dropdown'
import { Slider } from '../components/ui/Slider'
import { Tabs } from '../components/ui/Tabs'
import { TextInput } from '../components/ui/TextInput'
import { isDesktop, isEmbedded } from '../platform/desktop-platform'
import { canonicalAnalysisView, viewSeries } from './analysis-view'
import { ArchiveFileList, validArchiveFiles } from './ArchiveFiles'
import { GameReview, PlayerBar } from './GameReview'
import { t } from './i18n'
import { CombatSummary, GoldSummary } from './LogSummaries'
import { matchedDetails, preferDetails, savedMatchDetails } from './match-details'
import { PaceReview, reviewEntries } from './PaceReview'
import { createPublicRead, searchValue } from './public-data'
import { metricLabel, metricUnit, supportedMetrics } from './statistics-labels'
import { boundAnalysis } from './statistics-model'
import { StatisticsChart, formatStatistic as number } from './StatisticsChart'
import { ReadState, Identity } from './StatisticsIdentity'
import './statistics.css'

const groups = ['economy', 'research', 'expansion', 'military', 'timeline'] as const
type Group = (typeof groups)[number]
const eventGroups: Partial<Record<string, Group>> = {
  cityProductionChanged: 'expansion',
  cityBuiltItemCompleted: 'expansion',
  cityFirstObserved: 'expansion',
  cityOwnerChanged: 'expansion',
  districtPlaced: 'expansion',
  districtBuilt: 'expansion',
  districtFirstObserved: 'expansion',
  districtOwnerChanged: 'expansion',
  techCompleted: 'research',
  civicCompleted: 'research',
  governmentChanged: 'research',
  unitFirstObserved: 'military',
  unitNoLongerObserved: 'military',
  unitTypeChanged: 'military',
  tileImprovementChanged: 'economy',
  goodyHutCategoryCountChanged: 'economy',
}
const eventKeys = {
  cityProductionChanged: 'stats_event_production',
  cityBuiltItemCompleted: 'stats_event_completion',
  cityFirstObserved: 'stats_event_city',
  cityOwnerChanged: 'stats_event_city_owner',
  districtPlaced: 'stats_event_district',
  districtBuilt: 'stats_event_district_built',
  districtFirstObserved: 'stats_event_district',
  districtOwnerChanged: 'stats_event_district_owner',
  techCompleted: 'stats_event_tech',
  civicCompleted: 'stats_event_civic',
  governmentChanged: 'stats_event_government',
  unitFirstObserved: 'stats_event_unit',
  unitNoLongerObserved: 'stats_event_unit_missing',
  unitTypeChanged: 'stats_event_unit_type',
  tileImprovementChanged: 'stats_event_improvement',
  goodyHutCategoryCountChanged: 'stats_event_hut',
  dedicationChanged: 'stats_event_dedication',
  ageChanged: 'stats_event_age',
  pantheonChanged: 'stats_event_pantheon',
  cityReligionChanged: 'stats_event_religion',
  governorAssigned: 'stats_event_governor',
  governorPromoted: 'stats_event_governor_promotion',
} as const
function groupLabel(group: Group) {
  return t(`stats_group_${group}`)
}

type Search = Record<string, string | string[] | undefined>

/** The turns picked in the explorer. They're in the address, so the review follows them from its own panel. */
function createTurnRange(view: () => AnalysisView, search: () => Search) {
  const minTurn = () => view().coverage.turns[0] ?? 0
  const maxTurn = () => view().coverage.turns.at(-1) ?? 0
  const from = createMemo(() =>
    Math.min(maxTurn(), Math.max(minTurn(), Number(searchValue(search(), 'turnFrom')) || minTurn())),
  )
  const to = createMemo(() =>
    Math.max(from(), Math.min(maxTurn(), Number(searchValue(search(), 'turnTo')) || maxTurn())),
  )
  const cursor = createMemo(() => Math.max(from(), Math.min(to(), Number(searchValue(search(), 'turn')) || to())))
  return { minTurn, maxTurn, from, to, cursor }
}

/** The analysis read for a match page. The scoreboard, review, overview and explorer share it. */
export function createMatchAnalysis(match: () => PublicMatch | null, enabled: () => boolean) {
  const [reload, setReload] = createSignal(0)
  const remote = createPublicRead<PublicGameAnalysisResponse>(
    () => {
      const value = match()
      return enabled() && value ? `/${encodeURIComponent(value.id)}/analysis` : null
    },
    '/api/public/games',
    reload,
  )
  const [saved, setSaved] = createSignal<SavedDetails | null>(null)
  createEffect(
    () => {
      const current = match()
      return enabled() && isDesktop() && current?.completedAt != null ? current : null
    },
    current => {
      setSaved(null)
      if (!current) return
      const controller = new AbortController()
      void savedMatchDetails(current, controller.signal)
        .then(result => {
          if (!controller.signal.aborted) setSaved(result)
        })
        .catch(() => {
          if (!controller.signal.aborted) setSaved(null)
        })
      return () => controller.abort()
    },
  )
  const remoteReport = createMemo(() => {
    const value = remote()
    const current = match()
    return value.status === 'ready' && value.data.status === 'completed' && current
      ? boundAnalysis(value.data, current)
      : null
  })
  const report = createMemo(() => {
    const local = saved()
    return preferDetails(local?.matchId === match()?.id && enabled() ? local : null, remoteReport())
  })
  const state = (): PublicRead<PublicGameAnalysisResponse> => {
    const selected = report()
    return selected ? { status: 'ready', data: selected } : remote()
  }
  const response = () => {
    const value = state()
    return value.status === 'ready' ? value.data : null
  }
  const local = createMemo(() => matchedDetails(saved(), report()))
  const view = createMemo(() => {
    const value = report()
    const spawns = local()?.spawns
    return value && { ...canonicalAnalysisView(value, match()!.participants), ...(spawns && { spawns }) }
  })
  const rating = () => local()?.rating
  return { state, response, report, view, rating, reload: () => setReload(value => value + 1) }
}
export type MatchAnalysisRead = ReturnType<typeof createMatchAnalysis>

/** One player's review. Shows the processing state until the report exists. */
export function MatchReview(props: { match: PublicMatch; read: MatchAnalysisRead; viewerId?: string | null }) {
  const [search, setSearch] = useSearchParams()
  const response = () => props.read.response()
  const view = () => props.read.view()
  return (
    <Show
      when={
        props.read.state().status !== 'missing' &&
        props.read.state().status !== 'unconfigured' &&
        props.read.state().status !== 'idle' &&
        response()?.status !== 'unavailable' &&
        (!view() || reviewEntries(view()!).length)
      }
    >
      <Panel
        title={t('stats_postgame')}
        class="stats-analysis"
        actions={
          <Show when={response()?.status === 'pending' || response()?.status === 'failed'}>
            <Button variant="quiet" size="sm" onClick={() => props.read.reload()}>
              {t('refresh')}
            </Button>
          </Show>
        }
      >
        <ReadState state={props.read.state()} retry={() => props.read.reload()}>
          <Show
            when={view()}
            fallback={
              <p class="stats-analysis-state" role="status">
                {response()?.status === 'pending'
                  ? t('stats_analysis_pending')
                  : response()?.status === 'failed'
                    ? t('stats_analysis_failed')
                    : t('stats_analysis_unavailable')}
              </p>
            }
          >
            {value => {
              const cursor = isEmbedded()
                ? createTurnRange(value, () => search).cursor
                : () => value().coverage.turns.at(-1) ?? 0
              return (
                <PaceReview
                  part="player"
                  view={value()}
                  viewerId={props.viewerId}
                  cursor={cursor()}
                  search={search}
                  update={setSearch}
                />
              )
            }}
          </Show>
        </ReadState>
      </Panel>
    </Show>
  )
}

/** Team comparisons and statistics for the same player as the review. */
export function MatchStatistics(props: {
  vote?: MatchVote | null
  match: PublicMatch
  read: MatchAnalysisRead
  viewerId?: string | null
}) {
  const [search, setSearch] = useSearchParams()
  return (
    <Show when={props.read.view()}>
      {view => (
        <Panel title={t('statistics')} class="stats-analysis">
          <AnalysisExplorer
            reviewPart="teams"
            rating={props.read.rating()}
            vote={props.vote}
            view={view()}
            teamMode={props.match.gameMode !== 'ffa'}
            viewerId={props.viewerId}
            search={search}
            update={setSearch}
          />
        </Panel>
      )}
    </Show>
  )
}

export function MatchPlayers(props: { vote: MatchVote | null; read: MatchAnalysisRead; viewerId?: string | null }) {
  const [search, update] = useSearchParams()
  if (isEmbedded()) return null
  return (
    <Show when={props.read.view()}>
      {view => (
        <PlayerBar
          rating={props.read.rating()}
          vote={props.vote}
          view={view()}
          viewerId={props.viewerId}
          search={search}
          update={update}
        />
      )}
    </Show>
  )
}

export function AnalysisExplorer(props: ExplorerProps) {
  return <>{isEmbedded() ? <EmbeddedAnalysis {...props} /> : <GameReview {...props} />}</>
}

function EmbeddedAnalysis(props: ExplorerProps) {
  const group = createMemo(() =>
    groups.includes(searchValue(props.search, 'analysis') as Group)
      ? (searchValue(props.search, 'analysis') as Group)
      : 'economy',
  )
  const metric = createMemo<CivupAnalysisMetric>(() => {
    const requested = searchValue(props.search, 'metric')
    if (supportedMetrics(group() === 'timeline' ? undefined : group()).includes(requested as CivupAnalysisMetric))
      return requested as CivupAnalysisMetric
    return group() === 'research'
      ? 'science'
      : group() === 'expansion'
        ? 'cities'
        : group() === 'military'
          ? 'units'
          : 'production'
  })
  const selection = createMemo(() => {
    const value = searchValue(props.search, 'subject', 'all')
    return (value === 'teams' && props.teamMode && props.view.subjects.some(subject => subject.team != null)) ||
      props.view.subjects.some(subject => subject.key === value)
      ? value
      : 'all'
  })
  const { minTurn, maxTurn, from, to, cursor } = createTurnRange(
    () => props.view,
    () => props.search,
  )
  const series = createMemo(() =>
    viewSeries(props.view, metric(), selection(), t('stats_team')).map(row =>
      Object.assign(row, { points: row.points.filter(point => point.x >= from() && point.x <= to()) }),
    ),
  )
  const events = createMemo(() =>
    props.view.events
      .filter(
        event =>
          event.turn >= from() &&
          event.turn <= to() &&
          (selection() === 'all' || selection() === 'teams' || event.subjectKey === selection()) &&
          (group() === 'timeline' || eventGroups[event.type] === group()),
      )
      .sort((a, b) => a.turn - b.turn),
  )
  const [eventPage, setEventPage] = createSignal(0)
  const page = () => Math.min(eventPage(), Math.max(0, Math.ceil(events().length / 40) - 1))
  const definition = () => CIVUP_ANALYSIS_METRICS[metric()]
  const note = () =>
    definition().semantics === 'city-yield-rate'
      ? t('stats_city_yields')
      : metric() === 'treasury'
        ? t('stats_treasury_explanation')
        : metric() === 'units'
          ? t('stats_units_explanation')
          : metric().startsWith('damage')
            ? t('stats_damage_note')
            : (CIVUP_MAYHEM_METRICS as readonly string[]).includes(metric())
              ? t('stats_losses_note')
              : (CIVUP_DEAL_METRICS as readonly string[]).includes(metric())
                ? t('stats_gold_deals_note')
                : ''
  return (
    <>
      <div class="stats-analysis-coverage">
        <span>
          {props.view.coverage.state === 'unavailable' ? t('stats_unavailable') : t('stats_partial')}{' '}
          <span class="ml-1">
            {number(props.view.coverage.turns.length)} {t('stats_captured_turns')}
          </span>
        </span>
        <span>
          {t('stats_turn')} {minTurn()}–{maxTurn()}
        </span>
        <span>
          {number(props.view.coverage.gaps.length)} {t('stats_gaps')}
        </span>
        <span>
          {number(props.view.coverage.failedCaptures)} {t('stats_unreadable_saves')}
        </span>
        <InfoTip text={`${t('stats_coverage_explanation')} ${t('stats_unsupported_summary')}`} />
      </div>
      <Show when={props.view.subjects.some(subject => subject.turns.length)}>
        <PaceReview
          part={props.reviewPart}
          view={props.view}
          viewerId={props.viewerId}
          cursor={cursor()}
          search={props.search}
          update={props.update}
        />
      </Show>
      <nav class="stats-analysis-nav" aria-label={t('statistics')}>
        <Tabs
          value={group()}
          options={groups.map(value => ({ value, label: groupLabel(value) }))}
          onChange={value => {
            props.update({ analysis: value, metric: undefined })
            setEventPage(0)
          }}
        />
      </nav>
      <div class="stats-analysis-controls">
        <label>
          {t('stats_compare')}
          <Dropdown
            ariaLabel={t('stats_compare')}
            value={selection()}
            options={[
              { value: 'all', label: t('stats_all_players') },
              ...(props.teamMode && props.view.subjects.some(subject => subject.team != null)
                ? [{ value: 'teams', label: t('stats_team_totals') }]
                : []),
              ...props.view.subjects.map(subject => ({ value: subject.key, label: subject.label })),
            ]}
            onChange={value => props.update({ subject: value })}
          />
        </label>
        <label>
          {t('stats_metric')}
          <Dropdown
            ariaLabel={t('stats_metric')}
            value={metric()}
            options={supportedMetrics(group() === 'timeline' ? undefined : group()).map(key => ({
              value: key,
              label: metricLabel(key),
            }))}
            onChange={value => props.update({ metric: value })}
          />
        </label>
        <label>
          {t('stats_from_turn')}
          <TextInput
            type="number"
            min={String(minTurn())}
            max={String(to())}
            value={from()}
            onChange={event => props.update({ turnFrom: event.currentTarget.value })}
          />
        </label>
        <label>
          {t('stats_to_turn')}
          <TextInput
            type="number"
            min={String(from())}
            max={String(maxTurn())}
            value={to()}
            onChange={event => props.update({ turnTo: event.currentTarget.value })}
          />
        </label>
      </div>
      <Show when={note() || selection() === 'teams'}>
        <span class="stats-analysis-note">
          <InfoTip
            text={[note(), selection() === 'teams' ? t('stats_team_sum_explanation') : ''].filter(Boolean).join(' ')}
          />
        </span>
      </Show>
      <Show when={group() === 'military'}>
        <CombatSummary view={props.view} from={from()} to={to()} teamMode={props.teamMode} />
      </Show>
      <Show when={group() === 'economy'}>
        <GoldSummary view={props.view} from={from()} to={to()} teamMode={props.teamMode} />
      </Show>
      <StatisticsChart
        title={metricLabel(metric())}
        unit={metricUnit(metric())}
        series={series()}
        cursor={cursor()}
        milestones={events().map(event => event.turn)}
      />
      <label class="stats-turn-control">
        {t('stats_turn')} {cursor()}
        <Slider
          ariaLabel={t('stats_turn')}
          min={from()}
          max={to()}
          step={1}
          value={cursor()}
          onInput={value => props.update({ turn: String(value) })}
        />
      </label>
      <div class="stats-list-heading">
        <h3>
          {t('stats_development_timeline')} <InfoTip text={t('stats_inferred_explanation')} />
        </h3>
        <span>
          {number(events().length)} {t('stats_events')}
        </span>
      </div>
      <ol class="stats-event-timeline">
        <For each={events().slice(page() * 40, page() * 40 + 40)}>
          {event => (
            <li data-selected={event.turn === cursor() ? 'true' : undefined}>
              <Button
                variant="quiet"
                size="sm"
                class="stats-event-turn"
                onClick={() => props.update({ turn: String(event.turn) })}
              >
                {t('stats_turn')} {event.previousTurn}–{event.turn}
              </Button>
              <Show when={props.view.subjects.find(subject => subject.key === event.subjectKey)}>
                {subject => (
                  <Show when={subject().player} fallback={<span class="client-identity">{subject().label}</span>}>
                    {player => <Identity player={player()} linked />}
                  </Show>
                )}
              </Show>
              <span>{t(eventKeys[event.type] ?? 'stats_event_change')}</span>
              <small>{t('stats_inferred')}</small>
            </li>
          )}
        </For>
      </ol>
      <Show when={!events().length}>
        <p class="cu-muted">{t('stats_no_events')}</p>
      </Show>
      <Show when={events().length > 40}>
        <div class="stats-pagination">
          <Button variant="secondary" size="sm" disabled={page() === 0} onClick={() => setEventPage(page() - 1)}>
            {t('previous')}
          </Button>
          <span class="cu-num">
            {page() + 1} / {Math.max(1, Math.ceil(events().length / 40))}
          </span>
          <Button
            variant="secondary"
            size="sm"
            disabled={(page() + 1) * 40 >= events().length}
            onClick={() => setEventPage(page() + 1)}
          >
            {t('next')}
          </Button>
        </div>
      </Show>
    </>
  )
}

export function MatchFiles(props: { matchId: string }) {
  const [after, setAfter] = createSignal('')
  const state = createPublicRead<PublicGameFiles>(
    () => `/${encodeURIComponent(props.matchId)}/files${after() ? `?after=${encodeURIComponent(after())}` : ''}`,
    '/api/public/games',
  )
  const safeState = (): PublicRead<PublicGameFiles> => {
    const value = state()
    return value.status === 'ready' && (value.data.matchId !== props.matchId || !validArchiveFiles(value.data))
      ? { status: 'error' }
      : value
  }
  const data = () => {
    const value = safeState()
    return value.status === 'ready' ? value.data : null
  }
  return (
    <Show
      when={
        safeState().status !== 'missing' &&
        safeState().status !== 'unconfigured' &&
        (safeState().status !== 'ready' || data()?.files.length || after())
      }
    >
      <Panel title={t('stats_saved_games')}>
        <ReadState state={safeState()}>
          <Show when={data()}>
            {value => (
              <ArchiveFileList
                files={value().files}
                nextCursor={value().nextCursor}
                basePath={`/api/public/games/${encodeURIComponent(props.matchId)}`}
                cursor={after()}
                onPage={cursor => setAfter(cursor ?? '')}
              />
            )}
          </Show>
        </ReadState>
      </Panel>
    </Show>
  )
}
