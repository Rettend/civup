import type { Tone } from '../../components/viz'
import type { PaceComparison, PaceTone } from './benchmarks'
import type { Benchmark, BenchmarkMode, LivePace, PaceLeader, PaceMetric, RankBand } from './types'
import type { ArmyGroup } from '@civup/analyzer/pace/benchmarks'
import type { JSX } from '@solidjs/web'
import { createMemo, createSignal, For, Show } from 'solid-js'
import { formatLeaderboardModeLabel } from '@civup/game/mode'
import { CivIcon } from '../../components/icons/CivIcon'
import { Portrait } from '../../components/stats/Portrait'
import { Tabs } from '../../components/ui/Tabs'
import { BandChart } from '../../components/viz/Charts'
import { CohortLine } from '../../components/viz/CohortLine'
import { DeltaChip, RefBar } from '../../components/viz/Figures'
import { t } from '../i18n'
import { locale } from '../preferences'
import { ALL_LEADERS, cohortSeries, comparableBenchmarks, comparePace, pickCohort } from './benchmarks'
import './pace.css'

export const CARD_METRICS: readonly PaceMetric[] = [
  'cities',
  'population',
  'science',
  'culture',
  'production',
  'food',
  'gold',
  'faith',
]

export const PACE_METRICS = {
  cities: { icon: 'ICON_CAPITAL', label: 'pace_metric_cities' },
  population: { icon: 'ICON_CITIZEN', label: 'pace_metric_population' },
  science: { icon: 'ICON_SCIENCE', label: 'pace_metric_science' },
  culture: { icon: 'ICON_CULTURE', label: 'pace_metric_culture' },
  production: { icon: 'ICON_PRODUCTION', label: 'pace_metric_production' },
  food: { icon: 'ICON_FOOD', label: 'pace_metric_food' },
  gold: { icon: 'ICON_GOLD', label: 'pace_metric_gold' },
  faith: { icon: 'ICON_FAITH', label: 'pace_metric_faith' },
  militaryStrength: { icon: 'ICON_STRENGTH', label: 'stats_metric_militaryStrength' },
} as const

interface PaceGroupChoice {
  value: ArmyGroup
  auto: boolean
  onChange: (value: ArmyGroup) => void
}

const LIVE_METRICS: readonly PaceMetric[] = [...CARD_METRICS, 'militaryStrength']

/** Pairs in the overlay's two columns, left then right. */
const OVERLAY_METRICS: readonly PaceMetric[] = [
  'food',
  'production',
  'culture',
  'science',
  'gold',
  'faith',
  'population',
  'cities',
  'militaryStrength',
]

const RANKS = {
  squire: { tier: 'tier4', label: 'pace_rank_squire' },
  gladiator: { tier: 'tier3', label: 'pace_rank_gladiator' },
  legion: { tier: 'tier2', label: 'pace_rank_legion' },
  elite: { tier: 'tier1', label: 'pace_rank_elite' },
} as const

const STATUS = {
  noLogs: { icon: 'i-ph:file-x-duotone', message: 'pace_no_logs' },
  restart: { icon: 'i-ph:arrow-clockwise', message: 'pace_restart' },
  waiting: { icon: 'i-ph:hourglass-medium-duotone', message: 'pace_waiting' },
  unknownPlayer: { icon: 'i-ph:user-circle-dashed', message: 'pace_unknown_player' },
  ambiguous: { icon: 'i-ph:users-duotone', message: 'pace_ambiguous' },
  unsupported: { icon: 'i-ph:warning-duotone', message: 'pace_unsupported' },
} as const

const TONES: Record<PaceTone, Tone> = { ahead: 'good', even: 'even', behind: 'bad' }

export interface PaceCardProps {
  pace: LivePace | null
  benchmarks: readonly Benchmark[]
  mode: BenchmarkMode | null
  rankBand: RankBand | null
  leader: (type: string) => PaceLeader
  /** Controls shown at the end of the header, such as opening or closing the overlay. */
  actions?: JSX.Element
  /** The two-column grid for the overlay window over Civ. */
  compact?: boolean
  /** The group switch of the overlay, in games with a known mode. */
  group?: PaceGroupChoice
}

/** The player's own numbers against similar games. Other players' numbers are never shown here. */
export function PaceCard(props: PaceCardProps) {
  const latest = () => (props.pace?.status === 'ready' ? props.pace.rows.at(-1) : undefined)
  const benchmarks = createMemo(() => comparableBenchmarks(props.benchmarks))
  const choice = createMemo(() => {
    const row = latest()
    const type = props.pace?.leader
    if (!row || !type) return null
    const group = props.group?.value
    return pickCohort(
      benchmarks(),
      {
        army: group === 'all' ? undefined : group,
        leader: type,
        mode: props.mode,
        rankBand: props.rankBand,
        speed: props.pace?.speed ?? null,
      },
      CARD_METRICS,
      row.turn,
    )
  })
  /** Too few games in a group show the leader's other games, and the switch says so. */
  const shownGroup = () => {
    const cohort = choice()?.cohort
    return cohort && (cohort.army ?? 'all')
  }
  const rows = createMemo(() => {
    const row = latest()
    if (!row) return []
    return (props.compact ? OVERLAY_METRICS : LIVE_METRICS).flatMap((metric): CardRow[] => {
      const value = row.metrics[metric]
      if (value != null) return [comparePace(benchmarks(), choice()?.cohort ?? null, metric, row.turn, value)]
      return props.compact || metric === 'gold' || metric === 'militaryStrength'
        ? [{ metric, value: null, point: null, difference: null, tone: null }]
        : []
    })
  })
  const count = (tone: PaceTone) => rows().filter(row => row.tone === tone).length
  const [open, setOpen] = createSignal<PaceMetric | null>(null)
  const format = (value: number | null) =>
    value == null
      ? '–'
      : new Intl.NumberFormat(locale(), { maximumFractionDigits: 1, signDisplay: 'negative' }).format(value)
  const status = () => (props.pace && props.pace.status !== 'ready' ? STATUS[props.pace.status] : STATUS.waiting)
  return (
    <section class="pace-card" data-compact={props.compact ? '' : undefined} aria-label={t('pace_heading')}>
      <header class="pace-head" data-tauri-drag-region={props.compact ? '' : undefined}>
        <Show
          when={latest()}
          fallback={
            <span class="pace-turn" data-empty aria-hidden="true">
              T–
            </span>
          }
        >
          {row => (
            <span class="pace-turn cu-num" aria-label={t('pace_turn', { turn: String(row().turn) })}>
              {t('pace_turn_short', { turn: String(row().turn) })}
            </span>
          )}
        </Show>
        <Show when={latest()}>
          <Show when={choice()} fallback={<span class="pace-no-cohort">{t('pace_no_benchmarks')}</span>}>
            {picked => <PaceCohort {...picked()} compact={props.compact} leader={props.leader} />}
          </Show>
          <Show when={!props.compact && (count('ahead') || count('behind'))}>
            <span class="pace-tally cu-num">
              <span data-tone="good" aria-label={t('pace_ahead', { count: String(count('ahead')) })}>
                <span class="i-ph:caret-up-fill" aria-hidden="true" />
                {count('ahead')}
              </span>
              <span data-tone="bad" aria-label={t('pace_behind', { count: String(count('behind')) })}>
                <span class="i-ph:caret-down-fill" aria-hidden="true" />
                {count('behind')}
              </span>
            </span>
          </Show>
        </Show>
        <div class="pace-actions">{props.actions}</div>
      </header>
      <Show
        when={latest()}
        fallback={
          <p class="pace-empty">
            <span class={status().icon} aria-hidden="true" />
            <span>{t(status().message)}</span>
          </p>
        }
      >
        {row => (
          <Show
            when={props.compact}
            fallback={
              <>
                <ul class="pace-rows">
                  <For each={rows()}>
                    {comparison => (
                      <li data-metric={comparison.metric} data-tone={comparison.tone ?? undefined}>
                        <div class="pace-row" data-open={open() === comparison.metric || undefined}>
                          <CivIcon
                            id={PACE_METRICS[comparison.metric as keyof typeof PACE_METRICS].icon}
                            size={20}
                            label={t(PACE_METRICS[comparison.metric as keyof typeof PACE_METRICS].label)}
                            tip
                          />
                          <button
                            type="button"
                            class="pace-row-button"
                            aria-expanded={open() === comparison.metric ? 'true' : 'false'}
                            aria-label={rowLabel(comparison, format)}
                            onClick={() =>
                              setOpen(current => (current === comparison.metric ? null : comparison.metric))
                            }
                          >
                            <span class="pace-value cu-num">{format(comparison.value)}</span>
                            <Measure comparison={comparison} format={format} />
                          </button>
                        </div>
                        <Show when={open() === comparison.metric}>
                          <div class="pace-curve">
                            <BandChart
                              lines={[
                                {
                                  points: (props.pace?.rows ?? []).flatMap(entry => {
                                    const value = entry.metrics[comparison.metric]
                                    return value == null ? [] : [{ turn: entry.turn, value }]
                                  }),
                                  tone: 'you',
                                  label: t('pace_you'),
                                },
                              ]}
                              band={cohortSeries(benchmarks(), choice()?.cohort ?? null, comparison.metric).filter(
                                point => point.turn <= Math.max(row().turn + 15, 20),
                              )}
                              from={1}
                              height={84}
                              axis
                              ticks={6}
                              label={t(PACE_METRICS[comparison.metric as keyof typeof PACE_METRICS].label)}
                            />
                          </div>
                        </Show>
                      </li>
                    )}
                  </For>
                </ul>
                <Show when={props.group}>
                  {group => <PaceGroups {...group()} value={shownGroup() ?? group().value} />}
                </Show>
              </>
            }
          >
            <ul class="pace-grid">
              <For each={rows()}>
                {comparison => (
                  <li data-metric={comparison.metric} data-tone={comparison.tone ?? undefined}>
                    <span class="pace-grid-line">
                      <CivIcon
                        id={PACE_METRICS[comparison.metric as keyof typeof PACE_METRICS].icon}
                        size={18}
                        label={t(PACE_METRICS[comparison.metric as keyof typeof PACE_METRICS].label)}
                      />
                      <span class="pace-value cu-num">{format(comparison.value)}</span>
                      <Show when={comparison.difference != null}>
                        <DeltaChip
                          value={round(comparison.difference!)}
                          tone={comparison.tone ? TONES[comparison.tone] : 'even'}
                          format={format}
                        />
                      </Show>
                    </span>
                    <Show when={comparison.point}>
                      {point => (
                        <RefBar
                          value={comparison.value!}
                          median={point().p50}
                          low={point().p25}
                          high={point().p75}
                          tone={comparison.tone ? TONES[comparison.tone] : 'even'}
                        />
                      )}
                    </Show>
                  </li>
                )}
              </For>
              <Show when={props.group}>
                {group => (
                  <li class="pace-grid-groups">
                    <PaceGroups {...group()} value={shownGroup() ?? group().value} />
                  </li>
                )}
              </Show>
            </ul>
          </Show>
        )}
      </Show>
    </section>
  )
}

const round = (value: number) => Math.round(value * 10) / 10

function PaceGroups(props: PaceGroupChoice) {
  return (
    <span class="pace-groups" data-locked={props.auto ? undefined : ''}>
      <Tabs
        options={[
          { value: 'all', label: t('stats_all') },
          { value: 'freesim', label: t('pace_freesim') },
          { value: 'war', label: t('pace_war') },
        ]}
        value={() => props.value}
        onChange={props.onChange}
      />
    </span>
  )
}

/** A missing save value keeps its place. */
type CardRow = Omit<PaceComparison, 'value'> & { value: number | null }

function rowLabel(comparison: CardRow, format: (value: number | null) => string) {
  const value = format(comparison.value)
  const name = t(PACE_METRICS[comparison.metric as keyof typeof PACE_METRICS].label)
  return comparison.point ? `${name} ${value}, ${t('pace_median')} ${format(comparison.point.p50)}` : `${name} ${value}`
}

function Measure(props: { comparison: CardRow; format: (value: number) => string }) {
  const tone = (): Tone => (props.comparison.tone ? TONES[props.comparison.tone] : 'even')
  return (
    <Show
      when={props.comparison.point}
      fallback={
        <>
          <span class="pace-bar-empty" aria-hidden="true" />
          <span class="pace-median" aria-hidden="true">
            –
          </span>
          <span />
        </>
      }
    >
      {point => (
        <>
          <RefBar
            value={props.comparison.value!}
            median={point().p50}
            low={point().p25}
            high={point().p75}
            tone={tone()}
          />
          <span class="pace-median cu-num">{props.format(point().p50)}</span>
          <DeltaChip value={round(props.comparison.difference!)} tone={tone()} format={props.format} />
        </>
      )}
    </Show>
  )
}

/** The compared games as a chip: leader, mode, rank and how many. */
export function PaceCohort(props: {
  cohort: Benchmark['cohort']
  n: number
  compact?: boolean
  leader: (type: string) => PaceLeader
}) {
  const all = () => props.cohort.leader === ALL_LEADERS
  const leader = () => (all() ? null : props.leader(props.cohort.leader))
  const portrait = () => (leader()?.portraitUrl ? leader() : null)
  const rank = () => (props.cohort.rankBand ? RANKS[props.cohort.rankBand] : null)
  const mode = () =>
    props.cohort.pooled
      ? t('pace_team_games')
      : props.cohort.mode
        ? formatLeaderboardModeLabel(props.cohort.mode)
        : null
  const text = () =>
    [
      all() ? t('pace_all_leaders') : portrait() ? null : leader()!.name,
      props.compact ? null : mode(),
      props.cohort.estimate ? t('stats_pace_estimate') : null,
    ]
      .filter(Boolean)
      .join(', ')
  const label = () =>
    [
      all() ? t('pace_all_leaders') : leader()!.name,
      mode(),
      rank() ? t(rank()!.label) : null,
      props.cohort.estimate ? t('stats_pace_estimate') : null,
      t('pace_games', { count: String(props.n) }),
    ]
      .filter(Boolean)
      .join(', ')
  return (
    <CohortLine
      portrait={
        <Show when={portrait()}>
          {face => <Portrait name={face().name} portraitUrl={face().portraitUrl} size={20} label={face().name} />}
        </Show>
      }
      tier={rank()?.tier}
      rankLabel={rank() ? t(rank()!.label) : undefined}
      mode={text() || undefined}
      games={props.n}
      label={label()}
    />
  )
}
