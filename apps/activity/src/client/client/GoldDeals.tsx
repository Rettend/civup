import type { AnalysisSubject, AnalysisView } from './analysis-view'
import { createMemo, For, Show } from 'solid-js'
import { LeaderPortrait } from '../components/stats/Identity'
import { Tooltip } from '../components/ui/Tooltip'
import { playerOrder } from './analysis-view'
import { goldSent } from './gold-sent'
import { t } from './i18n'
import { NumBar, Who } from './PaceReview'
import { metricLabel } from './statistics-labels'
import { formatStatistic as number } from './StatisticsChart'

/** Gold each player sent and received in deals, and who got it. */
export function GoldDeals(props: { view: AnalysisView; you: AnalysisSubject | null }) {
  const sent = createMemo(() => goldSent(props.view))
  const sum = (key: string, side: 'from' | 'to') =>
    sent().reduce((total, pair) => total + (pair[side] === key ? pair.amount : 0), 0)
  const max = createMemo(() =>
    Math.max(1, ...props.view.subjects.flatMap(({ key }) => [sum(key, 'from'), sum(key, 'to')])),
  )
  const subject = (key: string) => props.view.subjects.find(entry => entry.key === key)
  return (
    <Show when={sent().length}>
      <section class="pg-card pg-gold" aria-label={t('stats_gold_deals_title')}>
        <div class="pg-card-head">
          <h4>{t('stats_gold_deals_title')}</h4>
        </div>
        <div class="pg-table" role="table" aria-label={t('stats_gold_deals_title')}>
          <div class="pg-table-row pg-table-head" role="row">
            <span role="columnheader" aria-label={t('player')} />
            <span role="columnheader">{metricLabel('goldGiven')}</span>
            <span role="columnheader">{metricLabel('goldReceived')}</span>
            <span role="columnheader">{t('stats_gold_recipients')}</span>
          </div>
          <For each={playerOrder(props.view)}>
            {row => (
              <div class="pg-table-row" role="row" data-you={row.key === props.you?.key || undefined}>
                <Who subject={row} />
                <span role="cell" data-tone="gold">
                  <NumBar value={sum(row.key, 'from')} max={max()} />
                </span>
                <span role="cell" data-tone="gold">
                  <NumBar value={sum(row.key, 'to')} max={max()} />
                </span>
                <span role="cell" class="pg-recipients cu-num">
                  <For each={sent().filter(pair => pair.from === row.key)}>
                    {pair => (
                      <Tooltip content={subject(pair.to)?.label ?? pair.to}>
                        {trigger => (
                          <span {...trigger} class="pg-recipient" tabindex="0">
                            <Show when={subject(pair.to)?.leaderId} fallback={subject(pair.to)?.label ?? pair.to}>
                              {leader => <LeaderPortrait leaderId={leader()} size={24} plain />}
                            </Show>
                            {number(pair.amount)}
                          </span>
                        )}
                      </Tooltip>
                    )}
                  </For>
                </span>
              </div>
            )}
          </For>
        </div>
      </section>
    </Show>
  )
}
