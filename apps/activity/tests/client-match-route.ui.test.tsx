import type { AccountUser } from '../src/client/client/account'
import type { MatchChangeHistory, MatchChangeSnapshot } from '../src/client/client/match-changes'
import type { PublicMatch } from '../src/client/client/public-data'
import type { SelectedSessionStateChange } from '../src/client/stores/connection-store'
import type { ParentProps } from 'solid-js'
import { cleanup, screen, waitFor, within } from '@solidjs/testing-library'
import userEvent from '@testing-library/user-event'
import { createSignal, Errored, flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { renderUi as render } from './ui-fixtures'

const mocks = vi.hoisted(() => ({
  completed: true,
  canCorrect: false,
  actor: null as AccountUser | null,
  get: vi.fn(),
  post: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  history: [] as MatchChangeHistory[],
  renderFailure: (() => false) as () => boolean,
  observer: undefined as ((change: SelectedSessionStateChange) => void) | undefined,
}))
vi.mock('../src/client/client/account', () => ({
  account: () => mocks.actor,
  initializeAccount: vi.fn(async () => () => {}),
  accountBusy: () => false,
  accountConfigured: () => true,
  accountFailed: () => false,
  beginAccount: vi.fn(),
  refreshAccount: vi.fn(),
  cancelAccount: vi.fn(),
}))
vi.mock('../src/client/lib/activity-request', () => ({ activityApiGet: mocks.get, activityApiPost: mocks.post }))
vi.mock('../src/client/platform/desktop-platform', () => ({ isDesktop: () => false, isEmbedded: () => false }))
vi.mock('../src/client/components/ui/UiScaleController', () => ({ UiScaleController: () => null }))
vi.mock('../src/client/client/SocialPanel', () => ({ SocialRuntime: () => null }))
vi.mock('../src/client/client/MatchChat', () => ({ MatchChat: () => null }))
vi.mock('../src/client/client/ClientShell', async () => {
  const { MatchProvider } = await import('../src/client/client/MatchProvider')
  const crash = () => {
    throw new Error('Transient test render failure')
  }
  return {
    default: (props: ParentProps) => (
      <MatchProvider>
        <Errored fallback={(_error, reset) => <button onClick={reset}>Try again</button>}>
          {mocks.renderFailure() ? crash() : props.children}
        </Errored>
      </MatchProvider>
    ),
  }
})
vi.mock('../src/client/client/LiveMatchPage', async () => {
  const { useParams } = await import('@solidjs/router')
  return { default: () => <h1>Shared live {useParams().sessionId}</h1> }
})
vi.mock('../src/client/stores/connection-store', async original => ({
  ...(await original<typeof import('../src/client/stores/connection-store')>()),
  connectToSession: mocks.connect,
  disconnect: mocks.disconnect,
}))

const selected = () => ({
  session: {
    sessionId: 'canonical-session',
    matchId: 'persisted-completed',
    phase: 'active' as const,
    mode: '1v1' as const,
    hostId: 'player-one',
    version: 1,
    participantCount: 1,
    targetSize: 2,
    closed: false,
    createdAt: 1,
    updatedAt: 2,
  },
  roster: [{ playerId: 'player-one', displayName: 'Player One', avatarUrl: null, slotIndex: 0 }],
  lobby: null,
  socketPath: '/parties/session/canonical-session',
  sessionAccessToken: null,
})
const completedMatch: PublicMatch = {
  id: 'persisted-completed',
  gameMode: '1v1',
  modeLabel: 'Duel',
  createdAt: 1,
  completedAt: 2,
  legacy: false,
  tournament: false,
  seasonId: null,
  participants: ['player-one', 'player-two'].map((playerId, index) => ({
    playerId,
    displayName: index ? 'Player Two' : 'Player One',
    avatarUrl: null,
    leaderId: index ? 'arabia-saladin-vizier' : 'america-abraham-lincoln',
    team: index,
    placement: index + 1,
    rating: { system: null, before: null, after: null, delta: null, ready: false },
    build: null,
  })),
  analysis: { status: 'unavailable' },
  playType: 'normal',
  ruleset: 'standard',
  gameSettings: null,
  resolvedMap: null,
  draft: {
    formatId: '1v1',
    bans: [],
    picks: [
      { leaderId: 'america-abraham-lincoln', playerId: 'player-one', step: 0 },
      { leaderId: 'arabia-saladin-vizier', playerId: 'player-two', step: 1 },
    ],
  },
  leaderDataVersion: null,
}
const completedState: MatchChangeSnapshot = {
  match: { id: completedMatch.id, gameMode: '1v1', status: 'completed', createdAt: 1, completedAt: 2 },
  participants: completedMatch.participants.map(player => ({
    matchId: completedMatch.id,
    playerId: player.playerId,
    civId: player.leaderId,
    team: player.team,
    placement: player.placement,
  })),
  resultRevision: 0,
  rpRevisions: [],
}
const initialReport = (actorId: string | null): MatchChangeHistory => ({
  matchId: completedMatch.id,
  revision: 0,
  actorId,
  authority: 'participant',
  action: 'report',
  reason: 'Result reported.',
  acceptedAt: 2,
  appliedAt: 2,
  before: { status: 'active' },
  after: completedState,
})
const { default: App } = await import('../src/client/App')
// Compile the lazy match page before the 1s DOM waits; full-suite workers are slow.
await import('../src/client/client/MatchPage')

beforeEach(() => {
  mocks.completed = true
  mocks.canCorrect = false
  mocks.actor = null
  mocks.observer = undefined
  mocks.history = []
  mocks.renderFailure = () => false
  mocks.get.mockReset().mockImplementation(async (path: string) => {
    if (path.startsWith('/api/lobby/user/')) return { id: 'canonical-session' }
    if (path === '/api/sessions/canonical-session') return selected()
    if (path.endsWith('/changes/history')) return Response.json({ changes: mocks.history }).json()
    if (path.endsWith('/changes')) {
      return {
        revision: 0,
        version: 2,
        roster: completedState.participants.map(player => player.playerId),
        phase: 'reported',
        hostId: 'player-one',
        pending: null,
        appModerator: false,
        canCorrect: mocks.canCorrect,
        canScrap: false,
        canSubstitute: false,
        resultToken: 'result-token',
      }
    }
    if (path.startsWith('/api/match/state/')) return structuredClone(completedState)
    throw new Error(`Unexpected private read: ${path}`)
  })
  mocks.post.mockReset()
  mocks.connect.mockReset().mockImplementation((_target, _session, _token, options) => {
    mocks.observer = options.onStateChanged
  })
  mocks.disconnect.mockReset()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        window.location.origin,
      ).pathname
      if (!path.startsWith('/api/public/')) throw new Error('Public match pages must not make private requests.')
      if (path === '/api/public/activity-features') return Response.json({ enabled: true })
      if (path.startsWith('/api/public/statistics/matches/')) {
        return mocks.completed
          ? Response.json(completedMatch)
          : Response.json({ error: 'Match not found.' }, { status: 404 })
      }
      if (path.endsWith('/files')) return Response.json({ files: [], nextCursor: null })
      if (path === '/api/public/statistics/players')
        return Response.json({ season: { selection: 'current', id: 's1', number: 1, label: 'Season 1' }, items: [] })
      return Response.json({ status: 'unavailable', matchId: completedMatch.id, attemptId: 'attempt-one' })
    }),
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

test.each(['canonical-session', 'persisted-completed'])(
  'anonymous completed /match/%s stays public with distinct IDs',
  async id => {
    window.history.replaceState({}, '', `/match/${id}`)
    render(() => <App />)
    await screen.findByRole('heading', { level: 1, name: 'Team 1 won' })
    expect(screen.queryByRole('heading', { name: /Shared live/ })).toBeNull()
    expect(mocks.get).not.toHaveBeenCalled()
    expect(mocks.connect).not.toHaveBeenCalled()
    expect(window.location.pathname).toBe(`/match/${id}`)
    const calls = vi.mocked(fetch).mock.calls
    expect(calls.every(([, init]) => init?.credentials === 'omit')).toBe(true)
  },
)

test.each(['player-one', null])(
  'completed Normal result loads report history with actor %s and survives boundary retry/remount',
  async actorId => {
    mocks.actor = {
      accountId: 'account-one',
      playerId: 'player-one',
      discordId: 'player-one',
      displayName: 'Player One',
      avatarUrl: null,
      steamId: null,
      isModerator: false,
    }
    const correction: MatchChangeHistory = {
      matchId: completedMatch.id,
      revision: 1,
      actorId: 'player-two',
      authority: 'host',
      action: 'leaders',
      reason: 'Corrected leader',
      acceptedAt: 3,
      appliedAt: 3,
      before: completedState,
      after: {
        ...completedState,
        participants: completedState.participants.map((player, index) =>
          Object.assign({}, player, { civId: index ? player.civId : 'babylon-hammurabi' }),
        ),
      },
    }
    mocks.history = [correction, initialReport(actorId)]
    const [failure, setFailure] = createSignal(false)
    mocks.renderFailure = failure
    window.history.replaceState({}, '', '/match/persisted-completed')
    const user = userEvent.setup()
    const verify = async () => {
      await user.click(await screen.findByRole('button', { name: 'See changes' }))
      const changes = await screen.findByRole('dialog', { name: 'Result changes' })
      const report = within(changes).getByText('Result reported')
      expect(report.closest('article')?.querySelectorAll('a')).toHaveLength(actorId ? 1 : 0)
      expect(within(changes).getByText('Correct leaders')).toBeTruthy()
      expect(within(changes).getByText(/Abraham Lincoln → Hammurabi/)).toBeTruthy()
      expect(screen.getByRole('heading', { level: 1, name: 'Victory' })).toBeTruthy()
      expect(document.querySelector('.cu-match-meta')?.textContent).toMatch(/Duel.*Unranked/)
      expect(screen.queryByRole('button', { name: 'Match actions' })).toBeNull()
      expect(document.querySelectorAll('.match-change-table')).toHaveLength(1)
      expect(document.querySelector('a[href="/p/null"]')).toBeNull()
      expect(mocks.get).toHaveBeenCalledWith('/api/match/persisted-completed/changes/history')
      await user.click(within(changes).getByRole('button', { name: 'Close' }))
      expect(screen.queryByRole('dialog', { name: 'Result changes' })).toBeNull()
    }
    render(() => <App />)
    await verify()
    setFailure(true)
    flush()
    const retry = await screen.findByRole('button', { name: 'Try again' })
    setFailure(false)
    flush()
    await user.click(retry)
    await verify()
    cleanup()
    render(() => <App />)
    await verify()
  },
  // Opens the history dialog on three mounts.
  15_000,
)

test('anonymous result controls reveal sign-in in one step without requesting private match data', async () => {
  const user = userEvent.setup()
  window.history.replaceState({}, '', '/match/persisted-completed')
  render(() => <App />)
  await screen.findByRole('heading', { level: 1, name: 'Team 1 won' })
  expect(screen.queryByRole('menuitem', { name: 'Correct result' })).toBeNull()
  expect(screen.queryByRole('link', { name: 'Sign in with Discord' })).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Match actions' }))
  await screen.findByRole('link', { name: 'Sign in with Discord' })
  expect(screen.queryByRole('menuitem', { name: 'Correct result' })).toBeNull()
  expect(mocks.get).not.toHaveBeenCalled()
  expect(mocks.connect).not.toHaveBeenCalled()
})

test('a permitted host opens one correction form from the match menu and closing retains the draft', async () => {
  mocks.canCorrect = true
  mocks.actor = {
    accountId: 'account-one',
    playerId: 'player-one',
    discordId: 'player-one',
    displayName: 'Player One',
    avatarUrl: null,
    steamId: null,
    isModerator: false,
  }
  mocks.history = [initialReport(null)]
  mocks.post.mockResolvedValue({ ok: true, acceptedAt: 3, appliedAt: 4 })
  window.history.replaceState({}, '', '/match/persisted-completed')
  const user = userEvent.setup()
  render(() => <App />)
  const correct = async () => {
    await user.click(await screen.findByRole('button', { name: 'Match actions' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Correct result' }))
  }
  await screen.findByRole('button', { name: 'Match actions' })
  expect(screen.queryByRole('textbox', { name: 'Reason' })).toBeNull()
  const reads = () => mocks.get.mock.calls.filter(([path]) => String(path).startsWith('/api/match/')).length
  expect(reads()).toBe(3)
  await correct()
  const reason = await screen.findByRole('textbox', { name: 'Reason' })
  await user.type(reason, 'Recorded the wrong winner')
  await user.click(screen.getByRole('button', { name: 'Close' }))
  expect(screen.queryByRole('textbox', { name: 'Reason' })).toBeNull()
  await correct()
  expect(screen.getAllByRole('textbox', { name: 'Reason' })).toHaveLength(1)
  expect((screen.getByRole('textbox', { name: 'Reason' }) as HTMLTextAreaElement).value).toBe(
    'Recorded the wrong winner',
  )
  expect(reads()).toBe(3)
  await user.click(screen.getByRole('button', { name: 'Player Two' }))
  await user.click(screen.getByRole('button', { name: 'Save change' }))
  await waitFor(() =>
    expect(mocks.post).toHaveBeenCalledWith(
      '/api/match/persisted-completed/changes',
      expect.objectContaining({
        action: 'result',
        placements: 'B',
        reason: 'Recorded the wrong winner',
        expectedResult: 'result-token',
      }),
    ),
  )
  const publicReads = () =>
    vi.mocked(fetch).mock.calls.filter(([path]) => String(path).includes('/api/public/statistics/matches/')).length
  await waitFor(() => expect(publicReads()).toBe(2))
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Reason' })).toBeNull())
  expect(await screen.findByRole('button', { name: 'Match actions' })).toBeTruthy()
  expect(publicReads()).toBe(2)
  expect(mocks.post.mock.calls.every(([path]) => !String(path).endsWith('/report'))).toBe(true)
})

test('the mounted uploaded-game route stays anonymous and uses only its external archive namespace', async () => {
  window.history.replaceState({}, '', '/games/external-example')
  vi.mocked(fetch).mockImplementation(async input => {
    const path = new URL(String(input), window.location.origin).pathname
    const metadata = {
      archiveKind: 'external',
      gameId: 'external-example',
      completion: 'uploader-attested',
      contributedAt: 1,
    }
    if (path === '/api/public/activity-features') return Response.json({ enabled: true })
    if (path === '/api/public/external-games/external-example/analysis')
      return Response.json({ ...metadata, status: 'unavailable' })
    if (path === '/api/public/external-games/external-example/files')
      return Response.json({ ...metadata, files: [], nextCursor: null })
    throw new Error(`Unexpected uploaded-game route read: ${path}`)
  })
  render(() => <App />)
  const archiveReads = () =>
    vi.mocked(fetch).mock.calls.filter(([input]) => String(input).includes('/api/public/external-games/')).length
  await waitFor(() => expect(archiveReads()).toBe(2), { timeout: 5_000 })
  expect(window.location.pathname).toBe('/games/external-example')
  expect(vi.mocked(fetch).mock.calls.every(([, init]) => init?.credentials === 'omit')).toBe(true)
  expect(mocks.get).not.toHaveBeenCalled()
  expect(mocks.connect).not.toHaveBeenCalled()
})

test('a canonical reported frame changes the continuing session URL to its public result without another selected connection', async () => {
  mocks.completed = false
  mocks.actor = {
    accountId: 'account-one',
    playerId: 'player-one',
    discordId: 'player-one',
    displayName: 'Player One',
    avatarUrl: null,
    steamId: null,
    isModerator: false,
  }
  window.history.replaceState({}, '', '/match/canonical-session')
  render(() => <App />)
  await screen.findByRole('heading', { name: 'Shared live canonical-session' })
  await waitFor(() => expect(mocks.connect).toHaveBeenCalledTimes(1))
  const reads = () => mocks.get.mock.calls.filter(([path]) => path === '/api/sessions/canonical-session').length
  const initialReads = reads()
  const publicReads = vi.mocked(fetch).mock.calls.length
  const terminal = { ...selected().session, phase: 'reported' as const, version: 2 }
  mocks.observer?.({
    type: 'session-state',
    snapshot: {
      session: terminal,
      roster: selected().roster,
      terminalPending: true,
    },
  })
  flush()
  expect(vi.mocked(fetch).mock.calls.length).toBe(publicReads)
  await waitFor(() => expect(screen.getByRole('heading', { name: 'Shared live canonical-session' })).toBeTruthy())
  expect(mocks.connect).toHaveBeenCalledTimes(1)
  mocks.completed = true
  mocks.observer?.({
    type: 'session-state',
    snapshot: {
      session: terminal,
      roster: selected().roster,
      terminalPending: false,
    },
  })
  await screen.findByRole('heading', { level: 1, name: 'Victory' })
  expect(mocks.connect).toHaveBeenCalledTimes(1)
  expect(mocks.connect.mock.calls[0]![3]).toMatchObject({ keepAfterDraft: true })
  expect(reads()).toBe(initialReads)
  expect(window.location.pathname).toBe('/match/canonical-session')
})
