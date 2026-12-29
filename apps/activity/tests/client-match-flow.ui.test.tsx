import type { RecordingApprovalBody } from '../src/client/client/game-recording-setup'
import type { SelectedMatch } from '../src/client/client/match-controller'
import type { SelectedSessionStateChange } from '../src/client/stores/connection-store'
import type { ParentProps } from 'solid-js'
import { createRouter } from '@solidjs/router'
import { cleanup, screen, waitFor, within } from '@solidjs/testing-library'
import userEvent from '@testing-library/user-event'
import { flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ApiError } from '@civup/utils'
import { emptyGameSettings } from '../src/client/client/GameSettingsPanel'
import { createLobby } from './lobby-create-fixtures'
import { installTestRecordingWebLocks } from './recording-journal-lock'
import { createCompleteDraftState, createLobbySnapshot, renderUi as render } from './ui-fixtures'
import { voiceViewForPath } from './voice-fixtures'
import '@testing-library/jest-dom/vitest'

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  signedIn: true,
  desktop: false,
}))
vi.mock('../src/client/client/ScoutingProvider', () => import('./scouting-off'))
vi.mock('../src/client/lib/activity-request', async original => ({
  ...(await original<typeof import('../src/client/lib/activity-request')>()),
  activityApiGet: mocks.get,
  activityApiPost: mocks.post,
  activityFetch: async (path: string) => {
    if (path.endsWith('/fill-test')) return Response.json({ available: false })
    throw new Error(`Unexpected test fetch: ${path}`)
  },
}))
vi.mock('../src/client/client/account', () => ({
  initializeAccount: vi.fn(async () => () => {}),
  account: () =>
    mocks.signedIn
      ? {
          accountId: 'account-1',
          playerId: 'host-1',
          discordId: 'host-1',
          displayName: 'Host',
          avatarUrl: null,
          steamId: null,
          isModerator: false,
        }
      : null,
  accountBusy: () => false,
  accountConfigured: () => true,
  accountFailed: () => false,
  beginAccount: vi.fn(),
  refreshAccount: vi.fn(),
  cancelAccount: vi.fn(),
  endAccount: vi.fn(),
}))
vi.mock('../src/client/platform/desktop-platform', () => ({ isDesktop: () => mocks.desktop, isEmbedded: () => false }))
vi.mock('../src/client/client/SocialPanel', () => ({ SocialRuntime: () => null }))
vi.mock('../src/client/client/MatchChat', () => ({ MatchChat: () => null }))
vi.mock('../src/client/stores/connection-store', async original => ({
  ...(await original<typeof import('../src/client/stores/connection-store')>()),
  connectToSession: mocks.connect,
  disconnect: mocks.disconnect,
}))

const { default: HomePage } = await import('../src/client/client/HomePage')
const { default: OverviewPage } = await import('../src/client/client/OverviewPage')
const { default: LiveMatchPage } = await import('../src/client/client/LiveMatchPage')
const { MatchProvider } = await import('../src/client/client/MatchProvider')
const { default: MatchMiniView } = await import('../src/client/client/MatchMiniView')
const { initDraft, resetDraft } = await import('../src/client/stores/draft-store')
const { setConnectionStatus } = await import('../src/client/stores/connection-store')
const { clearResultSelections, selectWinningTeam, resultSelectionsLocked } =
  await import('../src/client/stores/ui-store')
const Router = createRouter({
  routes: [
    {
      path: '/',
      component: (props: ParentProps) => (
        <MatchProvider>
          <MatchMiniView />
          {props.children}
        </MatchProvider>
      ),
      children: [
        { path: '/', component: HomePage },
        { path: '/overview', component: OverviewPage },
        { path: '/match/:sessionId/:tab?', component: LiveMatchPage },
      ],
    },
  ],
})
let current: SelectedMatch
let observer: ((event: SelectedSessionStateChange) => void) | undefined

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), window.location.origin)
      if (url.pathname === '/api/public/statistics/matches') return Response.json({ items: [], nextCursor: null })
      if (url.pathname.startsWith('/api/public/statistics/players/'))
        return Response.json({ error: 'Player not found.' }, { status: 404 })
      throw new Error(`Unexpected public request: ${url.pathname}`)
    }),
  )
  mocks.signedIn = true
  mocks.desktop = false
  window.history.replaceState({}, '', '/')
  localStorage.clear()
  resetDraft()
  clearResultSelections()
  setConnectionStatus('disconnected')
  flush()
  const lobby = createLobbySnapshot({
    id: 'session-1',
    mode: '1v1',
    targetSize: 2,
    minPlayers: 2,
    entries: [
      { playerId: 'host-1', displayName: 'Host' },
      { playerId: 'guest-1', displayName: 'Guest' },
    ],
  })
  lobby.draftConfig.mapVoteEnabled = false
  lobby.draftConfig.permanentAlly = false
  current = {
    roster: [
      { playerId: 'host-1', displayName: 'Host', avatarUrl: null, slotIndex: 0 },
      { playerId: 'guest-1', displayName: 'Guest', avatarUrl: null, slotIndex: 1 },
    ],
    session: {
      sessionId: 'session-1',
      matchId: null,
      phase: 'open',
      mode: '1v1',
      hostId: 'host-1',
      version: 1,
      participantCount: 2,
      targetSize: 2,
      closed: false,
      gameSettings: emptyGameSettings(),
      createdAt: 1,
      updatedAt: 1,
    },
    lobby,
    socketPath: '/parties/session/session-1',
    sessionAccessToken: null,
  }
  mocks.get.mockReset().mockImplementation(async (path: string) => {
    const voice = voiceViewForPath(path)
    if (voice) return voice
    if (path.startsWith('/api/sessions?')) return { sessions: [current.session], nextCursor: null }
    if (path === '/api/sessions/session-1') return current
    if (path.startsWith('/api/lobby-ranks/')) return { options: [] }
    if (path.includes('fill-test-players')) return { available: false }
    throw new ApiError('Not found', 404)
  })
  mocks.post.mockReset().mockImplementation(async (path: string) => {
    if (path === '/api/sessions') return { session: current.session }
    if (path === '/api/lobby/1v1/start') {
      current = {
        ...current,
        lobby: null,
        session: { ...current.session, matchId: 'match-1', phase: 'draft', version: 2 },
      }
      observer?.({
        type: 'session-started',
        lobbyId: 'session-1',
        matchId: 'match-1',
        steamLobbyLink: null,
        sessionAccessToken: null,
        mode: '1v1',
      })
      initDraft(
        createCompleteDraftState({
          matchId: 'match-1',
          formatId: '1v1',
          seats: [
            { playerId: 'host-1', displayName: 'Host', team: 0 },
            { playerId: 'guest-1', displayName: 'Guest', team: 1 },
          ],
          picks: [
            { seatIndex: 0, civId: 'america-abraham-lincoln', stepIndex: 1 },
            { seatIndex: 1, civId: 'arabia-saladin-vizier', stepIndex: 1 },
          ],
        }),
        'live',
        'host-1',
        0,
        null,
        1,
        { bans: {}, picks: {} },
        null,
      )
      current = { ...current, session: { ...current.session, phase: 'active', version: 3 } }
      observer?.({ type: 'session-state', snapshot: { session: current.session, roster: current.roster } })
      return { matchId: 'match-1', sessionAccessToken: null }
    }
    if (path === '/api/match/match-1/report') {
      current = { ...current, session: { ...current.session, phase: 'reported', version: current.session.version + 1 } }
      return { ok: true }
    }
    throw new Error(`Unexpected test mutation: ${path}`)
  })
  mocks.connect.mockReset().mockImplementation((_target, _id, _token, options) => {
    observer = options.onStateChanged
    setConnectionStatus('connected')
  })
  mocks.disconnect.mockClear()
})
afterEach(() => {
  cleanup()
  resetDraft()
  flush()
  vi.restoreAllMocks()
})

test('guildless web creates a Normal lobby, uses real setup/start/report controls and retains one socket across navigation', async () => {
  const user = userEvent.setup()
  render(() => <Router />)
  await user.click(await screen.findByRole('link', { name: 'Create lobby' }))
  await createLobby(user, { mode: '1v1' })
  await screen.findByRole('button', { name: /start draft/i })
  expect(window.location.pathname).toBe('/match/session-1')
  expect(mocks.post).toHaveBeenCalledWith(
    '/api/sessions',
    expect.objectContaining({ mode: '1v1', gameSettings: expect.objectContaining({ playType: 'normal' }) }),
  )
  expect(mocks.connect).toHaveBeenCalledTimes(1)
  await user.click(screen.getByRole('button', { name: /lobby overview/i }))
  await screen.findByRole('button', { name: 'Create lobby' })
  await user.click(screen.getByRole('link', { name: /Open match/ }))
  await screen.findByRole('button', { name: /start draft/i })
  expect(mocks.connect).toHaveBeenCalledTimes(1)
  await user.click(screen.getByRole('button', { name: /start draft/i }))
  await user.click(await screen.findByRole('link', { name: 'Result' }))
  await screen.findByRole('button', { name: 'Report result' })
  // This is the same selection state used by the existing winner-card controls.
  selectWinningTeam(0)
  flush()
  await user.click(screen.getByRole('button', { name: 'Report result' }))
  await waitFor(() =>
    expect(mocks.post).toHaveBeenCalledWith(
      '/api/match/match-1/report',
      expect.objectContaining({ reporterId: 'host-1', placements: 'A' }),
    ),
  )
  await screen.findByText('Result reported')
  expect(mocks.connect).toHaveBeenCalledTimes(1)
  expect(mocks.get.mock.calls.some(([path]) => String(path).includes('channel'))).toBe(false)
  // The whole lobby flow runs here, which is slow on busy workers.
}, 15_000)

test('signed-out discovery offers explicit Discord sign-in and never starts a socket or request loop', async () => {
  mocks.signedIn = false
  const user = userEvent.setup()
  render(() => <Router />)
  await user.click(await screen.findByRole('link', { name: 'Create lobby' }))
  const signIn = await screen.findByRole('link', { name: 'Sign in with Discord' })
  expect(signIn.getAttribute('href')).toContain('redirectTo=%2F')
  expect(mocks.get).not.toHaveBeenCalled()
  expect(mocks.connect).not.toHaveBeenCalled()
})

test.each(['accepted', 'rejected'] as const)(
  'a deferred %s report keeps one locked editor and swap guard across tab changes',
  async outcome => {
    const user = userEvent.setup()
    const seats = [
      { playerId: 'host-1', displayName: 'Host', team: 0 },
      { playerId: 'guest-1', displayName: 'Guest', team: 1 },
      { playerId: 'teammate-1', displayName: 'Teammate', team: 0 },
      { playerId: 'opponent-1', displayName: 'Opponent', team: 1 },
    ]
    current = {
      ...current,
      lobby: null,
      session: {
        ...current.session,
        matchId: 'match-1',
        phase: 'swap',
        mode: '2v2',
        participantCount: 4,
        targetSize: 4,
      },
      roster: seats.map((seat, slotIndex) => ({ ...seat, slotIndex, avatarUrl: null })),
    }
    const ordinaryConnect = mocks.connect.getMockImplementation()!
    mocks.connect.mockImplementation((...args) => {
      ordinaryConnect(...args)
      initDraft(
        createCompleteDraftState({
          matchId: 'match-1',
          formatId: '2v2',
          seats,
          picks: ['america-abraham-lincoln', 'arabia-saladin-vizier', 'australia-john-curtin', 'aztec-montezuma'].map(
            (civId, seatIndex) => ({ civId, seatIndex, stepIndex: 1 }),
          ),
        }),
        'live',
        'host-1',
        0,
        null,
        1,
        { bans: {}, picks: {} },
        { completedSwaps: [] },
      )
    })
    let settle!: (response: { ok: boolean; error?: string }) => void
    const response = new Promise<{ ok: boolean; error?: string }>(resolve => {
      settle = resolve
    })
    const ordinaryPost = mocks.post.getMockImplementation()!
    mocks.post.mockImplementation((path: string, ...args) =>
      path === '/api/match/match-1/report' ? response : ordinaryPost(path, ...args),
    )
    const reports = () => mocks.post.mock.calls.filter(([path]) => path === '/api/match/match-1/report')
    window.history.replaceState({}, '', '/match/session-1/result')
    render(() => <Router />)
    await screen.findByRole('button', { name: 'Report result' })
    selectWinningTeam(0)
    flush()
    await user.click(screen.getByRole('button', { name: 'Report result' }))
    expect(reports()).toHaveLength(1)
    await user.click(screen.getByRole('link', { name: 'Draft' }))
    expect(resultSelectionsLocked()).toBe(true)
    expect(screen.queryByRole('button', { name: /Swap leaders/ })).toBeNull()
    await user.click(screen.getByRole('link', { name: 'Result' }))
    expect(screen.getAllByRole('button', { name: 'Reporting…' })).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Reporting…' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Reporting…' }))
    expect(reports()).toHaveLength(1)
    await user.click(screen.getByRole('link', { name: 'Draft' }))
    if (outcome === 'accepted') {
      current = { ...current, session: { ...current.session, phase: 'reported', version: current.session.version + 1 } }
      settle({ ok: true })
      await user.click(screen.getByRole('link', { name: 'Result' }))
      await screen.findByText('Result reported')
      await user.click(screen.getByRole('link', { name: 'Draft' }))
      expect(screen.queryByRole('button', { name: /Swap leaders/ })).toBeNull()
    } else {
      settle({ ok: false, error: 'Choose the winning team.' })
      await waitFor(() => expect(resultSelectionsLocked()).toBe(false))
      await user.click(screen.getByRole('link', { name: 'Result' }))
      expect(await screen.findByText('Choose the winning team.')).toBeVisible()
      expect(screen.getByRole('button', { name: 'Report result' })).toBeEnabled()
      await user.click(screen.getByRole('link', { name: 'Draft' }))
      expect(screen.getByRole('button', { name: 'Swap leaders Teammate' })).toBeVisible()
    }
    expect(reports()).toHaveLength(1)
  },
)

test('the real live page resolves a persisted match URL and renders its distinct canonical session', async () => {
  current = {
    ...current,
    lobby: null,
    session: { ...current.session, sessionId: 'canonical-live', matchId: 'persisted-live', phase: 'active' },
  }
  mocks.get.mockImplementation(async (path: string) => {
    if (path === '/api/sessions/canonical-live') return current
    throw new ApiError('Not found', 404)
  })
  const bootstrap = vi.fn(async (input: RequestInfo | URL) => {
    expect(String(input)).toBe('/api/browser/session/persisted-live')
    return Response.json({
      identity: { userId: 'host-1', displayName: 'Host', avatarUrl: null },
      context: {
        status: 'available',
        sessionId: 'canonical-live',
        matchId: 'persisted-live',
        phase: 'active',
        selection: {
          kind: 'match',
          matchId: 'persisted-live',
          lobbyId: 'canonical-live',
          steamLobbyLink: null,
          sessionAccessToken: null,
        },
      },
    })
  })
  vi.stubGlobal('fetch', bootstrap)
  window.history.replaceState({}, '', '/match/persisted-live')
  render(() => <Router />)
  await screen.findByRole('heading', { name: 'Host the game' })
  expect(bootstrap).toHaveBeenCalledTimes(1)
  expect(mocks.get).toHaveBeenCalledWith('/api/sessions/persisted-live')
  expect(mocks.get).toHaveBeenCalledWith('/api/sessions/canonical-live')
  expect(mocks.connect).toHaveBeenCalledTimes(1)
  expect(mocks.connect.mock.calls[0]?.[1]).toBe('canonical-live')
  expect(window.location.pathname).toBe('/match/persisted-live')
})

test('a guildless guest keeps one read-only lifecycle feed before joining through the existing seat controls', async () => {
  const user = userEvent.setup()
  current.session.hostId = 'guest-1'
  current.roster = [{ playerId: 'guest-1', displayName: 'Host', avatarUrl: null, slotIndex: 0 }]
  current.lobby!.hostId = 'guest-1'
  current.lobby!.entries = [{ playerId: 'guest-1', displayName: 'Host' }, null]
  current.session.participantCount = 1
  mocks.post.mockImplementation(async (path: string) => {
    if (path !== '/api/sessions/session-1/join') throw new Error(`Unexpected test mutation: ${path}`)
    current = {
      ...current,
      roster: [...current.roster, { playerId: 'host-1', displayName: 'Guest', avatarUrl: null, slotIndex: 1 }],
      session: { ...current.session, version: 2, participantCount: 2 },
      lobby: {
        ...current.lobby!,
        revision: 2,
        entries: [
          { playerId: 'guest-1', displayName: 'Host' },
          { playerId: 'host-1', displayName: 'Guest' },
        ],
      },
    }
    return { lobby: current.lobby, transferNotice: null }
  })
  window.history.replaceState({}, '', '/match/session-1')
  render(() => <Router />)
  await screen.findByRole('button', { name: /join lobby/i })
  expect(mocks.connect).toHaveBeenCalledTimes(1)
  expect(mocks.post).not.toHaveBeenCalled()
  expect(current.roster.some(member => member.playerId === 'host-1')).toBe(false)
  await user.click(screen.getByRole('button', { name: /join lobby/i }))
  const ready = await screen.findByRole('button', { name: 'Ready' })
  await within(ready.parentElement!).findByRole('button', { name: 'Leave lobby' })
  expect(mocks.post).toHaveBeenCalledWith('/api/sessions/session-1/join', { targetSlot: 1 })
  expect(mocks.connect).toHaveBeenCalledTimes(1)
})

function prepareActiveRecording() {
  current = {
    ...current,
    lobby: null,
    session: { ...current.session, matchId: 'match-1', phase: 'active', version: 8 },
  }
  const initializeDraft = () =>
    initDraft(
      createCompleteDraftState({
        matchId: 'match-1',
        formatId: '1v1',
        seats: [
          { playerId: 'host-1', displayName: 'Host', team: 0 },
          { playerId: 'guest-1', displayName: 'Guest', team: 1 },
        ],
        picks: [
          { seatIndex: 0, civId: 'america-abraham-lincoln', stepIndex: 1 },
          { seatIndex: 1, civId: 'arabia-saladin-vizier', stepIndex: 1 },
        ],
      }),
      'live',
      current.session.hostId,
      0,
      null,
      1,
      { bans: {}, picks: {} },
      null,
    )
  const connect = mocks.connect.getMockImplementation()!
  mocks.connect.mockImplementation((...args) => {
    const result = connect(...args)
    initializeDraft()
    return result
  })
  const ordinaryGet = mocks.get.getMockImplementation()!
  let approved: RecordingApprovalBody | null = null
  mocks.get.mockImplementation(async (path: string) => {
    if (path === '/api/match/match-1/changes') {
      return {
        revision: 0,
        version: 8,
        roster: ['host-1', 'guest-1'],
        resultToken: 'active',
        phase: 'active',
        hostId: current.session.hostId,
        pending: null,
        appModerator: false,
        canCorrect: false,
        canScrap: true,
        canSubstitute: true,
      }
    }
    if (path === '/api/match/state/match-1') {
      return {
        match: { id: 'match-1', gameMode: '1v1', status: 'active', createdAt: 1, completedAt: null },
        // Deliberately not draft-seat indices: setup must use these actual persisted teams.
        participants: [
          { playerId: 'host-1', team: 7 },
          { playerId: 'guest-1', team: 3 },
        ].map(({ playerId, team }) => ({ playerId, team, matchId: 'match-1', civId: null, placement: null })),
      }
    }
    if (path === '/api/match/match-1/changes/history') return { changes: [] }
    if (path === '/api/games/session-1/capture-context') {
      const base = {
        schemaVersion: 1,
        sessionId: 'session-1',
        sessionVersion: 8,
        accountId: 'account-1',
        playerId: 'host-1',
        expiresAt: Date.now() + 120000,
      }
      return approved
        ? {
            ...base,
            status: 'associated',
            matchId: 'match-1',
            attemptId: 'attempt-1',
            revision: 8,
            phase: 'active',
            settingsRevision: 1,
            settings: null,
            publication: 'public-after-match',
            slots: approved.slots.map(({ slot, playerId }) => ({
              slot,
              playerId,
              team: playerId === 'host-1' ? 7 : 3,
            })),
          }
        : { ...base, status: 'awaiting-host', currentAttemptId: null, reason: 'not-confirmed' }
    }
    return ordinaryGet(path)
  })
  const ordinaryPost = mocks.post.getMockImplementation()!
  mocks.post.mockImplementation(async (path: string, body: RecordingApprovalBody) => {
    if (path === '/api/games/session-1/attempts') {
      approved = structuredClone(body)
      return { attempt: { id: 'attempt-1', command_key: body.commandKey, session_version: body.expectedVersion } }
    }
    return ordinaryPost(path, body)
  })
  window.history.replaceState({}, '', '/match/session-1')
}

test.each([false, true])(
  'fresh active host explicitly confirms actual game slots on the shared view (desktop=%s)',
  async desktop => {
    mocks.desktop = desktop
    const locks = installTestRecordingWebLocks()
    try {
      prepareActiveRecording()
      const user = userEvent.setup()
      render(() => <Router />)
      if (desktop) await user.click(await screen.findByRole('button', { name: 'Saving games' }))
      const host = await screen.findByLabelText('Host — Game slot')
      const guest = screen.getByLabelText('Guest — Game slot')
      expect(screen.getByText('Match team 8')).toBeTruthy()
      expect(screen.getByText('Match team 4')).toBeTruthy()
      expect(screen.getByRole('link', { name: 'Report result' })).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Confirm players' }).matches(':disabled')).toBe(true)
      expect(mocks.post).not.toHaveBeenCalled()
      await user.click(host)
      await user.keyboard('{ArrowDown}{Enter}')
      await user.click(guest)
      await user.keyboard('{ArrowDown}{Enter}')
      expect(screen.getByRole('button', { name: 'Confirm players' }).matches(':disabled')).toBe(true)
      await user.click(guest)
      await user.keyboard('{End}{Enter}')
      await user.click(screen.getByRole('button', { name: 'Confirm players' }))
      await screen.findByText('Players confirmed for recording.')
      expect(mocks.post).toHaveBeenCalledExactlyOnceWith('/api/games/session-1/attempts', {
        expectedVersion: 8,
        commandKey: expect.any(String),
        slots: [
          { slot: 0, playerId: 'host-1' },
          { slot: 61, playerId: 'guest-1' },
        ],
      })
      expect(mocks.connect).toHaveBeenCalledTimes(1)
      expect(mocks.get.mock.calls.filter(([path]) => path === '/api/match/state/match-1')).toHaveLength(1)
      expect(mocks.get.mock.calls.filter(([path]) => path === '/api/games/session-1/capture-context')).toHaveLength(2)
      expect(mocks.get.mock.calls.some(([path]) => /account|channel|inbox/.test(String(path)))).toBe(false)
    } finally {
      locks.restore()
    }
  },
)

test('active nonhost gets recording status without host confirmation controls', async () => {
  prepareActiveRecording()
  current.session.hostId = 'guest-1'
  render(() => <Router />)
  await screen.findByText(
    'Waiting for a recording. If the players can’t be matched by leader, the host can confirm their game slots.',
  )
  expect(screen.queryByRole('button', { name: 'Confirm players' })).toBeNull()
  expect(
    screen.getByText('The desktop app links the recording when it can match the leaders in the first autosave.'),
  ).toBeTruthy()
  expect(mocks.post).not.toHaveBeenCalled()
  expect(mocks.connect).toHaveBeenCalledTimes(1)
})

test('manual reporting stays available without Web Locks or recording confirmation', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(navigator, 'locks')
  Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined })
  try {
    prepareActiveRecording()
    const user = userEvent.setup()
    render(() => <Router />)
    await screen.findByText(/Recording confirmations cannot be saved safely in this browser/)
    await user.click(screen.getByRole('link', { name: 'Result' }))
    await screen.findByRole('button', { name: 'Report result' })
    selectWinningTeam(0)
    flush()
    await user.click(screen.getByRole('button', { name: 'Report result' }))
    await waitFor(() =>
      expect(mocks.post).toHaveBeenCalledWith(
        '/api/match/match-1/report',
        expect.objectContaining({ placements: 'A' }),
      ),
    )
    expect(mocks.post.mock.calls.some(([path]) => path === '/api/games/session-1/attempts')).toBe(false)
  } finally {
    if (descriptor) Object.defineProperty(navigator, 'locks', descriptor)
    else Reflect.deleteProperty(navigator, 'locks')
  }
})
