import type { KeyMoment } from '../../client/analysis-view'
import type { PublicMatch } from '../../client/public-data'
import type { BuildStep, BuildStepKind } from './build-order'
import type { MatchPlayer } from './format'
import type { OwnAverage } from './profile-data'
import type { CivupAnalysisMetric } from '@civup/analyzer/postgame'
import type { PublicGameAnalysis } from '@civup/session/game-archive'
import { createMemo, createSignal, createUniqueId, For, onSettled, Show } from 'solid-js'
import { checkpointTurns, keyMoments, netGoldReport, OVERVIEW_METRICS, valueAt } from '../../client/analysis-view'
import { t } from '../../client/i18n'
import { A } from '../../client/Link'
import { metricLabel } from '../../client/statistics-labels'
import { formatPercent, formatStatistic, otherColor } from '../../client/StatisticsChart'
import { Dropdown } from '../ui/Dropdown'
import { Tabs } from '../ui/Tabs'
import { Tooltip } from '../ui/Tooltip'
import { buildSteps } from './build-order'
import { Panel } from './Figures'
import { isFfa, matchTeams, teamName } from './format'
import { gameIcon } from './game-types'
import { LeaderPortrait, PlayerName } from './Identity'
import './stats.css'

type Metric = (typeof OVERVIEW_METRICS)[number]['metric']
type Turns = PublicGameAnalysis['players'][number]['turns']

const MARKER_KINDS = new Set<BuildStepKind>(['city', 'capture', 'wonder', 'government'])
/** The review's timings already show the ages. */
const AGE_KINDS = new Set<BuildStepKind>(['golden-age', 'dark-age'])
const BUILD_KINDS = new Set<BuildStepKind>(['district', 'wonder', 'governor', 'government'])

/** Icon and name for an event marker or build step. */
function stepFace(step: BuildStep): { icon: string; label: string } {
  switch (step.kind) {
    case 'city':
      return { icon: gameIcon('ICON_CAPITAL'), label: t('overview_city_founded') }
    case 'capture':
      return { icon: gameIcon('ICON_STRENGTH'), label: t('overview_city_captured') }
    case 'government':
      return { icon: gameIcon('ICON_GOVERNMENT'), label: step.item?.name ?? t('overview_new_government') }
    case 'golden-age':
      return { icon: gameIcon('ICON_GLORY_GOLDEN_AGE'), label: t('overview_golden_age') }
    case 'dark-age':
      return { icon: 'i-ph:moon-duotone', label: t('overview_dark_age') }
    case 'governor':
      return { icon: step.item?.icon ?? gameIcon('ICON_GOVERNOR'), label: step.item?.name ?? t('overview_governor') }
    default:
      return { icon: step.item?.icon ?? gameIcon('ICON_DISTRICT'), label: step.item?.name ?? '' }
  }
}

function StepIcon(props: { step: BuildStep; size?: number }) {
  const face = () => stepFace(props.step)
  return (
    <Show
      when={face().icon.startsWith('i-')}
      fallback={
        <img class="cu-step-icon" src={face().icon} alt="" style={{ '--cu-step-size': `${props.size ?? 20}px` }} />
      }
    >
      <span class={['cu-step-icon', face().icon]} style={{ '--cu-step-size': `${props.size ?? 20}px` }} />
    </Show>
  )
}

/**
 * The analysed game at a glance: key moments, yield timelines with each player's events, team totals at fixed
 * turns, build order and how this game compares with the player's own average.
 */
export function MatchOverview(props: {
  match: PublicMatch
  report: PublicGameAnalysis
  viewerId?: string | null
  ownAverage?: OwnAverage | null
}) {
  const players = createMemo(() => matchTeams(props.match).flat())
  const report = createMemo(() => netGoldReport(props.report))
  const turnsById = createMemo(() => new Map(report().players.map(player => [player.playerId, player.turns] as const)))
  const viewer = () => players().find(player => player.playerId === props.viewerId) ?? null
  const [metric, setMetric] = createSignal<Metric>('science')
  const [cursor, setCursor] = createSignal<number | null>(null)
  const [focus, setFocus] = createSignal<string | null>(null)
  const focused = () => focus() ?? viewer()?.playerId ?? players().find(player => player.placement === 1)?.playerId
  const moments = createMemo(() => keyMoments(props.report))
  let chart: HTMLElement | undefined
  const openMoment = (moment: KeyMoment) => {
    setMetric(moment.metric as Metric)
    setCursor(moment.turn)
    setFocus(moment.playerId)
    chart?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }
  const name = (playerId: string) => players().find(player => player.playerId === playerId)?.displayName ?? ''
  const teams = () => (isFfa(props.match) ? [] : matchTeams(props.match))
  return (
    <div class="cu-overview">
      <div class="cu-overview-top">
        <div class="cu-overview-side">
          <Show when={moments().length}>
            <Panel title={t('overview_key_moments')} flush>
              <ol class="cu-moments">
                <For each={moments()}>
                  {moment => (
                    <li>
                      <button type="button" class="cu-moment" onClick={() => openMoment(moment)}>
                        <span class="cu-moment-turn cu-num">
                          {t('stats_turn')} {moment.turn}
                        </span>
                        <span>{momentText(moment, name(moment.playerId))}</span>
                      </button>
                    </li>
                  )}
                </For>
              </ol>
            </Panel>
          </Show>
          <Show when={props.ownAverage && viewer() ? props.ownAverage : null}>
            {average => <OwnAverageCompare average={average()} turns={turnsById().get(viewer()!.playerId) ?? []} />}
          </Show>
        </div>
        <section class="cu-panel cu-overview-chart" ref={chart}>
          <header class="cu-panel-header">
            <Tabs
              ariaLabel={t('stats_metric')}
              value={metric()}
              options={OVERVIEW_METRICS.map(entry => ({ value: entry.metric, label: metricLabel(entry.metric) }))}
              onChange={value => setMetric(value as Metric)}
            />
            <div class="cu-panel-actions">
              <span class="cu-muted">{t('overview_events_for')}</span>
              <Dropdown
                ariaLabel={t('overview_events_for')}
                value={focused() ?? ''}
                options={players().map(player => ({ value: player.playerId, label: player.displayName }))}
                onChange={setFocus}
              />
            </div>
          </header>
          <div class="cu-panel-body">
            <YieldChart
              report={report()}
              players={players()}
              viewerId={props.viewerId}
              metric={metric()}
              cursor={cursor()}
              onCursor={setCursor}
              focusId={focused() ?? null}
            />
          </div>
        </section>
      </div>
      <Show when={teams().length === 2}>
        <TeamComparison match={props.match} teams={teams()} report={report()} turnsById={turnsById()} />
      </Show>
      <BuildOrder match={props.match} players={players()} report={props.report} viewerId={props.viewerId} />
    </div>
  )
}

/** The overview's key moments as cards, each with its game icon and the player's leader, linking to the match. */
export function KeyMomentCards(props: {
  match: PublicMatch
  report: PublicGameAnalysis
  viewerId?: string | null
  href: string
  limit?: number
}) {
  const moments = createMemo(() => keyMoments(props.report).slice(0, props.limit ?? 4))
  const player = (playerId: string) => props.match.participants.find(value => value.playerId === playerId)
  const icon = (moment: KeyMoment) =>
    gameIcon(OVERVIEW_METRICS.find(entry => entry.metric === moment.metric)?.icon ?? 'ICON_CAPITAL')
  return (
    <Show when={moments().length}>
      <ol class="cu-moment-cards">
        <For each={moments()}>
          {moment => (
            <li data-own={moment.playerId === props.viewerId || undefined}>
              <LeaderPortrait
                leaderId={player(moment.playerId)?.leaderId ?? null}
                version={props.match.leaderDataVersion}
                size={32}
              />
              <A class="cu-moment-card" href={props.href}>
                <span class="cu-moment-turn cu-num">
                  <img src={icon(moment)} alt="" />
                  {t('stats_turn')} {moment.turn}
                </span>
                <span>{momentText(moment, player(moment.playerId)?.displayName ?? '')}</span>
              </A>
            </li>
          )}
        </For>
      </ol>
    </Show>
  )
}

function momentText(moment: KeyMoment, name: string) {
  switch (moment.kind) {
    case 'cities-first':
      return `${name} ${t('moment_reached')} ${moment.value} ${t('moment_cities_on_turn')} ${moment.turn}, ${
        moment.turns != null ? `${moment.turns} ${t('moment_turns_before_anyone')}` : t('moment_only_player')
      }`
    case 'first-capture':
      return `${name} ${t('moment_first_capture')} ${moment.turn}`
    case 'first-wonder':
      return `${name} ${t('moment_first_wonder')} ${moment.turn}`
    case 'science-lead':
      return `${name} ${t('moment_led_science')} ${moment.turn} ${t('moment_to_the_end')}`
    case 'culture-lead':
      return `${name} ${t('moment_led_culture')} ${moment.turn} ${t('moment_to_the_end')}`
    case 'first-golden-age':
      return `${name} ${t('moment_first_golden_age')} ${moment.turn}`
    case 'first-government':
      return `${name} ${t('moment_first_government')} ${moment.turn}`
  }
}

const HEIGHT = 240
const PAD = { top: 10, right: 12, bottom: 24, left: 44 }

/** One yield for every player. The viewer's line is gold and thicker; the strip below marks one player's events. */
function YieldChart(props: {
  report: PublicGameAnalysis
  players: MatchPlayer[]
  viewerId?: string | null
  metric: CivupAnalysisMetric
  cursor: number | null
  onCursor: (turn: number | null) => void
  focusId: string | null
}) {
  const id = createUniqueId()
  let figure: HTMLDivElement | undefined
  const [width, setWidth] = createSignal(720)
  onSettled(() => {
    if (!figure || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(entries => {
      const measured = entries[0]?.contentRect.width
      if (measured && Number.isFinite(measured)) setWidth(Math.max(280, Math.min(1600, measured)))
    })
    observer.observe(figure)
    return () => observer.disconnect()
  })
  const turns = () => props.report.coverage.turns
  const minTurn = () => turns()[0] ?? 0
  const maxTurn = () => Math.max(minTurn() + 1, turns().at(-1) ?? 1)
  const series = createMemo(() => {
    let colour = 0
    return props.players.map(player => {
      const entries = props.report.players.find(value => value.playerId === player.playerId)?.turns ?? []
      const own = player.playerId === props.viewerId
      return {
        player,
        own,
        color: own ? 'var(--accent)' : otherColor(colour++),
        points: entries.map(entry => ({
          turn: entry.turn,
          value:
            (entry.coverage === 'observed' || entry.coverage === 'partial') && entry.values[props.metric] != null
              ? entry.values[props.metric]
              : null,
        })),
      }
    })
  })
  const maxValue = createMemo(() => Math.max(1, ...series().flatMap(row => row.points.map(point => point.value ?? 0))))
  const minValue = createMemo(() => Math.min(0, ...series().flatMap(row => row.points.map(point => point.value ?? 0))))
  const plotWidth = () => width() - PAD.left - PAD.right
  const plotHeight = HEIGHT - PAD.top - PAD.bottom
  const x = (turn: number) => PAD.left + ((turn - minTurn()) / (maxTurn() - minTurn())) * plotWidth()
  const y = (value: number) => PAD.top + (1 - (value - minValue()) / (maxValue() - minValue())) * plotHeight
  const path = (points: { turn: number; value: number | null }[]) => {
    let d = ''
    let drawing = false
    let previous: number | null = null
    for (const point of points) {
      // A missing turn or a gap between recorded turns breaks the line.
      if (point.value == null || (previous != null && point.turn - previous > 1)) drawing = false
      if (point.value != null) {
        d += `${drawing ? 'L' : 'M'}${x(point.turn).toFixed(1)},${y(point.value).toFixed(1)}`
        drawing = true
      }
      previous = point.turn
    }
    return d
  }
  // The viewer's line is drawn last so it stays on top.
  const ordered = () => [...series()].sort((a, b) => Number(a.own) - Number(b.own))
  const markers = createMemo(() =>
    props.focusId
      ? buildSteps(props.report.events, props.focusId).filter(
          step => MARKER_KINDS.has(step.kind) || (!props.report.pace && AGE_KINDS.has(step.kind)),
        )
      : [],
  )
  const nearestTurn = (clientX: number) => {
    const rect = figure?.querySelector('svg')?.getBoundingClientRect()
    if (!rect || !turns().length) return null
    const turn =
      minTurn() + (((clientX - rect.left) * (width() / rect.width) - PAD.left) / plotWidth()) * (maxTurn() - minTurn())
    return turns().reduce((best, value) => (Math.abs(value - turn) < Math.abs(best - turn) ? value : best), turns()[0]!)
  }
  const values = () => {
    const turn = props.cursor
    if (turn == null) return []
    return series()
      .map(row => ({ row, value: valueAt(turnsOf(props.report, row.player.playerId), props.metric, turn) }))
      .sort((a, b) => (b.value ?? Number.MIN_SAFE_INTEGER) - (a.value ?? Number.MIN_SAFE_INTEGER))
  }
  const ticks = () => [0, 0.5, 1].map(ratio => minValue() + (maxValue() - minValue()) * ratio)
  return (
    <div class="cu-yield-chart" ref={figure}>
      <svg
        viewBox={`0 0 ${width()} ${HEIGHT}`}
        role="img"
        aria-labelledby={`${id}-desc`}
        tabindex="0"
        onPointerMove={event => props.onCursor(nearestTurn(event.clientX))}
        onKeyDown={event => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          event.preventDefault()
          const index = turns().indexOf(props.cursor ?? turns().at(-1)!)
          const next = turns()[Math.max(0, Math.min(turns().length - 1, index + (event.key === 'ArrowLeft' ? -1 : 1)))]
          props.onCursor(next ?? null)
        }}
      >
        <desc id={`${id}-desc`}>
          {metricLabel(props.metric)}, {t('stats_turn')} {minTurn()}–{maxTurn()}
        </desc>
        <For each={ticks()}>
          {tick => (
            <g>
              <line class="cu-chart-grid" x1={PAD.left} x2={PAD.left + plotWidth()} y1={y(tick)} y2={y(tick)} />
              <text class="cu-chart-tick" x={PAD.left - 8} y={y(tick) + 4} text-anchor="end">
                {formatStatistic(Math.round(tick))}
              </text>
            </g>
          )}
        </For>
        <text class="cu-chart-tick" x={PAD.left} y={HEIGHT - 6}>
          {t('stats_turn')} {minTurn()}
        </text>
        <text class="cu-chart-tick" x={PAD.left + plotWidth()} y={HEIGHT - 6} text-anchor="end">
          {maxTurn()}
        </text>
        <For each={ordered()}>
          {row => (
            <path
              class="cu-chart-line"
              d={path(row.points)}
              data-own={row.own || undefined}
              style={{ stroke: row.color }}
            />
          )}
        </For>
        <Show when={props.cursor != null}>
          <line
            class="cu-chart-cursor"
            x1={x(props.cursor!)}
            x2={x(props.cursor!)}
            y1={PAD.top}
            y2={PAD.top + plotHeight}
          />
        </Show>
      </svg>
      <div
        class="cu-yield-markers"
        style={{
          '--cu-plot-left': `${(PAD.left / width()) * 100}%`,
          '--cu-plot-right': `${(PAD.right / width()) * 100}%`,
        }}
      >
        <For each={markers()}>
          {step => (
            <Tooltip content={`${t('stats_turn')} ${step.turn}, ${stepFace(step).label}`}>
              {trigger => (
                <button
                  {...trigger}
                  type="button"
                  class="cu-yield-marker"
                  style={{ left: `${(x(step.turn) / width()) * 100}%` }}
                  aria-label={`${t('stats_turn')} ${step.turn}, ${stepFace(step).label}`}
                  onClick={() => props.onCursor(step.turn)}
                >
                  <StepIcon step={step} size={16} />
                </button>
              )}
            </Tooltip>
          )}
        </For>
      </div>
      <Show
        when={props.cursor != null}
        fallback={
          <ul class="cu-chart-legend">
            <For each={series()}>
              {row => (
                <li data-own={row.own || undefined}>
                  <span class="cu-chart-swatch" style={{ background: row.color }} aria-hidden="true" />
                  {row.player.displayName}
                </li>
              )}
            </For>
          </ul>
        }
      >
        <ul class="cu-chart-legend" aria-live="polite">
          <li class="cu-muted cu-num">
            {t('stats_turn')} {props.cursor}
          </li>
          <For each={values()}>
            {entry => (
              <li data-own={entry.row.own || undefined}>
                <span class="cu-chart-swatch" style={{ background: entry.row.color }} aria-hidden="true" />
                {entry.row.player.displayName}
                <strong class="cu-num">{formatStatistic(entry.value)}</strong>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </div>
  )
}

function turnsOf(report: PublicGameAnalysis, playerId: string): Turns {
  return report.players.find(player => player.playerId === playerId)?.turns ?? []
}

const COMPARED: Metric[] = ['science', 'culture', 'production', 'goldIncome', 'faithIncome', 'cities', 'population']

/** Team totals at turn 25, 50, 75 and the end. Each bar splits the total between the teams. */
function TeamComparison(props: {
  match: PublicMatch
  teams: MatchPlayer[][]
  report: PublicGameAnalysis
  turnsById: Map<string, Turns>
}) {
  const checkpoints = () => checkpointTurns(props.report.coverage.turns)
  const result = (players: MatchPlayer[]) =>
    players.every(player => player.placement === 1)
      ? 'win'
      : players.some(player => player.placement != null)
        ? 'loss'
        : undefined
  const total = (players: MatchPlayer[], metric: Metric, turn: number) => {
    const values = players
      .map(player => valueAt(props.turnsById.get(player.playerId) ?? [], metric, turn))
      .filter((value): value is number => value != null)
    return values.length ? values.reduce((sum, value) => sum + value, 0) : null
  }
  const left = () => props.teams[0]!
  const right = () => props.teams[1]!
  return (
    <Panel
      title={t('overview_team_comparison')}
      actions={
        <span class="cu-muted">
          {teamName(left()[0]?.team ?? 0)} <span class="ml-1">{teamName(right()[0]?.team ?? 1)}</span>
        </span>
      }
    >
      <div class="cu-team-compare" style={{ '--cu-checkpoints': checkpoints().length }}>
        <span />
        <For each={checkpoints()}>
          {point => (
            <span class="cu-team-compare-head cu-num">
              {point.end
                ? `${t('overview_end')}, ${t('stats_turn')} ${point.turn}`
                : `${t('stats_turn')} ${point.turn}`}
            </span>
          )}
        </For>
        <For each={COMPARED}>
          {metric => (
            <>
              <span class="cu-team-compare-label">
                <img src={gameIcon(OVERVIEW_METRICS.find(entry => entry.metric === metric)!.icon)} alt="" />
                {metricLabel(metric)}
              </span>
              <For each={checkpoints()}>
                {point => {
                  const a = () => total(left(), metric, point.turn)
                  const b = () => total(right(), metric, point.turn)
                  // A side losing gold has no share of the bar.
                  const share = () => {
                    const own = Math.max(0, a() ?? 0)
                    const sum = own + Math.max(0, b() ?? 0)
                    return sum > 0 ? (own / sum) * 100 : 50
                  }
                  return (
                    <span class="cu-team-compare-cell cu-num">
                      <span>{formatStatistic(a())}</span>
                      <span class="cu-team-compare-bar" aria-hidden="true">
                        <span data-result={result(left())} style={{ width: `${share()}%` }} />
                        <span data-result={result(right())} style={{ width: `${100 - share()}%` }} />
                      </span>
                      <span>{formatStatistic(b())}</span>
                    </span>
                  )
                }}
              </For>
            </>
          )}
        </For>
      </div>
    </Panel>
  )
}

const LANE_GAP = 22
/** Share of the track between two icons in one lane, about an icon's width at common sizes. */
const LANE_SPACING = 0.032

/** Districts, wonders, governors and governments on a turn axis, one row per player. */
function BuildOrder(props: {
  match: PublicMatch
  players: MatchPlayer[]
  report: PublicGameAnalysis
  viewerId?: string | null
}) {
  const last = () => Math.max(1, props.report.coverage.turns.at(-1) ?? 1)
  const rows = createMemo(() =>
    props.players.map(player => {
      const steps = buildSteps(props.report.events, player.playerId).filter(step => BUILD_KINDS.has(step.kind))
      // Icons that would overlap move to the next lane.
      const lanes: number[] = []
      const placed = steps.map(step => {
        const position = step.turn / last()
        let lane = lanes.findIndex(end => position - end >= LANE_SPACING)
        if (lane < 0) lane = lanes.length
        lanes[lane] = position
        return { step, position, lane }
      })
      return { player, placed, lanes: Math.max(1, lanes.length) }
    }),
  )
  return (
    <Show when={rows().some(row => row.placed.length)}>
      <Panel title={t('overview_build_order')} flush>
        <div class="cu-build-order">
          <For each={rows()}>
            {row => (
              <div class="cu-build-order-row" data-own={row.player.playerId === props.viewerId || undefined}>
                <div class="cu-build-order-player">
                  <LeaderPortrait leaderId={row.player.leaderId} version={props.match.leaderDataVersion} size={24} />
                  <PlayerName player={row.player} avatar={false} strong={row.player.playerId === props.viewerId} />
                </div>
                <div class="cu-build-order-track" style={{ height: `${row.lanes * LANE_GAP + 4}px` }}>
                  <For each={row.placed}>
                    {entry => (
                      <span
                        class="cu-build-order-item"
                        data-kind={entry.step.kind}
                        style={{ left: `${entry.position * 100}%`, top: `${entry.lane * LANE_GAP + 2}px` }}
                      >
                        <Tooltip content={`${t('stats_turn')} ${entry.step.turn}, ${stepFace(entry.step).label}`}>
                          {trigger => (
                            <span
                              {...trigger}
                              role="img"
                              aria-label={`${t('stats_turn')} ${entry.step.turn}, ${stepFace(entry.step).label}`}
                            >
                              <StepIcon step={entry.step} />
                            </span>
                          )}
                        </Tooltip>
                      </span>
                    )}
                  </For>
                </div>
              </div>
            )}
          </For>
          <div class="cu-build-order-row cu-build-order-axis" aria-hidden="true">
            <span />
            <div class="cu-build-order-track">
              <For each={[0, 0.25, 0.5, 0.75, 1]}>
                {ratio => (
                  <span class="cu-num" style={{ left: `${ratio * 100}%` }}>
                    {Math.round(ratio * last())}
                  </span>
                )}
              </For>
            </div>
          </div>
        </div>
      </Panel>
    </Show>
  )
}

/** This game against the player's own average at the same turn. */
function OwnAverageCompare(props: { average: OwnAverage; turns: Turns }) {
  const rows = () =>
    OVERVIEW_METRICS.flatMap(entry => {
      const average = props.average.values[entry.metric]
      const current = valueAt(props.turns, entry.metric, props.average.turn)
      return average == null || current == null ? [] : [{ ...entry, average, current }]
    })
  return (
    <Show when={rows().length}>
      <Panel
        title={t('overview_vs_average')}
        actions={
          <span class="cu-muted cu-num">
            {t('stats_turn')} {props.average.turn}{' '}
            <span class="ml-1">
              {formatStatistic(props.average.games)} {t('stats_games_short')}
            </span>
          </span>
        }
        flush
      >
        <ul class="cu-compact-list cu-own-average">
          <For each={rows()}>
            {row => {
              const change = () => (row.average > 0 ? ((row.current - row.average) / row.average) * 100 : null)
              return (
                <li>
                  <span class="cu-team-compare-label">
                    <img src={gameIcon(row.icon)} alt="" />
                    {metricLabel(row.metric)}
                  </span>
                  <span class="cu-num">
                    {formatStatistic(row.current)} <span class="cu-muted">/ {formatStatistic(row.average)}</span>
                  </span>
                  <span
                    class="cu-num cu-own-average-change"
                    data-tone={change() == null || Math.abs(change()!) < 5 ? undefined : change()! > 0 ? 'win' : 'loss'}
                  >
                    {change() == null ? '' : `${change()! > 0 ? '+' : ''}${formatPercent(Math.round(change()!))}`}
                  </span>
                </li>
              )
            }}
          </For>
        </ul>
      </Panel>
    </Show>
  )
}
