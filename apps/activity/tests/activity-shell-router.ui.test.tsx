import type { ActivityControllerContextValue } from '../src/client/activity/activity-context'
import type { RecordingApprovalBody } from '../src/client/client/game-recording-setup'
import type {
  ActivityLaunchSelection,
  ActivityLaunchSnapshot,
  ActivityStateChange,
  ActivityTargetOption,
  LobbySnapshot,
  SelectedSessionStateChange,
  SessionSocketTarget,
} from '../src/client/stores'
import type { VoiceServerMessage } from '@civup/session'
import type { ActivityIdentity } from '@civup/utils'
import { useNavigate } from '@solidjs/router'
import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import userEvent from '@testing-library/user-event'
import { flush } from 'solid-js'
import { onTestFinished, afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { api, ApiError } from '@civup/utils'
import { useActivityController } from '../src/client/activity/activity-context'
import { RETURN_REFRESH_THROTTLE_MS } from '../src/client/activity/route-policy'
import App, { ActivityRouter } from '../src/client/App'
import { account, refreshAccount } from '../src/client/client/account'
import { BrowserLaunchValidationError, BrowserSignInRequiredError } from '../src/client/platform/browser-platform'
import { configureClientPlatform } from '../src/client/platform/runtime'
import { fetchActivityLaunchSnapshot } from '../src/client/stores/connection-store'
import { chooseDropdown } from './dropdown-fixtures'
import { installTestRecordingWebLocks } from './recording-journal-lock'
import { voiceViewForPath } from './voice-fixtures'

interface OwnedSocket {
  id: string
  closed: boolean
  change?: (change: SelectedSessionStateChange) => void
}

interface OwnedWatch {
  channelId: string
  closed: boolean
  change: (change: ActivityStateChange) => void
}

const mocks = vi.hoisted(() => ({
  account: vi.fn(),
  capabilities: vi.fn(),
  estimateExport: vi.fn(),
  createExport: vi.fn(),
  publishExport: vi.fn(),
  openLink: vi.fn(),
  discord: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  features: vi.fn(),
  embedded: true,
  browserSession: vi.fn(),
  browserChannel: vi.fn(),
  launch: vi.fn(),
  select: vi.fn(),
  authenticated: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  resetDraft: vi.fn(),
  watch: vi.fn(),
  relayDevLog: vi.fn(),
  sockets: [] as OwnedSocket[],
  watches: [] as OwnedWatch[],
  overviewOptions: [] as ActivityTargetOption[],
  controllers: [] as ActivityControllerContextValue[],
  notificationOwners: 0,
  notificationPeak: 0,
  voiceObservers: new Set<{ id: string; receive: (message: VoiceServerMessage) => void }>(),
  reset: () => {},
  setConnectionStatus: (_status: string) => {},
  completeDraft: () => {},
  dispose: () => {},
}))

vi.mock('../src/client/client/ScoutingProvider', () => import('./scouting-off'))
vi.mock('../src/client/client/account', async original => {
  const actual = await original<typeof import('../src/client/client/account')>()
  const { createSignal } = await import('solid-js')
  const [actor, setActor] = createSignal<any>(null)
  return { ...actual, account: actor, refreshAccount: async () => setActor(mocks.account()) }
})

// This suite exercises the embedded match surface; standalone navigation has
// its own shell and does not bootstrap a Discord iframe.
vi.mock('../src/client/platform/desktop-platform', () => ({
  isEmbedded: () => mocks.embedded,
  isDesktop: () => false,
  desktopPlatform: {},
}))
vi.mock('../src/client/client/SocialPanel', () => ({
  SocialRuntime: () => null,
  FriendsPanel: () => null,
  InboxPanel: () => null,
}))
vi.mock('../src/client/client/MatchChat', () => ({ MatchChat: () => <div data-testid="match-chat" /> }))
vi.mock('../src/client/lib/activity-request', async original => ({
  ...(await original<typeof import('../src/client/lib/activity-request')>()),
  activityApiGet: mocks.get,
  activityApiPost: mocks.post,
}))
vi.mock('../src/client/stores/connection-store', async original => ({
  ...(await original<typeof import('../src/client/stores/connection-store')>()),
  subscribeSelectedNotifications: (id: string, receive: (message: VoiceServerMessage) => void) => {
    const observer = { id, receive }
    mocks.voiceObservers.add(observer)
    return () => {
      mocks.voiceObservers.delete(observer)
    }
  },
}))
vi.mock('../src/client/client/notification-runtime', async () => {
  const { onSettled } = await import('solid-js')
  return {
    NotificationRuntime: () => {
      onSettled(() => {
        mocks.notificationOwners++
        mocks.notificationPeak = Math.max(mocks.notificationPeak, mocks.notificationOwners)
        return () => {
          mocks.notificationOwners--
        }
      })
      return null
    },
  }
})

vi.mock('../src/client/stores', async original => {
  const actual = await original<typeof import('../src/client/stores')>()
  const { createRoot, createSignal, createStore } = await import('solid-js')
  return createRoot(dispose => {
    mocks.dispose = dispose
    const [status, setStatus] = createSignal('disconnected')
    const [draftStore, setDraft] = createStore({ state: null, swapState: null })
    mocks.completeDraft = () =>
      setDraft(draft => {
        ;(draft as any).state = { status: 'complete' }
        draft.swapState = null
      })
    mocks.connect.mockImplementation(
      (
        _target: SessionSocketTarget,
        id: string,
        _token: string | null,
        options?: { onStateChanged?: OwnedSocket['change'] },
      ) => {
        for (const socket of mocks.sockets) socket.closed = true
        const socket: OwnedSocket = {
          id,
          closed: false,
          change: change => {
            if (!socket.closed && change.type === 'voice-state') {
              for (const observer of mocks.voiceObservers) {
                if (observer.id !== id) continue
                observer.receive(change)
              }
            }
            options?.onStateChanged?.(change)
          },
        }
        mocks.sockets.push(socket)
        setStatus('connected')
      },
    )
    mocks.disconnect.mockImplementation(() => {
      for (const socket of mocks.sockets) socket.closed = true
      setStatus('disconnected')
    })
    mocks.resetDraft.mockImplementation(() =>
      setDraft(draft => {
        draft.state = null
      }),
    )
    mocks.watch.mockImplementation(
      (_target: SessionSocketTarget, options: { channelId: string; onStateChanged: OwnedWatch['change'] }) => {
        const watch = { channelId: options.channelId, closed: false, change: options.onStateChanged }
        mocks.watches.push(watch)
        queueMicrotask(() => {
          if (watch.closed) return
          watch.change({
            type: 'overview',
            snapshot: {
              channelId: watch.channelId,
              options: mocks.overviewOptions.map(option => ({
                ...option,
                hostId: 'player-1',
                memberPlayerIds: ['player-1'],
              })),
            },
          })
        })
        return {
          close: () => {
            watch.closed = true
          },
          reconnectIfDown: () => (watch.closed ? 'stopped' : 'open'),
        }
      },
    )
    mocks.reset = () => setStatus('disconnected')
    mocks.setConnectionStatus = setStatus
    return {
      ...actual,
      connectionStatus: status,
      connectionCloseReason: () => null,
      connectToSession: mocks.connect,
      disconnect: mocks.disconnect,
      draftStore,
      fetchActivityLaunchSnapshot: mocks.launch,
      resetDraft: mocks.resetDraft,
      selectActivityTarget: mocks.select,
      setAuthenticatedUser: mocks.authenticated,
      setIsMiniView: vi.fn(),
      setIsMobileLayout: vi.fn(),
      watchLobbyState: mocks.watch,
    }
  })
})

vi.mock('../src/client/platform/discord-platform', () => ({ bootstrapDiscordPlatform: mocks.discord }))
vi.mock('../src/client/lib/dev-log', () => ({ relayDevLog: mocks.relayDevLog }))
vi.mock('../src/client/platform/browser-platform', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/client/platform/browser-platform')>()),
  bootstrapBrowserSession: mocks.browserSession,
  bootstrapBrowserChannel: mocks.browserChannel,
}))
vi.mock('../src/client/lib/admin-capabilities', () => ({
  NO_ACTIVITY_ADMIN_CAPABILITIES: { autosaveCatalog: false, playerDataExport: false },
  fetchActivityAdminCapabilities: mocks.capabilities,
}))
vi.mock('../src/client/lib/player-data-export', () => ({
  fetchPlayerDataExportEstimate: mocks.estimateExport,
  createPlayerDataExport: mocks.createExport,
  publishPlayerDataExport: mocks.publishExport,
}))
vi.mock('../src/client/platform/external-links', () => ({ openExternalLink: mocks.openLink }))
vi.mock('../src/client/components/ui/UiScaleController', () => ({ UiScaleController: () => null }))
vi.mock('../src/client/pages/draft', () => ({
  DraftPage: (props: { matchId: string; onSwitchTarget?: () => void }) => (
    <Page title={`Draft ${props.matchId}`} onOverview={props.onSwitchTarget} />
  ),
}))
vi.mock('../src/client/pages/draft-setup', () => ({
  DraftSetupPage: (props: {
    lobby?: LobbySnapshot
    onSwitchTarget?: () => void
    onLobbyStarted: (id: string, link: null, token: null) => void
  }) => (
    <Page
      title={`Lobby ${props.lobby?.id}`}
      onOverview={props.onSwitchTarget}
      onStart={() => props.onLobbyStarted('match-1', null, null)}
    />
  ),
}))
vi.mock('../src/client/pages/lobby-overview', () => ({
  LobbyOverviewPage: (props: { onResume?: () => Promise<void>; onPractice: () => void }) => (
    <Page title="Overview" onResume={props.onResume} onPractice={props.onPractice} />
  ),
}))
vi.mock('../src/client/pages/uploads/AutosaveCatalogPage', () => ({ default: () => <Page title="Uploads" /> }))
vi.mock('../src/client/client/OverviewPage', () => ({ default: () => <h1>Website overview</h1> }))
vi.mock('../src/client/pages/practice/PracticePage', () => ({
  default: () => (
    <main>
      <h1>Practice</h1>
      <a href="/overview" noscroll>
        Embedded overview
      </a>
    </main>
  ),
}))

function Page(props: {
  title: string
  onOverview?: () => void
  onResume?: () => Promise<void>
  onPractice?: () => void
  onStart?: () => void
}) {
  const controller = useActivityController()
  mocks.controllers.push(controller)
  const navigate = useNavigate()
  return (
    <main>
      <h1>{props.title}</h1>
      <button onClick={() => (props.onOverview ?? controller.openOverview)()}>Overview</button>
      <button onClick={() => props.onResume?.()}>Resume</button>
      <button onClick={() => props.onPractice?.()}>Practice</button>
      <button onClick={() => props.onStart?.()}>Start</button>
      <button onClick={() => navigate(-1)}>Back</button>
      <a href="/uploads" noscroll>
        Uploads
      </a>
      <a href="/web/session/session-web" noscroll>
        Browser session
      </a>
      <a href="/overview" noscroll>
        Embedded overview
      </a>
      <a href="/web/session/session-next" noscroll>
        Next session
      </a>
      <a href="/web/channel/channel-1" noscroll>
        Browser overview
      </a>
    </main>
  )
}

const identity: ActivityIdentity = { userId: 'player-1', displayName: 'Player', avatarUrl: null }

function matchSelection(id = 'match-1', lobbyId = 'session-1'): ActivityLaunchSelection & { kind: 'match' } {
  return {
    kind: 'match',
    matchId: id,
    lobbyId,
    mode: 'ffa',
    steamLobbyLink: null,
    sessionAccessToken: null,
    option: {
      kind: 'match',
      id,
      lobbyId,
      matchId: id,
      channelId: 'channel-1',
      mode: 'ffa',
      status: 'drafting',
      participantCount: 2,
      targetSize: 2,
      redDeath: false,
      civBlitz: false,
      isMember: true,
      isHost: true,
      updatedAt: 1,
    },
  }
}

function lobbySelection(): ActivityLaunchSelection & { kind: 'lobby' } {
  const option: ActivityTargetOption = {
    ...matchSelection().option,
    kind: 'lobby',
    id: 'lobby-1',
    lobbyId: 'lobby-1',
    matchId: null,
    status: 'open',
  }
  return {
    kind: 'lobby',
    option,
    pendingJoin: false,
    joinEligibility: { canJoin: true, blockedReason: null, pendingSlot: null },
    lobby: {
      id: 'lobby-1',
      revision: 1,
      mode: 'ffa',
      hostId: 'player-1',
      status: 'open',
      steamLobbyLink: null,
      minRole: null,
      maxRole: null,
      entries: [{ playerId: 'player-1', displayName: 'Player' }, null],
      minPlayers: 2,
      targetSize: 2,
      draftConfig: {
        banTimerSeconds: 60,
        pickTimerSeconds: 60,
        leaderPoolSize: 12,
        leaderDataVersion: 'live',
        mapVoteEnabled: false,
        blindBans: true,
        blindPicks: false,
        simultaneousPick: false,
        permanentAlly: false,
        redDeath: false,
        dealOptionsSize: null,
        civBlitz: false,
        civBlitzOptionCount: null,
        civBlitzExcludeBbgExpanded: true,
        randomDraft: false,
        hiddenDraft: false,
        duplicateFactions: false,
      },
      serverDefaults: { banTimerSeconds: 60, pickTimerSeconds: 60 },
    },
  }
}

function snapshot(selection: ActivityLaunchSelection | null): ActivityLaunchSnapshot {
  return { selection, options: selection ? [selection.option] : [] }
}

function browserSession(selection = matchSelection('match-web', 'session-web')) {
  return {
    identity,
    context: {
      status: 'available',
      sessionId: selection.lobbyId,
      matchId: selection.matchId,
      phase: 'draft',
      selection,
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return { promise, resolve }
}

const actualRequest = await vi.importActual<typeof import('../src/client/lib/activity-request')>(
  '../src/client/lib/activity-request',
)

async function heading(name: string) {
  await screen.findByRole('heading', { name })
}

let expectedLaunchErrors: unknown[][] = []

beforeAll(async () => {
  // Assertions below exercise controlled requests and route state, not cold Vite
  // transforms. Compile the real lazy route boundaries before the 1s DOM waits.
  const routes = await import('../src/client/activity/route-preloads')
  await Promise.all([
    routes.preloadActivityShell(),
    routes.preloadActivityIndexRoute(),
    routes.preloadLobbyWaitingRoute(),
    routes.preloadDraftActivityRoute(),
    routes.preloadWebSessionRoute(),
    import('../src/client/activity/routes/EmbeddedLiveMatchRoute'),
    import('../src/client/client/MatchPage'),
    routes.preloadLobbyOverviewRoute(),
    import('../src/client/client/ClientShell'),
    import('../src/client/client/ActivityVoiceDock'),
  ])
  // Busy full-suite workers can take longer than the default hook timeout to compile these.
}, 30_000)

beforeEach(async () => {
  mocks.embedded = true
  mocks.features.mockReset().mockResolvedValue({ enabled: true })
  const get = api.get
  vi.spyOn(api, 'get').mockImplementation((path, options) =>
    path === '/api/public/activity-features' ? mocks.features() : get(path, options),
  )
  mocks.capabilities.mockReset().mockResolvedValue({ autosaveCatalog: false, playerDataExport: false })
  mocks.estimateExport.mockReset().mockResolvedValue({
    version: 1,
    estimatedAt: 1,
    rows: { players: 0, ratings: 0, matches: 0, participants: 0, storedBans: 0 },
    dataPageRequests: 1,
    workerRequests: 1,
    d1RowsRead: { lowEstimate: 0, highEstimate: 0 },
    dailyFreeAllowance: { workerRequests: 1, d1RowsRead: 1 },
  })
  mocks.createExport
    .mockReset()
    .mockResolvedValue({ source: { players: [], ratings: [], matches: [], participants: [], bans: [] } })
  mocks.publishExport
    .mockReset()
    .mockResolvedValue({ filename: 'player-data.xlsx', url: 'https://downloads.example/player-data.xlsx' })
  mocks.openLink.mockReset().mockResolvedValue(true)
  mocks.account.mockReturnValue({
    accountId: 'account-1',
    playerId: identity.userId,
    displayName: identity.displayName,
    avatarUrl: null,
  })
  await refreshAccount()
  expectedLaunchErrors = []
  mocks.notificationOwners = 0
  mocks.notificationPeak = 0
  mocks.voiceObservers.clear()
  mocks.get.mockReset().mockImplementation((url: string, options: RequestInit) => {
    const voice = voiceViewForPath(url)
    return voice ? Promise.resolve(voice) : actualRequest.activityApiGet(url, options)
  })
  mocks.post.mockReset().mockImplementation(actualRequest.activityApiPost)
  for (const mock of [
    mocks.discord,
    mocks.browserSession,
    mocks.browserChannel,
    mocks.launch,
    mocks.select,
    mocks.authenticated,
    mocks.connect,
    mocks.disconnect,
    mocks.resetDraft,
    mocks.watch,
    mocks.relayDevLog,
  ])
    mock.mockClear()
  mocks.sockets.length = 0
  mocks.watches.length = 0
  mocks.controllers.length = 0
  mocks.overviewOptions = [matchSelection().option]
  mocks.reset()
  flush()
  window.history.replaceState(null, '', '/')
  mocks.discord.mockResolvedValue({ identity, channelId: 'channel-1' })
  mocks.launch.mockResolvedValue(snapshot(matchSelection()))
  mocks.select.mockResolvedValue({ ok: true, snapshot: snapshot(matchSelection()) })
  mocks.browserSession.mockResolvedValue(browserSession())
  mocks.browserChannel.mockResolvedValue({
    identity,
    context: { status: 'available', channelId: 'channel-1', snapshot: snapshot(null) },
  })
  vi.spyOn(console, 'warn')
  vi.spyOn(console, 'error')
})

afterEach(() => {
  cleanup()
  expect(mocks.notificationOwners).toBe(0)
  expect(mocks.notificationPeak).toBeLessThanOrEqual(1)
  expect(mocks.sockets.every(socket => socket.closed)).toBe(true)
  expect(mocks.watches.every(watch => watch.closed)).toBe(true)
  expect(mocks.voiceObservers.size).toBe(0)
  expect(console.warn).not.toHaveBeenCalled()
  expect(vi.mocked(console.error).mock.calls).toEqual(expectedLaunchErrors)
  expect(mocks.relayDevLog.mock.calls).toEqual(
    expectedLaunchErrors
      .filter(([label]) => label !== 'Failed to fetch activity launch snapshot:')
      .map(([label, error]) => [
        'error',
        label === 'Browser app setup failed:' ? 'Browser app setup failed' : 'Activity app setup failed',
        error,
      ]),
  )
})

afterAll(() => mocks.dispose())

describe('the rendered Activity router and shell', () => {
  test.each(['/p/player-1', '/leaderboards', '/leaders', '/settings', '/match/session-1'])(
    'with new features off, %s opens the current draft without the new runtimes',
    async path => {
      mocks.features.mockResolvedValue({ enabled: false })
      window.history.replaceState(null, '', path)
      render(() => <App />)
      await heading('Draft match-1')
      expect(window.location.pathname).toBe('/draft/match-1')
      const socket = mocks.sockets.at(-1)!
      socket.change?.({
        type: 'session-state',
        snapshot: {
          session: {
            sessionId: 'session-1',
            matchId: 'match-1',
            phase: 'active',
            mode: '1v1',
            hostId: 'player-1',
            version: 8,
            participantCount: 2,
            targetSize: 2,
            closed: false,
            scoutingEnabled: false,
            createdAt: 1,
            updatedAt: 2,
          },
          roster: [{ playerId: 'player-1', displayName: 'Player', avatarUrl: null, slotIndex: 0 }],
        },
      })
      flush()
      expect(screen.queryByTestId('match-chat')).toBeNull()
      expect(screen.queryByText('Voice off')).toBeNull()
      expect(mocks.voiceObservers.size).toBe(0)
      expect(mocks.notificationPeak).toBe(0)
      expect(mocks.get).not.toHaveBeenCalled()
    },
  )

  test.each(['/overview', '/', '/match/match-1', '/settings', '/p/p1'])(
    'the website stays closed at %s while the Activity setting is off',
    async path => {
      mocks.embedded = false
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json({ user: null })),
      )
      mocks.features.mockResolvedValue({ enabled: false })
      window.history.replaceState(null, '', path)
      const off = render(() => <App />)
      await heading('Open CivUp in Discord')
      expect(mocks.features).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('heading', { name: 'Website overview' })).toBeNull()
      expect(document.querySelector('.client-shell, nav')).toBeNull()
      expect(mocks.browserSession).not.toHaveBeenCalled()
      expect(mocks.controllers).toHaveLength(0)
      off.unmount()
      configureClientPlatform('discord-embedded', 'token')
    },
  )

  test.each([
    ['/web/session/session-web', 'Draft match-web'],
    ['/web/channel/channel-1', 'Overview'],
  ])(
    'while the Activity setting is off, %s opens the Discord Activity screens without the website',
    async (path, title) => {
      mocks.embedded = false
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json({ user: null })),
      )
      mocks.features.mockResolvedValue({ enabled: false })
      window.history.replaceState(null, '', path)
      render(() => <App />)
      await heading(title)
      expect(window.location.pathname).toBe(path)
      expect(screen.queryByRole('heading', { name: 'Open CivUp in Discord' })).toBeNull()
      expect(document.querySelector('.client-shell, nav')).toBeNull()
      expect(mocks.controllers.at(-1)?.newFeaturesEnabled()).toBe(false)
      expect(mocks.notificationPeak).toBe(0)
    },
  )

  test('a browser lobby link opens before the website account loads and keeps it when the account is restored', async () => {
    mocks.features.mockResolvedValue({ enabled: false })
    const actor = account()
    mocks.account.mockReturnValue(null)
    await refreshAccount()
    window.history.replaceState(null, '', '/web/session/session-web')
    render(() => <App />)
    await heading('Draft match-web')
    expect(mocks.browserSession).toHaveBeenCalledTimes(1)
    mocks.account.mockReturnValue(actor)
    await refreshAccount()
    flush()
    await heading('Draft match-web')
    expect(mocks.browserSession).toHaveBeenCalledTimes(1)
    expect(mocks.sockets.filter(socket => !socket.closed)).toHaveLength(1)
  })

  test('the website follows the Activity setting: browser lobbies keep the website around them while it is on', async () => {
    mocks.embedded = false
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ user: null })),
    )
    mocks.features.mockResolvedValue({ enabled: true })
    window.history.replaceState(null, '', '/overview')
    const overview = render(() => <App />)
    await heading('Website overview')
    overview.unmount()
    // The website overview sets up the browser platform; the rest of this suite runs as the Discord Activity.
    configureClientPlatform('discord-embedded', 'token')

    mocks.features.mockResolvedValue({ enabled: true })
    window.history.replaceState(null, '', '/web/session/session-web')
    render(() => <App />)
    await heading('Draft match-web')
    expect(document.querySelector('.client-shell')).not.toBeNull()
    expect(mocks.controllers.at(-1)?.newFeaturesEnabled()).toBe(true)
  })

  test('turning features off closes optional runtimes without reopening the current draft', async () => {
    const start = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
    render(() => <App />)
    await heading('Draft match-1')
    await waitFor(() => expect(mocks.notificationOwners).toBe(1))
    const socket = mocks.sockets.at(-1)!
    expect(mocks.features).toHaveBeenCalledTimes(1)
    mocks.features.mockResolvedValue({ enabled: false })
    // Coming back right after opening does not read the switch again, and nothing reads it on a timer.
    document.dispatchEvent(new Event('visibilitychange'))
    flush()
    expect(mocks.features).toHaveBeenCalledTimes(1)
    clock.mockReturnValue(start + RETURN_REFRESH_THROTTLE_MS)
    document.dispatchEvent(new Event('visibilitychange'))
    await waitFor(() => expect(mocks.notificationOwners).toBe(0))
    expect(mocks.features).toHaveBeenCalledTimes(2)
    clock.mockRestore()
    expect(socket.closed).toBe(false)
    expect(window.location.pathname).toBe('/draft/match-1')
  })

  test('a /web session starts when its initial signed-out account is restored', async () => {
    const actor = account()
    mocks.account.mockReturnValue(null)
    await refreshAccount()
    mocks.browserSession.mockRejectedValueOnce(new BrowserSignInRequiredError())
    window.history.replaceState(null, '', '/web/session/session-web')
    render(() => <App />)
    await screen.findByRole('link', { name: /Sign in with Discord/ })
    expect(mocks.browserSession).toHaveBeenCalledTimes(1)
    mocks.account.mockReturnValue(actor)
    await refreshAccount()
    flush()
    await heading('Draft match-web')
    expect(mocks.browserSession).toHaveBeenCalledTimes(2)
    expect(mocks.sockets.filter(socket => !socket.closed)).toHaveLength(1)
  })

  test('a ready export still opens its fallback for the same owner', async () => {
    mocks.capabilities.mockResolvedValue({ autosaveCatalog: false, playerDataExport: true })
    const popup = vi.spyOn(window, 'open').mockReturnValue(null)
    window.history.replaceState(null, '', '/web/session/session-web')
    render(() => <App />)
    await heading('Draft match-web')
    const controller = mocks.controllers.at(-1)!
    await waitFor(() => expect(controller.canExportPlayerData()).toBe(true))
    await controller.exportPlayerData()
    await controller.exportPlayerData()
    mocks.openLink.mockResolvedValueOnce(false)
    await controller.exportPlayerData()
    expect(popup).toHaveBeenCalledExactlyOnceWith('https://downloads.example/player-data.xlsx', '_blank', 'noopener')
    expect(controller.playerDataExportState().status).toBe('ready')
  })

  test.each([
    ['/web/session/session-web', 'Draft match-web'],
    ['/web/channel/channel-1', 'Overview'],
  ])('same-player profile and link refresh preserves live and export state at %s', async (path, title) => {
    mocks.capabilities.mockResolvedValue({ autosaveCatalog: false, playerDataExport: true })
    window.history.replaceState(null, '', path)
    render(() => <App />)
    await heading(title)
    const controller = mocks.controllers.at(-1)!
    await waitFor(() => expect(controller.canExportPlayerData()).toBe(true))
    await controller.exportPlayerData()
    await controller.exportPlayerData()
    flush()
    const ready = controller.playerDataExportState()
    expect(ready.status).toBe('ready')
    const socket = mocks.sockets.at(-1)
    const watch = mocks.watches.at(-1)
    const bootstraps = mocks.browserSession.mock.calls.length + mocks.browserChannel.mock.calls.length
    const resets = mocks.resetDraft.mock.calls.length
    const refreshed = {
      ...account()!,
      displayName: 'Updated profile',
      avatarUrl: 'https://images.example/avatar.png',
      steamId: 'linked-steam',
    }
    mocks.account.mockReturnValue(refreshed)
    await refreshAccount()
    flush()
    await heading(title)
    expect(mocks.controllers.at(-1)).toBe(controller)
    expect(mocks.browserSession.mock.calls.length + mocks.browserChannel.mock.calls.length).toBe(bootstraps)
    expect(mocks.resetDraft).toHaveBeenCalledTimes(resets)
    if (socket) expect(socket.closed).toBe(false)
    if (watch) expect(watch.closed).toBe(false)
    expect(controller.playerDataExportState()).toEqual(ready)
    expect(mocks.authenticated).toHaveBeenLastCalledWith({
      userId: refreshed.playerId,
      displayName: refreshed.displayName,
      avatarUrl: refreshed.avatarUrl,
    })
  })

  for (const entry of ['new export', 'ready export'] as const) {
    for (const outcome of ['declined', 'failed'] as const) {
      test.each(['signout', 'account replacement', 'route replacement'] as const)(
        `${entry} download ${outcome} cannot open a stale fallback after %s`,
        async replacement => {
          mocks.capabilities.mockResolvedValue({ autosaveCatalog: false, playerDataExport: true })
          const popup = vi.spyOn(window, 'open').mockReturnValue(null)
          window.history.replaceState(null, '', '/web/session/session-web')
          render(() => <App />)
          await heading('Draft match-web')
          const controller = mocks.controllers.at(-1)!
          await waitFor(() => expect(controller.canExportPlayerData()).toBe(true))
          await controller.exportPlayerData()
          if (entry === 'ready export') await controller.exportPlayerData()
          const opening = deferred<'declined' | 'failed'>()
          mocks.openLink.mockClear().mockReturnValueOnce(
            opening.promise.then(result => {
              if (result === 'failed') throw new Error('Synthetic external-open failure')
              return false
            }),
          )
          const exporting = controller.exportPlayerData()
          await waitFor(() => expect(mocks.openLink).toHaveBeenCalledTimes(1))
          expect(controller.playerDataExportState().status).toBe('ready')
          if (replacement === 'route replacement') {
            fireEvent.click(screen.getByRole('link', { name: 'Next session' }))
            await waitFor(() => expect(window.location.pathname).toBe('/web/session/session-next'))
            await waitFor(() => expect(mocks.browserSession).toHaveBeenCalledWith('session-next'))
          } else {
            if (replacement === 'signout') mocks.browserSession.mockRejectedValue(new BrowserSignInRequiredError())
            mocks.account.mockReturnValue(
              replacement === 'signout' ? null : { ...account()!, accountId: 'account-2', playerId: 'player-2' },
            )
            await refreshAccount()
          }
          flush()
          if (replacement === 'signout') await screen.findByRole('link', { name: /Sign in with Discord/ })
          await waitFor(() => expect(controller.playerDataExportState().status).toBe('idle'))
          opening.resolve(outcome)
          await exporting
          flush()
          expect(popup).not.toHaveBeenCalled()
          expect(mocks.openLink).toHaveBeenCalledTimes(1)
          expect(controller.playerDataExportState()).toEqual({ status: 'idle' })
        },
      )
    }
  }

  test.each([
    ['/draft/match-1', 'match-1', 'session-1'],
    ['/match/session-1', 'match-1', 'session-1'],
    ['/web/session/session-web', 'match-web', 'session-web'],
  ])(
    'mounts explicit active-host recording setup with the existing Activity owner at %s',
    async (path, matchId, sessionId) => {
      const locks = installTestRecordingWebLocks()
      try {
        localStorage.clear()
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => Response.json({ error: 'Match not found.' }, { status: 404 })),
        )
        let approved: RecordingApprovalBody | null = null
        mocks.get.mockImplementation(async (url: string) => {
          expect(locks.held()).toBe(false)
          const voice = voiceViewForPath(url)
          if (voice) return voice
          if (url === `/api/match/${matchId}/changes`) {
            return {
              revision: 0,
              version: 8,
              roster: ['player-1', 'player-2'],
              resultToken: 'active',
              phase: 'active',
              hostId: 'player-1',
              pending: null,
              appModerator: false,
              canCorrect: false,
              canScrap: true,
              canSubstitute: true,
            }
          }
          if (url === `/api/match/state/${matchId}`) {
            return {
              match: { id: matchId, gameMode: '1v1', status: 'active', createdAt: 1, completedAt: null },
              participants: [
                { playerId: 'player-1', team: 7 },
                { playerId: 'player-2', team: 3 },
              ].map(({ playerId, team }) => ({ playerId, team, matchId, civId: null, placement: null })),
            }
          }
          if (url.endsWith('/changes/history')) return { changes: [] }
          if (url === `/api/games/${sessionId}/capture-context`) {
            const base = {
              schemaVersion: 1,
              sessionId,
              sessionVersion: 8,
              accountId: null,
              playerId: 'player-1',
              expiresAt: Date.now() + 120000,
            }
            return approved
              ? {
                  ...base,
                  status: 'associated',
                  matchId,
                  attemptId: 'attempt-1',
                  revision: 8,
                  phase: 'active',
                  settingsRevision: 1,
                  settings: null,
                  publication: 'public-after-match',
                  slots: approved.slots.map(({ slot, playerId }) => ({
                    slot,
                    playerId,
                    team: playerId === 'player-1' ? 7 : 3,
                  })),
                }
              : { ...base, status: 'awaiting-host', currentAttemptId: null, reason: 'not-confirmed' }
          }
          throw new ApiError('Not found', 404)
        })
        mocks.post.mockImplementation(async (url: string, body: RecordingApprovalBody) => {
          expect(locks.held()).toBe(false)
          expect(url).toBe(`/api/games/${sessionId}/attempts`)
          approved = structuredClone(body)
          return { attempt: { id: 'attempt-1', command_key: body.commandKey, session_version: body.expectedVersion } }
        })
        window.history.replaceState(null, '', path)
        render(() => <App />)
        await heading(`Draft ${matchId}`)
        const socket = mocks.sockets.at(-1)!
        const connections = mocks.connect.mock.calls.length
        const watches = mocks.watches.length
        expect(mocks.get.mock.calls.filter(([url]) => !voiceViewForPath(String(url)))).toHaveLength(0)
        expect(mocks.get.mock.calls.filter(([url]) => voiceViewForPath(String(url)))).toHaveLength(1)
        socket.change?.({
          type: 'session-state',
          snapshot: {
            session: {
              sessionId,
              matchId,
              phase: 'active',
              mode: '1v1',
              hostId: 'player-1',
              version: 8,
              participantCount: 2,
              targetSize: 2,
              closed: false,
              createdAt: 1,
              updatedAt: 2,
            },
            roster: [
              { playerId: 'player-1', displayName: 'Alex', avatarUrl: null, slotIndex: 0 },
              { playerId: 'player-2', displayName: 'Blair', avatarUrl: null, slotIndex: 1 },
            ],
            terminalPending: false,
          },
        })
        flush()
        const user = userEvent.setup()
        expect((await screen.findByRole('button', { name: 'Confirm players' })).hasAttribute('disabled')).toBe(true)
        expect(mocks.post).not.toHaveBeenCalled()
        await chooseDropdown(user, 'Alex — Game slot', 'Game slot 0')
        await chooseDropdown(user, 'Blair — Game slot', 'Game slot 61')
        await user.click(screen.getByRole('button', { name: 'Confirm players' }))
        await screen.findByText('Players confirmed for recording.')
        expect(mocks.post).toHaveBeenCalledExactlyOnceWith(`/api/games/${sessionId}/attempts`, {
          expectedVersion: 8,
          commandKey: expect.any(String),
          slots: [
            { slot: 0, playerId: 'player-1' },
            { slot: 61, playerId: 'player-2' },
          ],
        })
        expect(mocks.get.mock.calls.filter(([url]) => url === `/api/match/state/${matchId}`)).toHaveLength(1)
        expect(mocks.get.mock.calls.filter(([url]) => url === `/api/games/${sessionId}/capture-context`)).toHaveLength(
          2,
        )
        expect(mocks.connect).toHaveBeenCalledTimes(connections)
        expect(mocks.sockets.filter(value => !value.closed)).toHaveLength(1)
        expect(mocks.watches).toHaveLength(watches)
        expect(mocks.notificationPeak).toBe(1)
        expect(mocks.get.mock.calls.some(([url]) => /account|inbox/.test(String(url)))).toBe(false)
      } finally {
        locks.restore()
      }
    },
  )

  test('offers explicit Discord sign-in when a browser session expires, without an automatic redirect loop', async () => {
    mocks.features.mockResolvedValue({ enabled: false })
    window.history.replaceState(null, '', '/web/session/session-web')
    const error = new BrowserSignInRequiredError()
    mocks.browserSession.mockRejectedValueOnce(error)
    render(() => <App />)
    const link = await screen.findByRole('link', { name: 'Sign in with Discord' })
    expect(link.getAttribute('href')).toBe(
      `/api/auth/discord?returnTo=${encodeURIComponent('/web/session/session-web')}`,
    )
    expect(error.signInUrl).toBe(link.getAttribute('href'))
    expect(screen.getByText('Sign in to play')).toBeTruthy()
    expect(screen.queryByText('Connection Failed')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(document.querySelector('.civup-status')?.getAttribute('data-tone')).toBe('accent')
    expect(window.location.pathname).toBe('/web/session/session-web')
    expect(mocks.browserSession).toHaveBeenCalledTimes(1)
    expect(mocks.connect).not.toHaveBeenCalled()
  })

  test('leaves the browser sign-in link to the browser, so the router never opens the closed website', async () => {
    mocks.features.mockResolvedValue({ enabled: false })
    window.history.replaceState(null, '', '/web/session/session-web')
    mocks.browserSession.mockRejectedValueOnce(new BrowserSignInRequiredError())
    render(() => <App />)
    const link = await screen.findByRole('link', { name: 'Sign in with Discord' })
    let routerHandled: boolean | null = null
    const stopPageLoad = (event: Event) => {
      routerHandled = event.defaultPrevented
      event.preventDefault()
    }
    window.addEventListener('click', stopPageLoad)
    try {
      fireEvent.click(link)
    } finally {
      window.removeEventListener('click', stopPageLoad)
    }
    flush()
    expect(routerHandled).toBe(false)
    expect(window.location.pathname).toBe('/web/session/session-web')
    expect(screen.getByText('Sign in to play')).toBeTruthy()
  })

  test.each(['/web', '/web/', '/web/unknown'])(
    'keeps %s on the browser screens while the website is closed',
    async path => {
      mocks.features.mockResolvedValue({ enabled: false })
      window.history.replaceState(null, '', path)
      render(() => <App />)
      await screen.findByText('Open a lobby from Discord')
      flush()
      expect(window.location.pathname).toBe(path)
      expect(screen.queryByText('Website overview')).toBeNull()
    },
  )

  test('returns a cancelled browser match to its channel lobby list', async () => {
    mocks.features.mockResolvedValue({ enabled: false })
    window.history.replaceState(null, '', '/web/session/session-web')
    render(() => <App />)
    await heading('Draft match-web')
    mocks.sockets.at(-1)!.change?.({
      type: 'session-state',
      snapshot: {
        session: {
          sessionId: 'session-web',
          matchId: 'match-web',
          phase: 'cancelled',
          mode: 'ffa',
          hostId: 'player-1',
          version: 9,
          participantCount: 2,
          targetSize: 2,
          closed: false,
          createdAt: 1,
          updatedAt: 2,
        },
        roster: [],
      },
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Browse lobbies' }))
    await waitFor(() => expect(window.location.pathname).toBe('/web/channel/channel-1'))
  })

  test('while the website is on, browser lobby sign-in uses the website account', async () => {
    window.history.replaceState(null, '', '/web/channel/channel-1')
    mocks.browserChannel.mockRejectedValueOnce(new BrowserSignInRequiredError())
    render(() => <App />)
    const link = await screen.findByRole('link', { name: 'Sign in with Discord' })
    expect(link.getAttribute('href')).toMatch(/^\/api\/account\/discord\?/)
    expect(new URL(link.getAttribute('href')!, window.location.origin).searchParams.get('redirectTo')).toBe(
      '/web/channel/channel-1',
    )
  })

  test('surfaces a rejected startup snapshot instead of staying on the connecting screen', async () => {
    mocks.launch.mockRejectedValueOnce(new Error('Synthetic request rejected'))
    render(() => <App />)
    await screen.findByText('Could not load your lobby. Try again.', {}, { timeout: 10_000 })
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Copy diagnostics' })).toBeTruthy()
    expect(screen.queryByText('Connecting to CivUp...')).toBeNull()
    expect(screen.queryByText('Synthetic request rejected')).toBeNull()
  }, 15_000)

  test('times out a hung startup snapshot and ignores its late response after retry', async () => {
    const pending = deferred<ActivityLaunchSnapshot>()
    const schedule = globalThis.setTimeout
    let expire!: () => void
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
      const timer = schedule(callback, delay, ...args)
      if (delay === 20_000) {
        expire = () => {
          clearTimeout(timer)
          if (typeof callback === 'function') callback(...args)
        }
      }
      return timer
    })
    mocks.launch.mockReturnValueOnce(pending.promise)
    render(() => <App />)
    await waitFor(() => expect(mocks.launch).toHaveBeenCalledTimes(1))
    expire()
    await screen.findByText('Could not load your lobby. Try again.')
    mocks.launch.mockResolvedValue(snapshot(matchSelection('new-match')))
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await heading('Draft new-match')
    pending.resolve(snapshot(matchSelection('late-match')))
    await pending.promise
    flush()
    expect(screen.queryByRole('heading', { name: 'Draft late-match' })).toBeNull()
    expect(screen.getByRole('heading', { name: 'Draft new-match' })).toBeTruthy()
  })

  test.each(['/', '/lobby/lobby-1', '/draft/match-1'])(
    'offers a retry when the initial lobby request fails at %s and opens the lobby after retrying',
    async path => {
      window.history.replaceState(null, '', path)
      const pendingRetry = deferred<Response>()
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(Response.json({ error: 'Database implementation details' }, { status: 503 }))
        .mockImplementationOnce(() => pendingRetry.promise)
      vi.stubGlobal('fetch', fetch)
      mocks.launch.mockImplementation(fetchActivityLaunchSnapshot)
      mocks.overviewOptions = [lobbySelection().option]
      expectedLaunchErrors.push([
        'Failed to fetch activity launch snapshot:',
        expect.objectContaining({ status: 503, message: 'Database implementation details' }),
      ])

      render(() => <App />)
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1), { timeout: 10000 })
      await screen.findByText('Could not load your lobby. Try again.')
      expect(screen.queryByText('Connecting to CivUp...')).toBeNull()
      expect(screen.queryByText('Database implementation details')).toBeNull()
      expect(mocks.watch).not.toHaveBeenCalled()
      expect(mocks.connect).not.toHaveBeenCalled()

      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
      expect(screen.getByText('Connecting to CivUp...')).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
      pendingRetry.resolve(Response.json(snapshot(lobbySelection())))

      await heading('Lobby lobby-1')
      expect(window.location.pathname).toBe('/lobby/lobby-1')
      expect(mocks.discord).toHaveBeenCalledTimes(1)
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        '/api/activity/launch/channel-1/player-1',
        '/api/activity/launch/channel-1/player-1',
      ])
      expect(mocks.watches.filter(watch => !watch.closed)).toHaveLength(1)
    },
  )

  test('keeps the launch error actionable when retrying also fails', async () => {
    const error = new TypeError('Network implementation details')
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(Response.json(snapshot(matchSelection())))
    vi.stubGlobal('fetch', fetch)
    mocks.launch.mockImplementation(fetchActivityLaunchSnapshot)
    expectedLaunchErrors.push(
      ['Failed to fetch activity launch snapshot:', error],
      ['Failed to fetch activity launch snapshot:', error],
    )

    render(() => <App />)
    await screen.findByRole('button', { name: 'Try again' })
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    await screen.findByText('Could not load your lobby. Try again.')
    expect(screen.queryByText('Network implementation details')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await heading('Draft match-1')
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(mocks.discord).toHaveBeenCalledTimes(1)
    expect(mocks.sockets.filter(socket => !socket.closed).map(socket => socket.id)).toEqual(['session-1'])
  })

  test.each([new Error('SDK implementation details'), 'Unexpected SDK response', null])(
    'shows a launch message instead of arbitrary Discord errors (%s)',
    async error => {
      expectedLaunchErrors.push(['Discord SDK setup failed:', error])
      mocks.discord.mockRejectedValue(error)
      render(() => <App />)
      await screen.findByText('Could not open the activity.')
      expect(screen.queryByText('Unknown error')).toBeNull()
      expect(mocks.launch).not.toHaveBeenCalled()
      expect(mocks.connect).not.toHaveBeenCalled()
    },
  )

  test('Retry after a failed launch keeps the address Discord opened the page from', async () => {
    const error = new Error('SDK implementation details')
    expectedLaunchErrors.push(['Discord SDK setup failed:', error])
    mocks.discord.mockRejectedValue(error)
    vi.spyOn(document, 'referrer', 'get').mockReturnValue('https://discord.example/')
    const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {})
    onTestFinished(() => sessionStorage.clear())
    render(() => <App />)
    fireEvent.click(await screen.findByRole('button', { name: /retry|try again/i }))
    expect(reload).toHaveBeenCalledTimes(1)
    expect(sessionStorage.getItem('civup.chunk-reload-referrer')).toBe('https://discord.example/')
  })

  test('instructs a player without a channel to open the activity from Discord', async () => {
    mocks.discord.mockResolvedValue({ identity, channelId: null })
    render(() => <App />)
    await screen.findByText('Open this activity from Discord.')
    expect(mocks.launch).not.toHaveBeenCalled()
    expect(mocks.connect).not.toHaveBeenCalled()
  })

  test.each([
    new Error('Browser implementation details'),
    'Unexpected browser response',
    new ApiError('Database driver details', 500, { error: 'Database driver details' }),
    new ApiError('Browser access is disabled', 500, { error: 'Browser access is disabled' }),
    new Error('Browser access is disabled'),
  ])('shows a launch message instead of arbitrary browser errors (%s)', async error => {
    window.history.replaceState(null, '', '/web/session/session-web')
    expectedLaunchErrors.push(['Browser app setup failed:', error])
    mocks.browserSession.mockRejectedValue(error)
    render(() => <App />)
    await screen.findByText('Could not open the activity.')
    expect(screen.queryByText(String(error))).toBeNull()
    expect(mocks.connect).not.toHaveBeenCalled()
  })

  test.each([
    [503, 'Browser access is disabled'],
    [403, 'This activity is only available in the configured Discord server'],
    [404, 'Session not found'],
  ])('shows deliberate browser validation to the player (%s)', async (status, message) => {
    window.history.replaceState(null, '', '/web/session/session-web')
    const error = new BrowserLaunchValidationError(message, status)
    expectedLaunchErrors.push(['Browser app setup failed:', error])
    mocks.browserSession.mockRejectedValue(error)
    render(() => <App />)
    await screen.findByText(message)
    expect(screen.queryByText('Could not open the activity.')).toBeNull()
    expect(mocks.connect).not.toHaveBeenCalled()
  })

  test('keeps the ended-session message without opening a socket', async () => {
    window.history.replaceState(null, '', '/web/session/session-web')
    mocks.browserSession.mockResolvedValue({
      identity,
      context: { status: 'ended', sessionId: 'session-web', matchId: 'match-web', phase: 'cancelled' },
    })
    render(() => <App />)
    await screen.findByText('This session has ended.')
    expect(mocks.connect).not.toHaveBeenCalled()
  })

  test('keeps the embedded shell and selected socket across child routes, then disposes for another surface', async () => {
    render(() => <App />)
    await heading('Draft match-1')
    const controller = mocks.controllers.at(-1)
    const selectedSocket = mocks.sockets.at(-1)!
    fireEvent.click(screen.getByRole('link', { name: 'Uploads' }))
    await heading('Uploads')
    expect(window.location.pathname).toBe('/uploads')
    expect(mocks.controllers.at(-1)).toBe(controller)
    expect(selectedSocket.closed).toBe(false)
    expect(mocks.discord).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('link', { name: 'Browser session' }))
    await heading('Draft match-web')
    expect(selectedSocket.closed).toBe(true)
    expect(mocks.controllers.at(-1)).not.toBe(controller)
    expect(mocks.sockets.filter(socket => !socket.closed).map(socket => socket.id)).toEqual(['session-web'])
    expect(mocks.browserSession).toHaveBeenCalledTimes(1)
    expect(mocks.resetDraft).toHaveBeenCalled()
  })

  test('keeps one browser shell while replacing selected session sockets', async () => {
    window.history.replaceState(null, '', '/web/session/session-web')
    mocks.browserSession.mockImplementation(async (id: string) => browserSession(matchSelection(`match-${id}`, id)))
    render(() => <App />)
    await heading('Draft match-session-web')
    const controller = mocks.controllers.at(-1)
    const selectedSocket = mocks.sockets.at(-1)!
    fireEvent.click(screen.getByRole('link', { name: 'Next session' }))
    await heading('Draft match-session-next')
    expect(mocks.controllers.at(-1)).toBe(controller)
    expect(selectedSocket.closed).toBe(true)
    expect(mocks.sockets.filter(socket => !socket.closed).map(socket => socket.id)).toEqual(['session-next'])
    expect(mocks.discord).not.toHaveBeenCalled()
    selectedSocket.change?.({
      type: 'session-started',
      lobbyId: 'session-web',
      matchId: 'stale-match',
      steamLobbyLink: null,
      sessionAccessToken: null,
      mode: 'ffa',
    })
    flush()
    expect(screen.getByRole('heading').textContent).toBe('Draft match-session-next')
    expect(mocks.sockets.filter(socket => !socket.closed).map(socket => socket.id)).toEqual(['session-next'])
  })

  test('signing out on /web clears selected sockets and rejects an in-flight bootstrap', async () => {
    window.history.replaceState(null, '', '/web/session/session-web')
    render(() => <App />)
    await heading('Draft match-web')
    const old = mocks.sockets.at(-1)!
    const pending = deferred<ReturnType<typeof browserSession>>()
    mocks.browserSession.mockReturnValue(pending.promise)
    mocks.account.mockReturnValue({ ...account(), accountId: 'replacement-account' })
    await refreshAccount()
    flush()
    await waitFor(() => expect(mocks.browserSession).toHaveBeenCalledTimes(2))
    expect(old.closed).toBe(true)
    mocks.browserSession.mockRejectedValue(new BrowserSignInRequiredError())
    mocks.account.mockReturnValue(null)
    await refreshAccount()
    flush()
    await screen.findByRole('link', { name: /Sign in with Discord/ })
    pending.resolve(browserSession(matchSelection('stale-match', 'stale-session')))
    await Promise.resolve()
    flush()
    expect(mocks.sockets.every(socket => socket.closed)).toBe(true)
    expect(mocks.authenticated).toHaveBeenLastCalledWith(null)
    expect(mocks.browserSession).toHaveBeenCalledTimes(3)
  })

  test('signing out of a /web channel closes its feed and ignores its queued updates', async () => {
    window.history.replaceState(null, '', '/web/channel/channel-1')
    render(() => <App />)
    await heading('Overview')
    await waitFor(() => expect(mocks.watches.filter(watch => !watch.closed)).toHaveLength(1))
    const old = mocks.watches.at(-1)!
    mocks.browserChannel.mockRejectedValue(new BrowserSignInRequiredError())
    mocks.account.mockReturnValue(null)
    await refreshAccount()
    flush()
    expect(old.closed).toBe(true)
    old.change({ type: 'overview', snapshot: { channelId: 'channel-1', options: [] } })
    flush()
    await screen.findByRole('link', { name: /Sign in with Discord/ })
    expect(mocks.watches.every(watch => watch.closed)).toBe(true)
    expect(mocks.sockets.every(socket => socket.closed)).toBe(true)
  })

  test('account replacement on /web reloads authority and never restores the former player', async () => {
    window.history.replaceState(null, '', '/web/session/session-web')
    render(() => <App />)
    await heading('Draft match-web')
    const old = mocks.sockets.at(-1)!
    const replacement = { userId: 'player-2', displayName: 'Second player', avatarUrl: null }
    mocks.browserSession.mockResolvedValue({
      ...browserSession(matchSelection('replacement-match', 'session-web')),
      identity: replacement,
    })
    mocks.account.mockReturnValue({
      accountId: 'account-2',
      playerId: replacement.userId,
      displayName: replacement.displayName,
      avatarUrl: null,
    })
    await refreshAccount()
    flush()
    await heading('Draft replacement-match')
    expect(old.closed).toBe(true)
    expect(mocks.authenticated).toHaveBeenLastCalledWith(replacement)
    expect(mocks.sockets.filter(socket => !socket.closed)).toHaveLength(1)
    old.change?.({
      type: 'session-started',
      lobbyId: 'session-web',
      matchId: 'stale-match',
      steamLobbyLink: null,
      sessionAccessToken: null,
      mode: 'ffa',
    })
    flush()
    expect(screen.getByRole('heading').textContent).toBe('Draft replacement-match')
  })

  test('keeps a browser session URL stable as the lobby starts its draft', async () => {
    const selection = lobbySelection()
    mocks.browserSession.mockResolvedValue({
      identity,
      context: { status: 'available', sessionId: 'lobby-1', matchId: null, phase: 'open', selection },
    })
    window.history.replaceState(null, '', '/web/session/lobby-1')
    render(() => <App />)
    await heading('Lobby lobby-1')
    expect(mocks.watches).toHaveLength(0)
    const controller = mocks.controllers.at(-1)
    const selectedSocket = mocks.sockets.at(-1)!
    selectedSocket.change?.({
      type: 'session-started',
      lobbyId: 'lobby-1',
      matchId: 'match-1',
      steamLobbyLink: null,
      sessionAccessToken: null,
      mode: 'ffa',
    })
    await heading('Draft match-1')
    expect(window.location.pathname).toBe('/web/session/lobby-1')
    expect(mocks.controllers.at(-1)).toBe(controller)
    expect(mocks.sockets.filter(socket => !socket.closed).map(socket => socket.id)).toEqual(['lobby-1'])
  })

  test('returns from browser overview to its session and disposes for practice', async () => {
    window.history.replaceState(null, '', '/web/session/session-web')
    render(() => <App />)
    await heading('Draft match-web')
    const controller = mocks.controllers.at(-1)
    const selectedSocket = mocks.sockets.at(-1)!
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }))
    await heading('Overview')
    expect(window.location.pathname).toBe('/web/channel/channel-1')
    expect(new URLSearchParams(window.location.search).get('returnTo')).toBe('/web/session/session-web')
    expect(mocks.controllers.at(-1)).toBe(controller)
    expect(selectedSocket.closed).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
    await heading('Draft match-web')
    expect(window.location.pathname).toBe('/web/session/session-web')
    expect(mocks.controllers.at(-1)).toBe(controller)
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }))
    await heading('Overview')
    fireEvent.click(screen.getByRole('button', { name: 'Practice' }))
    await heading('Practice')
    expect(new URLSearchParams(window.location.search).get('returnTo')).toBe(
      '/web/channel/channel-1?returnTo=%2Fweb%2Fsession%2Fsession-web',
    )
    expect(mocks.sockets.every(socket => socket.closed)).toBe(true)
    expect(mocks.watches.every(watch => watch.closed)).toBe(true)
  })

  test('the Discord overview stays open when the feed confirms a followed spectator match', async () => {
    // Leave the overview cache empty to simulate a fresh Activity.
    mocks.launch.mockResolvedValueOnce(snapshot(null))
    mocks.overviewOptions = []
    const first = render(() => <App />)
    await heading('Overview')
    first.unmount()

    const match = matchSelection('match-1', 'match-1')
    match.option = { ...match.option, status: 'completed', isHost: false, isMember: false }
    mocks.launch.mockResolvedValue(snapshot(match))
    window.history.replaceState(null, '', '/overview')
    const watch = mocks.watch.getMockImplementation()!
    mocks.watch.mockImplementation(() => ({ close: vi.fn(), reconnectIfDown: () => 'open' }))
    try {
      render(() => <App />)
      const overview = await screen.findByRole('heading', { name: 'Overview' })
      const launches = mocks.launch.mock.calls.length
      const watches = mocks.watch.mock.calls.length
      const feed = { channelId: 'channel-1', options: [{ ...match.option, hostId: 'host', memberPlayerIds: ['host'] }] }
      for (let i = 0; i < 3; i++) {
        mocks.watch.mock.calls.at(-1)![1].onStateChanged({ type: 'overview', snapshot: { ...feed } })
        flush()
        await Promise.resolve()
      }
      expect(mocks.watch).toHaveBeenCalledTimes(watches)
      expect(mocks.launch).toHaveBeenCalledTimes(launches)
      expect(screen.getByRole('heading')).toBe(overview)
      expect(mocks.sockets.every(socket => socket.closed)).toBe(true)
      fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
      await heading('Draft match-1')
    } finally {
      mocks.watch.mockImplementation(watch)
    }
  })

  test.each(['focus', 'visibility'])(
    'rapid %s changes stop reopening the Discord feed until the overview settles',
    async trigger => {
      const match = matchSelection()
      mocks.overviewOptions = [match.option]
      mocks.launch.mockResolvedValue(snapshot(match))
      const { unmount } = render(() => <App />)
      await heading('Draft match-1')
      fireEvent.click(screen.getByRole('button', { name: 'Overview' }))
      const overview = await screen.findByRole('heading', { name: 'Overview' })
      const visibility = vi.spyOn(document, 'visibilityState', 'get')
      const hide = () => {
        visibility.mockReturnValue('hidden')
        document.dispatchEvent(new Event('visibilitychange'))
      }
      const show = () => {
        if (trigger === 'focus') {
          window.dispatchEvent(new Event('focus'))
        } else {
          visibility.mockReturnValue('visible')
          document.dispatchEvent(new Event('visibilitychange'))
        }
      }

      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
      try {
        hide()
        for (let i = 0; i < 169; i++) {
          show()
          await vi.advanceTimersByTimeAsync(115)
          if (trigger === 'focus') window.dispatchEvent(new Event('blur'))
          else hide()
          await vi.advanceTimersByTimeAsync(i % 2 === 0 ? 430 : 530)
        }
        expect(mocks.watch).toHaveBeenCalledTimes(2)
        expect(mocks.launch.mock.calls.length).toBeLessThanOrEqual(12)
        expect(mocks.sockets).toHaveLength(1)
        expect(mocks.watches.every(watch => watch.closed)).toBe(true)
        show()
        await vi.advanceTimersByTimeAsync(499)
        expect(mocks.watch).toHaveBeenCalledTimes(2)
        await vi.advanceTimersByTimeAsync(1)
        expect(mocks.watches.filter(watch => !watch.closed)).toHaveLength(1)
        expect(screen.getByRole('heading')).toBe(overview)
        hide()
        show()
        await vi.advanceTimersByTimeAsync(1_999)
        expect(mocks.watch).toHaveBeenCalledTimes(3)
        await vi.advanceTimersByTimeAsync(1)
        expect(mocks.watch).toHaveBeenCalledTimes(4)
        hide()
        show()
        await vi.advanceTimersByTimeAsync(7_999)
        expect(mocks.watch).toHaveBeenCalledTimes(4)
        unmount()
        await vi.advanceTimersByTimeAsync(30_000)
        expect(mocks.watch).toHaveBeenCalledTimes(4)
      } finally {
        vi.useRealTimers()
      }
    },
  )

  test('shows the fresh overview before a delayed feed opens', async () => {
    render(() => <App />)
    await heading('Draft match-1')
    for (let i = 0; i < 2; i++) {
      const launches = mocks.launch.mock.calls.length
      fireEvent.click(screen.getByRole('button', { name: 'Overview' }))
      await heading('Overview')
      expect(mocks.launch).toHaveBeenCalledTimes(launches + 1)
      fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
      await heading('Draft match-1')
    }

    const fresh = deferred<ActivityLaunchSnapshot>()
    mocks.launch.mockReturnValueOnce(fresh.promise)
    const launches = mocks.launch.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }))
    await heading('Overview')
    expect(mocks.watch).toHaveBeenCalledTimes(2)
    fresh.resolve({ selection: null, options: [lobbySelection().option] })
    await fresh.promise
    flush()
    expect(
      mocks.controllers
        .at(-1)!
        .availableTargets()
        .map(option => option.id),
    ).toEqual(['lobby-1'])
    expect(mocks.launch).toHaveBeenCalledTimes(launches + 1)
    expect(mocks.watch).toHaveBeenCalledTimes(2)
  })

  test('preserves overview, browser back, and explicit resume guards', async () => {
    render(() => <App />)
    await heading('Draft match-1')
    const controller = mocks.controllers.at(-1)
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }))
    await heading('Overview')
    expect(window.location.pathname).toBe('/overview')
    expect(mocks.sockets.every(socket => socket.closed)).toBe(true)
    expect(mocks.watches.filter(watch => !watch.closed)).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await waitFor(() => expect(window.location.pathname).toBe('/draft/match-1'))
    await heading('Draft match-1')
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }))
    await heading('Overview')
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
    await heading('Draft match-1')
    expect(mocks.controllers.at(-1)).toBe(controller)
    expect(mocks.sockets.filter(socket => !socket.closed)).toHaveLength(1)
    expect(mocks.watches.every(watch => watch.closed)).toBe(true)
  })

  const useRetryClock = () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    onTestFinished(() => void vi.useRealTimers())
  }
  const failedSelection = (status = 500) => ({ ok: false, error: 'Try again.', status })
  const elapse = async (seconds: number) => {
    await vi.advanceTimersByTimeAsync(seconds * 1000)
    flush()
  }
  const offerLobby = () => {
    const selection = lobbySelection()
    mocks.overviewOptions = [selection.option]
    mocks.launch.mockResolvedValue({ selection: null, options: [selection.option] })
    return selection
  }
  const hidePage = () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    visibility.mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    flush()
    return () => {
      visibility.mockReturnValue('visible')
      document.dispatchEvent(new Event('visibilitychange'))
      flush()
    }
  }

  test('a player is taken into their lobby once the bot works again after 3 seconds', async () => {
    useRetryClock()
    const selection = offerLobby()
    const recoversAt = Date.now() + 3000
    mocks.select.mockImplementation(async () =>
      Date.now() < recoversAt ? failedSelection() : { ok: true, snapshot: snapshot(selection) },
    )
    render(() => <App />)
    await heading('Overview')
    await elapse(8)
    await heading('Lobby lobby-1')
    expect(mocks.select.mock.calls.length).toBeLessThanOrEqual(4)
  })

  test('automatic joins that keep failing back off to one every 30 seconds without stopping', async () => {
    useRetryClock()
    const { option } = offerLobby()
    mocks.select.mockResolvedValue(failedSelection())
    render(() => <App />)
    await heading('Overview')
    await waitFor(() => expect(mocks.select).toHaveBeenCalledTimes(1))
    await elapse(0.5)
    mocks.watches.at(-1)!.change({
      type: 'overview',
      snapshot: { channelId: 'channel-1', options: [{ ...option, hostId: 'player-1', memberPlayerIds: ['player-1'] }] },
    })
    window.dispatchEvent(new Event('focus'))
    flush()
    expect(mocks.select).toHaveBeenCalledTimes(1)
    await elapse(55)
    expect(mocks.select).toHaveBeenCalledTimes(6)
    await elapse(10)
    expect(mocks.select).toHaveBeenCalledTimes(7)
    await elapse(30)
    expect(mocks.select).toHaveBeenCalledTimes(8)
  })

  test('a lobby that has closed by the time its retry is due is not joined', async () => {
    useRetryClock()
    offerLobby()
    mocks.select.mockResolvedValue(failedSelection())
    render(() => <App />)
    await heading('Overview')
    await waitFor(() => expect(mocks.select).toHaveBeenCalledTimes(1))
    await elapse(0.1)
    mocks.watches.at(-1)!.change({ type: 'overview', snapshot: { channelId: 'channel-1', options: [] } })
    await elapse(60)
    expect(mocks.select).toHaveBeenCalledTimes(1)
  })

  test('a lobby the player cannot join is not tried again', async () => {
    useRetryClock()
    offerLobby()
    mocks.select.mockResolvedValue(failedSelection(409))
    render(() => <App />)
    await heading('Overview')
    await elapse(120)
    expect(mocks.select).toHaveBeenCalledTimes(1)
  })

  test('a hidden page waits for nothing and tries again as soon as it is shown', async () => {
    useRetryClock()
    const selection = offerLobby()
    mocks.select.mockResolvedValue(failedSelection())
    render(() => <App />)
    await heading('Overview')
    await waitFor(() => expect(mocks.select).toHaveBeenCalledTimes(1))
    await elapse(17)
    expect(mocks.select).toHaveBeenCalledTimes(5)
    const showPage = hidePage()
    const fetches = mocks.launch.mock.calls.length
    await elapse(120)
    expect(mocks.select).toHaveBeenCalledTimes(5)
    expect(mocks.launch).toHaveBeenCalledTimes(fetches)
    mocks.select.mockResolvedValue({ ok: true, snapshot: snapshot(selection) })
    showPage()
    await heading('Lobby lobby-1')
  })

  test('Reconnect tries a failed automatic join at once', async () => {
    useRetryClock()
    const selection = offerLobby()
    mocks.select.mockResolvedValue(failedSelection())
    render(() => <App />)
    await heading('Overview')
    await waitFor(() => expect(mocks.select).toHaveBeenCalledTimes(1))
    await elapse(17)
    mocks.select.mockResolvedValue({ ok: true, snapshot: snapshot(selection) })
    mocks.controllers.at(-1)!.reconnect!()
    await heading('Lobby lobby-1')
    expect(mocks.select).toHaveBeenCalledTimes(6)
  })

  test('a failed automatic join does not override what the player picks next', async () => {
    useRetryClock()
    const { option } = offerLobby()
    const other = { ...option, id: 'lobby-2', lobbyId: 'lobby-2' }
    const feed = [option, other].map(entry => ({ ...entry, hostId: 'player-1', memberPlayerIds: ['player-1'] }))
    mocks.overviewOptions = [option, other]
    mocks.launch.mockResolvedValue({ selection: null, options: [option, other] })
    mocks.select.mockResolvedValueOnce(failedSelection()).mockImplementation(() => new Promise(() => {}))
    render(() => <App />)
    await heading('Overview')
    await waitFor(() => expect(mocks.select).toHaveBeenCalledTimes(1))
    await elapse(0.1)
    void mocks.controllers.at(-1)!.handleTargetSelection(other)
    mocks.watches.at(-1)!.change({ type: 'overview', snapshot: { channelId: 'channel-1', options: feed } })
    await elapse(40)
    expect(mocks.select.mock.calls.map(call => call[2].id)).toEqual(['lobby-1', 'lobby-2'])
  })

  const startDraftFromLobby = async (options: { lobbyClosed: boolean }) => {
    useRetryClock()
    const lobby = lobbySelection()
    const match = matchSelection('match-1', 'lobby-1')
    mocks.launch.mockResolvedValue(snapshot(lobby))
    mocks.overviewOptions = [lobby.option]
    mocks.select.mockResolvedValueOnce(failedSelection()).mockResolvedValue({ ok: true, snapshot: snapshot(match) })
    render(() => <App />)
    await heading('Lobby lobby-1')
    await waitFor(() => expect(mocks.watches).toHaveLength(1))
    const watch = mocks.watches.at(-1)!
    mocks.launch.mockResolvedValue({ selection: null, options: [match.option] })
    if (options.lobbyClosed) {
      mocks.reset()
      watch.change({ type: 'lobby', lobbyId: 'lobby-1', snapshot: null })
    }
    watch.change({
      type: 'overview',
      snapshot: {
        channelId: 'channel-1',
        options: [{ ...match.option, hostId: 'player-1', memberPlayerIds: ['player-1'] }],
      },
    })
    flush()
    await waitFor(() => expect(mocks.select).toHaveBeenCalledTimes(1))
    await elapse(0.1)
  }

  test.each([false, true])('a draft that failed to open is retried, lobby closed: %s', async lobbyClosed => {
    await startDraftFromLobby({ lobbyClosed })
    await elapse(3)
    await heading('Draft match-1')
    expect(mocks.select).toHaveBeenCalledTimes(2)
  })

  test('an overview the player opened stays open when a retry is due', async () => {
    await startDraftFromLobby({ lobbyClosed: false })
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }))
    await heading('Overview')
    await elapse(60)
    await heading('Overview')
    expect(window.location.pathname).toBe('/overview')
    expect(mocks.select).toHaveBeenCalledTimes(1)
  })

  test('a match that starts while the player waits on the overview opens once', async () => {
    const selection = matchSelection()
    let selected = false
    mocks.launch.mockImplementation(async () =>
      selected ? snapshot(selection) : { selection: null, options: [selection.option] },
    )
    mocks.select.mockImplementation(async () => {
      selected = true
      return { ok: true, snapshot: snapshot(selection) }
    })
    // A loop here never yields to timers, so the feed stops answering instead of hanging the run.
    const watchImpl = mocks.watch.getMockImplementation()!
    mocks.watch.mockImplementation((target: unknown, options: unknown) =>
      mocks.watch.mock.calls.length > 5
        ? { close: () => {}, reconnectIfDown: () => 'open' }
        : watchImpl(target, options),
    )
    onTestFinished(() => void mocks.watch.mockImplementation(watchImpl))

    render(() => <App />)
    await waitFor(() => expect(window.location.pathname).toBe(`/draft/${selection.matchId}`))
    await new Promise(resolve => setTimeout(resolve, 100))

    expect(mocks.watch).toHaveBeenCalledTimes(1)
    expect(mocks.select).toHaveBeenCalledTimes(1)
    expect(mocks.launch).toHaveBeenCalledTimes(1)
  })

  test('moves a lobby into its draft without recreating the shell', async () => {
    mocks.launch.mockResolvedValue(snapshot(lobbySelection()))
    mocks.overviewOptions = [lobbySelection().option]
    render(() => <App />)
    await heading('Lobby lobby-1')
    const controller = mocks.controllers.at(-1)
    const watch = mocks.watches.at(-1)!
    fireEvent.click(screen.getByRole('button', { name: 'Start' }))
    await heading('Draft match-1')
    expect(window.location.pathname).toBe('/draft/match-1')
    expect(mocks.controllers.at(-1)).toBe(controller)
    expect(watch.closed).toBe(true)
    expect(mocks.sockets.filter(socket => !socket.closed).map(socket => socket.id)).toEqual(['lobby-1'])
  })

  test('an embedded waiting lobby retains one authorized selected feed for venue changes before any voice click', async () => {
    const selection = lobbySelection()
    mocks.launch.mockResolvedValue(snapshot(selection))
    mocks.overviewOptions = [selection.option]
    const get = mocks.get.getMockImplementation()!
    mocks.get.mockImplementation((path: string, options: RequestInit) => {
      const view = voiceViewForPath(path)
      return view ? Promise.resolve({ ...view, canManage: true }) : get(path, options)
    })
    render(() => <App />)
    await heading('Lobby lobby-1')
    await screen.findAllByText('Voice off')
    const socket = mocks.sockets.at(-1)!
    const watch = mocks.watches.at(-1)!
    expect(mocks.connect).toHaveBeenCalledTimes(1)
    expect(mocks.connect.mock.calls[0]?.slice(1, 3)).toEqual(['lobby-1', null])
    const view = { ...voiceViewForPath('/api/sessions/lobby-1/voice')!, canManage: true }
    socket.change?.({
      type: 'voice-state',
      voice: {
        ...view,
        revision: 1,
        venue: { kind: 'external', rooms: [{ key: 'all', url: 'https://example.com/voice-one' }] },
      },
    })
    await waitFor(() => expect(screen.getByLabelText('All')).toHaveProperty('value', 'https://example.com/voice-one'))
    watch.change({ type: 'lobby', lobbyId: 'lobby-1', snapshot: { ...selection.lobby, revision: 2 } })
    flush()
    expect(mocks.connect).toHaveBeenCalledTimes(1)
    expect(socket.closed).toBe(false)
    socket.change?.({
      type: 'voice-state',
      voice: {
        ...view,
        revision: 2,
        venue: { kind: 'external', rooms: [{ key: 'all', url: 'https://example.com/voice-two' }] },
      },
    })
    await waitFor(() => expect(screen.getByLabelText('All')).toHaveProperty('value', 'https://example.com/voice-two'))
    expect(mocks.post).not.toHaveBeenCalled()
    expect(mocks.get.mock.calls.filter(([path]) => String(path).endsWith('/voice'))).toHaveLength(1)
    expect(mocks.sockets.filter(current => !current.closed)).toHaveLength(1)
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    visibility.mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(socket.closed).toBe(true)
    // Discord shows the Activity again in a later task, after the disconnect has settled.
    flush()
    visibility.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    await waitFor(() => expect(mocks.sockets.filter(current => !current.closed)).toHaveLength(1))
    expect(mocks.connect).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }))
    await heading('Overview')
    expect(mocks.sockets.every(current => current.closed)).toBe(true)
  })

  test('a terminal waiting-lobby update closes its feed and cannot reopen it through a stale watch update', async () => {
    const selection = lobbySelection()
    mocks.launch.mockResolvedValue(snapshot(selection))
    mocks.overviewOptions = [selection.option]
    render(() => <App />)
    await heading('Lobby lobby-1')
    const socket = mocks.sockets.at(-1)!
    const watch = mocks.watches.at(-1)!
    socket.change?.({
      type: 'session-state',
      snapshot: {
        session: {
          sessionId: 'lobby-1',
          matchId: null,
          phase: 'cancelled',
          mode: 'ffa',
          hostId: 'player-1',
          version: 3,
          participantCount: 1,
          targetSize: 2,
          closed: false,
          createdAt: 1,
          updatedAt: 2,
        },
        roster: [{ playerId: 'player-1', displayName: 'Player', avatarUrl: null, slotIndex: 0 }],
      },
    })
    await heading('Overview')
    expect(socket.closed).toBe(true)
    const connections = mocks.connect.mock.calls.length
    watch.change({ type: 'lobby', lobbyId: 'lobby-1', snapshot: { ...selection.lobby, revision: 4 } })
    flush()
    expect(mocks.connect).toHaveBeenCalledTimes(connections)
    expect(mocks.sockets.every(current => current.closed)).toBe(true)
  })

  test('rejects a launch response that arrives after practice disposes the embedded shell', async () => {
    const pending = deferred<ActivityLaunchSnapshot>()
    window.history.replaceState(null, '', '/overview')
    mocks.launch.mockResolvedValue(snapshot(null))
    mocks.overviewOptions = []
    render(() => <App />)
    await heading('Overview')
    // Finish the initial refresh before requesting an independent background refresh.
    await new Promise(resolve => setTimeout(resolve, 0))
    mocks.launch.mockImplementation(() => pending.promise)
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }))
    await waitFor(() => expect(mocks.launch).toHaveBeenCalledTimes(2))
    const watch = mocks.watches.at(-1)!
    fireEvent.click(screen.getByRole('button', { name: 'Practice' }))
    await heading('Practice')
    expect(watch.closed).toBe(true)
    const connections = mocks.connect.mock.calls.length
    pending.resolve(snapshot(matchSelection('stale-match')))
    await pending.promise
    flush()
    expect(window.location.pathname).toBe('/practice/great-people')
    expect(mocks.connect).toHaveBeenCalledTimes(connections)
    expect(mocks.sockets.every(socket => socket.closed)).toBe(true)
    watch.change({ type: 'overview', snapshot: { channelId: 'channel-1', options: [] } })
    flush()
    expect(window.location.pathname).toBe('/practice/great-people')
    expect(mocks.connect).toHaveBeenCalledTimes(connections)
  })

  test('rejects a browser refresh overtaken by a newer selected-session update', async () => {
    window.history.replaceState(null, '', '/web/session/session-web')
    render(() => <App />)
    await heading('Draft match-web')
    const pending = deferred<ReturnType<typeof browserSession>>()
    mocks.browserSession.mockImplementation(() => pending.promise)
    mocks.setConnectionStatus('error')
    flush()
    await waitFor(() => expect(mocks.browserSession).toHaveBeenCalledTimes(2))
    mocks.sockets.at(-1)!.change?.({
      type: 'session-started',
      lobbyId: 'session-web',
      matchId: 'match-new',
      steamLobbyLink: null,
      sessionAccessToken: null,
      mode: 'ffa',
    })
    await heading('Draft match-new')
    pending.resolve(browserSession())
    await pending.promise
    flush()
    expect(window.location.pathname).toBe('/web/session/session-web')
    expect(screen.getByRole('heading').textContent).toBe('Draft match-new')
    expect(mocks.connect).toHaveBeenCalledTimes(2)
  })

  test('does not let an old session refresh block refreshing the next session', async () => {
    window.history.replaceState(null, '', '/web/session/session-web')
    render(() => <App />)
    await heading('Draft match-web')
    const pending = deferred<ReturnType<typeof browserSession>>()
    mocks.browserSession.mockImplementation((id: string) =>
      id === 'session-web' ? pending.promise : Promise.resolve(browserSession(matchSelection('match-next', id))),
    )
    mocks.setConnectionStatus('error')
    flush()
    await waitFor(() => expect(mocks.browserSession).toHaveBeenCalledTimes(2))
    fireEvent.click(screen.getByRole('link', { name: 'Next session' }))
    await heading('Draft match-next')
    mocks.setConnectionStatus('error')
    flush()
    await waitFor(() => expect(mocks.browserSession).toHaveBeenCalledTimes(4))
    pending.resolve(browserSession())
    await pending.promise
    flush()
    expect(window.location.pathname).toBe('/web/session/session-next')
    expect(screen.getByRole('heading').textContent).toBe('Draft match-next')
    expect(mocks.sockets.filter(socket => !socket.closed).map(socket => socket.id)).toEqual(['session-next'])
  })

  test.each(['/', '/web/session/session-web'])(
    'closes hidden session sockets and reconnects only while mounted at %s',
    async path => {
      window.history.replaceState(null, '', path)
      const { unmount } = render(() => <App />)
      const name = path === '/' ? 'Draft match-1' : 'Draft match-web'
      await heading(name)
      const selectedSocket = mocks.sockets.at(-1)!
      const visibility = vi.spyOn(document, 'visibilityState', 'get')
      visibility.mockReturnValue('hidden')
      document.dispatchEvent(new Event('visibilitychange'))
      flush()
      expect(selectedSocket.closed).toBe(true)
      expect(screen.getByRole('heading').textContent).toBe(name)
      expect(mocks.sockets.every(socket => socket.closed)).toBe(true)
      visibility.mockReturnValue('visible')
      document.dispatchEvent(new Event('visibilitychange'))
      await waitFor(() => expect(mocks.sockets.filter(socket => !socket.closed)).toHaveLength(1))
      expect(mocks.sockets.at(-1)).not.toBe(selectedSocket)
      unmount()
      const connections = mocks.connect.mock.calls.length
      document.dispatchEvent(new Event('visibilitychange'))
      flush()
      expect(mocks.connect).toHaveBeenCalledTimes(connections)
    },
  )

  test.each(['active', 'reported'] as const)(
    'reconnects retained %s sessions after hiding a completed draft',
    async phase => {
      window.history.replaceState(null, '', '/web/session/session-web')
      render(() => <App />)
      await heading('Draft match-web')
      const socket = mocks.sockets.at(-1)!
      socket.change?.({
        type: 'session-state',
        snapshot: {
          session: {
            sessionId: 'session-web',
            matchId: 'match-web',
            phase,
            mode: '1v1',
            hostId: 'user-1',
            version: 9,
            participantCount: 1,
            targetSize: 2,
            closed: false,
            createdAt: 1,
            updatedAt: 2,
          },
          roster: [{ playerId: 'user-1', displayName: 'Player', avatarUrl: null, slotIndex: 0 }],
          terminalPending: phase === 'reported',
        },
      })
      mocks.completeDraft()
      flush()
      const visibility = vi.spyOn(document, 'visibilityState', 'get')
      visibility.mockReturnValue('hidden')
      document.dispatchEvent(new Event('visibilitychange'))
      flush()
      expect(socket.closed).toBe(true)
      const connects = mocks.connect.mock.calls.length
      visibility.mockReturnValue('visible')
      document.dispatchEvent(new Event('visibilitychange'))
      await waitFor(() => expect(mocks.sockets.filter(value => !value.closed)).toHaveLength(1))
      expect(mocks.connect).toHaveBeenCalledTimes(connects + 1)
      expect(mocks.sockets.at(-1)!.id).toBe('session-web')
    },
  )

  test('stops a hidden channel watch, recreates it on return, and ignores its old callbacks', async () => {
    window.history.replaceState(null, '', '/web/channel/channel-1')
    mocks.overviewOptions = []
    const { unmount } = render(() => <App />)
    await heading('Overview')
    await waitFor(() => expect(mocks.watches).toHaveLength(1))
    const initialWatch = mocks.watches[0]!
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    visibility.mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    flush()
    expect(initialWatch.closed).toBe(true)
    visibility.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    await waitFor(() => expect(mocks.watches.filter(watch => !watch.closed)).toHaveLength(1))
    expect(mocks.watches.at(-1)).not.toBe(initialWatch)
    initialWatch.change({ type: 'overview', snapshot: null })
    flush()
    expect(screen.getByRole('heading').textContent).toBe('Overview')
    expect(mocks.sockets).toHaveLength(0)
    unmount()
    const watches = mocks.watches.length
    document.dispatchEvent(new Event('visibilitychange'))
    flush()
    expect(mocks.watches).toHaveLength(watches)
  })

  test('rejects an old browser bootstrap after navigating to another session', async () => {
    const pending = deferred<ReturnType<typeof browserSession>>()
    mocks.browserSession.mockImplementation((id: string) =>
      id === 'session-web' ? pending.promise : Promise.resolve(browserSession(matchSelection('match-next', id))),
    )
    window.history.replaceState(null, '', '/web/session/session-web')
    const { container } = render(() => <App />)
    await waitFor(() => expect(mocks.browserSession).toHaveBeenCalledWith('session-web'))
    const link = document.createElement('a')
    link.href = '/web/session/session-next'
    link.setAttribute('noscroll', '')
    container.appendChild(link)
    fireEvent.click(link, { button: 0 })
    await heading('Draft match-next')
    pending.resolve(browserSession())
    await pending.promise
    flush()
    expect(window.location.pathname).toBe('/web/session/session-next')
    expect(mocks.sockets.filter(socket => !socket.closed).map(socket => socket.id)).toEqual(['session-next'])
    expect(mocks.connect).not.toHaveBeenCalledWith(
      expect.anything(),
      'session-web',
      expect.anything(),
      expect.anything(),
    )
  })

  test('ignores Discord authentication completed after unmount', async () => {
    const pending = deferred<{ identity: ActivityIdentity; channelId: string }>()
    mocks.discord.mockImplementation(() => pending.promise)
    const { unmount } = render(() => <App />)
    await waitFor(() => expect(mocks.discord).toHaveBeenCalled())
    unmount()
    pending.resolve({ identity, channelId: 'channel-1' })
    await pending.promise
    flush()
    expect(mocks.authenticated).not.toHaveBeenCalled()
    expect(mocks.launch).not.toHaveBeenCalled()
    expect(mocks.connect).not.toHaveBeenCalled()
  })

  test('retains the current explicit path, optional practice param, and wildcard patterns', () => {
    const cases = [
      ['/', ''],
      ['/overview', '/overview'],
      ['/uploads', '/uploads'],
      ['/lobby/lobby-1', '/lobby/:lobbyId'],
      ['/draft/match-1', '/draft/:matchId'],
      ['/web/channel/channel-1', '/web/channel/:channelId'],
      ['/web/session/session-1', '/web/session/:sessionId'],
      ['/practice', '/practice'],
      ['/practice/great-people', '/practice/:game'],
    ] as const
    for (const [path, pattern] of cases) expect(ActivityRouter.match(path).at(-1)?.pattern).toBe(pattern)
    expect(ActivityRouter.match('/unknown/path').at(-1)?.pattern).toBe('/*all')
  })

  test('redirects unknown paths into the embedded overview', async () => {
    window.history.replaceState(null, '', '/unknown/path')
    render(() => <App />)
    await heading('Overview')
    expect(window.location.pathname).toBe('/overview')
    expect(mocks.discord).toHaveBeenCalledTimes(1)
    expect(mocks.browserSession).not.toHaveBeenCalled()
  })
})
