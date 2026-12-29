import type { ParentProps } from 'solid-js'
import { createRouter, useLocation, useNavigate, useParams } from '@solidjs/router'
import { createEffect, createSignal, isPending, Loading, Match, onSettled, Show, Switch, untrack } from 'solid-js'
import { ActivityLoadingPage } from './activity/activity-context'
import { ActivityFeaturesProvider, useActivityFeatures, useActivityFeaturesRefresh } from './activity/activity-features'
import {
  preloadActivityIndexRoute,
  preloadActivityRedirectRoute,
  preloadActivityShell,
  preloadAutosaveCatalogPage,
  preloadDraftActivityRoute,
  preloadLobbyOverviewRoute,
  preloadLobbyWaitingRoute,
  preloadPracticePage,
  preloadWebSessionRoute,
} from './activity/route-preloads'
import { account } from './client/account'
import { t } from './client/i18n'
import { MatchSignIn } from './client/MatchSignIn'
import { clientNavigation } from './client/navigation-history'
import { AppRouteFallback } from './components/AppRouteFallback'
import { StatusScreen } from './components/StatusScreen'
import { buttonClass } from './components/ui/Button'
import { UiScaleController } from './components/ui/UiScaleController'
import { lazyScreen } from './lib/lazy-screen'
import { isDesktop, isEmbedded } from './platform/desktop-platform'
import { resolveSessionId } from './platform/session-resolver'

const ActivityShell = lazyScreen(preloadActivityShell)
const ActivityIndexRoute = lazyScreen(preloadActivityIndexRoute)
const ActivityRedirectRoute = lazyScreen(preloadActivityRedirectRoute)
const AutosaveCatalogPage = lazyScreen(preloadAutosaveCatalogPage)
const DraftActivityRoute = lazyScreen(preloadDraftActivityRoute)
const LobbyOverviewRoute = lazyScreen(preloadLobbyOverviewRoute)
const LobbyWaitingRoute = lazyScreen(preloadLobbyWaitingRoute)
const PracticePage = lazyScreen(preloadPracticePage)
const WebSessionRoute = lazyScreen(preloadWebSessionRoute)
const ClientShell = lazyScreen(() => import('./client/ClientShell'))
const HomePage = lazyScreen(() => import('./client/HomePage'))
const LeaderboardsPage = lazyScreen(() => import('./client/LeaderboardsPage'))
const LeadersPage = lazyScreen(() => import('./client/LeadersPage'))
const LocalSavesPage = lazyScreen(() => import('./client/LocalSavesPage'))
function LocalSavesRoute() {
  return <LocalSavesPage externalGameHref={id => `/games/${encodeURIComponent(id)}`} />
}
const ExternalGamePage = lazyScreen(() => import('./client/ExternalGamePage'))
const LocalGamePage = lazyScreen(() => import('./client/LocalGamePage'))
function GameRoute() {
  const params = useParams()
  return (
    <Show when={params.gameId?.startsWith('local-')} fallback={<ExternalGamePage />}>
      <LocalGamePage id={params.gameId!.slice(6)} />
    </Show>
  )
}
const OverviewPage = lazyScreen(() => import('./client/OverviewPage'))
const SettingsPage = lazyScreen(() => import('./client/SettingsPage'))
const ModeratorTools = lazyScreen(() => import('./client/ModeratorTools'))
const MatchRoute = lazyScreen(() => import('./client/MatchRoute'))
const PlayerLeaderPage = lazyScreen(() => import('./client/PlayerLeaderPage'))
const PlayersPage = lazyScreen(() => import('./client/PlayersPage'))
const ProfilePage = lazyScreen(() => import('./client/ProfilePage'))
const ResultsPage = lazyScreen(() => import('./client/ResultsPage'))

function EmbeddedActivityShell(props: ParentProps) {
  return (
    <>
      {isEmbedded() ? (
        <ActivityShell surface="discord-embedded">{props.children}</ActivityShell>
      ) : (
        <WebsiteGate>
          <ClientShell>{props.children}</ClientShell>
        </WebsiteGate>
      )}
    </>
  )
}

/** Browser lobby links open the Discord Activity's screens; the website around them appears only while the switch is on. */
function BrowserActivityShell(props: ParentProps) {
  const features = useActivityFeatures()
  const refreshFeatures = useActivityFeaturesRefresh()
  onSettled(() => refreshFeatures())
  return (
    <Switch fallback={<ActivityLoadingPage />}>
      <Match when={features() === true}>
        <ClientShell>
          <ActivityShell surface="web">{props.children}</ActivityShell>
        </ClientShell>
      </Match>
      <Match when={features() === false}>
        <ActivityShell surface="web">{props.children}</ActivityShell>
      </Match>
    </Switch>
  )
}

/** The website opens only while the Activity features are on. The desktop app does not follow the switch. */
function WebsiteGate(props: ParentProps) {
  const features = useActivityFeatures()
  return (
    <Show
      when={isDesktop() || features() === true}
      fallback={features() === false ? <WebsiteUnavailablePage /> : <ActivityLoadingPage />}
    >
      {props.children}
    </Show>
  )
}

function WebsiteUnavailablePage() {
  return (
    <StatusScreen
      icon="i-ph-discord-logo-bold"
      title={t('website_unavailable_title')}
      detail={t('website_unavailable_detail')}
    />
  )
}

function IndexRoute() {
  return <>{isEmbedded() ? <ActivityIndexRoute /> : <HomePage />}</>
}
function OverviewRoute() {
  return <>{isEmbedded() ? <LobbyOverviewRoute /> : <OverviewPage />}</>
}
function LegacyDraftRoute() {
  return <>{isEmbedded() ? <DraftActivityRoute /> : <LegacySessionRedirect />}</>
}
function LegacyLobbyRoute() {
  return <>{isEmbedded() ? <LobbyWaitingRoute /> : <LegacySessionRedirect />}</>
}
function LegacySessionRedirect() {
  const params = useParams()
  const navigate = useNavigate()
  const id = () => params.matchId ?? params.lobbyId ?? params.sessionId
  const [failed, setFailed] = createSignal(false)
  let request = 0
  onSettled(() => () => {
    request++
  })
  const readContext = () => ({ value: id(), actor: account() })
  const resolve = async ({ value, actor }: ReturnType<typeof readContext>) => {
    const version = ++request
    setFailed(false)
    if (!value || !actor) return
    // An async result must still belong to the current route and signed-in player.
    const owns = () =>
      version === request &&
      untrack(
        () => actor.accountId === account()?.accountId && actor.playerId === account()?.playerId && id() === value,
      )
    try {
      const sessionId = await resolveSessionId(value)
      if (owns()) navigate(`/match/${encodeURIComponent(sessionId)}`, { replace: true })
    } catch (error) {
      console.error('Legacy match link failed', error)
      if (owns()) setFailed(true)
    }
  }
  createEffect(readContext, context => {
    void resolve(context)
  })
  return (
    <div class="client-page">
      <Show when={account()} fallback={<MatchSignIn />}>
        <p>{t(failed() ? 'match_load_failed' : 'loading')}</p>
        <Show when={failed()}>
          <button type="button" class={buttonClass()} onClick={() => void resolve(readContext())}>
            {t('retry')}
          </button>
        </Show>
      </Show>
    </div>
  )
}

/** Old match history links open a player's Matches tab, keeping their filters. */
function HistoryRedirect() {
  const location = useLocation()
  const navigate = useNavigate()
  const target = () => {
    const query = new URLSearchParams(location.search)
    const playerId = query.get('playerId') || account()?.playerId
    if (!playerId) return null
    query.delete('playerId')
    query.delete('cursor')
    const rest = query.toString()
    return `/p/${encodeURIComponent(playerId)}/matches${rest ? `?${rest}` : ''}`
  }
  createEffect(target, href => {
    if (href) navigate(href, { replace: true })
  })
  return (
    <Show when={!target()}>
      <MatchSignIn />
    </Show>
  )
}

/** The Activity has no results screen; its match page shows the result. */
function ResultsRoute() {
  return <>{isEmbedded() ? <EmbeddedResultsRedirect /> : <ResultsPage />}</>
}

function EmbeddedResultsRedirect() {
  const params = useParams()
  const navigate = useNavigate()
  onSettled(() => navigate(`/match/${encodeURIComponent(params.matchId!)}`, { replace: true }))
  return null
}

export const ActivityRouter = createRouter({
  history: clientNavigation.history,
  scrollRestoration: true,
  routes: [
    { path: '/practice/:game?', component: PracticePage },
    {
      path: '/',
      component: EmbeddedActivityShell,
      children: [
        { path: '/', component: IndexRoute },
        { path: '/overview', component: OverviewRoute },
        { path: '/play', component: OverviewRoute },
        { path: '/history', component: HistoryRedirect },
        { path: '/players', component: PlayersPage },
        { path: '/leaders/:leaderId?', component: LeadersPage },
        { path: '/leaderboards/:mode?', component: LeaderboardsPage },
        { path: '/settings/moderation', component: ModeratorTools },
        { path: '/settings/:section?', component: SettingsPage },
        { path: '/saves', component: LocalSavesRoute },
        { path: '/p/:playerId/leaders/:leaderId', component: PlayerLeaderPage },
        { path: '/p/:playerId/:tab?', component: ProfilePage },
        { path: '/match/:sessionId/:tab?', component: MatchRoute },
        { path: '/results/:matchId', component: ResultsRoute },
        { path: '/games/:gameId', component: GameRoute },
        { path: '/uploads', component: AutosaveCatalogPage },
        { path: '/lobby/:lobbyId', component: LegacyLobbyRoute },
        { path: '/draft/:matchId', component: LegacyDraftRoute },
      ],
    },
    {
      path: '/web',
      component: BrowserActivityShell,
      children: [
        { path: '/channel/:channelId', component: LobbyOverviewRoute },
        { path: '/session/:sessionId', component: WebSessionRoute },
      ],
    },
    { path: '*all', component: ActivityRedirectRoute },
  ],
})

export default function App() {
  return (
    <>
      <UiScaleController />
      <Loading fallback={<AppRouteFallback />}>
        <ActivityFeaturesProvider>
          <ActivityRouter>{props => <AppRouteLayout>{props.children}</AppRouteLayout>}</ActivityRouter>
        </ActivityFeaturesProvider>
      </Loading>
    </>
  )
}

function AppRouteLayout(props: ParentProps) {
  const location = useLocation()
  const features = useActivityFeatures()
  const activityScreens = () => isEmbedded() || (features() !== true && location.pathname.startsWith('/web/'))
  // The Activity opens on its launch URL and then moves to the lobby or draft, and its pages show their own loading
  // states. A website-style navigation notice would flash on every launch there, so only the website shows it.
  return (
    <>
      <Show when={!activityScreens() && isPending(() => [location.pathname, location.search])}>
        <div
          role="status"
          class="text-sm text-fg px-3 py-2 border border-border rounded bg-bg pointer-events-none right-4 top-12 fixed z-50"
        >
          {t('loading')}
        </div>
      </Show>
      {props.children}
    </>
  )
}
