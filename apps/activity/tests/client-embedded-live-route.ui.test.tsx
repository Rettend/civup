import type { ParentProps } from 'solid-js'
import { screen } from '@solidjs/testing-library'
import { afterEach, expect, test, vi } from 'vitest'
import { renderUi as render } from './ui-fixtures'

// A router owns one client platform. Keep the embedded fixture separate from
// standalone route tests instead of changing that platform between router mounts.
const mocks = vi.hoisted(() => ({ get: vi.fn(), connect: vi.fn() }))
vi.mock('../src/client/client/account', () => ({ account: () => null }))
vi.mock('../src/client/lib/activity-request', () => ({ activityApiGet: mocks.get, activityApiPost: vi.fn() }))
vi.mock('../src/client/platform/desktop-platform', () => ({ isDesktop: () => false, isEmbedded: () => true }))
vi.mock('../src/client/components/ui/UiScaleController', () => ({ UiScaleController: () => null }))
vi.mock('../src/client/client/SocialPanel', () => ({ SocialRuntime: () => null }))
vi.mock('../src/client/client/MatchChat', () => ({ MatchChat: () => null }))
vi.mock('../src/client/client/ClientShell', () => ({ default: () => <h1>Unexpected standalone shell</h1> }))
vi.mock('../src/client/client/LiveMatchPage', () => ({ default: () => <h1>Unexpected standalone match</h1> }))
vi.mock('../src/client/pages/draft', () => ({
  DraftPage: (props: { matchId: string }) => <h1>Embedded live {props.matchId}</h1>,
}))
vi.mock('../src/client/activity/ActivityShell', async () => {
  const { ActivityControllerContext } = await import('../src/client/activity/activity-context')
  return {
    default: (props: ParentProps) => (
      <ActivityControllerContext
        value={
          {
            state: () => ({
              status: 'authenticated',
              matchId: 'persisted-active',
              lobbyId: 'canonical-session',
              reported: false,
            }),
            selectedSession: () => null,
            newFeaturesEnabled: () => true,
            playerId: () => 'player-one',
            availableTargets: () => [],
            pickerBusy: () => false,
            canSwitchTargets: false,
          } as any
        }
      >
        {props.children}
      </ActivityControllerContext>
    ),
  }
})
vi.mock('../src/client/stores/connection-store', async original => ({
  ...(await original<typeof import('../src/client/stores/connection-store')>()),
  connectToSession: mocks.connect,
  disconnect: vi.fn(),
}))
afterEach(() => vi.unstubAllGlobals())

// Load the route modules before the test's deadline starts, as in the embedded
// navigation fixture. Full-suite workers can compile them slowly.
const { default: App } = await import('../src/client/App')
await Promise.all([
  import('../src/client/activity/ActivityShell'),
  import('../src/client/client/MatchPage'),
  import('../src/client/activity/routes/EmbeddedLiveMatchRoute'),
])
test('an embedded live canonical URL uses the Activity owner and its distinct persisted match', async () => {
  window.history.replaceState({}, '', '/match/canonical-session?frame_id=synthetic')
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        window.location.origin,
      ).pathname
      if (path === '/api/public/activity-features') return Response.json({ enabled: true })
      if (!path.startsWith('/api/public/statistics/matches/')) throw new Error(`Unexpected private read: ${path}`)
      return Response.json({ error: 'Match not found.' }, { status: 404 })
    }),
  )
  render(() => <App />)
  await screen.findByRole('heading', { name: 'Embedded live persisted-active' })
  expect(screen.queryByRole('heading', { name: /Unexpected standalone/ })).toBeNull()
  expect(mocks.get).not.toHaveBeenCalled()
  expect(mocks.connect).not.toHaveBeenCalled()
  expect(window.location.pathname).toBe('/match/canonical-session')
  expect(vi.mocked(fetch)).toHaveBeenCalled()
  expect(vi.mocked(fetch).mock.calls.every(([, init]) => init?.credentials === 'omit')).toBe(true)
})
