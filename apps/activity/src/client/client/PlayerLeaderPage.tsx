import type { MatchFeed } from './match-feed'
import type { PlayerLeader, PublicRead } from './public-data'
import type { JSX } from '@solidjs/web'
import { useParams, useSearchParams } from '@solidjs/router'
import { For, Show } from 'solid-js'
import { GAME_MODE_CHOICES } from '@civup/game'
import { LeaderGuideButton } from '../components/leader-guide'
import { Banner } from '../components/stats/Banner'
import { InfoTip, Panel, Skeleton, SkeletonRows } from '../components/stats/Figures'
import { FilterBar } from '../components/stats/FilterBar'
import { PlayerName } from '../components/stats/Identity'
import { MatchList } from '../components/stats/MatchList'
import { ExpectedChip } from '../components/stats/Matchups'
import { t } from './i18n'
import { createMatchFeed } from './match-feed'
import { benchmarkMode } from './pace/benchmarks'
import { createPublicRead, matchFilters, recordFilters, selectionQuery, statisticsQuery } from './public-data'
import { formatStatistic as number, formatPercent as percent } from './StatisticsChart'
import { publicLeader, ReadState } from './StatisticsIdentity'
import './statistics.css'

export default function PlayerLeaderPage() {
  const params = useParams()
  const [search] = useSearchParams()
  const state = createPublicRead<PlayerLeader>(
    () =>
      `/players/${encodeURIComponent(params.playerId!)}/leaders/${encodeURIComponent(params.leaderId!)}${statisticsQuery(recordFilters(search))}`,
  )
  const feed = createMatchFeed(
    () =>
      `/matches${statisticsQuery({ ...matchFilters(search, { playerId: params.playerId, leaderId: params.leaderId }), cursor: undefined })}`,
  )
  return <PlayerLeaderView playerId={params.playerId!} leaderId={params.leaderId!} state={state()} feed={feed} />
}

export function PlayerLeaderView(props: {
  playerId: string
  leaderId: string
  state: PublicRead<PlayerLeader>
  feed: MatchFeed
}) {
  const [search] = useSearchParams()
  const data = () => (props.state.status === 'ready' ? props.state.data : null)
  return (
    <div class="cu-page stats-page">
      <ReadState
        state={props.state}
        loading={
          <>
            <Banner busy>
              <div class="cu-page-title">
                <Skeleton width="120px" height={32} />
                <Skeleton width="240px" height={39} />
                <Skeleton width="140px" height={18} />
                <Skeleton width="110px" height={32} />
              </div>
            </Banner>
            <FilterBar more />
            <div class="cu-leader-figures">
              <For each={[0, 1, 2]}>
                {() => (
                  <Panel title={<Skeleton width="100px" height={16} />}>
                    <Skeleton height={84} />
                  </Panel>
                )}
              </For>
            </div>
            <Panel title={<Skeleton width="120px" height={16} />}>
              <SkeletonRows count={4} height={84} />
            </Panel>
          </>
        }
      >
        <Show when={data()}>
          {value => {
            const contribution = (amount: number | null) => (value().ratingContribution.ready ? number(amount) : '-')
            const ranking = () => value().ranking
            return (
              <>
                <Banner leaderId={props.leaderId}>
                  <div class="cu-page-title">
                    <PlayerName player={value().player} avatar={32} strong query={selectionQuery(search)} />
                    <h1>{publicLeader(props.leaderId)?.name ?? props.leaderId}</h1>
                    <p class="cu-muted">
                      {value().season.label} <span class="ml-1">{modeName(value().gameMode)}</span>
                    </p>
                    <Show when={!props.leaderId.startsWith('rd-')}>
                      <LeaderGuideButton
                        leaders={[{ leaderId: props.leaderId }]}
                        mode={
                          (['duel', 'duo', 'squad', 'ffa'] as const).find(mode => mode === value().gameMode) ??
                          benchmarkMode(value().gameMode)
                        }
                      />
                    </Show>
                  </div>
                </Banner>
                <FilterBar more />
                <div class="cu-leader-figures">
                  <Panel
                    title={t('result')}
                    actions={
                      <Show when={value().aboveExpected != null}>
                        <InfoTip text={`${t('stats_vs_expected')}: ${t('stats_vs_expected_tip')}`} />
                      </Show>
                    }
                  >
                    <Figures
                      items={[
                        [t('games'), number(value().record.games)],
                        [t('stats_first_places'), number(value().record.wins)],
                        [t('first_place_rate'), percent(value().record.firstPlaceRate)],
                        ...(value().aboveExpected == null
                          ? []
                          : [
                              [
                                t('stats_vs_expected'),
                                <ExpectedChip delta={value().aboveExpected!} games={value().record.games} />,
                              ] as [string, JSX.Element],
                            ]),
                      ]}
                    />
                  </Panel>
                  <Panel
                    title={t('stats_rp_contribution')}
                    actions={<InfoTip text={t('stats_contribution_explanation')} />}
                  >
                    <Figures
                      items={[
                        [t('stats_rp_gained'), contribution(value().ratingContribution.gained)],
                        [t('stats_rp_lost'), contribution(value().ratingContribution.lost)],
                        [t('stats_net_rp'), contribution(value().ratingContribution.net)],
                      ]}
                    />
                    <p class="cu-figures-note cu-muted">
                      {number(value().ratingContribution.games)} {t('stats_rated_games')}
                    </p>
                  </Panel>
                  <Panel
                    title={t('adjusted_rank')}
                    actions={
                      <InfoTip
                        text={`${t('stats_adjusted_explanation')} ${t('stats_minimum_sample')}: ${number(ranking().minimumPlayerGames)} ${t('stats_player_games')}, ${number(ranking().minimumPopulationPicks)} ${t('stats_population_picks')}.`}
                      />
                    }
                  >
                    <strong class="cu-leader-rank">
                      {ranking().ready && ranking().adjustedRank != null ? `#${number(ranking().adjustedRank)}` : '-'}
                    </strong>
                    <p class="cu-figures-note cu-muted">
                      {t('stats_sample')}: {number(value().record.games)} / {number(ranking().populationPicks)}
                    </p>
                  </Panel>
                </div>
                <Panel title={t('profile_matches')}>
                  <MatchList feed={props.feed} ownerId={props.playerId} empty={t('no_history')} restoreScroll />
                </Panel>
              </>
            )
          }}
        </Show>
      </ReadState>
    </div>
  )
}

function modeName(mode: string) {
  return mode === 'all' ? t('all_modes') : (GAME_MODE_CHOICES.find(choice => choice.value === mode)?.name ?? mode)
}

function Figures(props: { items: [label: string, value: JSX.Element][] }) {
  return (
    <dl class="cu-figures">
      <For each={props.items}>
        {([label, value]) => (
          <div>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        )}
      </For>
    </dl>
  )
}
