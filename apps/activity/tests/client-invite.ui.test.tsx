import type { ParentProps } from 'solid-js'
import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { expect, test, vi } from 'vite-plus/test'
import ClientShell from '../src/client/client/ClientShell'
import { social } from '../src/client/client/social-state'

vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }))
vi.mock('../src/client/platform/desktop-platform', () => ({
  isDesktop: () => true,
  isEmbedded: () => false,
  desktopPlatform: { locale: async () => null, currentLinks: async () => null, setLocale: async () => {} },
}))
vi.mock('../src/client/client/account-startup', () => ({ ensureAccountInitialized: async () => {} }))
vi.mock('../src/client/client/AccountRouteRuntime', () => ({ AccountRouteRuntime: () => null }))
vi.mock('../src/client/client/ClientNavRail', () => ({ ClientNavRail: () => null }))
vi.mock('../src/client/client/ClientWindowControls', () => ({ ClientWindowControls: () => null }))
vi.mock('../src/client/client/CompanionRuntime', () => ({ CompanionRuntime: () => null }))
vi.mock('../src/client/client/MatchMiniView', () => ({ default: () => null }))
vi.mock('../src/client/client/MatchProvider', () => ({ MatchProvider: (props: ParentProps) => props.children }))
vi.mock('../src/client/client/ResultsRuntime', () => ({ ResultsRuntime: () => null }))
vi.mock('../src/client/client/TitleSearch', () => ({ TitleSearch: () => null }))
vi.mock('../src/client/client/VoiceDock', () => ({ VoiceDock: () => null }))
vi.mock('../src/client/client/SocialPanel', () => ({
  FriendsPanel: () => null,
  InboxPanel: (props: { onOpenMatch: (sessionId: string) => void }) => (
    <button type="button" onClick={() => props.onOpenMatch('room-1')}>
      Accept invite
    </button>
  ),
}))

test('an accepted invite opens the match inside the running desktop app', async () => {
  window.history.replaceState(null, '', '/')
  vi.spyOn(social, 'identity').mockReturnValue('account-a' as never)
  let shells = 0
  const Shell = (props: ParentProps) => {
    shells++
    return <ClientShell>{props.children}</ClientShell>
  }
  const Router = createRouter({
    routes: [
      {
        path: '/',
        component: Shell,
        children: [
          { path: '/', component: () => <h1>Home page</h1> },
          { path: '/match/:sessionId', component: () => <h1>Match page</h1> },
        ],
      },
      { path: '/web', component: Shell, children: [{ path: '/session/:sessionId', component: () => null }] },
    ],
  })
  render(() => <Router />)
  fireEvent.click(screen.getByRole('button', { name: 'Inbox' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Accept invite' }))
  await waitFor(() => expect(window.location.pathname).toBe('/match/room-1'))
  await screen.findByRole('heading', { name: 'Match page' })
  expect(shells).toBe(1)
})
