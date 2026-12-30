// Gallery-only routes: every new component and page, rendered from synthetic fixtures inside the real shell.
import type { MatchResultActions } from '../client/MatchPage'
import type { ProfileTab } from '../client/ProfilePage'
import type { PlayerProfile, PublicRead } from '../client/public-data'
import type { ProfileData } from '../components/stats/profile-data'
import type { ProfileFixture } from './fixtures'
import type { LadderState } from './fixtures-ladder'
import type { ParentProps } from 'solid-js'
import { createRouter, useParams, useSearchParams } from '@solidjs/router'
import { createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import LobbyWaitingRoute from '../activity/routes/LobbyWaitingRoute'
import ClientShell from '../client/ClientShell'
import { HomeView } from '../client/HomePage'
import { t } from '../client/i18n'
import LeaderboardsPage from '../client/LeaderboardsPage'
import { A } from '../client/Link'
import { staticFeed } from '../client/match-feed'
import { MatchView } from '../client/MatchPage'
import { chooseMotion, motionPreference } from '../client/preferences'
import { ProfileView } from '../client/ProfilePage'
import { hasMatchFilters, lineupIds, searchValue } from '../client/public-data'
import { ResultsView } from '../client/ResultsPage'
import { SearchServicesContext } from '../client/title-search'
import { KeywordBadges, TagBadges } from '../components/stats/Badge'
import { Banner } from '../components/stats/Banner'
import { BuildStrip } from '../components/stats/BuildStrip'
import { StatsDataContext } from '../components/stats/context'
import {
  BanSquares,
  FormSquares,
  Panel,
  RatingChange,
  RecordText,
  Skeleton,
  SkeletonRows,
  StatBar,
  WinRateBar,
  WinRateRing,
} from '../components/stats/Figures'
import { FilterBar } from '../components/stats/FilterBar'
import { shortDate } from '../components/stats/format'
import { LeaderPortrait, PlayerAvatar, PlayerName } from '../components/stats/Identity'
import { MatchList } from '../components/stats/MatchList'
import { MatchRow } from '../components/stats/MatchRow'
import { PlaystyleRadar } from '../components/stats/PlaystyleRadar'
import { GAME_KEYWORDS, playerData } from '../components/stats/profile-data'
import { RankCard, RankCrest, RankEmblem } from '../components/stats/Rank'
import { RANK_EMBLEMS } from '../components/stats/rank-map'
import { RankGraph } from '../components/stats/RankGraph'
import { Scoreboard } from '../components/stats/Scoreboard'
import { Button } from '../components/ui/Button'
import { Dialog } from '../components/ui/Dialog'
import { Menu } from '../components/ui/Menu'
import AutosaveCatalogPage from '../pages/uploads/AutosaveCatalogPage'
import { setGalleryAccount } from './account-stub'
import { ActivityGallery } from './ActivityGallery'
import CivLobbyGallery from './CivLobbyGallery'
import { DesignGallery } from './DesignGallery'
import { fixtureVote } from './fixture-vote'
import {
  ANA,
  ANA_HISTORY,
  ANA_MATCHES,
  analysisFor,
  BOB_PLAYER,
  findMatch,
  HOME_FRIENDS,
  HOME_LOBBIES,
  LONG,
  MATCH_4V4,
  MATCH_4V4_ANALYSIS,
  MATCH_CHANGED,
  MATCH_DUEL,
  MATCH_FFA12,
  MATCH_FIXTURES,
  MATCH_LEGACY,
  MATCH_LONG,
  MATCH_RED_DEATH,
  matchExtras,
  matchesFor,
  PROFILE_FIXTURES,
  PROFILE_STATES,
  PLAYERS,
  RESULTS_FIXTURES,
  RESULTS_STATES,
  summary,
} from './fixtures'
import { fixtureLeaderboardReader, fixtureSearchServices } from './fixtures-ladder'
import { MINI_FIXTURES } from './fixtures-shell'
import { fixtureMatchSummary, lineupMatches, PLAY_STYLES, PLAYER_TAGS } from './fixtures-stats'
import HabitsGallery from './HabitsGallery'
import LeaderGuideGallery from './LeaderGuideGallery'
import { LobbyOverviewGallery, StatusGallery } from './LobbyGallery'
import PaceGallery from './PaceGallery'
import PostgameGallery from './PostgameGallery'
import { EmbeddedDraftGallery, EmbeddedLobbyGallery, ScoutingGallery } from './ScoutingGallery'
import { ShellGallery } from './ShellGallery'
import { LeadersGallery, PlayerLeaderGallery, PlayersGallery, matchupsRead } from './StatsPagesGallery'
import { VoiceDockGallery, voiceDockFixtures } from './VoiceDockGallery'
import './gallery.css'

const PROFILE_TABS: ProfileTab[] = ['overview', 'matches', 'leaders', 'players']

function GalleryLayout(props: ParentProps) {
  return (
    <StatsDataContext value={{ summary, matchExtras }}>
      <SearchServicesContext value={fixtureSearchServices}>
        <ClientShell>{props.children}</ClientShell>
      </SearchServicesContext>
    </StatsDataContext>
  )
}

const LADDER_STATES = new Set<LadderState>(['ready', 'loading', 'error', 'not-ready', 'empty'])

function LeaderboardsGallery() {
  const [search] = useSearchParams()
  const state = (): LadderState => {
    const value = search.state as LadderState
    return LADDER_STATES.has(value) ? value : 'ready'
  }
  setGalleryAccount(search.viewer !== 'none')
  onSettled(() => () => setGalleryAccount(true))
  return <LeaderboardsPage read={fixtureLeaderboardReader(state)} />
}

function GalleryIndex() {
  return (
    <div class="cu-page gallery-index">
      <h1>Gallery</h1>
      <p class="cu-muted">Synthetic data only. Add ?scale=150 to any page for 150% UI scale.</p>
      <section>
        <h2>Components</h2>
        <A href="/components">All components and states</A>
        <A href="/leader-guide">Leader guide</A>
      </section>
      <section>
        <h2>Home</h2>
        <For each={HOME_STATES}>{([state, label]) => <A href={`/home/${state}`}>{label}</A>}</For>
      </section>
      <section>
        <h2>Profile</h2>
        <For each={PROFILE_STATES}>
          {([id, label]) => (
            <div class="gallery-row">
              <span>{label}</span>
              <For each={PROFILE_TABS}>{tab => <A href={`/p/${id}/${tab}`}>{tab}</A>}</For>
            </div>
          )}
        </For>
        <div class="gallery-row">
          <span>Head to head</span>
          <A href="/p/p-ana/matches?against=p-bob">Against Bob</A>
          <A href="/p/p-ana/matches?against=p-max&mode=1v1">1v1 against Max</A>
          <A href="/p/p-ana/matches?with=p-bob&against=p-eve">With Bob, against Eve</A>
          <A href="/p/p-ana/matches?against=p-unknown">Unknown player</A>
          <A href="/p/p-ana/matches?with=p-new">No matches</A>
        </div>
        <div class="gallery-row">
          <span>Loading and errors</span>
          <A href="/p/p-ana/overview?state=loading">loading</A>
          <A href="/p/p-ana/overview?state=error">error</A>
          <A href="/p/p-ana/overview?state=missing">missing</A>
        </div>
      </section>
      <section>
        <h2>Match</h2>
        <For each={MATCH_FIXTURES}>{([id, label]) => <A href={`/match/${id}`}>{label}</A>}</For>
        <A href="/match/m-4v4?state=loading">Loading</A>
        <A href="/match/m-4v4?viewer=none">Signed-out viewer</A>
        <h2>Results</h2>
        <For each={RESULTS_STATES}>{([id, label]) => <A href={`/results/${id}`}>{label}</A>}</For>
        <A href="/results/r-rank-up?motion=reduced">Rank up, reduced motion</A>
        <A href="/results/r-rank-up?seen=1">Rank up already shown</A>
      </section>
      <section>
        <h2>Lobbies and mini view</h2>
        <A href="/shell/lobbies">Lobbies</A>
        <A href="/shell/lobbies?state=empty">No lobbies</A>
        <A href="/shell/inbox">Notifications</A>
        <A href="/shell/mini">All mini view states</A>
        <For each={MINI_FIXTURES}>{fixture => <A href={`/shell/mini/${fixture.id}`}>{fixture.name}</A>}</For>
        <h2>Scouting</h2>
        <A href="/scouting/lobby/squad">4v4 lobby</A>
        <A href="/scouting/lobby/ffa">FFA lobby, 12 players</A>
        <A href="/scouting/lobby/squad?state=loading">Lobby while loading</A>
        <A href="/scouting/lobby/squad?host=1">4v4 lobby as host</A>
        <A href="/embedded-lobby">Activity lobby as host</A>
        <A href="/activity-lobby/gallery-lobby?viewer=member">Activity lobby as a member</A>
        <A href="/embedded-draft?turn=mine">Activity draft</A>
        <A href="/lobby-overview">Activity lobby overview</A>
        <h2>Status screens</h2>
        <For each={['scrapped', 'timeout', 'reverted', 'unknown', 'reported', 'error']}>
          {kind => <A href={`/status/${kind}`}>{kind}</A>}
        </For>
        <A href="/scouting/draft/squad">4v4 draft</A>
        <A href="/scouting/draft/squad?state=loading">Draft while scouting loads</A>
        <A href="/scouting/draft/ffa">FFA draft</A>
        <A href="/scouting/players/squad">4v4 players</A>
        <A href="/scouting/players/ffa">FFA players</A>
        <h2>Statistics pages</h2>
        <A href="/leaders">Leaders</A>
        <A href="/leaders/played">Leader details</A>
        <A href="/leaders?view=abilities">Leader abilities</A>
        <A href="/leaders?state=loading">Leaders while loading</A>
        <A href="/leaders/played?state=loading">Leader details while loading</A>
        <A href="/leaders/played?state=error">Leader details failed</A>
        <A href="/players">Players</A>
        <A href="/p/p-ana/leaders/played">Player with one leader</A>
        <h2>Leaderboards</h2>
        <A href="/leaderboards/duel">Duel</A>
        <A href="/leaderboards/ffa">FFA</A>
        <A href="/leaderboards/squad">Squad, viewer without a position</A>
        <A href="/leaderboards/duel?season=2">Season before RP</A>
        <A href="/leaderboards/duel?viewer=none">Signed out</A>
        <A href="/leaderboards/duel?state=loading">Loading</A>
        <A href="/leaderboards/duel?state=not-ready">RP not public yet</A>
        <A href="/leaderboards/duel?state=empty">Empty</A>
        <A href="/leaderboards/duel?state=error">Failed</A>
      </section>
      <section>
        <h2>Voice</h2>
        <For each={voiceDockFixtures}>{fixture => <A href={`/voice?state=${fixture.id}`}>{fixture.name}</A>}</For>
      </section>
    </div>
  )
}

const HOME_STATES = [
  ['current', 'Current match'],
  ['lobbies', 'Open lobbies'],
  ['new', 'New player'],
  ['loading', 'Loading'],
  ['signed-out', 'Signed out'],
] as const

function HomeGallery() {
  const params = useParams()
  const state = () => params.state ?? 'lobbies'
  const signedOut = () => state() === 'signed-out'
  setGalleryAccount(!signedOut())
  onSettled(() => () => setGalleryAccount(true))
  const fixture = () => PROFILE_FIXTURES[state() === 'new' ? 'p-new' : 'p-ana']!
  const profile = (): PublicRead<ProfileData> | null =>
    signedOut() ? null : state() === 'loading' ? { status: 'loading' } : { status: 'ready', data: fixture().profile }
  return (
    <HomeView
      playerId={signedOut() ? null : fixture().profile.player.playerId}
      current={
        state() === 'current'
          ? {
              sessionId: 'm-4v4',
              title: '4v4',
              playType: 'ranked',
              count: 7,
              target: 8,
              lobby: true,
              roster: PLAYERS.slice(6, 12).concat(ANA),
            }
          : null
      }
      lobbies={state() === 'new' ? [] : HOME_LOBBIES}
      recent={
        state() === 'loading'
          ? { ...staticFeed([]), status: () => 'loading' }
          : staticFeed(state() === 'new' ? [] : ANA_MATCHES.slice(0, 5))
      }
      profile={profile()}
      friends={signedOut() ? null : state() === 'new' ? [] : state() === 'loading' ? null : HOME_FRIENDS}
    />
  )
}

function ProfileGallery() {
  const params = useParams()
  const [search] = useSearchParams()
  const fixture = () => PROFILE_FIXTURES[params.playerId!] ?? fallbackProfile(params.playerId!)
  const tab = (): ProfileTab =>
    PROFILE_TABS.includes(params.tab as ProfileTab) ? (params.tab as ProfileTab) : 'overview'
  const state = (): PublicRead<ProfileData> => {
    const value = search.state
    if (value === 'loading' || value === 'error' || value === 'missing') return { status: value }
    const known = fixture()
    return known ? { status: 'ready', data: known.profile } : { status: 'missing' }
  }
  const lineup = () => ({
    with: lineupIds(search, 'with', params.playerId),
    against: lineupIds(search, 'against', params.playerId),
    mode: searchValue(search, 'mode', 'all'),
  })
  // The Matches tab with teammates or opponents reads every gallery match, as the head-to-head read would.
  const lineupView = () => tab() === 'matches' && hasMatchFilters(search, params.playerId!)
  const matches = () =>
    lineupView() ? lineupMatches(matchesFor(params.playerId!), params.playerId!, lineup()) : (fixture()?.matches ?? [])
  const self = () => params.playerId === ANA.playerId
  return (
    <ProfileView
      playerId={params.playerId!}
      tab={tab()}
      profile={state()}
      feed={staticFeed(
        tab() === 'overview' ? matches().slice(0, 20) : matches(),
        !lineupView() && !!fixture()?.hasMore,
      )}
      self={self()}
      extras={{ ...fixture()?.extras, matchups: matchupsRead(params.playerId!) }}
      matchSummary={
        lineupView()
          ? { status: 'ready', data: fixtureMatchSummary(matches(), params.playerId!, lineup().against) }
          : undefined
      }
      actions={
        <Show when={!self()}>
          <Button variant="secondary">{t('social_add_friend')}</Button>
          <Button variant="secondary">{t('social_invite')}</Button>
        </Show>
      }
    />
  )
}

/** Players without their own fixture get a small profile built from the matches they appear in. */
function fallbackProfile(playerId: string): ProfileFixture | null {
  const player = PLAYERS.find(value => value.playerId === playerId)
  if (!player) return null
  const matches = matchesFor(playerId)
  const wins = matches.filter(
    match => match.participants.find(value => value.playerId === playerId)?.placement === 1,
  ).length
  const leaders = new Map<string, { leaderId: string; games: number; wins: number; firstPlaceRate: number | null }>()
  for (const match of matches) {
    const entry = match.participants.find(value => value.playerId === playerId)
    if (!entry?.leaderId) continue
    const row = leaders.get(entry.leaderId) ?? { leaderId: entry.leaderId, games: 0, wins: 0, firstPlaceRate: null }
    row.games++
    if (entry.placement === 1) row.wins++
    leaders.set(entry.leaderId, row)
  }
  const rank = summary(playerId)?.ranks[0]
  const profile: PlayerProfile = {
    playType: 'all',
    player,
    season: { selection: 'current', id: 'season-4', number: 4, label: 'Season 4' },
    ratingSeason: { id: 'season-4', number: 4, label: 'Season 4' },
    record: { games: matches.length, wins, firstPlaceRate: matches.length ? (wins / matches.length) * 100 : null },
    ratings: [
      {
        mode: 'duo',
        system: 'rp',
        rating: rank?.rating ?? 1200,
        games: matches.length,
        wins,
        rank: 64,
        champion: false,
        tier: rank?.tier ?? null,
        divisionMinimum: null,
        label: rank?.label ?? null,
        peak: null,
        averageEnemy: null,
      },
    ],
    overall: { tier: rank?.tier ?? null, divisionMinimum: null, label: rank?.label ?? null },
    ratingsReady: true,
    rankingsReady: true,
    leaders: [...leaders.values()],
    recent: { games: 0, wins: 0, ratingChange: null, streak: null, results: [], leaders: [] },
    lastPlayedAt: null,
    summaryUpdatedAt: null,
    tags: [],
    trophies: [],
    analysis: { status: 'unavailable' },
  }
  return { profile, matches }
}

function MatchGallery() {
  const params = useParams()
  const [search] = useSearchParams()
  const match = () => findMatch(params.sessionId!)
  const viewer = () => (search.viewer === 'none' ? null : ANA.playerId)
  const vote = createMemo(() => match() && fixtureVote(match()!, ANA.playerId, search.vote))
  const [historyOpen, setHistoryOpen] = createSignal(false)
  const actions: MatchResultActions = (matchId, context) =>
    context.header({
      menu:
        viewer() == null ? undefined : (
          <Menu
            label={t('match_actions')}
            items={[
              { label: t('correct_result'), onSelect: () => {} },
              { label: t('correct_leaders'), onSelect: () => {} },
              { label: t('replace_player'), onSelect: () => {} },
              { label: t('scrap_match'), tone: 'danger', onSelect: () => {} },
            ]}
          />
        ),
      note:
        matchId === MATCH_CHANGED.id ? (
          <>
            <div class="cu-match-note">
              <p>
                {t('match_result_changed_by')}{' '}
                <A class="cu-text-link" href={`/p/${BOB_PLAYER.playerId}`}>
                  {BOB_PLAYER.displayName}
                </A>{' '}
                {t('match_changed_on')} {shortDate((MATCH_CHANGED.completedAt ?? 0) + 86_400_000)}.{' '}
                <button type="button" class="cu-link-button" onClick={() => setHistoryOpen(true)}>
                  {t('match_see_changes')}
                </button>
              </p>
            </div>
            <Dialog
              open={historyOpen()}
              wide
              title={t('match_changes')}
              closeLabel={t('close')}
              onClose={() => setHistoryOpen(false)}
            >
              <p class="cu-muted">The change list needs a reported match; see the match actions tests.</p>
            </Dialog>
          </>
        ) : undefined,
    })
  return (
    <MatchView
      state={
        search.state === 'loading'
          ? { status: 'loading' }
          : match()
            ? { status: 'ready', data: match()! }
            : { status: 'missing' }
      }
      viewerId={viewer()}
      resultActions={actions}
      report={match() ? analysisFor(match()!.id) : null}
      vote={vote()}
    />
  )
}

/** `?motion=full|reduced` sets the app's Motion setting for this page, the way Settings does. */
function ResultsGallery() {
  const params = useParams()
  const [search] = useSearchParams()
  const fixture = () => RESULTS_FIXTURES[params.matchId!] ?? null
  const previous = motionPreference()
  if (search.motion === 'full' || search.motion === 'reduced') chooseMotion(search.motion)
  onSettled(() => () => chooseMotion(previous))
  return (
    <ResultsView
      state={fixture() ? { status: 'ready', data: fixture()!.match } : { status: 'missing' }}
      viewerId={ANA.playerId}
      profile={fixture() ? { status: 'ready', data: fixture()!.profile } : { status: 'idle' }}
      before={fixture()?.before ?? null}
      report={fixture() ? analysisFor(fixture()!.match.id) : null}
      seen={() => !!search.seen}
      onSeen={() => {}}
      playAgain={{ disabled: false, run: () => {} }}
    />
  )
}

function Section(props: ParentProps<{ title: string }>) {
  return (
    <section class="gallery-section">
      <h2>{props.title}</h2>
      <div class="gallery-items">{props.children}</div>
    </section>
  )
}

function ComponentSheet() {
  const [dialog, setDialog] = createSignal(false)
  const ana = PROFILE_FIXTURES['p-ana']!.profile
  const veteran = PROFILE_FIXTURES['p-veteran']!.profile
  return (
    <div class="cu-page gallery-sheet" data-wide>
      <Section title="RankEmblem">
        <For each={Object.keys(RANK_EMBLEMS).filter(tier => tier !== 'champion')}>
          {tier => <RankEmblem tier={tier} size={24} />}
        </For>
        <RankEmblem tier={null} champion size={24} label="Champion" />
        <For
          each={
            [
              ['tier1', 'Elite'],
              ['tier2', 'Legion III'],
              ['tier3', 'Gladiator II'],
              ['tier4', 'Squire I'],
              ['tier5', 'Pleb II'],
            ] as const
          }
        >
          {([tier, label]) => <RankEmblem tier={tier} label={label} showLabel />}
        </For>
        <RankEmblem tier={null} champion label="Champion" showLabel />
        <RankEmblem tier={null} showLabel />
      </Section>
      <Section title="RankCard">
        <div class="gallery-column">
          <RankCard row={ana.ratings[0]!} ratingsReady rankingsReady peak={1460} />
          <RankCard row={veteran.ratings[0]!} ratingsReady rankingsReady peak={2260} selected onSelect={() => {}} />
          <RankCard row={ana.ratings[4]!} ratingsReady rankingsReady />
          <RankCard row={{ ...ana.ratings[1]!, system: 'legacy' }} ratingsReady rankingsReady={false} />
          <RankCard row={ana.ratings[2]!} ratingsReady={false} rankingsReady={false} />
        </div>
      </Section>
      <Section title="LeaderPortrait">
        <For each={[20, 32, 48, 64] as const}>
          {size => <LeaderPortrait leaderId={MATCH_4V4.participants[0]!.leaderId} size={size} />}
        </For>
        <LeaderPortrait leaderId={MATCH_4V4.participants[0]!.leaderId} size={48} plain />
        <LeaderPortrait leaderId={MATCH_4V4.participants[1]!.leaderId} size={24} />
        <LeaderPortrait leaderId={MATCH_4V4.participants[2]!.leaderId} size={48} banned />
        <LeaderPortrait leaderId={MATCH_RED_DEATH.participants[0]!.leaderId} size={48} />
      </Section>
      <Section title="PlayerName, avatar and hover card">
        <PlayerAvatar player={ANA} size={20} />
        <PlayerAvatar player={ANA} size={32} />
        <PlayerAvatar player={ANA} size={72} />
        <PlayerName player={ANA} rank={{ tier: 'tier3', label: 'Gladiator II' }} />
        <PlayerName player={BOB_PLAYER} avatar={32} strong />
        <span class="gallery-narrow">
          <PlayerName player={LONG} rank={{ tier: 'tier4', label: 'Squire III' }} />
        </span>
        <PlayerName player={PLAYERS[4]!} />
        <PlayerName player={PLAYERS[5]!} />
      </Section>
      <Section title="Figures">
        <RecordText wins={3} games={5} />
        <RecordText wins={27} games={48} />
        <RecordText wins={8} games={30} />
        <span class="gallery-bar">
          <WinRateBar wins={27} games={48} />
        </span>
        <span class="gallery-bar">
          <StatBar value={64} max={100} label="64" tone="accent" />
        </span>
        <span class="gallery-bar">
          <StatBar value={52} max={100} label="52" tone="win" />
        </span>
        <span class="gallery-bar">
          <StatBar value={38} max={100} label="38" tone="loss" />
        </span>
        <WinRateRing wins={12} games={20} />
        <RatingChange rating={{ system: 'rp', before: 1400, after: 1424, delta: 24, ready: true }} size="lg" unit />
        <RatingChange rating={{ system: 'rp', before: 1400, after: 1381, delta: -19, ready: true }} size="lg" unit />
        <RatingChange rating={{ system: 'legacy', before: 1400, after: 1412, delta: 12, ready: true }} />

        <FormSquares results={['win', 'win', 'loss', 'win', 'loss', 'loss', 'win', 'win', 'win', 'loss']} />
        <BanSquares leaderIds={MATCH_4V4.draft!.bans!.map(ban => ban.leaderId)} size={32} />
      </Section>
      <Section title="Panel and skeletons">
        <div class="gallery-column">
          <Panel
            title="Panel title"
            actions={
              <A class="cu-text-link" href="/components">
                {t('home_see_all')}
              </A>
            }
          >
            <p class="cu-muted">Panel body</p>
          </Panel>
          <Skeleton width="220px" height={28} />
          <SkeletonRows count={2} height={88} />
        </div>
      </Section>
      <Section title="FilterBar">
        <FilterBar leader more />
      </Section>
      <Section title="Menu and Dialog">
        <Menu
          label={t('match_actions')}
          items={[
            { label: t('correct_result'), onSelect: () => {} },
            { label: t('scrap_match'), tone: 'danger', onSelect: () => {} },
          ]}
        />
        <Button variant="secondary" onClick={() => setDialog(true)}>
          Open dialog
        </Button>
        <Dialog open={dialog()} title={t('correct_result')} closeLabel={t('close')} onClose={() => setDialog(false)}>
          <p class="cu-muted">Dialog body</p>
        </Dialog>
      </Section>
      <Section title="RankCrest">
        <For each={['tier1', 'tier2', 'tier3', 'tier4', 'tier5'] as const}>
          {tier => <RankCrest tier={tier} label={tier} size={64} />}
        </For>
        <RankCrest tier={null} champion label="Champion" size={64} />
        <RankCrest tier={null} size={64} />
        <RankCrest tier="tier2" label="tier2" size={48} />
      </Section>
      <Section title="Badges">
        <div class="gallery-column">
          <TagBadges
            tags={[
              ...PLAYER_TAGS.regular(ana.leaders[0]!.leaderId, ana.leaders[0]!.games),
              ...PLAYER_TAGS.veteran(veteran.leaders[0]!.leaderId, veteran.leaders[0]!.games),
              ...PLAYER_TAGS.returning,
              ...PLAYER_TAGS.explorer,
              ...PLAYER_TAGS.struggling,
            ]}
            limit={20}
          />
          <TagBadges tags={PLAYER_TAGS.regular(ana.leaders[0]!.leaderId, ana.leaders[0]!.games)} iconOnly />
          <KeywordBadges keywords={GAME_KEYWORDS.map(id => ({ id, fromTurn: 40, toTurn: 160 }))} limit={12} />
        </div>
      </Section>
      <Section title="BuildStrip">
        <div class="gallery-column">
          <BuildStrip build={playerData(MATCH_4V4_ANALYSIS.participants[0]!).build} />
          <BuildStrip
            build={{
              districts: [
                'DISTRICT_CAMPUS',
                'DISTRICT_COMMERCIAL_HUB',
                'DISTRICT_CAMPUS',
                'DISTRICT_THEATER',
                'DISTRICT_HARBOR',
                'DISTRICT_INDUSTRIAL_ZONE',
                'DISTRICT_CAMPUS',
                'DISTRICT_AQUEDUCT',
                'DISTRICT_HOLY_SITE',
              ],
              maxCities: 14,
              governors: [
                'GOVERNOR_THE_EDUCATOR',
                'GOVERNOR_THE_MERCHANT',
                'GOVERNOR_THE_BUILDER',
                'GOVERNOR_THE_DEFENDER',
                'GOVERNOR_THE_CARDINAL',
              ],
            }}
          />
          <BuildStrip build={{ districts: ['DISTRICT_HOLY_SITE'], maxCities: null, governors: [] }} />
          <BuildStrip build={null} />
          <BuildStrip build={playerData(MATCH_4V4_ANALYSIS.participants[1]!).build} inline />
        </div>
      </Section>
      <Section title="RankGraph">
        <div class="gallery-wide gallery-column">
          <Panel title="Duel, last 50 games">
            <RankGraph history={ANA_HISTORY({ mode: 'duel', season: null, games: '50' })!} />
          </Panel>
          <Panel title="Duel by date, all games">
            <RankGraph history={ANA_HISTORY({ mode: 'duel', season: null, games: 'all' })!} axis="dates" />
          </Panel>
          <Panel title="Season before RP">
            <RankGraph
              history={ANA_HISTORY({
                mode: 'duo',
                season: 'season-2',
                games: 'all',
              })!}
            />
          </Panel>
        </div>
      </Section>
      <Section title="PlaystyleRadar">
        <Panel title="All axes">
          <PlaystyleRadar style={PLAY_STYLES.regular} />
        </Panel>
        <Panel title="Two axes not measured">
          <PlaystyleRadar style={PLAY_STYLES.partial} />
        </Panel>
      </Section>
      <Section title="Banner">
        <div class="gallery-wide">
          <Banner leaderId={MATCH_4V4.participants[0]!.leaderId}>
            <h1 style={{ margin: 0, padding: '32px 24px' }}>Banner title</h1>
          </Banner>
        </div>
      </Section>
      <Section title="MatchRow">
        <div class="gallery-wide cu-match-list">
          <MatchRow match={MATCH_4V4} ownerId={ANA.playerId} />
          <MatchRow match={MATCH_CHANGED} ownerId={ANA.playerId} />
          <MatchRow match={MATCH_FFA12} ownerId={ANA.playerId} />
          <MatchRow match={MATCH_FFA12} ownerId={BOB_PLAYER.playerId} />
          <MatchRow match={MATCH_DUEL} ownerId={ANA.playerId} />
          <MatchRow match={MATCH_LEGACY} ownerId={ANA.playerId} />
          <MatchRow match={MATCH_RED_DEATH} ownerId={ANA.playerId} />
          <MatchRow match={MATCH_LONG} ownerId={LONG.playerId} />
          <MatchRow match={MATCH_4V4} />
        </div>
      </Section>
      <Section title="MatchList states">
        <div class="gallery-wide">
          <MatchList feed={{ ...staticFeed([]), status: () => 'loading' }} empty="" />
          <MatchList feed={staticFeed([])} empty={t('profile_no_matches_self')} />
          <MatchList feed={{ ...staticFeed([]), status: () => 'error' }} empty="" />
          <MatchList feed={staticFeed(ANA_MATCHES.slice(0, 2), true)} ownerId={ANA.playerId} empty="" />
        </div>
      </Section>
      <Section title="Scoreboard">
        <div class="gallery-wide">
          <Scoreboard match={MATCH_4V4} ownerId={ANA.playerId} />
          <Scoreboard match={MATCH_4V4_ANALYSIS} ownerId={ANA.playerId} report={analysisFor(MATCH_4V4_ANALYSIS.id)} />
        </div>
      </Section>
    </div>
  )
}

export const GalleryRouter = createRouter({
  routes: [
    // The voice gallery draws its own shell, so the dock under test is the only one on screen.
    { path: '/voice', component: VoiceDockGallery },
    { path: '/embedded-lobby', component: EmbeddedLobbyGallery },
    { path: '/embedded-draft', component: EmbeddedDraftGallery },
    { path: '/lobby-overview', component: LobbyOverviewGallery },
    { path: '/status/:kind?', component: StatusGallery },
    {
      path: '/',
      component: ActivityGallery,
      children: [
        { path: '/activity-lobby/:lobbyId', component: LobbyWaitingRoute },
        { path: '/saved-games', component: AutosaveCatalogPage },
      ],
    },
    {
      path: '/',
      component: GalleryLayout,
      children: [
        { path: '/', component: GalleryIndex },
        { path: '/components', component: ComponentSheet },
        { path: '/design/:surface?', component: DesignGallery },
        { path: '/leader-guide/:source?', component: LeaderGuideGallery },
        { path: '/home/:state?', component: HomeGallery },
        { path: '/p/:playerId/:tab?', component: ProfileGallery },
        { path: '/match/:sessionId/:tab?', component: MatchGallery },
        { path: '/results/:matchId', component: ResultsGallery },
        { path: '/shell/:view?/:state?', component: ShellGallery },
        { path: '/scouting/:view?/:roster?', component: ScoutingGallery },
        { path: '/leaders/:leaderId?', component: LeadersGallery },
        { path: '/leaderboards/:mode?', component: LeaderboardsGallery },
        { path: '/players', component: PlayersGallery },
        { path: '/pace', component: PaceGallery },
        { path: '/civ-lobby/:state?', component: CivLobbyGallery },
        { path: '/habits/:state?', component: HabitsGallery },
        { path: '/postgame/:source?', component: PostgameGallery },
        { path: '/p/:playerId/leaders/:leaderId', component: PlayerLeaderGallery },
        { path: '*all', component: GalleryIndex },
      ],
    },
  ],
})
