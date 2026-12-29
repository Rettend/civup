import type { StatsData } from '../components/stats/context'
import type { ParentProps } from 'solid-js'
import { useLocation, useNavigate } from '@solidjs/router'
import { listen } from '@tauri-apps/api/event'
import { createEffect, createSignal, Errored, lazy, onSettled, Show } from 'solid-js'
import brand from '../../../../../config/brand.json'
import { StatsDataContext, useStatsData } from '../components/stats/context'
import { Button } from '../components/ui/Button'
import { IconButton } from '../components/ui/IconButton'
import { desktopPlatform, isDesktop } from '../platform/desktop-platform'
import { account } from './account'
import { ensureAccountInitialized } from './account-startup'
import { AccountRouteRuntime } from './AccountRouteRuntime'
import { ClientNavRail } from './ClientNavRail'
import { ClientWindowControls } from './ClientWindowControls'
import { CompanionRuntime } from './CompanionRuntime'
import { t } from './i18n'
import { A } from './Link'
import { nativeMatchPath } from './match-links'
import MatchMiniView from './MatchMiniView'
import { MatchProvider } from './MatchProvider'
import { clientNavigation } from './navigation-history'
import { createPlayerSummaries } from './player-summaries'
import { locale, setPlatformLanguage } from './preferences'
import { ResultsRuntime } from './ResultsRuntime'
import { social } from './social-state'
import { FriendsPanel, InboxPanel } from './SocialPanel'
import { TitleSearch } from './TitleSearch'
import { VoiceDock } from './VoiceDock'

const DevelopmentWidget = import.meta.env.DEV ? lazy(() => import('./DevelopmentWidget')) : undefined

export default function ClientShell(props: ParentProps) {
  // The gallery supplies its own fixtures around the shell; otherwise names load their hover cards on demand.
  const inherited = useStatsData()
  const data: StatsData = inherited.summary ? inherited : { ...inherited, ...createPlayerSummaries() }
  return (
    <StatsDataContext value={data}>
      <MatchProvider>
        <ClientShellLayout>{props.children}</ClientShellLayout>
      </MatchProvider>
    </StatsDataContext>
  )
}

function ClientShellLayout(props: ParentProps) {
  const location = useLocation()
  const navigate = useNavigate()
  const [panel, setPanel] = createSignal<'friends' | 'inbox' | null>(null)
  const [nativeError, setNativeError] = createSignal(false)
  const togglePanel = (next: 'friends' | 'inbox') => {
    const open = panel() !== next
    setPanel(open ? next : null)
    if (open) void ensureAccountInitialized().catch(error => console.error('Account setup failed', error))
  }
  const nativeAction = async (action: () => Promise<unknown>) => {
    setNativeError(false)
    try {
      await action()
    } catch (error) {
      console.error('Window action failed', error)
      setNativeError(true)
    }
  }

  createEffect(locale, value => {
    document.documentElement.lang = value
    document.title = brand.name
  })
  onSettled(() => {
    if (isDesktop()) {
      void desktopPlatform
        .locale()
        .then(setPlatformLanguage)
        .catch(error => console.error('OS locale unavailable', error))
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPanel(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  onSettled(() => {
    if (!isDesktop()) return
    let disposed = false
    let unlisten: (() => void) | undefined
    const open = (value: string) => {
      const path = nativeMatchPath(value)
      if (!disposed && path) navigate(path)
    }
    void listen<string>('match-link', event => open(event.payload))
      .then(cleanup => {
        if (disposed) cleanup()
        else unlisten = cleanup
      })
      .catch(error => console.error('Match link listener failed', error))
    void desktopPlatform
      .currentLinks()
      .then(values => values?.forEach(open))
      .catch(error => console.error('Match launch link unavailable', error))
    return () => {
      disposed = true
      unlisten?.()
    }
  })

  return (
    <div class="client-shell">
      <AccountRouteRuntime />
      <ResultsRuntime />
      <Show when={isDesktop()}>
        <CompanionRuntime />
      </Show>
      <a class="client-skip" href="#client-content">
        {t('skip_to_content')}
      </a>
      <header class="client-titlebar" data-tauri-drag-region>
        <div class="client-title-left" data-tauri-drag-region>
          <IconButton
            label={t('back')}
            side="bottom"
            size="sm"
            disabled={!clientNavigation.available().back}
            onClick={clientNavigation.back}
          >
            <span class="i-ph-caret-left-bold" aria-hidden="true" />
          </IconButton>
          <IconButton
            label={t('forward')}
            side="bottom"
            size="sm"
            disabled={!clientNavigation.available().forward}
            onClick={clientNavigation.forward}
          >
            <span class="i-ph-caret-right-bold" aria-hidden="true" />
          </IconButton>
          <TitleSearch />
        </div>
        <div class="client-title-right">
          <IconButton
            class="client-inbox-button"
            label={t('inbox')}
            side="bottom"
            aria-expanded={panel() === 'inbox' ? 'true' : 'false'}
            aria-controls="client-social-panel"
            onClick={() => togglePanel('inbox')}
          >
            <span class="i-ph-tray" aria-hidden="true" />
            <Show when={social.counts().unread}>
              <span class="client-title-badge">
                {social.counts().unread}
                {social.counts().moreUnread ? '+' : ''}
              </span>
            </Show>
          </IconButton>
          <IconButton
            class="client-friends-button"
            label={t('friends')}
            side="bottom"
            aria-expanded={panel() === 'friends' ? 'true' : 'false'}
            aria-controls="client-social-panel"
            onClick={() => togglePanel('friends')}
          >
            <span class="i-ph-users" aria-hidden="true" />
            <Show when={social.presence().length}>
              <span class="client-title-count">{social.presence().length}</span>
            </Show>
          </IconButton>
          <Show when={account()}>
            {user => (
              <A
                class="client-profile-link"
                aria-label={t('profile')}
                href={`/p/${encodeURIComponent(user().playerId)}`}
              >
                <Show
                  when={user().avatarUrl}
                  fallback={<span class="client-avatar">{user().displayName.slice(0, 1)}</span>}
                >
                  <img class="client-avatar" src={user().avatarUrl!} alt="" referrerpolicy="no-referrer" />
                </Show>
                <span class="client-profile-online" aria-hidden="true" />
              </A>
            )}
          </Show>
          <Show when={isDesktop()}>
            <ClientWindowControls onAction={action => void nativeAction(action)} />
          </Show>
        </div>
      </header>
      <ClientNavRail />
      <main id="client-content" class="client-workspace" tabindex="-1">
        <Show when={nativeError()}>
          <p role="alert">{t('window_action_failed')}</p>
        </Show>
        <Errored
          fallback={(error, reset) => {
            createEffect(error, value => console.error('Page rendering failed', value))
            return (
              <div class="client-page">
                <p role="alert">{t('load_failed')}</p>
                <Button variant="secondary" onClick={reset}>
                  {t('retry')}
                </Button>
              </div>
            )
          }}
        >
          {props.children}
        </Errored>
      </main>
      <Show when={panel()}>
        <aside id="client-social-panel" class="client-social" aria-label={t(panel()!)}>
          <div class="client-section-heading">
            <h2>{t(panel()!)}</h2>
            <IconButton label={t('close')} side="left" onClick={() => setPanel(null)}>
              <span class="i-ph-x" aria-hidden="true" />
            </IconButton>
          </div>
          <Show when={social.identity()} fallback={<p>{t('social_sign_in')}</p>}>
            <Show
              when={panel() === 'friends'}
              fallback={
                <InboxPanel
                  onOpenMatch={id => {
                    // `/web` is the website's route. The desktop app would remount its shell going there and back.
                    navigate(`${isDesktop() ? '/match' : '/web/session'}/${encodeURIComponent(id)}`)
                    setPanel(null)
                  }}
                />
              }
            >
              <FriendsPanel />
            </Show>
          </Show>
        </aside>
      </Show>
      <Show when={isDesktop() || !location.pathname.startsWith('/web/')}>
        <VoiceDock />
      </Show>
      <MatchMiniView />
      <Show when={DevelopmentWidget} keyed>
        {Widget => <Widget />}
      </Show>
    </div>
  )
}
