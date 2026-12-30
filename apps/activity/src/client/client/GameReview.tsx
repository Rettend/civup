import type { AnalysisView } from './analysis-view'
import type { StatisticsSearch } from './public-data'
import type { CivupAnalysisMetric } from '@civup/analyzer/postgame'
import { createMemo, For, Show } from 'solid-js'
import { InfoTip } from '../components/stats/Figures'
import { teamName } from '../components/stats/format'
import { LeaderPortrait } from '../components/stats/Identity'
import { Tooltip } from '../components/ui/Tooltip'
import { CivIcon, TurnTimeline } from '../components/viz'
import { counted, viewSeries } from './analysis-view'
import { CompareChart } from './CompareChart'
import { formatStatistic as number } from './format-statistic'
import { outcomeLabel, outcomeWinners } from './game-outcome'
import { t } from './i18n'
import { keyEvents } from './key-events'
import { CombatSummary, GoldSummary } from './LogSummaries'
import { PaceReview, PlayerResult, selectedSubject } from './PaceReview'
import { searchValue } from './public-data'
import { metricLabel } from './statistics-labels'
import './game-review.css'

export interface ExplorerProps {
  view: AnalysisView
  teamMode: boolean
  viewerId?: string | null
  reviewPart?: 'teams'
  search: StatisticsSearch
  update: (value: Record<string, string | undefined>) => void
}

type PlayerProps = Pick<ExplorerProps, 'view' | 'viewerId' | 'search' | 'update'>

export function PlayerBar(props: PlayerProps) {
  const subjects = createMemo(() => props.view.subjects.toSorted((a, b) => (a.team ?? -1) - (b.team ?? -1)))
  const selected = createMemo(() => selectedSubject(props.view, props.search, props.viewerId))
  return (
    <Show when={subjects().length > 1}>
      <div class="pg-players" role="group" aria-label={t('stats_pace_player')}>
        <For each={subjects()}>
          {(subject, index) => (
            <Tooltip content={subject.label}>
              {trigger => (
                <button
                  {...trigger}
                  type="button"
                  aria-label={subject.label}
                  aria-pressed={selected() === subject ? 'true' : 'false'}
                  data-team-start={(index() > 0 && subjects()[index() - 1]?.team !== subject.team) || undefined}
                  onClick={() => props.update({ pacePlayer: String(subject.slot ?? subject.key) })}
                >
                  <LeaderPortrait leaderId={subject.leaderId ?? null} size={32} plain />
                  <span class="pg-player-label">{subject.label}</span>
                </button>
              )}
            </Tooltip>
          )}
        </For>
      </div>
    </Show>
  )
}

function gameMode(view: AnalysisView) {
  const teams = view.subjects.map(subject => subject.team)
  const sizes = [...Map.groupBy(teams, team => team).values()].map(team => team.length)
  if (!teams.includes(null) && sizes.length > 1 && (teams.length === 2 || sizes.some(size => size > 1)))
    return sizes.join('v')
  if (teams.length === 2) return '1v1'
  return view.pace?.mode === 'ffa' ? t('stats_pace_ffa') : null
}

/** Who won and how, the turn, the mode, and the players to switch between. */
export function GameHeader(props: PlayerProps) {
  const winners = () => outcomeWinners(props.view)
  const name = () => {
    const [first, second] = winners()
    return second && first!.team != null ? teamName(first!.team) : first!.label
  }
  const selected = createMemo(() => selectedSubject(props.view, props.search, props.viewerId))
  const result = () => (selected()?.placement == null ? undefined : selected()!.placement === 1 ? 'win' : 'loss')
  return (
    <>
      <header class="pg-game" data-result={result()}>
        <Show when={winners().length}>
          <span class="pg-side-leaders" aria-hidden="true">
            <For each={winners()}>{row => <LeaderPortrait leaderId={row.leaderId ?? null} size={32} plain />}</For>
          </span>
          <strong class="pg-game-winner">
            {name()} {t('stats_won')}
          </strong>
          <Show when={props.view.outcome}>{outcome => <span class="pg-tag">{outcomeLabel(outcome())}</span>}</Show>
        </Show>
        <span class="pg-game-facts cu-num">
          <span>
            {t('stats_turn')} {props.view.coverage.turns.at(-1) ?? 0}
          </span>
          <Show when={gameMode(props.view)}>{mode => <span>{mode()}</span>}</Show>
        </span>
        <Show when={selected()}>{subject => <PlayerResult subject={subject()} />}</Show>
      </header>
      <PlayerBar {...props} />
    </>
  )
}

const metrics = [
  ['treasury', 'ICON_GOLD'],
  ['militaryStrength', 'ICON_STRENGTH'],
  ['units', 'ICON_UNIT_WARRIOR'],
  ['technologies', 'ICON_TECHBOOSTED'],
  ['civics', 'ICON_CIVICBOOSTED'],
  ['districtsBuilt', 'ICON_DISTRICT'],
  ['improvements', 'ICON_UNIT_BUILDER'],
  ['tradeRoutes', 'ICON_TRADEROUTE'],
  ['wonders', 'ICON_DISTRICT_WONDER'],
  ['kills', 'ICON_UNIT_SWORDSMAN'],
  ['damageDealt', 'ICON_RANGED'],
] as const satisfies readonly [CivupAnalysisMetric, string][]

function ComparePlayers(props: PlayerProps) {
  const options = createMemo(() =>
    metrics.filter(([key]) =>
      props.view.subjects.some(subject =>
        subject.turns.some(point => counted(point) && Number.isFinite(point.values[key]) && point.values[key] !== 0),
      ),
    ),
  )
  const metric = createMemo(
    () => options().find(([key]) => key === searchValue(props.search, 'metric'))?.[0] ?? options()[0]?.[0],
  )
  const series = createMemo(() => {
    const key = metric()
    return key ? viewSeries(props.view, key).filter(row => row.points.some(point => point.y != null)) : []
  })
  return (
    <Show when={metric()}>
      {key => (
        <section class="pg-card pg-compare">
          <div class="pg-card-head">
            <h4>{t('stats_compare_players')}</h4>
            <div class="pg-metrics" role="group" aria-label={t('stats_metric')}>
              <For each={options()}>
                {([value, icon]) => (
                  <Tooltip content={metricLabel(value)}>
                    {trigger => (
                      <button
                        {...trigger}
                        type="button"
                        aria-label={metricLabel(value)}
                        aria-pressed={value === key() ? 'true' : 'false'}
                        onClick={() => props.update({ metric: value })}
                      >
                        <CivIcon id={icon} size={22} />
                      </button>
                    )}
                  </Tooltip>
                )}
              </For>
            </div>
          </div>
          <CompareChart
            title={metricLabel(key())}
            series={series()}
            selected={selectedSubject(props.view, props.search, props.viewerId)}
          />
        </section>
      )}
    </Show>
  )
}

export function GameReview(props: ExplorerProps) {
  const coverage = () => props.view.coverage
  const last = () => coverage().turns.at(-1) ?? 0
  const events = createMemo(() => keyEvents(props.view, selectedSubject(props.view, props.search, props.viewerId)))
  return (
    <>
      <Show when={!props.reviewPart}>
        <GameHeader {...props} />
      </Show>
      <Show when={coverage().gaps.length || coverage().failedCaptures}>
        <div class="stats-analysis-coverage">
          <Show when={coverage().gaps.length}>
            <span>
              {coverage().gaps.length === 1
                ? t('stats_one_gap')
                : `${number(coverage().gaps.length)} ${t('stats_gaps')}`}
            </span>
          </Show>
          <Show when={coverage().failedCaptures}>
            <span>
              {coverage().failedCaptures === 1
                ? t('stats_one_unreadable')
                : `${number(coverage().failedCaptures)} ${t('stats_unreadable_saves')}`}
            </span>
          </Show>
          <InfoTip text={t('stats_coverage_explanation')} />
        </div>
      </Show>
      <Show
        when={coverage().state !== 'unavailable' && props.view.subjects.some(subject => subject.turns.some(counted))}
        fallback={<p role="status">{t('stats_no_observations')}</p>}
      >
        <PaceReview
          part={props.reviewPart}
          view={props.view}
          viewerId={props.viewerId}
          cursor={last()}
          search={props.search}
          update={props.update}
        />
        <ComparePlayers {...props} />
        <Show when={events().length}>
          <section class="pg-card pg-events">
            <div class="pg-card-head">
              <h4>{t('stats_key_events')}</h4>
            </div>
            <TurnTimeline
              items={events()}
              to={Math.max(10, Math.ceil(last() / 10) * 10)}
              names
              label={t('stats_key_events')}
            />
          </section>
        </Show>
        <CombatSummary
          view={props.view}
          compact
          from={coverage().turns[0] ?? 0}
          to={last()}
          teamMode={props.teamMode}
        />
        <GoldSummary view={props.view} compact from={coverage().turns[0] ?? 0} to={last()} teamMode={props.teamMode} />
      </Show>
    </>
  )
}
