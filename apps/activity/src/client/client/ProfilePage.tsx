import type {
  ProfileData,
  ProfileExtras,
  ProfileRating,
  PublicRatingHistory,
  PublicRecentForm,
  PublicTrophy,
  RatingHistoryQuery,
} from '../components/stats/profile-data'
import type { RankGraphAxis } from '../components/stats/RankGraph'
import type { MatchFeed } from './match-feed'
import type { LeaderRecord, PlayerProfile, PublicRead } from './public-data'
import type { PublicExpectedRecord, PublicMatchSummary, PublicPlayerMatchups } from '@civup/session/public-statistics'
import type { JSX } from '@solidjs/web'
import { useLocation, useParams, useSearchParams } from '@solidjs/router'
import { createMemo, createSignal, For, Match, Show, Switch, untrack } from 'solid-js'
import { TagBadges } from '../components/stats/Badge'
import { Banner } from '../components/stats/Banner'
import { Panel, RecordText, Skeleton, SkeletonRows, WinRateBar, WinRateRing } from '../components/stats/Figures'
import { FilterBar } from '../components/stats/FilterBar'
import { leaderInfo, ordinal, signed, timeAgo, winRate } from '../components/stats/format'
import { LeaderPortrait, PlayerAvatar, PlayerName, profileHref } from '../components/stats/Identity'
import { MatchList } from '../components/stats/MatchList'
import {
  ExpectedChip,
  MatchupPanels,
  MatchupsSkeleton,
  RateCell,
  SortHeader,
  strongest,
} from '../components/stats/Matchups'
import { PlaystyleRadar } from '../components/stats/PlaystyleRadar'
import { RankCrest, RankEmblem } from '../components/stats/Rank'
import { ladderName } from '../components/stats/rank-map'
import { RankGraph } from '../components/stats/RankGraph'
import { Button } from '../components/ui/Button'
import { Dropdown } from '../components/ui/Dropdown'
import { Tabs } from '../components/ui/Tabs'
import { Tooltip } from '../components/ui/Tooltip'
import { account } from './account'
import { t } from './i18n'
import { A } from './Link'
import { createMatchFeed } from './match-feed'
import { TrophiesPanel, trophyDate } from './ProfileTrophies'
import {
  createPublicRead,
  hasMatchFilters,
  matchFilters,
  matchSummaryFilters,
  recordFilters,
  searchValue,
  selectionQuery,
  statisticsQuery,
} from './public-data'
import { serverHas } from './server-features'
import { social } from './social-state'
import { playerLeaderHref } from './statistics-links'
import { formatPercent, formatStatistic } from './StatisticsChart'
import { newestFirst } from './trophy-form'
import './profile.css'

export type { ProfileExtras } from '../components/stats/profile-data'
export type ProfileTab = 'overview' | 'matches' | 'leaders' | 'players'
const ROUTE_TABS: ProfileTab[] = ['overview', 'matches', 'leaders', 'players']
/** An older server can't say who someone played with. */
const offeredTabs = () => ROUTE_TABS.filter(tab => tab !== 'players' || serverHas('matchups') !== false)
const MOST_PLAYED = 6
const PLAYED_WITH = 5

export interface ProfileViewProps {
  playerId: string
  tab: ProfileTab
  profile: PublicRead<ProfileData>
  feed: MatchFeed
  self?: boolean
  actions?: JSX.Element
  extras?: ProfileExtras
  /** The record for the Matches tab's filters; left out, or idle, while only the default filters are set. */
  matchSummary?: PublicRead<PublicMatchSummary>
  retry?: () => void
}

export default function ProfilePage() {
  const params = useParams()
  const [search] = useSearchParams()
  const [reload, setReload] = createSignal(0)
  const tab = (): ProfileTab =>
    offeredTabs().includes(params.tab as ProfileTab) ? (params.tab as ProfileTab) : 'overview'
  const profile = createPublicRead<PlayerProfile>(
    () => `/players/${encodeURIComponent(params.playerId!)}${statisticsQuery(recordFilters(search))}`,
    undefined,
    reload,
  )
  const feed = createMatchFeed(() => {
    if (tab() === 'leaders' || tab() === 'players') return null
    const filters =
      tab() === 'matches'
        ? matchFilters(search, { playerId: params.playerId, lineup: true })
        : { ...recordFilters(search), playerId: params.playerId, limit: '20' }
    return `/matches${statisticsQuery({ ...filters, cursor: undefined })}`
  }, reload)
  const matchSummary = createPublicRead<PublicMatchSummary>(
    () =>
      tab() === 'matches' && hasMatchFilters(search, params.playerId!)
        ? `/matches/summary${statisticsQuery(matchSummaryFilters(search, params.playerId!))}`
        : null,
    undefined,
    reload,
  )
  const matchups = createPublicRead<PublicPlayerMatchups>(
    () =>
      tab() === 'matches'
        ? null
        : `/players/${encodeURIComponent(params.playerId!)}/matchups${statisticsQuery(recordFilters(search))}`,
    undefined,
    reload,
  )
  const self = () => account()?.playerId === params.playerId
  const ratingSeason = () => {
    const value = profile()
    return value.status === 'ready' ? value.data.ratingSeason : null
  }
  // The chart follows the season the profile's ratings come from, and the read has no list of other seasons.
  const extras: ProfileExtras = {
    get matchups() {
      return matchups()
    },
    get seasons() {
      const season = ratingSeason()
      return season ? [{ id: String(season.number), label: season.label }] : undefined
    },
    ratingHistory: query =>
      createPublicRead<PublicRatingHistory>(() => {
        const { mode, season, games } = query()
        return `/players/${encodeURIComponent(params.playerId!)}/rating-history${statisticsQuery({
          mode,
          season: season ?? (ratingSeason() ? String(ratingSeason()!.number) : undefined),
          games,
        })}`
      }),
  }
  return (
    <ProfileView
      playerId={params.playerId!}
      tab={tab()}
      profile={profile()}
      feed={feed}
      self={self()}
      extras={extras}
      matchSummary={matchSummary()}
      actions={
        <Show when={account() && !self() && params.playerId} keyed>
          {playerId => <ProfileActions playerId={playerId} />}
        </Show>
      }
      retry={() => setReload(value => value + 1)}
    />
  )
}

/** Add friend, and Invite while you are in a match. */
function ProfileActions(props: { playerId: string }) {
  const [requested, setRequested] = createSignal(false)
  const [invited, setInvited] = createSignal(false)
  const known = () =>
    (['accepted', 'outgoing'] as const).some(filter =>
      social.friends()[filter].items.some(friend => friend.player.playerId === props.playerId),
    )
  return (
    <>
      <Show when={!known()}>
        <Button
          variant="secondary"
          disabled={requested()}
          onClick={() => void social.friendAction('request', props.playerId).then(ok => setRequested(!!ok))}
        >
          {t(requested() ? 'social_request_saved' : 'social_add_friend')}
        </Button>
      </Show>
      <Show when={social.sessionId()}>
        <Button
          variant="secondary"
          disabled={invited()}
          onClick={() => void social.invite(props.playerId).then(ok => setInvited(!!ok))}
        >
          {t(invited() ? 'social_invite_saved' : 'social_invite')}
        </Button>
      </Show>
    </>
  )
}

export function ProfileView(props: ProfileViewProps) {
  const location = useLocation()
  const data = () => (props.profile.status === 'ready' ? props.profile.data : null)
  // Public reads are cached briefly, so a moderator's change is applied here until the profile loads again.
  const [trophyEdit, setTrophyEdit] = createSignal<{ base: unknown; list: PublicTrophy[] } | null>(null)
  const trophies = (): PublicTrophy[] => {
    const base = data()
    const edit = trophyEdit()
    return edit && edit.base === base ? edit.list : (base?.trophies ?? [])
  }
  const editTrophies = (change: (list: PublicTrophy[]) => PublicTrophy[]) =>
    setTrophyEdit({ base: data(), list: change(trophies()) })
  const tabHref = (tab: ProfileTab) => {
    const query = new URLSearchParams(location.search)
    query.delete('cursor')
    const value = query.toString()
    return profileHref(props.playerId, tab === 'overview' ? undefined : tab, value ? `?${value}` : '')
  }
  const tabLabel = (tab: ProfileTab) =>
    t(
      tab === 'overview'
        ? 'profile_overview'
        : tab === 'matches'
          ? 'profile_matches'
          : tab === 'leaders'
            ? 'leaders'
            : 'players',
    )
  return (
    <div class="cu-page cu-profile">
      <Show
        when={data() || props.profile.status === 'loading' || props.profile.status === 'idle'}
        fallback={<ProfileProblem {...props} />}
      >
        <Show
          when={data()}
          fallback={
            <Banner busy class="cu-profile-banner">
              <div class="cu-profile-identity">
                <Skeleton width="72px" height={72} round />
                <div class="cu-profile-name">
                  <Skeleton width="220px" height={28} />
                  <Skeleton width="160px" height={16} />
                </div>
              </div>
            </Banner>
          }
        >
          {profile => (
            <ProfileHeader profile={profile()} trophies={trophies()} extras={props.extras} actions={props.actions} />
          )}
        </Show>
        <nav class="cu-tabs" aria-label={t('profile')}>
          <For each={offeredTabs()}>
            {tab => (
              <A class="cu-tab" href={tabHref(tab)} aria-current={props.tab === tab ? 'page' : undefined}>
                {tabLabel(tab)}
              </A>
            )}
          </For>
        </nav>
        <FilterBar
          leader={props.tab === 'matches'}
          more={props.tab === 'matches'}
          lineup={props.tab === 'matches' ? props.playerId : undefined}
        />
        <Show when={data()} fallback={<ProfileSkeleton tab={props.tab} />}>
          {profile => (
            <>
              <Show when={props.tab === 'overview'}>
                <ProfileOverview
                  {...props}
                  profile={profile()}
                  trophies={trophies()}
                  onTrophyAdded={trophy => editTrophies(list => [...list, trophy])}
                  onTrophyRemoved={id => editTrophies(list => list.filter(value => value.id !== id))}
                />
              </Show>
              <Show when={props.tab === 'matches'}>
                <Show when={props.matchSummary}>{read => <MatchSummary read={read()} />}</Show>
                <MatchList
                  feed={props.feed}
                  ownerId={props.playerId}
                  empty={emptyMatches(props.self, location.search)}
                  restoreScroll
                />
              </Show>
              <Show when={props.tab === 'leaders'}>
                <Show
                  when={matchupData(props.extras)}
                  fallback={
                    <Show when={props.extras?.matchups?.status === 'loading'}>
                      <MatchupsSkeleton />
                    </Show>
                  }
                >
                  {matchups => <LeaderMatchups playerId={props.playerId} matchups={matchups()} />}
                </Show>
                <LeadersTable profile={profile()} />
              </Show>
              <Show when={props.tab === 'players'}>
                <ProfilePlayers read={props.extras?.matchups} retry={props.retry} />
              </Show>
            </>
          )}
        </Show>
      </Show>
    </div>
  )
}

function ProfileSkeleton(props: { tab: ProfileTab }) {
  return (
    <Switch>
      <Match when={props.tab === 'overview'}>
        <div class="cu-profile-columns">
          <div class="cu-profile-main">
            <Panel title={<Skeleton width="110px" height={16} />}>
              <Skeleton height={69} />
            </Panel>
            <Panel title={<Skeleton width="110px" height={16} />}>
              <Skeleton height={245} />
            </Panel>
            <Panel title={<Skeleton width="110px" height={16} />}>
              <div class="cu-match-list">
                <SkeletonRows count={6} height={84} />
              </div>
            </Panel>
          </div>
          <aside class="cu-profile-summary">
            <Panel title={<Skeleton width="120px" height={16} />}>
              <SkeletonRows count={MOST_PLAYED} height={42} />
            </Panel>
          </aside>
        </div>
      </Match>
      <Match when={props.tab === 'matches'}>
        <div class="cu-match-list">
          <SkeletonRows count={6} height={84} />
        </div>
      </Match>
      <Match when={props.tab === 'leaders' || props.tab === 'players'}>
        <MatchupsSkeleton />
        <SkeletonRows count={6} height={34} />
      </Match>
    </Switch>
  )
}

function ProfileProblem(props: ProfileViewProps) {
  return (
    <div class="cu-list-message" role={props.profile.status === 'error' ? 'alert' : 'status'}>
      <p>
        {t(
          props.profile.status === 'missing'
            ? 'profile_not_found'
            : props.profile.status === 'unconfigured'
              ? 'stats_service_unavailable'
              : 'load_failed',
        )}
      </p>
      <Show when={props.profile.status === 'error' && props.retry}>
        <Button variant="secondary" onClick={() => props.retry?.()}>
          {t('retry')}
        </Button>
      </Show>
    </div>
  )
}

function emptyMatches(self: boolean | undefined, query: string) {
  const filtered = [...new URLSearchParams(query).entries()].some(
    ([key, value]) =>
      !['cursor'].includes(key) && value && value !== 'all' && !(key === 'season' && value === 'current'),
  )
  return t(filtered ? 'profile_no_matches_filtered' : self ? 'profile_no_matches_self' : 'profile_no_matches_other')
}

function playedRatings(profile: ProfileData) {
  return profile.ratings.filter(row => row.games > 0).sort((a, b) => b.games - a.games)
}

/** Two ranks and the average enemy fit next to the name. */
const HEADER_RANKS = 2

function ProfileHeader(props: {
  profile: ProfileData
  trophies: readonly PublicTrophy[]
  extras?: ProfileExtras
  actions?: JSX.Element
}) {
  const mostPlayed = () => [...props.profile.leaders].sort((a, b) => b.games - a.games)[0]?.leaderId ?? null
  const ranks = () =>
    props.profile.ratings
      .filter(row => row.games > 0 || row.unplayed)
      .sort((a, b) => b.games - a.games)
      .slice(0, HEADER_RANKS)
  const enemy = () => {
    const row = ranks().find(value => value.averageEnemy)
    return row ? { mode: row.mode, value: row.averageEnemy! } : null
  }
  return (
    <Banner leaderId={mostPlayed()} class="cu-profile-banner">
      <div class="cu-profile-identity">
        <PlayerAvatar player={props.profile.player} size={72} />
        <div class="cu-profile-name">
          <h1>{props.profile.player.displayName}</h1>
          <Show when={props.profile.ratingsReady && props.profile.overall.rating != null}>
            <span class="cu-num">
              {t('stats_overall')} {formatStatistic(props.profile.overall.rating)} RP
            </span>
          </Show>
          <Show when={props.extras?.username}>
            <span class="cu-muted">@{props.extras!.username}</span>
          </Show>
          <Show when={props.profile.tags?.length || props.trophies.length}>
            <div class="cu-profile-badges">
              <TagBadges tags={props.profile.tags} />
              <Trophies trophies={props.trophies} />
            </div>
          </Show>
          <div class="cu-profile-actions">{props.actions}</div>
        </div>
      </div>
      <Show when={ranks().length}>
        <div class="cu-profile-ranks">
          <For each={ranks()}>
            {row => <HeaderRank row={row} ready={props.profile.ratingsReady} ranked={props.profile.rankingsReady} />}
          </For>
          <Show when={enemy()}>
            {value => (
              <div class="cu-profile-rank cu-profile-enemy">
                <RankCrest tier={value().value.tier} label={value().value.label} size={44} />
                <div class="cu-profile-rank-text">
                  <span class="cu-muted">
                    {t('profile_average_enemy')}
                    <Show when={ranks().length > 1}>
                      {' '}
                      <span class="ml-1">{ladderName(value().mode)}</span>
                    </Show>
                  </span>
                  <strong>{value().value.label ?? t('stats_unranked')}</strong>
                  <span class="cu-num">{formatStatistic(value().value.rating)} RP</span>
                </div>
              </div>
            )}
          </Show>
        </div>
      </Show>
    </Banner>
  )
}

function HeaderRank(props: { row: ProfileRating; ready: boolean; ranked: boolean }) {
  const rp = () => props.row.system === 'rp' && props.ready && props.row.rating != null
  const champion = () => props.ranked && props.row.champion
  const label = () => (champion() ? t('stats_champion') : props.row.label)
  return (
    <div class="cu-profile-rank">
      <RankCrest tier={props.ranked ? props.row.tier : null} champion={champion()} label={label()} size={56} />
      <div class="cu-profile-rank-text">
        <span class="cu-muted">{ladderName(props.row.mode)}</span>
        <strong>{(props.ranked && label()) || t('stats_unranked')}</strong>
        <span class="cu-profile-rank-rp cu-num">
          <Show when={rp()} fallback={<span class="cu-muted">{formatStatistic(props.row.rating)}</span>}>
            {formatStatistic(props.row.rating)} <small>RP</small>
          </Show>
          <Show when={props.ranked && props.row.rank != null}>
            <span class="cu-muted">#{formatStatistic(props.row.rank)}</span>
          </Show>
        </span>
        <span class="cu-muted cu-num">
          {formatStatistic(props.row.games)} {t('stats_games_short')}{' '}
          <span class="ml-1">{formatPercent(winRate(props.row.wins, props.row.games))}</span>
        </span>
      </div>
    </div>
  )
}

function Trophies(props: { trophies: readonly PublicTrophy[] }) {
  return (
    <For each={newestFirst(props.trophies)}>
      {trophy => (
        <Tooltip
          content={
            <span class="cu-badge-fact">
              <strong>{trophy.event}</strong>
              <span>
                {ordinal(trophy.placement)} <span class="ml-1">{trophyDate(trophy.awardedAt)}</span>
              </span>
            </span>
          }
        >
          {trigger => (
            <span
              {...trigger}
              class="cu-badge cu-trophy"
              data-icon-only
              data-place={trophy.placement <= 3 ? trophy.placement : undefined}
              role="img"
              aria-label={`${trophy.event}, ${ordinal(trophy.placement)}`}
              tabindex="0"
            >
              <span class="cu-badge-icon i-ph:trophy-fill" aria-hidden="true" />
            </span>
          )}
        </Tooltip>
      )}
    </For>
  )
}

function ProfileOverview(
  props: Omit<ProfileViewProps, 'profile'> & {
    profile: ProfileData
    trophies: readonly PublicTrophy[]
    onTrophyAdded: (trophy: PublicTrophy) => void
    onTrophyRemoved: (trophyId: string) => void
  },
) {
  const [search] = useSearchParams()
  const location = useLocation()
  const ratings = () => playedRatings(props.profile)
  const leaders = () => [...props.profile.leaders].sort((a, b) => b.games - a.games)
  const playedWith = () =>
    (matchupData(props.extras)?.players ?? [])
      .flatMap(row => (row.with ? [{ player: row.player, record: row.with }] : []))
      .sort((a, b) => b.record.games - a.record.games)
      .slice(0, PLAYED_WITH)
  const trophyPanel = () => props.trophies.length > 0 || !!account()?.isModerator
  const summaryColumn = () =>
    trophyPanel() ||
    leaders().length ||
    props.profile.playStyle ||
    props.extras?.pastSeasons?.length ||
    playedWith().length
  return (
    <div class="cu-profile-columns" data-single={summaryColumn() ? undefined : true}>
      <div class="cu-profile-main">
        <RecentSummary recent={props.profile.recent} feed={props.feed} playerId={props.playerId} />
        <Show when={props.extras?.ratingHistory && ratings().length}>
          <RatingPanel ratings={ratings()} extras={props.extras!} />
        </Show>
        <Panel
          title={t('profile_recent_games')}
          actions={
            <A class="cu-text-link" href={profileHref(props.playerId, 'matches', location.search)}>
              {t('home_see_all')}
            </A>
          }
        >
          <MatchList
            feed={props.feed}
            ownerId={props.playerId}
            empty={emptyMatches(props.self, location.search)}
            restoreScroll
          />
        </Panel>
      </div>
      <Show when={summaryColumn()}>
        <aside class="cu-profile-summary">
          <Show when={leaders().length}>
            <Panel
              title={t('stats_most_played')}
              actions={
                <Show when={leaders().length > MOST_PLAYED}>
                  <A class="cu-text-link" href={profileHref(props.playerId, 'leaders', location.search)}>
                    {t('home_see_all')}
                  </A>
                </Show>
              }
              flush
            >
              <ul class="cu-leader-list">
                <For each={leaders().slice(0, MOST_PLAYED)}>
                  {row => (
                    <li>
                      <A href={playerLeaderHref(props.playerId, row.leaderId, selectionQuery(search))}>
                        <LeaderPortrait leaderId={row.leaderId} size={32} plain />
                        <span class="cu-leader-list-name">{leaderInfo(row.leaderId)?.name ?? row.leaderId}</span>
                        <span class="cu-leader-list-games cu-num">
                          {formatStatistic(row.games)} {t('stats_games_short')}
                        </span>
                        <RecordText wins={row.wins} games={row.games} />
                      </A>
                    </li>
                  )}
                </For>
              </ul>
            </Panel>
          </Show>
          <Show when={trophyPanel()}>
            <TrophiesPanel
              playerId={props.playerId}
              trophies={props.trophies}
              onAdded={props.onTrophyAdded}
              onRemoved={props.onTrophyRemoved}
            />
          </Show>
          <Show when={props.profile.playStyle}>
            {style => (
              <Panel
                title={t('playstyle')}
                actions={
                  <span class="cu-muted cu-num">
                    {ladderName(style().mode)}{' '}
                    <span class="ml-1">
                      {formatStatistic(style().games)} {t('stats_recorded_games')}
                    </span>
                  </span>
                }
              >
                <PlaystyleRadar style={style()} />
              </Panel>
            )}
          </Show>
          <Show when={props.extras?.pastSeasons?.length}>
            <Panel title={t('profile_past_seasons')} flush>
              <ul class="cu-compact-list">
                <For each={props.extras!.pastSeasons}>
                  {season => (
                    <li>
                      <span class="cu-muted">
                        {season.season} <span class="ml-1">{ladderName(season.mode)}</span>
                      </span>
                      <RankEmblem tier={season.tier} label={season.label} showLabel size={14} />
                      <span class="cu-num">{formatStatistic(season.rating)} RP</span>
                    </li>
                  )}
                </For>
              </ul>
            </Panel>
          </Show>
          <Show when={playedWith().length}>
            <Panel
              title={t('profile_played_with')}
              actions={
                <A class="cu-text-link" href={profileHref(props.playerId, 'players', location.search)}>
                  {t('home_see_all')}
                </A>
              }
              flush
            >
              <ul class="cu-compact-list">
                <For each={playedWith()}>
                  {row => (
                    <li>
                      <PlayerName player={row.player} />
                      <RecordText wins={row.record.wins} games={row.record.games} />
                      <ExpectedChip delta={row.record.delta} games={row.record.games} />
                    </li>
                  )}
                </For>
              </ul>
            </Panel>
          </Show>
        </aside>
      </Show>
    </div>
  )
}

const HISTORY_GAMES: RatingHistoryQuery['games'][] = ['20', '50', '100', 'all']

/** RP over the season for one mode, with the range, mode, season and x-axis in the title row. */
function RatingPanel(props: { ratings: ProfileRating[]; extras: ProfileExtras }) {
  const [chosen, setMode] = createSignal<ProfileRating['mode'] | null>(null)
  // Another player's profile can reuse this panel, so a mode they never played falls back to their first.
  const mode = () => props.ratings.find(rating => rating.mode === chosen())?.mode ?? props.ratings[0]!.mode
  const [season, setSeason] = createSignal<string | null>(null)
  const [games, setGames] = createSignal<RatingHistoryQuery['games']>('50')
  const [axis, setAxis] = createSignal<RankGraphAxis>('games')
  // The read is fixed for the page's life: only the query changes, and each change loads the chart again.
  const history = untrack(() => props.extras.ratingHistory!)(() => ({ mode: mode(), season: season(), games: games() }))
  return (
    <Panel
      title={ladderName(mode())}
      class="cu-rating-panel"
      actions={
        <>
          <Tabs
            ariaLabel={t('stats_games')}
            value={games()}
            options={HISTORY_GAMES.map(value => ({
              value,
              label: value === 'all' ? t('stats_all') : `${t('stats_last')} ${value}`,
            }))}
            onChange={value => setGames(value as RatingHistoryQuery['games'])}
          />
          <Show when={props.ratings.length > 1}>
            <Dropdown
              ariaLabel={t('stats_mode')}
              value={mode()}
              options={props.ratings.map(row => ({ value: row.mode, label: ladderName(row.mode) }))}
              onChange={setMode}
            />
          </Show>
          <Show when={(props.extras.seasons?.length ?? 0) > 1}>
            <Dropdown
              ariaLabel={t('stats_season')}
              value={season() ?? ''}
              options={props.extras.seasons!.map((value, index) => ({
                value: index === 0 ? '' : value.id,
                label: value.label,
              }))}
              onChange={value => setSeason(value || null)}
            />
          </Show>
          <Show when={props.extras.seasons?.length === 1}>
            <span class="cu-muted">{props.extras.seasons![0]!.label}</span>
          </Show>
          <Tabs
            ariaLabel={t('stats_x_axis')}
            value={axis()}
            options={[
              { value: 'games', label: t('games') },
              { value: 'dates', label: t('stats_dates') },
            ]}
            onChange={value => setAxis(value as RankGraphAxis)}
          />
        </>
      }
    >
      <Show
        when={ratingHistoryData(history())}
        fallback={
          <Show
            when={history().status === 'loading' || history().status === 'idle'}
            fallback={
              <p class="cu-list-message" role={history().status === 'error' ? 'alert' : 'status'}>
                {t(
                  history().status === 'missing'
                    ? 'stats_no_rating_history'
                    : history().status === 'unconfigured'
                      ? 'stats_service_unavailable'
                      : 'profile_rating_history_failed',
                )}
              </p>
            }
          >
            <SkeletonRows count={1} height={240} />
          </Show>
        }
      >
        {value => (
          <Show
            when={value().ready && value().points.length}
            fallback={
              <p class="cu-list-message">{t(value().ready ? 'stats_no_rating_history' : 'stats_ratings_pending')}</p>
            }
          >
            <RankGraph history={value()} axis={axis()} />
            <Show when={games() === 'all' && value().totalGames > value().points.length}>
              <p class="cu-muted cu-num">
                {t('stats_last')} {formatStatistic(value().points.length)} {t('stats_of')}{' '}
                {formatStatistic(value().totalGames)} {t('stats_games_short')}
              </p>
            </Show>
          </Show>
        )}
      </Show>
    </Panel>
  )
}

const ratingHistoryData = (read: PublicRead<PublicRatingHistory>) => (read.status === 'ready' ? read.data : null)

/** The record in the filtered matches: wins and losses, win rate, one line per mode and the most played leaders. */
function MatchSummary(props: { read: PublicRead<PublicMatchSummary> }) {
  const [search] = useSearchParams()
  const summary = () => (props.read.status === 'ready' && props.read.data.games > 0 ? props.read.data : null)
  const modes = () => (searchValue(search, 'mode', 'all') === 'all' ? (summary()?.byMode ?? []) : [])
  return (
    <Show
      when={summary()}
      fallback={
        <Show when={props.read.status === 'loading'}>
          <SkeletonRows count={1} height={112} />
        </Show>
      }
    >
      {value => (
        <Panel
          title={t('profile_record')}
          class="cu-match-summary"
          actions={
            <span class="cu-muted cu-num">
              {formatStatistic(value().games)} {t(value().games === 1 ? 'stats_game_short' : 'stats_games_short')}
            </span>
          }
        >
          <div class="cu-recent">
            <div class="cu-recent-record">
              <Show when={value().winRate != null}>
                <WinRateRing wins={value().wins} games={value().wins + value().losses} />
              </Show>
              <div>
                <strong class="cu-num">
                  <WinsLosses wins={value().wins} losses={value().losses} />
                </strong>
                <Show when={modes().length > 1}>
                  <ul class="cu-match-summary-modes">
                    <For each={modes()}>
                      {mode => (
                        <li>
                          <span class="cu-muted">{mode.modeLabel}</span>
                          <span class="cu-num">
                            <WinsLosses wins={mode.wins} losses={mode.losses} />
                          </span>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
                <Show when={value().truncated}>
                  <span class="cu-muted">{t('stats_summary_truncated')}</span>
                </Show>
              </div>
            </div>
            <ul class="cu-recent-leaders">
              <For each={value().leaders.slice(0, 3)}>
                {leader => (
                  <li>
                    <LeaderPortrait leaderId={leader.leaderId} size={32} />
                    <div>
                      <span class="cu-recent-leader-name">{leaderInfo(leader.leaderId)?.name ?? leader.leaderId}</span>
                      <RecordText wins={leader.wins} games={leader.games} />
                    </div>
                  </li>
                )}
              </For>
            </ul>
          </div>
        </Panel>
      )}
    </Show>
  )
}

/** "3W 1L". Games without a recorded placement count as neither. */
function WinsLosses(props: { wins: number; losses: number }) {
  return (
    <>
      {formatStatistic(props.wins)}
      {t('stats_wins_short')} {formatStatistic(props.losses)}
      {t('stats_losses_short')}
    </>
  )
}

/** Record, RP and leaders over the last 20 games: the summary read's, or the loaded first page of matches. */
function RecentSummary(props: { recent?: PublicRecentForm; feed: MatchFeed; playerId: string }) {
  const form = createMemo((): Omit<PublicRecentForm, 'results'> | null => {
    if (props.recent) return props.recent.games ? props.recent : null
    if (props.feed.status() !== 'ready') return null
    const rows = props.feed
      .items()
      .slice(0, 20)
      .flatMap(match => {
        const player = match.participants.find(value => value.playerId === props.playerId)
        return player?.placement != null ? [{ player, win: player.placement === 1 }] : []
      })
    if (!rows.length) return null
    const rated = rows.filter(
      row => row.player.rating.system === 'rp' && row.player.rating.ready && row.player.rating.delta != null,
    )
    const groups = new Map<string, LeaderRecord>()
    for (const row of rows) {
      if (!row.player.leaderId) continue
      const entry = groups.get(row.player.leaderId) ?? {
        leaderId: row.player.leaderId,
        games: 0,
        wins: 0,
        firstPlaceRate: null,
      }
      entry.games++
      if (row.win) entry.wins++
      groups.set(row.player.leaderId, entry)
    }
    const run = rows.findIndex(row => row.win !== rows[0]!.win)
    return {
      games: rows.length,
      wins: rows.filter(row => row.win).length,
      ratingChange: rated.length ? rated.reduce((sum, row) => sum + row.player.rating.delta!, 0) : null,
      streak: { result: rows[0]!.win ? 'win' : 'loss', count: run < 0 ? rows.length : run },
      leaders: [...groups.values()].sort((a, b) => b.games - a.games).slice(0, 3),
    }
  })
  return (
    <Show when={form()}>
      {value => (
        <Panel
          title={t('profile_recent_form')}
          actions={
            <span class="cu-muted cu-num">
              {formatStatistic(value().games)} {t('stats_games_short')}
            </span>
          }
        >
          <div class="cu-recent">
            <div class="cu-recent-record">
              <WinRateRing wins={value().wins} games={value().games} />
              <div>
                <strong class="cu-num">
                  {formatStatistic(value().wins)}
                  {t('stats_wins_short')} {formatStatistic(value().games - value().wins)}
                  {t('stats_losses_short')}
                </strong>
                <Show when={value().ratingChange != null}>
                  <span
                    class="cu-recent-rp cu-num"
                    data-tone={value().ratingChange! > 0 ? 'win' : value().ratingChange! < 0 ? 'loss' : undefined}
                  >
                    {signed(value().ratingChange!)} RP
                  </span>
                </Show>
                <Show when={(value().streak?.count ?? 0) >= 2}>
                  <span class="cu-muted">
                    {formatStatistic(value().streak!.count)}{' '}
                    {t(value().streak!.result === 'win' ? 'profile_wins_in_a_row' : 'profile_losses_in_a_row')}
                  </span>
                </Show>
              </div>
            </div>
            <ul class="cu-recent-leaders">
              <For each={value().leaders}>
                {leader => (
                  <li>
                    <LeaderPortrait leaderId={leader.leaderId} size={32} />
                    <div>
                      <span class="cu-recent-leader-name">{leaderInfo(leader.leaderId)?.name ?? leader.leaderId}</span>
                      <RecordText wins={leader.wins} games={leader.games} />
                    </div>
                  </li>
                )}
              </For>
            </ul>
          </div>
        </Panel>
      )}
    </Show>
  )
}

type LeaderSort = 'games' | 'rate'

function LeadersTable(props: { profile: ProfileData }) {
  const [search] = useSearchParams()
  const [sort, setSort] = createSignal<LeaderSort>('games')
  const rows = createMemo(() => {
    const key = sort()
    return [...props.profile.leaders].sort((a, b) =>
      key === 'games'
        ? b.games - a.games
        : (winRate(b.wins, b.games) ?? 0) - (winRate(a.wins, a.games) ?? 0) || b.games - a.games,
    )
  })
  const header = (key: LeaderSort, label: string) => (
    <SortHeader active={sort() === key} onSort={() => setSort(key)}>
      {label}
    </SortHeader>
  )
  return (
    <Show when={rows().length} fallback={<p class="cu-list-message">{t('profile_no_leaders')}</p>}>
      <div class="cu-table-wrap">
        <table class="cu-table">
          <thead>
            <tr>
              <th scope="col">{t('leader')}</th>
              {header('games', t('games'))}
              <th scope="col" class="cu-num">
                {t('profile_record')}
              </th>
              {header('rate', t('win_rate'))}
            </tr>
          </thead>
          <tbody>
            <For each={rows()}>
              {row => (
                <tr>
                  <th scope="row">
                    <A
                      class="cu-table-leader"
                      href={playerLeaderHref(props.profile.player.playerId, row.leaderId, selectionQuery(search))}
                    >
                      <LeaderPortrait leaderId={row.leaderId} size={32} plain />
                      <span>{leaderInfo(row.leaderId)?.name ?? row.leaderId}</span>
                    </A>
                  </th>
                  <td class="cu-num">{formatStatistic(row.games)}</td>
                  <td class="cu-num">
                    <RecordText wins={row.wins} games={row.games} hideRate />
                  </td>
                  <td class="cu-num">
                    <WinRateBar wins={row.wins} games={row.games} />
                  </td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>
    </Show>
  )
}

const matchupData = (extras: ProfileExtras | undefined) =>
  extras?.matchups?.status === 'ready' ? extras.matchups.data : null

/** The leader pairs that win most, and the opposing leaders the player does best and worst against. */
function LeaderMatchups(props: { playerId: string; matchups: PublicPlayerMatchups }) {
  const [search] = useSearchParams()
  const opponents = (side: 'best' | 'worst') =>
    strongest(
      props.matchups.opponents.map(record => ({ record, leaderIds: [record.leaderId] })),
      side,
    )
  const pairs = () =>
    strongest(
      props.matchups.pairs.map(record => ({
        record,
        leaderIds: [record.leaderId, record.partnerId],
        href: playerLeaderHref(props.playerId, record.leaderId, selectionQuery(search)),
      })),
      'best',
    )
  return (
    <MatchupPanels
      panels={[
        { title: t('profile_best_pairs'), rows: pairs() },
        { title: t('stats_strong_against'), rows: opponents('best') },
        { title: t('stats_weak_against'), rows: opponents('worst') },
      ]}
    />
  )
}

function ProfilePlayers(props: { read: ProfileExtras['matchups']; retry?: () => void }) {
  return (
    <Show
      when={props.read?.status === 'ready' ? props.read.data : null}
      fallback={
        <Show
          when={props.read && props.read.status !== 'loading' && props.read.status !== 'idle'}
          fallback={
            <>
              <MatchupsSkeleton />
              <SkeletonRows count={6} height={34} />
            </>
          }
        >
          <div class="cu-list-message" role="alert">
            <p>{t(props.read!.status === 'unconfigured' ? 'stats_service_unavailable' : 'load_failed')}</p>
            <Show when={props.read!.status === 'error' && props.retry}>
              <Button variant="secondary" onClick={() => props.retry?.()}>
                {t('retry')}
              </Button>
            </Show>
          </div>
        </Show>
      }
    >
      {matchups => {
        const listed = (key: 'with' | 'against') =>
          matchups().players.flatMap(row => {
            const record = row[key]
            return record && record.games >= matchups().minimumGames ? [{ record, player: row.player }] : []
          })
        return (
          <Show when={matchups().players.length} fallback={<p class="cu-list-message">{t('profile_no_players')}</p>}>
            <MatchupPanels
              panels={[
                { title: t('profile_best_teammates'), rows: strongest(listed('with'), 'best') },
                { title: t('stats_strong_against'), rows: strongest(listed('against'), 'best') },
                { title: t('stats_weak_against'), rows: strongest(listed('against'), 'worst') },
              ]}
            />
            <PlayersTable matchups={matchups()} />
          </Show>
        )
      }}
    </Show>
  )
}

type PlayerSort = 'together' | 'rateTogether' | 'against' | 'rateAgainst'

function PlayersTable(props: { matchups: PublicPlayerMatchups }) {
  const [sort, setSort] = createSignal<PlayerSort>('together')
  const enough = (record: PublicExpectedRecord | null) =>
    record && record.games >= props.matchups.minimumGames ? record : null
  const rows = createMemo(() => {
    const key = sort()
    const value = (row: PublicPlayerMatchups['players'][number]) => {
      const record = key === 'together' || key === 'rateTogether' ? row.with : row.against
      return key === 'together' || key === 'against'
        ? (record?.games ?? 0)
        : (enough(record)?.delta ?? Number.NEGATIVE_INFINITY)
    }
    const games = (row: PublicPlayerMatchups['players'][number]) => (row.with?.games ?? 0) + (row.against?.games ?? 0)
    return props.matchups.players
      .map(row => ({ row, value: value(row) }))
      .sort((a, b) => (a.value === b.value ? games(b.row) - games(a.row) : b.value > a.value ? 1 : -1))
      .map(entry => entry.row)
  })
  const header = (key: PlayerSort, label: string) => (
    <SortHeader active={sort() === key} onSort={() => setSort(key)}>
      {label}
    </SortHeader>
  )
  const rate = (record: PublicExpectedRecord | null) => (
    <Show when={enough(record)}>
      {value => (
        <RateCell wins={value().wins} games={value().games} expected={value().expectedRate} delta={value().delta} />
      )}
    </Show>
  )
  return (
    <div class="cu-table-wrap">
      <table class="cu-table">
        <thead>
          <tr>
            <th scope="col">{t('player')}</th>
            {header('together', t('profile_games_together'))}
            {header('rateTogether', t('profile_rate_together'))}
            {header('against', t('profile_games_against'))}
            {header('rateAgainst', t('profile_rate_against'))}
            <th scope="col" class="cu-num">
              {t('profile_last_played')}
            </th>
          </tr>
        </thead>
        <tbody>
          <For each={rows()}>
            {row => (
              <tr>
                <th scope="row">
                  <PlayerName player={row.player} />
                </th>
                <td class="cu-num">{formatStatistic(row.with?.games ?? 0)}</td>
                <td class="cu-num">{rate(row.with)}</td>
                <td class="cu-num">{formatStatistic(row.against?.games ?? 0)}</td>
                <td class="cu-num">{rate(row.against)}</td>
                <td class="cu-num cu-muted">{timeAgo(row.lastPlayedAt)}</td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </div>
  )
}
