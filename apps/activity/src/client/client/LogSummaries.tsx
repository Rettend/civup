import type { AnalysisSubject, AnalysisView } from './analysis-view'
import type { CivupAnalysisMetric } from '@civup/analyzer/postgame'
import type { JSX } from '@solidjs/web'
import { createMemo, For, Show } from 'solid-js'
import { InfoTip } from '../components/stats/Figures'
import { teamName } from '../components/stats/format'
import { LeaderPortrait, PlayerName } from '../components/stats/Identity'
import { valueAt } from './analysis-view'
import { t } from './i18n'
import { metricLabel } from './statistics-labels'
import { formatStatistic as number } from './StatisticsChart'
import { Identity } from './StatisticsIdentity'

interface SummaryRow {
  key: string
  label: string
  subject?: AnalysisSubject
  values: (number | null)[]
}

interface SummaryColumn {
  label: string
  /** Values for a player over the chosen turns. */
  value: (subject: AnalysisSubject) => number | null
  /** Draw a bar scaled against the other bar columns. */
  bar?: 'dealt' | 'taken'
}

interface RangeProps {
  view: AnalysisView
  from: number
  to: number
  teamMode: boolean
  compact?: boolean
}

function SubjectName(props: { subject?: AnalysisSubject; label: string; compact?: boolean }) {
  return (
    <Show
      when={props.compact}
      fallback={
        <Show when={props.subject?.player} fallback={<span class="client-identity">{props.label}</span>}>
          {player => <Identity player={player()} linked />}
        </Show>
      }
    >
      <span class="pg-summary-player">
        <LeaderPortrait leaderId={props.subject?.leaderId ?? null} size={20} plain />
        <Show when={props.subject?.player} fallback={<span>{props.label}</span>}>
          {player => <PlayerName player={player()} avatar={false} />}
        </Show>
      </span>
    </Show>
  )
}

function teamRows(view: AnalysisView, teamMode: boolean, players: SummaryRow[]): SummaryRow[] {
  if (!teamMode) return []
  const numbers = [...new Set(view.subjects.map(subject => subject.team))].filter(
    (team): team is number => team != null,
  )
  if (numbers.length < 2) return []
  return numbers
    .sort((a, b) => a - b)
    .map(team => {
      const rows = players.filter(row => row.subject?.team === team)
      return {
        key: `team-${team}`,
        label: teamName(team),
        values: (rows[0]?.values ?? []).map((_, index) =>
          rows.some(row => row.values[index] == null)
            ? null
            : rows.reduce((total, row) => total + row.values[index]!, 0),
        ),
      }
    })
}

/** A table of per-player values over the chosen turns, followed by team totals. */
function SummaryTable(props: RangeProps & { columns: SummaryColumn[]; label: string }) {
  const players = createMemo<SummaryRow[]>(() =>
    props.view.subjects.map(subject => ({
      key: subject.key,
      label: subject.label,
      subject,
      values: props.columns.map(column => column.value(subject)),
    })),
  )
  const rows = createMemo(() => [...players(), ...teamRows(props.view, props.teamMode, players())])
  const scale = createMemo(() =>
    Math.max(
      1,
      ...rows().flatMap(row => props.columns.flatMap((column, index) => (column.bar ? [row.values[index] ?? 0] : []))),
    ),
  )
  const template = () =>
    `minmax(140px, 220px) ${props.columns.map(column => (column.bar ? 'minmax(120px, 1fr)' : 'minmax(72px, 1fr)')).join(' ')}`
  return (
    <div class="stats-summary-grid" role="table" aria-label={props.label}>
      <div class="stats-summary-row stats-summary-head" role="row" style={{ 'grid-template-columns': template() }}>
        <span role="columnheader">{t('player')}</span>
        <For each={props.columns}>{column => <span role="columnheader">{column.label}</span>}</For>
      </div>
      <For each={rows()}>
        {row => (
          <div
            class="stats-summary-row"
            role="row"
            data-team={row.subject ? undefined : 'true'}
            style={{ 'grid-template-columns': template() }}
          >
            <span role="cell">
              <SubjectName subject={row.subject} label={row.label} compact={props.compact} />
            </span>
            <For each={props.columns}>
              {(column, index) => (
                <span role="cell" class="stats-summary-value cu-num">
                  <Show when={column.bar}>
                    {kind => (
                      <span class="stats-summary-bar" data-kind={kind()} aria-hidden="true">
                        <span style={{ width: `${((row.values[index()] ?? 0) / scale()) * 100}%` }} />
                      </span>
                    )}
                  </Show>
                  {row.values[index()] == null
                    ? props.compact
                      ? '—'
                      : t('stats_unavailable')
                    : number(row.values[index()]!)}
                </span>
              )}
            </For>
          </div>
        )}
      </For>
    </div>
  )
}

function SummarySection(props: {
  title: string
  tip: string
  from: number
  to: number
  compact?: boolean
  recorded: boolean
  unavailable: string
  children: JSX.Element
}) {
  return (
    <Show when={!props.compact || props.recorded}>
      <section
        data-compact={props.compact || undefined}
        class={['stats-summary', { 'pg-card': props.compact }]}
        aria-label={props.title}
      >
        <div class={props.compact ? 'pg-card-head' : 'stats-list-heading'}>
          <h3>
            {props.title} <InfoTip text={props.tip} />
          </h3>
          <Show when={!props.compact}>
            <span class="cu-num">
              {t('stats_turn')} {props.from}-{props.to}
            </span>
          </Show>
        </div>
        <Show when={props.recorded} fallback={<p class="cu-muted">{props.unavailable}</p>}>
          {props.children}
        </Show>
      </section>
    </Show>
  )
}

/** How much a running total grew over the chosen turns. */
function growth(
  view: AnalysisView,
  from: number,
  to: number,
  subject: AnalysisSubject,
  metrics: CivupAnalysisMetric[],
) {
  let total = 0
  for (const metric of metrics) {
    const end = valueAt(subject.turns, metric, to)
    if (end == null) return null
    const start = from > (view.coverage.turns[0] ?? 0) ? valueAt(subject.turns, metric, from - 1) : 0
    total += Math.max(0, end - (start ?? 0))
  }
  return total
}

const PILLAGED: CivupAnalysisMetric[] = ['pillagedImprovements', 'pillagedBuildings', 'pillagedDistricts']

/** Damage, units defeated and lost, cities captured and lost, and pillaging over the chosen turns. */
export function CombatSummary(props: RangeProps) {
  const range =
    (...metrics: CivupAnalysisMetric[]) =>
    (subject: AnalysisSubject) =>
      growth(props.view, props.from, props.to, subject, metrics)
  const recorded = (metric: CivupAnalysisMetric, ...related: CivupAnalysisMetric[]) =>
    props.view.subjects.some(subject =>
      props.compact ? [metric, ...related].some(key => range(key)(subject)) : range(metric)(subject) != null,
    )
  return (
    <>
      <SummarySection
        compact={props.compact}
        title={t('stats_damage_title')}
        tip={recorded('damageDealt', 'damageTaken') ? t('stats_damage_note') : t('stats_damage_explanation')}
        from={props.from}
        to={props.to}
        recorded={recorded('damageDealt', 'damageTaken')}
        unavailable={t('stats_damage_unavailable')}
      >
        <SummaryTable
          {...props}
          label={t('stats_damage_title')}
          columns={[
            { label: metricLabel('damageDealt'), value: range('damageDealt'), bar: 'dealt' },
            { label: metricLabel('damageTaken'), value: range('damageTaken'), bar: 'taken' },
          ]}
        />
      </SummarySection>
      <SummarySection
        compact={props.compact}
        title={t('stats_losses_title')}
        tip={
          props.compact
            ? t('stats_game_losses_note')
            : recorded('kills')
              ? t('stats_losses_note')
              : t('stats_losses_explanation')
        }
        from={props.from}
        to={props.to}
        recorded={recorded('kills', 'unitsLost', 'citiesConquered', 'citiesLost', ...PILLAGED)}
        unavailable={t('stats_losses_unavailable')}
      >
        <SummaryTable
          {...props}
          label={t('stats_losses_title')}
          columns={[
            { label: metricLabel('kills'), value: range('kills') },
            { label: metricLabel('unitsLost'), value: range('unitsLost') },
            { label: metricLabel('citiesConquered'), value: range('citiesConquered') },
            { label: metricLabel('citiesLost'), value: range('citiesLost') },
            { label: t('stats_pillaged'), value: range(...PILLAGED) },
          ]}
        />
      </SummarySection>
    </>
  )
}

/** Gold sent between players in deals over the chosen turns, per player, per team and per pair. */
export function GoldSummary(props: RangeProps) {
  const transfers = createMemo(() =>
    (props.view.transfers ?? []).filter(item => item.turn >= props.from && item.turn <= props.to),
  )
  const sum = (key: string, side: 'from' | 'to', perTurn: boolean) =>
    transfers()
      .filter(item => item[side] === key && item.duration > 0 === perTurn)
      .reduce((total, item) => total + item.amount, 0)
  const pairs = createMemo(() => {
    const byPair = new Map<
      string,
      { from: string; to: string; once: number; perTurn: { amount: number; turns: number }[] }
    >()
    for (const item of transfers()) {
      const key = `${item.from}\n${item.to}`
      const pair = byPair.get(key) ?? { from: item.from, to: item.to, once: 0, perTurn: [] }
      if (item.duration > 0) pair.perTurn.push({ amount: item.amount, turns: item.duration })
      else pair.once += item.amount
      byPair.set(key, pair)
    }
    const perTurnTotal = (pair: { perTurn: { amount: number; turns: number }[] }) =>
      pair.perTurn.reduce((total, item) => total + item.amount * item.turns, 0)
    return [...byPair.values()].sort((a, b) => b.once + perTurnTotal(b) - (a.once + perTurnTotal(a)))
  })
  const subject = (key: string) => props.view.subjects.find(item => item.key === key)
  return (
    <SummarySection
      compact={props.compact}
      title={t('stats_gold_deals_title')}
      tip={
        props.compact
          ? t('stats_game_gold_note')
          : props.view.transfers
            ? t('stats_gold_deals_note')
            : t('stats_gold_deals_explanation')
      }
      from={props.from}
      to={props.to}
      recorded={props.compact ? transfers().some(item => item.amount > 0) : props.view.transfers != null}
      unavailable={t('stats_gold_deals_unavailable')}
    >
      <Show when={transfers().length} fallback={<p class="cu-muted">{t('stats_gold_deals_none')}</p>}>
        <SummaryTable
          {...props}
          label={t('stats_gold_deals_title')}
          columns={[
            { label: metricLabel('goldGiven'), value: item => sum(item.key, 'from', false), bar: 'dealt' },
            { label: metricLabel('goldReceived'), value: item => sum(item.key, 'to', false), bar: 'taken' },
            { label: metricLabel('goldPerTurnGiven'), value: item => sum(item.key, 'from', true) },
            { label: metricLabel('goldPerTurnReceived'), value: item => sum(item.key, 'to', true) },
          ]}
        />
        <div class="stats-summary-grid stats-gold-pairs" role="table" aria-label={t('stats_gold_pairs')}>
          <div class="stats-summary-row stats-summary-head" role="row">
            <span role="columnheader">{t('player')}</span>
            <span role="columnheader">{t('stats_gold_sent_to')}</span>
            <span role="columnheader">{t('stats_gold_one_time')}</span>
            <span role="columnheader">{t('stats_gold_per_turn')}</span>
          </div>
          <For each={pairs()}>
            {pair => (
              <div class="stats-summary-row" role="row">
                <span role="cell">
                  <SubjectName
                    subject={subject(pair.from)}
                    label={subject(pair.from)?.label ?? pair.from}
                    compact={props.compact}
                  />
                </span>
                <span role="cell">
                  <SubjectName
                    subject={subject(pair.to)}
                    label={subject(pair.to)?.label ?? pair.to}
                    compact={props.compact}
                  />
                </span>
                <span role="cell" class="stats-summary-value cu-num">
                  {pair.once ? number(pair.once) : '-'}
                </span>
                <span role="cell" class="stats-summary-value cu-num">
                  {pair.perTurn.length
                    ? pair.perTurn
                        .map(item =>
                          t('stats_gold_per_turn_value', { amount: number(item.amount), turns: number(item.turns) }),
                        )
                        .join(', ')
                    : '-'}
                </span>
              </div>
            )}
          </For>
        </div>
      </Show>
    </SummarySection>
  )
}
