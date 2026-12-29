import type { MatchFeed } from './match-feed'
import type { LeaderDetail, LeaderPage, PublicRead } from './public-data'
import type { LeaderDataVersion } from '@civup/game'
import type { JSX } from '@solidjs/web'
import { useNavigate, useParams, useSearchParams } from '@solidjs/router'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import {
  betaLeaderDataVersionLabel,
  getLeaders,
  hasBetaLeaderData,
  liveLeaderDataVersionLabel,
  redDeathLeaders,
} from '@civup/game'
import { LeaderDetailPanel } from '../components/draft/LeaderDetailPanel'
import { LeaderGuidePanel } from '../components/leader-guide'
import { InfoTip, Panel, RecordText, SkeletonRows, StatBar } from '../components/stats/Figures'
import { FilterBar } from '../components/stats/FilterBar'
import { winRate } from '../components/stats/format'
import { LeaderPortrait, PlayerName } from '../components/stats/Identity'
import { MatchList } from '../components/stats/MatchList'
import { ExpectedChip, MatchupPanels, RateCell, SortHeader, strongest, TierBadge } from '../components/stats/Matchups'
import { Button } from '../components/ui/Button'
import { SearchField } from '../components/ui/SearchField'
import { Tabs } from '../components/ui/Tabs'
import { setDetailLeaderId } from '../stores/ui-store'
import { t } from './i18n'
import { A } from './Link'
import { createMatchFeed } from './match-feed'
import { createPublicRead, isUnsupported, matchFilters, readLeaders, searchValue, statisticsQuery } from './public-data'
import { playerLeaderHref, statisticDate } from './statistics-links'
import { formatStatistic as number, formatPercent as percent } from './StatisticsChart'
import { publicLeader, ReadState } from './StatisticsIdentity'
import './statistics.css'

type LeaderRow = LeaderPage['items'][number]
type LeaderSort = 'tier' | 'winRate' | 'pickRate' | 'banRate' | 'picks'
const LEADER_SORTS: Record<LeaderSort, (row: LeaderRow) => number | null> = {
  tier: row => row.delta,
  // A rate from a handful of picks would top the list. An older server sends no difference to tell by.
  winRate: row => ((row.delta === undefined ? row.picks >= 30 : row.delta !== null) ? row.firstPlaceRate : null),
  pickRate: row => row.pickRate,
  banRate: row => row.banRate,
  picks: row => row.picks,
}
const FIRST_PLAYERS = 10

/** An older server's leaders have no tier field at all; a newer one sends null below 30 picks. */
const hasTiers = (page: LeaderPage | null) => !!page?.items.some(row => row.tier !== undefined)

function betaVersion(version: unknown) {
  return hasBetaLeaderData && version === 'beta' ? ('beta' as const) : undefined
}

export default function LeadersPage() {
  const params = useParams()
  const [search] = useSearchParams()
  const scope = () => searchValue(search, 'scope', 'all')
  const [reload, setReload] = createSignal(0)
  const statistics = createPublicRead<LeaderPage>(
    () =>
      search.view === 'abilities' && !params.leaderId
        ? null
        : `/leaders${statisticsQuery({ version: betaVersion(search.version), scope: scope() === 'ffa' ? 'all' : scope(), sort: 'tier', limit: '200' })}`,
    undefined,
    reload,
    readLeaders,
  )
  // Players, matchups and history span BBG versions, so keep them off the beta page.
  const historyLeader = () => (betaVersion(search.version) ? undefined : params.leaderId)
  const detail = createPublicRead<LeaderDetail>(
    () =>
      historyLeader() && !historyLeader()!.startsWith('rd-')
        ? `/leaders/${encodeURIComponent(historyLeader()!)}${statisticsQuery({ scope: scope(), season: searchValue(search, 'season', 'current') })}`
        : null,
    undefined,
    reload,
  )
  const feed = createMatchFeed(() =>
    historyLeader()
      ? `/matches${statisticsQuery({ ...matchFilters(search, { leaderId: historyLeader() }), cursor: undefined })}`
      : null,
  )
  return (
    <LeadersView statistics={statistics()} detail={detail()} feed={feed} retry={() => setReload(value => value + 1)} />
  )
}

export function LeadersView(props: {
  statistics: PublicRead<LeaderPage>
  detail: PublicRead<LeaderDetail>
  feed: MatchFeed
  retry?: () => void
}) {
  const params = useParams()
  const navigate = useNavigate()
  const [search, setSearch] = useSearchParams()
  const version = () => betaVersion(search.version) ?? ('live' as const)
  const abilities = () => search.view === 'abilities'
  const scope = () => searchValue(search, 'scope', 'all')
  const matchesSearch = (name: string) =>
    name.toLocaleLowerCase().includes(searchValue(search, 'q').toLocaleLowerCase())
  const leaders = () => [...getLeaders(version()), ...redDeathLeaders].filter(leader => matchesSearch(leader.name))
  const query = (extra: Record<string, string | undefined> = {}) =>
    statisticsQuery({
      scope: scope(),
      sort: searchValue(search, 'sort') || undefined,
      view: searchValue(search, 'view') || undefined,
      version: betaVersion(search.version),
      ...extra,
    })
  const summary = () => (params.leaderId && scope() !== 'ffa' ? leaderRow(props.statistics, params.leaderId) : null)
  const listQuery = () => query(scope() === 'ffa' ? { scope: 'all' } : {})
  createEffect(
    () => (params.leaderId && publicLeader(params.leaderId, version()) ? params.leaderId : null),
    id => {
      setDetailLeaderId(id)
      return () => setDetailLeaderId(null)
    },
  )
  return (
    <div class="cu-page stats-page">
      <header class="cu-page-heading">
        <h1>{t('leaders')}</h1>
        <Tabs
          ariaLabel={t('leaders')}
          value={abilities() ? 'abilities' : 'statistics'}
          options={[
            { value: 'statistics', label: t('statistics') },
            { value: 'abilities', label: t('abilities') },
          ]}
          onChange={value => navigate(`/leaders${query({ view: value === 'abilities' ? 'abilities' : undefined })}`)}
        />
        <div class="cu-page-heading-tools">
          <Show when={hasBetaLeaderData}>
            <Tabs
              ariaLabel={t('draft_setup_bbg')}
              value={version()}
              options={[
                { value: 'live', label: `${t('draft_setup_live')} ${liveLeaderDataVersionLabel}` },
                { value: 'beta', label: `${t('draft_setup_beta')} ${betaLeaderDataVersionLabel}` },
              ]}
              onChange={value => {
                if (value !== version())
                  setSearch({
                    version: betaVersion(value),
                    scope:
                      value === 'beta' && scope() === 'ffa' ? undefined : searchValue(search, 'scope') || undefined,
                  })
              }}
            />
          </Show>
          <Show when={params.leaderId || !abilities()}>
            <Tabs
              ariaLabel={t('mode')}
              value={scope()}
              options={[
                { value: 'all', label: t('stats_all'), ariaLabel: t('all_modes') },
                { value: 'duel', label: t('stats_duel') },
                { value: 'duo', label: t('stats_duo') },
                { value: 'squad', label: t('stats_squad') },
                ...(params.leaderId && version() === 'live' ? [{ value: 'ffa', label: 'FFA' }] : []),
              ]}
              onChange={value => setSearch({ scope: value === 'all' ? undefined : value })}
            />
          </Show>
          <Show when={!params.leaderId}>
            <SearchField
              aria-label={t('search_leaders')}
              placeholder={t('search_leaders')}
              value={searchValue(search, 'q')}
              onInput={event => setSearch({ q: event.currentTarget.value || undefined })}
            />
          </Show>
        </div>
      </header>
      <Show
        when={params.leaderId}
        fallback={
          <Show
            when={abilities()}
            fallback={
              <TierList
                statistics={props.statistics}
                version={version()}
                query={query()}
                matches={matchesSearch}
                retry={props.retry}
              />
            }
          >
            <Panel>
              <Show when={leaders().length} fallback={<p class="cu-list-message">{t('no_results')}</p>}>
                <div class="cu-leader-catalog">
                  <For each={leaders()}>
                    {leader => (
                      <A href={`/leaders/${encodeURIComponent(leader.id)}${query({ view: 'abilities' })}`}>
                        <LeaderPortrait version={version()} leaderId={leader.id} size={48} plain />
                        <span>{leader.name}</span>
                      </A>
                    )}
                  </For>
                </div>
              </Show>
            </Panel>
          </Show>
        }
      >
        {leaderId => (
          <section class={version() === 'live' || summary() ? 'cu-leader-details' : undefined}>
            <Panel>
              <LeaderDetailPanel leaderDataVersion={version()} onClose={() => navigate(`/leaders${listQuery()}`)} />
            </Panel>
            <div class="cu-leader-sample">
              <Show when={summary()}>{value => <LeaderSummary row={value().row} page={value().page} />}</Show>
              <Show when={version() === 'live' && !leaderId().startsWith('rd-')}>
                <Panel title={t('leader_guide')}>
                  <LeaderGuidePanel
                    leaders={[{ leaderId: leaderId() }]}
                    header={false}
                    mode={(['duel', 'duo', 'squad', 'ffa'] as const).find(mode => mode === scope()) ?? null}
                  />
                </Panel>
              </Show>
              <Show when={props.detail.status !== 'idle' && !isUnsupported(props.detail)}>
                <Show when={props.detail.status !== 'loading'} fallback={<SkeletonRows count={6} height={40} />}>
                  <ReadState state={props.detail} retry={props.retry}>
                    <Show when={props.detail.status === 'ready' ? props.detail.data : null}>
                      {detail => <BestPlayers leaderId={leaderId()} detail={detail()} />}
                    </Show>
                  </ReadState>
                </Show>
              </Show>
            </div>
            <Show when={version() === 'live'}>
              <div class="cu-leader-sample cu-leader-wide">
                <Show when={props.detail.status === 'ready' ? props.detail.data : null}>
                  {detail => <MatchupPanels panels={leaderMatchups(detail())} />}
                </Show>
                <FilterBar more />
                <Panel title={t('history')}>
                  <MatchList feed={props.feed} empty={t('no_history')} />
                </Panel>
              </div>
            </Show>
          </section>
        )}
      </Show>
    </div>
  )
}

function leaderRow(read: PublicRead<LeaderPage>, leaderId: string) {
  const row = read.status === 'ready' ? read.data.items.find(item => item.leaderId === leaderId) : null
  return row && read.status === 'ready' ? { row, page: read.data } : null
}

function TierList(props: {
  statistics: PublicRead<LeaderPage>
  version: LeaderDataVersion
  query: string
  matches: (name: string) => boolean
  retry?: () => void
}) {
  const [search, setSearch] = useSearchParams()
  const data = () => (props.statistics.status === 'ready' ? props.statistics.data : null)
  const tiered = () => hasTiers(data())
  const sort = (): LeaderSort => {
    const value = searchValue(search, 'sort')
    if (Object.hasOwn(LEADER_SORTS, value) && (value !== 'tier' || tiered())) return value as LeaderSort
    return tiered() ? 'tier' : 'picks'
  }
  const rows = createMemo(() => {
    const value = LEADER_SORTS[sort()]
    return (data()?.items ?? [])
      .filter(row => props.matches(publicLeader(row.leaderId, props.version)?.name ?? row.leaderName))
      .sort((a, b) => (value(b) ?? -1000) - (value(a) ?? -1000) || b.picks - a.picks)
  })
  const top = (key: 'pickRate' | 'banRate') => Math.max(0, ...(data()?.items ?? []).map(row => row[key] ?? 0))
  const header = (key: LeaderSort, label: string, left?: boolean) => (
    <SortHeader
      left={left}
      active={sort() === key}
      onSort={() => setSearch({ sort: key === 'tier' ? undefined : key })}
    >
      {label}
    </SortHeader>
  )
  return (
    <Show when={props.statistics.status !== 'loading'} fallback={<SkeletonRows count={12} height={44} />}>
      <ReadState state={props.statistics} retry={props.retry}>
        <Show
          when={data()?.ready}
          fallback={
            <p class="cu-list-message">
              {props.version === 'beta' && data()?.period.updatedAt == null
                ? t('profile_no_leaders')
                : t('statistics_unavailable')}
            </p>
          }
        >
          <Panel title={data()?.period.label} actions={<Period page={data()!} />} flush>
            <Show when={rows().length} fallback={<p class="cu-list-message">{t('no_results')}</p>}>
              <div class="cu-panel-scroll">
                <table class="cu-table cu-leader-ranking">
                  <thead>
                    <tr>
                      <Show when={tiered()}>{header('tier', t('stats_tier'), true)}</Show>
                      <th scope="col">{t('leader')}</th>
                      {header('winRate', t('win_rate'))}
                      {header('pickRate', t('stats_pick_rate'))}
                      {header('banRate', t('stats_ban_rate'))}
                      {header('picks', t('games'))}
                    </tr>
                  </thead>
                  <tbody>
                    <For each={rows()}>
                      {row => (
                        <tr>
                          <Show when={tiered()}>
                            <td>
                              <TierBadge tier={row.tier} />
                            </td>
                          </Show>
                          <th scope="row">
                            <A
                              class="cu-table-leader"
                              href={`/leaders/${encodeURIComponent(row.leaderId)}${props.query}`}
                            >
                              <LeaderPortrait version={props.version} leaderId={row.leaderId} size={32} plain />
                              <span>{publicLeader(row.leaderId, props.version)?.name ?? row.leaderName}</span>
                            </A>
                          </th>
                          <td class="cu-num">
                            <Show when={row.picks}>
                              <RateCell
                                wins={row.wins}
                                games={row.picks}
                                expected={data()?.averageFirstPlaceRate}
                                delta={row.delta}
                              />
                            </Show>
                          </td>
                          <td class="cu-num">
                            <StatBar value={row.pickRate ?? 0} max={top('pickRate')} label={percent(row.pickRate)} />
                          </td>
                          <td class="cu-num">
                            <StatBar value={row.banRate ?? 0} max={top('banRate')} label={percent(row.banRate)} />
                          </td>
                          <td class="cu-num">{number(row.picks)}</td>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
              </div>
            </Show>
          </Panel>
        </Show>
      </ReadState>
    </Show>
  )
}

function Period(props: { page: LeaderPage }) {
  return (
    <>
      <span class="cu-muted">
        {number(props.page.completedMatchCount)} {t('stats_games_short')}
        {props.page.period.updatedAt ? <span class="ml-2">{statisticDate(props.page.period.updatedAt)}</span> : ''}
      </span>
      <InfoTip
        text={
          // The second sentence explains tiers too.
          hasTiers(props.page)
            ? `${t('stats_leader_scope')} ${t('stats_leader_denominators')}`
            : t('stats_leader_scope')
        }
      />
    </>
  )
}

/** The leader's line from the tier list. */
function LeaderSummary(props: { row: LeaderRow; page: LeaderPage }) {
  const figure = (label: string, value: JSX.Element) => (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  )
  return (
    <Panel title={props.page.period.label} actions={<Period page={props.page} />}>
      <dl class="cu-figures cu-leader-summary">
        <Show when={props.row.tier !== undefined}>{figure(t('stats_tier'), <TierBadge tier={props.row.tier} />)}</Show>
        {figure(
          t('win_rate'),
          <RateCell
            wins={props.row.wins}
            games={props.row.picks}
            expected={props.page.averageFirstPlaceRate}
            delta={props.row.delta}
          />,
        )}
        {figure(t('stats_pick_rate'), percent(props.row.pickRate))}
        {figure(t('stats_ban_rate'), percent(props.row.banRate))}
        {figure(t('games'), number(props.row.picks))}
      </dl>
    </Panel>
  )
}

/** The leaders this one wins with, and the ones it does best and worst against. */
function leaderMatchups(detail: LeaderDetail) {
  const rows = (key: 'partners' | 'opponents') => detail[key].map(record => ({ record, leaderIds: [record.leaderId] }))
  return [
    { title: t('stats_strong_with'), rows: strongest(rows('partners'), 'best') },
    { title: t('stats_strong_against'), rows: strongest(rows('opponents'), 'best') },
    { title: t('stats_weak_against'), rows: strongest(rows('opponents'), 'worst') },
  ]
}

type PlayerSort = 'rank' | 'games' | 'winRate' | 'expected'

function BestPlayers(props: { leaderId: string; detail: LeaderDetail }) {
  const [sort, setSort] = createSignal<PlayerSort>('rank')
  const [all, setAll] = createSignal(false)
  const expected = () => props.detail.players.some(row => row.aboveExpected != null)
  const ranked = createMemo(() => props.detail.players.map((row, index) => ({ ...row, rank: index + 1 })))
  const rows = createMemo(() => {
    const key = sort() === 'expected' && !expected() ? 'rank' : sort()
    if (key === 'rank') return ranked()
    const value = (row: LeaderDetail['players'][number]) =>
      key === 'games'
        ? row.games
        : key === 'winRate'
          ? (winRate(row.wins, row.games) ?? 0)
          : (row.aboveExpected ?? -1000)
    return [...ranked()].sort((a, b) => value(b) - value(a) || a.rank - b.rank)
  })
  // Squad covers several modes, so its players open with every mode selected.
  const query = () => {
    const mode = { duel: '1v1', duo: '2v2', ffa: 'ffa', all: undefined, squad: undefined }[props.detail.scope]
    return statisticsQuery({ mode, season: String(props.detail.season.selection) })
  }
  const header = (key: PlayerSort, label: JSX.Element, left?: boolean) => (
    <SortHeader left={left} active={sort() === key} onSort={() => setSort(key)}>
      {label}
    </SortHeader>
  )
  return (
    <Panel
      title={t('stats_best_players')}
      actions={
        <>
          <span class="cu-muted">{props.detail.season.label}</span>
          <InfoTip
            text={
              expected()
                ? `${t('stats_adjusted_explanation')} ${t('stats_vs_expected')}: ${t('stats_vs_expected_tip')}`
                : t('stats_adjusted_explanation')
            }
          />
        </>
      }
      flush
    >
      <Show when={rows().length} fallback={<p class="cu-list-message">{t('stats_no_leader_players')}</p>}>
        <div class="cu-panel-scroll">
          <table class="cu-table cu-best-players">
            <thead>
              <tr>
                {header('rank', '#', true)}
                <th scope="col">{t('player')}</th>
                {header('games', t('games'))}
                <th scope="col" class="cu-num">
                  {t('profile_record')}
                </th>
                {header('winRate', t('win_rate'))}
                <Show when={expected()}>{header('expected', t('stats_vs_expected'))}</Show>
              </tr>
            </thead>
            <tbody>
              <For each={all() ? rows() : rows().slice(0, FIRST_PLAYERS)}>
                {row => (
                  <tr>
                    <td class="cu-leader-place">{row.rank}</td>
                    <th scope="row">
                      <PlayerName player={row.player} />
                    </th>
                    <td class="cu-num">{number(row.games)}</td>
                    <td class="cu-num">
                      <A href={playerLeaderHref(row.player.playerId, props.leaderId, query())} class="cu-text-link">
                        <RecordText wins={row.wins} games={row.games} hideRate />
                      </A>
                    </td>
                    <td class="cu-num">
                      <RateCell wins={row.wins} games={row.games} delta={null} />
                    </td>
                    <Show when={expected()}>
                      <td class="cu-num">
                        <Show when={row.aboveExpected != null} fallback={<span class="cu-muted">–</span>}>
                          <ExpectedChip delta={row.aboveExpected!} games={row.games} />
                        </Show>
                      </td>
                    </Show>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
        <Show when={!all() && rows().length > FIRST_PLAYERS}>
          <div class="cu-pagination">
            <Button variant="secondary" size="sm" onClick={() => setAll(true)}>
              {t('home_see_all')}
            </Button>
          </div>
        </Show>
      </Show>
    </Panel>
  )
}
