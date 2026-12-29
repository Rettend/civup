import type { AccountUser } from '../src/client/client/account'
import type { SelectedMatch } from '../src/client/client/match-controller'
import type { BrowserSessionContext } from '../src/client/platform/browser-platform'
import type { ParentProps } from 'solid-js'
import { cleanup, screen, waitFor } from '@solidjs/testing-library'
import userEvent from '@testing-library/user-event'
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ApiError } from '@civup/utils'
import { emptyGameSettings } from '../src/client/client/GameSettingsPanel'
import { BrowserSignInRequiredError } from '../src/client/platform/browser-platform'
import { createLobby } from './lobby-create-fixtures'
import { createActivityTargetOption, createLobbySnapshot, renderUi as render } from './ui-fixtures'

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  browser: vi.fn(),
  desktop: true,
  actor: (() => null) as () => AccountUser | null,
  navigate: (_path: string) => {},
}))
vi.mock('../src/client/lib/activity-request', () => ({ activityApiGet: mocks.get, activityApiPost: mocks.post }))
vi.mock('../src/client/platform/desktop-platform', () => ({
  isDesktop: () => mocks.desktop,
  isEmbedded: () => false,
  desktopPlatform: {},
}))
vi.mock('../src/client/platform/browser-platform', async original => ({
  ...(await original<typeof import('../src/client/platform/browser-platform')>()),
  bootstrapBrowserSession: mocks.browser,
}))
vi.mock('../src/client/client/account', () => ({
  initializeAccount: vi.fn(async () => () => {}),
  account: () => mocks.actor(),
  accountBusy: () => false,
  accountConfigured: () => true,
  accountFailed: () => false,
  beginAccount: vi.fn(),
  refreshAccount: vi.fn(),
  cancelAccount: vi.fn(),
}))
vi.mock('../src/client/components/ui/UiScaleController', () => ({ UiScaleController: () => null }))
vi.mock('../src/client/client/SocialPanel', () => ({ SocialRuntime: () => null }))
vi.mock('../src/client/client/ClientShell', async () => {
  const { useNavigate } = await import('@solidjs/router')
  const { MatchProvider, useMatches } = await import('../src/client/client/MatchProvider')
  function Selected() {
    const matches = useMatches()
    return <output aria-label="Selected session">{matches.selected()?.session.sessionId ?? 'none'}</output>
  }
  return {
    default: (props: ParentProps) => {
      mocks.navigate = useNavigate()
      return (
        <MatchProvider>
          <Selected />
          {props.children}
        </MatchProvider>
      )
    },
  }
})
vi.mock('../src/client/client/LiveMatchPage', async () => {
  const { useParams } = await import('@solidjs/router')
  const { createEffect } = await import('solid-js')
  const { useMatches } = await import('../src/client/client/MatchProvider')
  return {
    default: () => {
      const params = useParams()
      const matches = useMatches()
      createEffect(
        () => params.sessionId,
        id => {
          if (id) void matches.open(id)
        },
      )
      return <h1>Match {params.sessionId}</h1>
    },
  }
})
vi.mock('../src/client/stores/connection-store', async original => ({
  ...(await original<typeof import('../src/client/stores/connection-store')>()),
  connectToSession: mocks.connect,
  disconnect: mocks.disconnect,
}))
const { default: App } = await import('../src/client/App')
const { resolveSessionId } = await import('../src/client/platform/session-resolver')
// Warm lazy routes once; these tests measure deferred API races, not cold compiler latency.
await Promise.all([
  import('../src/client/client/ClientShell'),
  import('../src/client/client/LiveMatchPage'),
  import('../src/client/client/OverviewPage'),
])
let setActor: (value: AccountUser | null) => void
const actor = (id: string): AccountUser => ({
  accountId: `account-${id}`,
  playerId: id,
  discordId: id,
  displayName: id,
  avatarUrl: null,
  steamId: null,
  isModerator: false,
})
const context = (sessionId: string): BrowserSessionContext => ({
  status: 'available',
  sessionId,
  matchId: 'stored-match',
  phase: 'active',
  selection: {
    kind: 'match',
    option: createActivityTargetOption({ kind: 'match', id: 'stored-match', matchId: 'stored-match' }),
    matchId: 'stored-match',
    steamLobbyLink: null,
    sessionAccessToken: null,
  },
})
function selected(id: string, host = 'player-a'): SelectedMatch {
  return {
    roster: [{ playerId: host, displayName: host, avatarUrl: null, slotIndex: 0 }],
    session: {
      sessionId: id,
      matchId: null,
      phase: 'open',
      mode: '1v1',
      hostId: host,
      version: 1,
      participantCount: 1,
      targetSize: 2,
      closed: false,
      gameSettings: emptyGameSettings(),
      createdAt: 1,
      updatedAt: 1,
    },
    lobby: createLobbySnapshot({
      id,
      mode: '1v1',
      hostId: host,
      entries: [{ playerId: host, displayName: host }, null],
      targetSize: 2,
    }),
    socketPath: `/parties/session/${id}`,
    sessionAccessToken: null,
  }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => {
    resolve = yes
  })
  return { promise, resolve }
}
beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ error: 'Match not found.' }, { status: 404 })),
  )
  const [current, setCurrent] = createSignal<AccountUser | null>(actor('player-a'))
  mocks.actor = current
  setActor = setCurrent
  mocks.desktop = true
  mocks.get.mockReset().mockRejectedValue(new ApiError('Not found', 404))
  mocks.post.mockReset().mockResolvedValue({ session: selected('created').session })
  mocks.connect.mockReset()
  mocks.disconnect.mockReset()
  mocks.browser.mockReset()
  window.history.replaceState({}, '', '/overview')
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  flush()
  vi.restoreAllMocks()
})

test('native existing-active restoration consumes the allowlisted root context, not a browser envelope', async () => {
  mocks.get.mockImplementation(async (path: string) => {
    if (path === '/api/match/user/player-a') return { matchId: 'stored-match' }
    if (path === '/api/activity/session/stored-match') return context('canonical-native')
    if (path === '/api/sessions/canonical-native') {
      return {
        ...selected('canonical-native'),
        lobby: null,
        session: { ...selected('canonical-native').session, matchId: 'stored-match', phase: 'active' },
      }
    }
    if (path.startsWith('/api/sessions?')) return { sessions: [], nextCursor: null }
    throw new ApiError('Not found', 404)
  })
  render(() => <App />)
  await waitFor(() => expect(screen.getByLabelText('Selected session').textContent).toBe('canonical-native'))
  expect(mocks.get.mock.calls.some(([path]) => String(path).startsWith('/api/browser/'))).toBe(false)
  expect(mocks.browser).not.toHaveBeenCalled()
  expect(mocks.connect).toHaveBeenCalledTimes(1)
})

test('browser legacy resolution uses the browser bootstrap envelope rather than the native root DTO', async () => {
  mocks.desktop = false
  mocks.browser.mockResolvedValue({ identity: { userId: 'player-a' }, context: context('canonical-browser') })
  expect(await resolveSessionId('stored-match')).toBe('canonical-browser')
  expect(mocks.browser).toHaveBeenCalledWith('stored-match')
  expect(mocks.get).not.toHaveBeenCalled()
})

test('browser bootstrap sign-in failures retain the controller auth-expiry error contract', async () => {
  mocks.desktop = false
  mocks.browser.mockRejectedValue(new BrowserSignInRequiredError())
  await expect(resolveSessionId('stored-match')).rejects.toMatchObject({ status: 401 })
})

test('a warm native legacy route follows only the newest ID when the older native read finishes last', async () => {
  const old = deferred<BrowserSessionContext>()
  mocks.get.mockImplementation(async (path: string) => {
    if (path === '/api/activity/session/old-match') return old.promise
    if (path === '/api/activity/session/new-match') return context('canonical-new')
    throw new ApiError('Not found', 404)
  })
  window.history.replaceState({}, '', '/draft/old-match')
  render(() => <App />)
  await waitFor(() => expect(mocks.get).toHaveBeenCalledWith('/api/activity/session/old-match'))
  mocks.navigate('/draft/new-match')
  flush()
  await screen.findByRole('heading', { name: 'Match canonical-new' })
  old.resolve(context('canonical-old'))
  await old.promise
  await Promise.resolve()
  flush()
  expect(window.location.pathname).toBe('/match/canonical-new')
  expect(mocks.browser).not.toHaveBeenCalled()
})

test.each(['logout', 'replacement'] as const)(
  'warm legacy resolution cannot navigate after %s, even when the old response arrives last',
  async change => {
    const old = deferred<BrowserSessionContext>()
    const next = deferred<BrowserSessionContext>()
    mocks.get.mockImplementation(async (path: string) => {
      if (path === '/api/activity/session/old-match')
        return mocks.actor()?.playerId === 'player-a' ? old.promise : next.promise
      throw new ApiError('Not found', 404)
    })
    window.history.replaceState({}, '', '/draft/old-match')
    render(() => <App />)
    await waitFor(() => expect(mocks.get).toHaveBeenCalledWith('/api/activity/session/old-match'))
    setActor(change === 'logout' ? null : actor('player-b'))
    flush()
    old.resolve(context('canonical-old'))
    await old.promise
    await Promise.resolve()
    flush()
    expect(window.location.pathname).toBe('/draft/old-match')
    if (change === 'replacement') {
      next.resolve(context('canonical-b'))
      await screen.findByRole('heading', { name: 'Match canonical-b' })
    } else {
      await screen.findByRole('button', { name: 'Sign in with Discord' })
    }
  },
)

test('LobbyBrowser does not navigate a replacement account after POST succeeded but its selection read was pending', async () => {
  const user = userEvent.setup()
  const reading = deferred<SelectedMatch>()
  mocks.get.mockImplementation(async (path: string) => {
    if (path.startsWith('/api/sessions?')) return { sessions: [], nextCursor: null }
    if (path === '/api/sessions/created') return reading.promise
    throw new ApiError('Not found', 404)
  })
  render(() => <App />)
  await createLobby(user)
  await waitFor(() => expect(mocks.get).toHaveBeenCalledWith('/api/sessions/created'))
  setActor(actor('player-b'))
  flush()
  reading.resolve(selected('created'))
  await reading.promise
  await Promise.resolve()
  flush()
  expect(window.location.pathname).toBe('/overview')
  expect(screen.getByLabelText('Selected session').textContent).toBe('none')
})

test('an uncertain Normal create blocks new lobbies until an explicit original retry settles it', async () => {
  const user = userEvent.setup()
  mocks.get.mockImplementation(async (path: string) => {
    if (path.startsWith('/api/sessions?')) return { sessions: [], nextCursor: null }
    if (path === '/api/sessions/created') return selected('created')
    throw new ApiError('Not found', 404)
  })
  mocks.post.mockRejectedValueOnce(new TypeError('Synthetic interruption'))
  render(() => <App />)
  await createLobby(user, { mode: '1v1' })
  await screen.findByText('Could not confirm the lobby. Retry the original lobby before creating another one.')
  expect(screen.getByRole('button', { name: 'Create lobby' }).hasAttribute('disabled')).toBe(true)
  expect(screen.getByText('Unranked').parentElement?.textContent).toBe('1v1 Unranked')
  const original = JSON.stringify(mocks.post.mock.calls[0]?.[1])
  await user.click(screen.getByRole('button', { name: 'Retry original lobby' }))
  await screen.findByRole('heading', { name: 'Match created' })
  expect(JSON.stringify(mocks.post.mock.calls[1]?.[1])).toBe(original)
})

test('a known Normal rejection allows the next Ranked choice to submit as a fresh intent', async () => {
  const user = userEvent.setup()
  mocks.get.mockImplementation(async (path: string) => {
    if (path.startsWith('/api/sessions?')) return { sessions: [], nextCursor: null }
    if (path === '/api/sessions/created') return selected('created')
    throw new ApiError('Not found', 404)
  })
  mocks.post.mockRejectedValueOnce(new ApiError('Invalid settings', 400))
  render(() => <App />)
  await createLobby(user)
  await waitFor(() => expect(screen.getByRole('button', { name: 'Create lobby' }).hasAttribute('disabled')).toBe(false))
  await createLobby(user, { playType: 'Ranked' })
  await screen.findByRole('heading', { name: 'Match created' })
  expect(mocks.post.mock.calls[0]?.[1].gameSettings.playType).toBe('normal')
  expect(mocks.post.mock.calls[1]?.[1].gameSettings.playType).toBe('ranked')
  expect(mocks.post.mock.calls[0]?.[1].requestId).not.toBe(mocks.post.mock.calls[1]?.[1].requestId)
})

test('read-only viewing does not mark the overview card as your lobby; canonical roster membership does', async () => {
  const lobby = selected('viewed', 'player-b')
  mocks.get.mockImplementation(async (path: string) => {
    if (path.startsWith('/api/sessions?')) return { sessions: [lobby.session], nextCursor: null }
    if (path === '/api/sessions/viewed') return structuredClone(lobby)
    throw new ApiError('Not found', 404)
  })
  window.history.replaceState({}, '', '/draft/viewed')
  // Resolve the legacy ID to the same canonical lobby, then browse again without joining.
  const get = mocks.get.getMockImplementation()!
  mocks.get.mockImplementation(async (path: string) =>
    path === '/api/activity/session/viewed' ? context('viewed') : get(path),
  )
  render(() => <App />)
  await screen.findByRole('heading', { name: 'Match viewed' })
  mocks.navigate('/overview')
  flush()
  await screen.findByRole('button', { name: 'Create lobby' })
  await waitFor(() => expect(screen.getByLabelText('Selected session').textContent).toBe('viewed'))
  expect(screen.queryByText('Joined')).toBeNull()
  await waitFor(() => expect(mocks.connect).toHaveBeenCalledTimes(1))
  lobby.lobby!.entries[1] = { playerId: 'player-a', displayName: 'Alex' }
  lobby.roster.push({ playerId: 'player-a', displayName: 'Alex', avatarUrl: null, slotIndex: 1 })
  // A retained read-only feed learns membership from the canonical roster frame.
  mocks.connect.mock.calls[0]![3].onStateChanged({
    type: 'session-state',
    snapshot: { session: { ...lobby.session, version: 2 }, roster: [...lobby.roster] },
  })
  flush()
  mocks.navigate('/draft/viewed')
  flush()
  await screen.findByRole('heading', { name: 'Match viewed' })
  await waitFor(() => expect(mocks.connect).toHaveBeenCalledTimes(1))
  mocks.navigate('/overview')
  flush()
  await screen.findByText('Joined')
  expect(mocks.get.mock.calls.filter(([path]) => path === '/api/sessions/viewed')).toHaveLength(1)
})
