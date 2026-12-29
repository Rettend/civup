import { fireEvent, screen, waitFor } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  appearance: vi.fn(),
  get: vi.fn(),
  connect: vi.fn(),
  dispose: () => {},
  sdkLoaded: false,
}))
vi.mock('../src/client/discord', () => {
  mocks.sdkLoaded = true
  return {}
})
vi.mock('@solidjs/web', async original => {
  const actual = await original<typeof import('@solidjs/web')>()
  return {
    ...actual,
    render: (...args: Parameters<typeof actual.render>) => {
      mocks.dispose = actual.render(...args)
      return mocks.dispose
    },
  }
})
vi.mock('../src/client/platform/desktop-platform', () => ({ isDesktop: () => false, isEmbedded: () => false }))
vi.mock('../src/client/client/preferences', async original => ({
  ...(await original<typeof import('../src/client/client/preferences')>()),
  initializeAppearance: mocks.appearance,
}))
vi.mock('../src/client/lib/startup-diagnostics', () => ({ installStartupDiagnostics: () => {} }))
vi.mock('../src/client/components/ui/UiScaleController', () => ({ UiScaleController: () => null }))
vi.mock('../src/client/client/DevelopmentWidget', () => ({ default: () => null }))
vi.mock('../src/client/client/SocialPanel', () => ({
  SocialRuntime: () => null,
  FriendsPanel: () => null,
  InboxPanel: () => null,
}))
vi.mock('../src/client/client/MatchChat', () => ({ MatchChat: () => null }))
vi.mock('../src/client/lib/activity-request', () => ({ activityApiGet: mocks.get, activityApiPost: vi.fn() }))
vi.mock('../src/client/stores/connection-store', async original => ({
  ...(await original<typeof import('../src/client/stores/connection-store')>()),
  connectToSession: mocks.connect,
  disconnect: vi.fn(),
}))
vi.mock('../src/client/client/OverviewPage', async () => {
  const { account } = await import('../src/client/client/account')
  return { default: () => <h1>Private lobby {account()?.displayName}</h1> }
})

const completed = {
  id: 'persisted-completed',
  gameMode: '1v1',
  modeLabel: 'Duel',
  createdAt: 1,
  completedAt: 2,
  legacy: false,
  tournament: false,
  participants: [],
  analysis: { status: 'unavailable' },
  playType: 'normal',
  ruleset: 'standard',
  gameSettings: null,
  resolvedMap: null,
  draft: null,
  leaderDataVersion: null,
}

afterEach(async () => {
  mocks.dispose()
  const { disposeAccountStartup } = await import('../src/client/client/account-startup')
  disposeAccountStartup()
})

test('actual public entry skips account credentials, then restores an existing session for private navigation', async () => {
  window.history.replaceState({}, '', '/match/canonical-completed')
  document.body.innerHTML = '<div id="root"></div>'
  const requests: { path: string; credentials?: RequestCredentials }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), window.location.origin).pathname
      requests.push({ path, credentials: init?.credentials })
      if (path === '/api/account/session')
        return Response.json({
          configured: true,
          user: {
            accountId: 'account-entry',
            playerId: 'player-entry',
            discordId: 'player-entry',
            displayName: 'Returning Player',
            avatarUrl: null,
            steamId: null,
            isModerator: false,
          },
        })
      if (path === '/api/public/activity-features') return Response.json({ enabled: true })
      if (path.startsWith('/api/public/statistics/matches/')) return Response.json(completed)
      if (path.endsWith('/files')) return Response.json({ files: [], nextCursor: null })
      if (path.endsWith('/analysis')) return Response.json({ status: 'unavailable', matchId: completed.id })
      throw new Error(`Unexpected entry request: ${path}`)
    }),
  )
  const { ApiError } = await import('@civup/utils')
  mocks.get.mockImplementation(async () => {
    throw new ApiError('Not found', 404)
  })

  await import('../src/client/index')
  // Entry starts bootstrap without awaiting App and its lazy route imports.
  await vi.dynamicImportSettled()
  const actions = await screen.findByRole('button', { name: 'Match actions' })
  expect(mocks.appearance).toHaveBeenCalledTimes(1)
  expect(requests.length).toBeGreaterThan(0)
  expect(requests.every(request => request.path.startsWith('/api/public/') && request.credentials === 'omit')).toBe(
    true,
  )
  expect(mocks.get).not.toHaveBeenCalled()
  expect(mocks.connect).not.toHaveBeenCalled()
  expect(mocks.sdkLoaded).toBe(false)

  fireEvent.click(actions)
  await waitFor(() => expect(requests.filter(request => request.path === '/api/account/session')).toHaveLength(1))
  expect(window.location.pathname).toBe('/match/canonical-completed')
  fireEvent.click(screen.getByRole('button', { name: 'Inbox' }))
  fireEvent.click(screen.getByRole('link', { name: 'Lobbies' }))
  await screen.findByRole('heading', { name: 'Private lobby Returning Player' })
  expect(requests.filter(request => request.path === '/api/account/session')).toHaveLength(1)
  expect(requests.find(request => request.path === '/api/account/session')?.credentials).toBe('same-origin')
  expect(requests.some(request => request.path === '/api/account/discord')).toBe(false)
  flush()
  // The entry and its lazy routes compile inside the test, which is slow on busy workers.
}, 15_000)
