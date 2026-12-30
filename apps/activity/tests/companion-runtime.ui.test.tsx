import type { CompanionState, GameConnection } from '../src/client/platform/companion'
import type { AssociatedGameCaptureContext } from '@civup/session/game-archive'
import { cleanup, render, waitFor } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  focus: vi.fn(),
  bge: vi.fn(),
  navigate: vi.fn(),
  path: (): string => '/match/session-a',
  owner: (): string => 'account-a',
  version: (): number => 1,
  phase: (): string => 'draft',
  notify: undefined as undefined | ((message: unknown) => void),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: mocks.listen }))
vi.mock('../src/client/platform/desktop-platform', () => ({ isDesktop: () => true }))
vi.mock('@solidjs/router', () => ({
  useNavigate: () => mocks.navigate,
  useLocation: () => ({
    get pathname() {
      return mocks.path()
    },
  }),
}))
vi.mock('../src/client/client/account', () => ({ account: () => ({ accountId: mocks.owner(), playerId: 'player-a' }) }))
vi.mock('../src/client/client/MatchProvider', () => ({
  useMatches: () => ({
    selected: () => ({
      session: { sessionId: 'session-a', matchId: 'match-a', version: mocks.version(), phase: mocks.phase() },
    }),
  }),
}))
vi.mock('../src/client/client/notification-runtime', () => ({
  setNotificationGameFocus: mocks.focus,
  notifyBgeUpdate: mocks.bge,
}))
vi.mock('../src/client/stores/connection-store', () => ({
  subscribeSelectedNotifications: (_session: string, accept: (message: unknown) => void) => {
    mocks.notify = accept
    return () => {}
  },
}))
const { CompanionRuntime } = await import('../src/client/client/CompanionRuntime')
const { companionState, prepareRecordingAssociation, refreshCompanion } =
  await import('../src/client/platform/companion')
let frame: CompanionState
let deliver: (event: { payload: { game: GameConnection } }) => void
let stop: ReturnType<typeof vi.fn>
let setPath: (value: string) => void
let setOwner: (value: string) => void
let setVersion: (value: number) => void
let setPhase: (value: string) => void
const approved = {
  sessionId: 'session-a',
  accountId: 'account-a',
  attemptId: 'attempt-a',
  revision: 7,
} as AssociatedGameCaptureContext
beforeEach(() => {
  const [path, updatePath] = createSignal('/match/session-a'),
    [owner, updateOwner] = createSignal('account-a'),
    [version, updateVersion] = createSignal(1),
    [phase, updatePhase] = createSignal('draft')
  mocks.path = path
  mocks.owner = owner
  mocks.version = version
  mocks.phase = phase
  setPath = updatePath
  setOwner = updateOwner
  setVersion = updateVersion
  setPhase = updatePhase
  frame = {
    associationIntent: 'association-a',
    game: { version: 1, enabled: true, connected: true, observationIntent: 'bridge-a', gameForeground: null },
  } as CompanionState
  stop = vi.fn()
  mocks.focus.mockClear()
  mocks.listen.mockReset().mockImplementation(async (event, callback) => {
    if (event !== 'companion-changed') return () => {}
    deliver = callback
    return stop
  })
  mocks.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'companion_state') return frame
    if (command === 'companion_prepare_approval') return 'operation-a'
    return []
  })
})
const subscriptions = () => mocks.listen.mock.calls.filter(([event]) => event === 'companion-changed')
afterEach(async () => {
  cleanup()
  flush()
  await Promise.resolve()
  await Promise.resolve()
})

test('automatic BGE checks follow the setting and match phase, not every lobby revision', async () => {
  frame.preferences = { gameFolder: 'C:/Games/Example', bgeAuto: false } as CompanionState['preferences']
  frame.game.gameRunning = false
  mocks.bge.mockClear()
  let reported = false
  const automatic = () =>
    mocks.invoke.mock.calls.filter(([cmd, args]) => cmd === 'companion_component' && args.action.kind === 'automatic')
  mocks.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === 'companion_state') return frame
    if (cmd === 'companion_mod_check') return { mods: null, captureOptions: { logging: true } }
    if (cmd === 'companion_component' && args.action.kind === 'cached_check')
      return { installation: { state: 'installed', installedVersion: '1.2.3', update: 'current' } }
    if (cmd === 'companion_component' && args.action.kind === 'automatic' && reported)
      return { completed: true, installation: { installedVersion: '1.2.3' } }
    return {}
  })
  await refreshCompanion(undefined, true)
  render(() => <CompanionRuntime />)
  await waitFor(() => expect(subscriptions()).toHaveLength(1))
  expect(automatic()).toHaveLength(0)
  frame = { ...frame, preferences: { ...frame.preferences, bgeAuto: true }, game: { ...frame.game, gameRunning: true } }
  await refreshCompanion(undefined, true)
  flush()
  expect(automatic()).toHaveLength(0)
  frame = { ...frame, game: { ...frame.game, gameRunning: false } }
  await refreshCompanion(undefined, true)
  await waitFor(() => expect(automatic()).toHaveLength(1))
  setVersion(42)
  flush()
  expect(automatic()).toHaveLength(1)
  expect(mocks.bge).not.toHaveBeenCalled()
  reported = true
  setPhase('reported')
  flush()
  await waitFor(() => expect(mocks.bge).toHaveBeenCalledWith('1.2.3'))
  expect(mocks.bge).toHaveBeenCalledOnce()
  const { localCheck } = await import('../src/client/platform/mod-check')
  expect(localCheck()?.installation?.installedVersion).toBe('1.2.3')
})

test('one app subscription supplies actual nullable foreground and survives ordinary status/route updates', async () => {
  const { unmount } = render(() => <CompanionRuntime />)
  await waitFor(() => expect(subscriptions()).toHaveLength(1))
  await waitFor(() => expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'companion_state')).toHaveLength(1))
  deliver({ payload: { game: { ...frame.game, version: 2, gameForeground: true } } })
  flush()
  expect(mocks.focus).toHaveBeenLastCalledWith(true)
  setVersion(2)
  flush()
  expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'companion_visible_session')).toHaveLength(1)
  setPath('/settings')
  flush()
  await Promise.resolve()
  expect(mocks.focus).toHaveBeenLastCalledWith(true) // Routes never infer process focus.
  deliver({ payload: { game: { ...frame.game, version: 3, gameForeground: false } } })
  flush()
  expect(mocks.focus).toHaveBeenLastCalledWith(false)
  deliver({ payload: { game: { ...frame.game, version: 4, gameForeground: null } } })
  flush()
  expect(mocks.focus).toHaveBeenLastCalledWith(null)
  expect(subscriptions()).toHaveLength(1)
  expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'companion_state')).toHaveLength(1)
  unmount()
  flush()
  expect(stop).toHaveBeenCalledOnce()
  deliver({ payload: { game: { ...frame.game, version: 5, gameForeground: true } } })
  flush()
  expect(mocks.focus).toHaveBeenLastCalledWith(null)
})

test.each(['route', 'account'])('approval success cannot follow %s replacement', async replacement => {
  render(() => <CompanionRuntime />)
  await refreshCompanion(undefined, true)
  const followUp = await prepareRecordingAssociation('session-a', 'account-a')
  expect(mocks.invoke).toHaveBeenCalledWith(
    'companion_prepare_approval',
    expect.objectContaining({ intent: 'association-a', selection: 'bridge-a', session: 'session-a' }),
  )
  if (replacement === 'route') setPath('/match/session-b')
  else setOwner('account-b')
  flush()
  await expect(followUp!(approved)).rejects.toThrow('selection changed')
  expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'companion_approve_association')).toBe(false)
})

test.each([null, 'bridge-a'])(
  'native approval completion uses the original opaque operation, including manual no-Bridge (%s)',
  async selection => {
    frame.game.observationIntent = selection
    render(() => <CompanionRuntime />)
    await refreshCompanion(undefined, true)
    const followUp = await prepareRecordingAssociation('session-a', 'account-a')
    frame = {
      ...frame,
      associationIntent: 'newest-must-not-be-used',
      game: { ...frame.game, version: 2, observationIntent: 'bridge-b' },
    }
    await refreshCompanion(undefined, true)
    await followUp!(approved)
    expect(mocks.invoke).toHaveBeenCalledWith(
      'companion_prepare_approval',
      expect.objectContaining({ intent: 'association-a', selection }),
    )
    expect(mocks.invoke).toHaveBeenCalledWith(
      'companion_approve_association',
      expect.objectContaining({ session: 'session-a', operation: 'operation-a', attempt: 'attempt-a', revision: 7 }),
    )
    expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'companion_associate' || cmd === 'companion_game')).toBe(
      false,
    )
  },
)

test('disposal removes the subscription without waiting for a hung initial state request', async () => {
  let finish!: (value: CompanionState) => void
  const pending = new Promise<CompanionState>(resolve => {
    finish = resolve
  })
  mocks.invoke.mockImplementation(async (cmd: string) => (cmd === 'companion_state' ? pending : []))
  const { unmount } = render(() => <CompanionRuntime />)
  await waitFor(() => expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'companion_state')).toBe(true))
  unmount()
  flush()
  expect(stop).toHaveBeenCalledOnce()
  finish({ ...frame, game: { ...frame.game, gameForeground: true } })
  await pending
  await Promise.resolve()
  flush()
  expect(mocks.focus).toHaveBeenLastCalledWith(null)
})

test('a queued forced refresh cannot restart native reads after disposal', async () => {
  let finish!: (value: CompanionState) => void
  const pending = new Promise<CompanionState>(resolve => {
    finish = resolve
  })
  mocks.invoke.mockImplementation(async (cmd: string) => (cmd === 'companion_state' ? pending : []))
  const { unmount } = render(() => <CompanionRuntime />)
  await waitFor(() => expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'companion_state')).toBe(true))
  const queued = refreshCompanion(undefined, true)
  unmount()
  flush()
  finish({ ...frame, game: { ...frame.game, gameForeground: true } })
  await queued
  flush()
  expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'companion_state')).toHaveLength(1)
  expect(companionState()).toBe(null)
  expect(mocks.focus).toHaveBeenLastCalledWith(null)
  expect(stop).toHaveBeenCalledOnce()
})

test('a native rejection of the original Bridge operation never falls back to a newly sampled association', async () => {
  render(() => <CompanionRuntime />)
  await refreshCompanion(undefined, true)
  const followUp = await prepareRecordingAssociation('session-a', 'account-a')
  mocks.invoke.mockImplementation(async (cmd: string) => {
    if (cmd === 'companion_approve_association') throw { code: 'association_changed' }
    return cmd === 'companion_state' ? frame : []
  })
  deliver({ payload: { game: { ...frame.game, version: 3, observationIntent: 'bridge-b' } } })
  flush()
  await expect(followUp!(approved)).rejects.toEqual({ code: 'association_changed' })
  expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === 'companion_associate')).toBe(false)
  expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'companion_prepare_approval')).toHaveLength(1)
})

test('offers the result page only to the linked player when autosaves stop', async () => {
  frame.resultPrompt = { sessionId: 'session-a', accountId: 'account-a' }
  setOwner('account-b')
  flush()
  const view = render(() => <CompanionRuntime />)
  await waitFor(() => expect(companionState()?.resultPrompt).toBeTruthy())
  expect(view.queryByText('Has your match ended?')).toBeNull()
  setOwner('account-a')
  flush()
  await waitFor(() => expect(view.getByText('Has your match ended?')).toBeTruthy())
  view.getByRole('button', { name: /report result/i }).click()
  expect(mocks.navigate).toHaveBeenCalledWith('/match/session-a/result')
})

test('the native lobby check hears about the player’s match on any page', async () => {
  const changes = () => mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'companion_lobby_changed').length
  setPath('/settings')
  render(() => <CompanionRuntime />)
  flush()
  expect(changes()).toBe(1)
  setVersion(2)
  setPath('/leaderboard')
  flush()
  expect(changes()).toBe(1)
  setPhase('active')
  flush()
  expect(changes()).toBe(2)
  mocks.notify!({ type: 'civ-lobby', sessionId: 'session-a', revision: 2 })
  mocks.notify!({ type: 'chat' })
  expect(changes()).toBe(3)
})
