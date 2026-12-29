import { useLocation } from '@solidjs/router'
import { For, Show } from 'solid-js'
import { Tooltip } from '../components/ui/Tooltip'
import { isDesktop } from '../platform/desktop-platform'
import { account } from './account'
import { t } from './i18n'
import { A } from './Link'
import { useMatches } from './MatchProvider'

interface RailLink {
  href: string
  label: string
  icon: string
  /** Filled icon for the active page. */
  activeIcon: string
  active: boolean
  count?: string
}

export function ClientNavRail() {
  const location = useLocation()
  const matches = useMatches()
  const path = () => location.pathname
  const currentMatch = () => {
    const selected = matches.selected()?.session
    return selected && selected.phase !== 'reported' && selected.phase !== 'cancelled' ? selected : null
  }
  const onCurrentMatch = () => {
    const current = currentMatch()
    if (!current || !path().startsWith('/match/')) return false
    const id = decodeURIComponent(path().split('/')[2] ?? '')
    return id === current.sessionId || id === current.matchId
  }
  // Counts only lobbies the client already loaded for Home or the lobby overview; never a background read.
  const lobbyCount = () => {
    const page = matches.page()
    if (!account() || !page.sessions.length) return undefined
    return `${page.sessions.length}${page.nextCursor ? '+' : ''}`
  }
  const links = (): RailLink[] => {
    const playerId = account()?.playerId
    const profile = playerId ? `/p/${encodeURIComponent(playerId)}` : null
    return [
      {
        href: '/',
        label: t('home'),
        icon: 'i-ph-house',
        activeIcon: 'i-ph-house-fill',
        active: path() === '/',
      },
      {
        href: '/overview',
        label: t('lobbies'),
        icon: 'i-ph-users-three',
        activeIcon: 'i-ph-users-three-fill',
        active: path() === '/overview' || path() === '/play' || onCurrentMatch(),
        count: lobbyCount(),
      },
      ...(profile
        ? [
            {
              href: profile,
              label: t('profile'),
              icon: 'i-ph-user-circle',
              activeIcon: 'i-ph-user-circle-fill',
              active: path() === profile || path().startsWith(`${profile}/`),
            },
          ]
        : []),
      {
        href: '/leaders',
        label: t('leaders'),
        icon: 'i-ph-scroll',
        activeIcon: 'i-ph-scroll-fill',
        active: path() === '/leaders' || path().startsWith('/leaders/'),
      },
      {
        href: '/leaderboards',
        label: t('leaderboards'),
        icon: 'i-ph-ranking',
        activeIcon: 'i-ph-ranking-fill',
        active: path() === '/leaderboards' || path().startsWith('/leaderboards/'),
      },
    ]
  }
  const bottom = (): RailLink[] => [
    ...(isDesktop()
      ? [
          {
            href: '/saves',
            label: t('nav_saves'),
            icon: 'i-ph-floppy-disk',
            activeIcon: 'i-ph-floppy-disk-fill',
            active: path().startsWith('/saves'),
          },
        ]
      : []),
    {
      href: '/settings',
      label: t('settings'),
      icon: 'i-ph-gear-six',
      activeIcon: 'i-ph-gear-six-fill',
      active: path().startsWith('/settings'),
    },
  ]
  return (
    <nav class="client-nav" aria-label={t('main_navigation')}>
      <For each={links()}>{link => <RailItem link={link} />}</For>
      <div class="client-nav-spacer" />
      <For each={bottom()}>{link => <RailItem link={link} />}</For>
    </nav>
  )
}

function RailItem(props: { link: RailLink }) {
  return (
    <Tooltip content={props.link.label} side="right">
      {trigger => (
        <A
          {...trigger}
          href={props.link.href}
          class="client-nav-link"
          aria-label={props.link.count ? `${props.link.label}, ${props.link.count}` : props.link.label}
          aria-current={props.link.active ? 'page' : undefined}
        >
          <span class={props.link.active ? props.link.activeIcon : props.link.icon} aria-hidden="true" />
          <Show when={props.link.count}>
            <span class="client-nav-count" aria-hidden="true">
              {props.link.count}
            </span>
          </Show>
        </A>
      )}
    </Tooltip>
  )
}
