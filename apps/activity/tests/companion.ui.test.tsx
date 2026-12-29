import type { CompanionState } from '../src/client/platform/companion'
import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { expect, test, vi } from 'vite-plus/test'
import { CivLobby, useCivLobby } from '../src/client/client/CivLobby'
import { GameHistory } from '../src/client/client/GameHistory'
import { GameLinkActions, MatchGameNotes } from '../src/client/client/MatchRecording'
import { startAutomaticRecording } from '../src/client/platform/automatic-recording'
import { recordedSeatLeaders, refreshCompanion, setCompanionVisibleSession } from '../src/client/platform/companion'

const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn(() => Promise.resolve(() => undefined)) }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: native.listen }))
vi.mock('../src/client/platform/desktop-platform', () => ({ isDesktop: () => true }))
vi.mock('../src/client/client/i18n', () => ({ t: (key: string) => key }))

const preferences: CompanionState['preferences'] = {
  record: false,
  autoUpload: false,
  retentionDays: 30,
  saveFolders: [],
  gameFolder: null,
  bridgeEnabled: true,
  bridgeDx12: false,
  overlay: false,
}

function Lobby(props: { sessionId: string }) {
  const state = useCivLobby(() => props.sessionId)
  return <CivLobby sessionId={props.sessionId} state={state} />
}

test('mounted match controls follow the visible session, not a previously associated match', async () => {
  let value = {
    preferences,
    association: { sessionId: 'session-a', attemptId: 'attempt-a', expiresAt: Date.now() + 120000 },
    associationIntent: 'associate-a',
    game: {
      version: 1,
      enabled: true,
      connected: true,
      bound: true,
      owned: true,
      editable: true,
      intent: { token: 'intent-a', sessionId: 'session-a', attemptId: 'attempt-a', settingsRevision: 1 },
    },
  } as CompanionState
  native.invoke.mockImplementation((command: string) => Promise.resolve(command === 'companion_state' ? value : []))
  const [session, setSession] = createSignal('session-b')
  render(() => <GameLinkActions sessionId={session()} />)
  await refreshCompanion()
  flush()
  expect(screen.queryByRole('button', { name: 'bridge_unpair' })).toBeNull()
  setSession('session-a')
  flush()
  fireEvent.click(screen.getByRole('button', { name: 'bridge_unpair' }))
  await waitFor(() =>
    expect(native.invoke).toHaveBeenCalledWith('companion_game', {
      action: { kind: 'unpair' },
      session: 'session-a',
      intent: 'intent-a',
    }),
  )
  value = {
    ...value,
    association: { sessionId: 'session-b', attemptId: 'attempt-b', expiresAt: Date.now() + 120000 },
    game: {
      ...value.game,
      version: 2,
      intent: { token: 'intent-b', sessionId: 'session-b', attemptId: 'attempt-b', settingsRevision: 1 },
    },
  }
  await refreshCompanion(undefined, true)
  flush()
  expect(screen.queryByRole('button', { name: 'bridge_unpair' })).toBeNull()
  setSession('session-b')
  flush()
  fireEvent.click(screen.getByRole('button', { name: 'bridge_unpair' }))
  await waitFor(() =>
    expect(native.invoke).toHaveBeenCalledWith('companion_game', {
      action: { kind: 'unpair' },
      session: 'session-b',
      intent: 'intent-b',
    }),
  )
})

test('an account or history selection change discards the mounted removal confirmation', async () => {
  let value = {
    game: {
      version: 20,
      historyIntent: 'owner-a',
      history: [{ id: 'synthetic-history', state: 'ended', reportPinned: false }],
    },
  } as CompanionState
  native.invoke.mockImplementation((command: string) => Promise.resolve(command === 'companion_state' ? value : []))
  await refreshCompanion(undefined, true)
  flush()
  render(() => <GameHistory />)
  fireEvent.click(screen.getByRole('button', { name: 'recording_delete' }))
  flush()
  expect(screen.getByRole('button', { name: 'recording_delete_confirm' })).toBeDefined()
  value = { ...value, game: { ...value.game, version: 21, historyIntent: 'owner-b' } }
  await refreshCompanion()
  flush()
  expect(screen.queryByRole('button', { name: 'recording_delete_confirm' })).toBeNull()
  expect(native.invoke.mock.calls.some(([command]) => command === 'companion_remove_history')).toBe(false)
})

test('the host is asked to match the players for as long as the app cannot', async () => {
  vi.useFakeTimers()
  let unmatched: string | undefined = 'session-a'
  native.invoke.mockImplementation((command: string) =>
    Promise.resolve(command === 'companion_auto_recording' ? { linked: true, unmatched } : []),
  )
  const confirm = vi.fn()
  render(() => <MatchGameNotes sessionId="session-a" host onConfirmPlayers={confirm} />)
  expect(screen.queryByText('recording_unmatched')).toBeNull()
  const stop = startAutomaticRecording(() => 'account-a', vi.fn())
  for (const wait of [1_000, 15_000]) {
    await vi.advanceTimersByTimeAsync(wait)
    flush()
    expect(screen.getByText('recording_unmatched')).toBeDefined()
  }
  fireEvent.click(screen.getByRole('button', { name: 'recording_confirm' }))
  expect(confirm).toHaveBeenCalledOnce()
  unmatched = undefined
  await vi.advanceTimersByTimeAsync(15_000)
  flush()
  expect(screen.queryByText('recording_unmatched')).toBeNull()
  stop()
  vi.useRealTimers()
})

test('a desktop app that cannot read the leaders sends none', async () => {
  native.invoke.mockRejectedValue(new Error('Synthetic unknown command'))
  expect(await recordedSeatLeaders(0, [0, 1])).toBeNull()
})

test('automatic result status remains visible after the game ends and belongs only to its match', async () => {
  const value = {
    preferences,
    game: {
      version: 30,
      enabled: true,
      connected: false,
      automaticResult: { sessionId: 'session-a', state: 'accepted' },
    },
  } as CompanionState
  native.invoke.mockImplementation((command: string) => Promise.resolve(command === 'companion_state' ? value : []))
  await refreshCompanion(undefined, true)
  flush()
  const [session, setSession] = createSignal('session-a')
  render(() => <MatchGameNotes sessionId={session()} host onConfirmPlayers={() => {}} />)
  expect(screen.getByText('recording_result_accepted')).toBeDefined()
  expect(screen.queryByText('recording_result_completed')).toBeNull()
  setSession('session-b')
  flush()
  expect(screen.queryByText('recording_result_accepted')).toBeNull()
})

test('retained records offer explicit local free-space recovery without opening an export dialog', async () => {
  const value = {
    game: {
      version: 40,
      historyIntent: 'owner-a',
      history: [{ id: 'retained-record', state: 'retained', observations: 4, commands: 0, reportPinned: false }],
    },
  } as CompanionState
  native.invoke.mockImplementation((command: string) => Promise.resolve(command === 'companion_state' ? value : []))
  await refreshCompanion(undefined, true)
  flush()
  render(() => <GameHistory />)
  fireEvent.click(screen.getByRole('button', { name: 'recording_history_free_space' }))
  flush()
  expect(screen.getByText('recording_history_discard_warning')).toBeDefined()
  expect(native.invoke.mock.calls.some(([command]) => command === 'companion_export_history')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'recording_history_discard_confirm' }))
  await waitFor(() =>
    expect(native.invoke).toHaveBeenCalledWith('companion_discard_history', {
      id: 'retained-record',
      intent: 'owner-a',
    }),
  )
})

test('retained-record confirmation cannot follow an owner change and pinned records have no discard action', async () => {
  let value = {
    game: {
      version: 50,
      historyIntent: 'owner-a',
      history: [{ id: 'retained-record', state: 'retained', observations: 4, commands: 0, reportPinned: false }],
    },
  } as CompanionState
  native.invoke.mockImplementation((command: string) => Promise.resolve(command === 'companion_state' ? value : []))
  await refreshCompanion(undefined, true)
  flush()
  render(() => <GameHistory />)
  fireEvent.click(screen.getByRole('button', { name: 'recording_history_free_space' }))
  value = { ...value, game: { ...value.game, version: 51, historyIntent: 'owner-b' } }
  await refreshCompanion(undefined, true)
  flush()
  expect(screen.queryByRole('button', { name: 'recording_history_discard_confirm' })).toBeNull()
  expect(native.invoke.mock.calls.some(([command]) => command === 'companion_discard_history')).toBe(false)
  value = {
    ...value,
    game: { ...value.game, version: 52, history: [{ ...value.game.history![0]!, reportPinned: true }] },
  }
  await refreshCompanion(undefined, true)
  flush()
  expect(screen.queryByRole('button', { name: 'recording_history_free_space' })).toBeNull()
})

test('the Civ lobby previews a finished draft and applies to the selected game without a recording', async () => {
  let value = {
    preferences,
    association: null,
    game: {
      version: 100,
      enabled: true,
      connected: true,
      phase: 'lobby',
      observationIntent: 'selected',
      lobbyAvailable: true,
      lobby: {
        sessionId: 'session-a',
        key: 'players-a',
        revision: 4,
        bound: true,
        editable: true,
        link: false,
        people: [{ slot: 1, seat: null }],
        seats: [
          {
            lobbySlot: 0,
            place: 0,
            draftSeat: 0,
            team: 0,
            player: 'Aster',
            leader: 'Trajan',
            slot: 0,
            status: 'leader',
          },
          {
            lobbySlot: 1,
            place: 1,
            draftSeat: 1,
            team: 1,
            player: 'Beryl',
            leader: 'Cleopatra',
            slot: null,
            status: 'missing',
          },
        ],
        differences: [{ field: 'cityStateCount', display: 3, manual: false, enabled: false }],
      },
    },
  } as CompanionState
  native.invoke.mockImplementation((command: string) => Promise.resolve(command === 'companion_state' ? value : []))
  setCompanionVisibleSession('session-a', 'account-a')
  await refreshCompanion(undefined, true)
  flush()
  const [session, setSession] = createSignal('session-a')
  render(() => <Lobby sessionId={session()} />)
  expect(screen.getByText('lobby_wrong_leader')).toBeDefined()
  expect(screen.getByText(/Trajan/)).toBeDefined()
  expect(screen.getByText(/Aster/)).toBeDefined()
  expect(screen.getByText('lobby_missing')).toBeDefined()
  expect(screen.getByText('city_states')).toBeDefined()
  expect(screen.getByRole('combobox', { name: 'recording_slot 2' })).toBeDefined()
  fireEvent.click(screen.getByRole('button', { name: 'lobby_apply' }))
  await waitFor(() =>
    expect(native.invoke).toHaveBeenCalledWith('companion_game', {
      action: { kind: 'lobby', view: expect.any(String), command: { kind: 'apply', key: 'players-a', revision: 4 } },
      session: 'session-a',
      intent: 'selected',
    }),
  )
  const draft = structuredClone(value.game.lobby!)
  for (const seat of draft.seats) {
    seat.status = 'matched'
    seat.slot = seat.lobbySlot
  }
  value = { ...value, game: { ...value.game, version: 101, lobby: { ...draft, editable: false, differences: [] } } }
  await refreshCompanion(undefined, true)
  flush()
  await waitFor(() => expect(screen.queryByText('city_states')).toBeNull(), { timeout: 3_000 })
  expect(screen.getAllByRole('img', { name: 'lobby_matched' })).toHaveLength(2)
  setSession('session-b')
  flush()
  expect(screen.queryByRole('button', { name: 'lobby_apply' })).toBeNull()
  expect(screen.queryByText(/Trajan/)).toBeNull()
  setCompanionVisibleSession(null, null)
})
