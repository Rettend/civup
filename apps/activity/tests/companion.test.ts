import type { CompanionState, GameConnection } from '../src/client/platform/companion'
import { flush } from 'solid-js'
import { expect, test, vi } from 'vite-plus/test'
import {
  companion,
  companionBusy,
  companionState,
  componentOperationBusy,
  connectCompanion,
  gameSettingsObservation,
  gameCommandIntent,
  gameSlotObservation,
  refreshCompanion,
} from '../src/client/platform/companion'

const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn(() => Promise.resolve(() => undefined)) }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: native.listen }))
vi.mock('../src/client/platform/desktop-platform', () => ({ isDesktop: () => true }))

test('a long component operation cannot prevent stopping an upload or local recording', async () => {
  let finish!: (value: object) => void
  const component = new Promise<object>(resolve => {
    finish = resolve
  })
  native.invoke.mockImplementation((command: string) => {
    if (command === 'companion_component') return component
    if (command === 'companion_state') return Promise.resolve(null)
    return Promise.resolve()
  })
  const checking = companion.component({ kind: 'check' })
  await companion.component({ kind: 'remove' })
  flush()
  expect(componentOperationBusy()).toBe(true)
  expect(companionBusy()).toBe(false)
  await companion.cancelUpload('operation-a')
  await companion.preferences(false, false, 30)
  expect(native.invoke).toHaveBeenCalledWith('companion_cancel_upload', { id: 'operation-a' })
  expect(native.invoke).toHaveBeenCalledWith('companion_preferences', {
    record: false,
    autoUpload: false,
    retentionDays: 30,
  })
  await companion.component({ kind: 'remove' })
  expect(native.invoke.mock.calls.filter(([command]) => command === 'companion_component')).toHaveLength(1)
  finish({})
  await checking
  flush()
  expect(componentOperationBusy()).toBe(false)
})

test('ordered game frames reject stale refreshes and expose only fresh supported lobby settings', async () => {
  const initial = {
    game: { version: 1, enabled: true, connected: true },
    preferences: {},
    upload: {},
    association: { sessionId: 'session-a', attemptId: 'attempt-a', expiresAt: Date.now() + 120_000 },
    associationIntent: 'native-association-a',
  } as CompanionState
  native.invoke.mockImplementation(() => Promise.resolve(initial))
  await connectCompanion()
  flush()
  const callback = (
    native.listen.mock.calls[0] as unknown as [string, (event: { payload: { game: GameConnection } }) => void]
  )[1]
  const observed: GameConnection = {
    version: 5,
    intent: { token: 'native-game-a', sessionId: 'session-a', attemptId: 'attempt-a', settingsRevision: 7 },
    enabled: true,
    connected: true,
    bound: true,
    phase: 'lobby',
    observedAt: Date.now(),
    serverSettingsRevision: 7,
    dllVersion: 'synthetic-1',
    observedSettings: [
      { field: 'speed', value: 'GAMESPEED_ONLINE' },
      { field: 'barbarians', value: false },
      { field: 'mapSize', value: 'duel' },
      { field: 'startingEra', value: 'unsupported' },
    ],
  }
  callback({ payload: { game: observed } })
  flush()
  expect(companionState()?.game.version).toBe(5)
  await refreshCompanion()
  flush()
  expect(companionState()?.game.version).toBe(5)
  expect(gameSettingsObservation('session-a', 'native-game-a')?.values).toEqual({ speed: 'online', barbarians: false })
  expect(gameSettingsObservation('session-b', 'native-game-a')).toBeNull()
  expect(gameSettingsObservation('session-a', 'stale-native-token')).toBeNull()
  const count = native.invoke.mock.calls.length
  await companion.game({ kind: 'unpair' }, gameCommandIntent('session-b'))
  expect(native.invoke.mock.calls).toHaveLength(count)
  const selected = gameCommandIntent('session-a')
  await companion.game({ kind: 'unpair' }, selected)
  expect(native.invoke).toHaveBeenCalledWith('companion_game', {
    action: { kind: 'unpair' },
    session: 'session-a',
    intent: 'native-game-a',
  })
  callback({ payload: { game: { ...observed, version: 6, phase: 'game' } } })
  flush()
  expect(gameSettingsObservation('session-a', 'native-game-a')).toBeNull()
  callback({ payload: { game: { ...observed, version: 7, observedAt: Date.now() - 15_001 } } })
  flush()
  expect(gameSettingsObservation('session-a', 'native-game-a')).toBeNull()
  callback({ payload: { game: { ...observed, version: 8, bound: false } } })
  flush()
  expect(gameSettingsObservation('session-a', 'native-game-a')).toBeNull()
  callback({
    payload: {
      game: {
        ...observed,
        version: 9,
        intent: { token: 'native-game-b', sessionId: 'session-b', attemptId: 'attempt-b', settingsRevision: 7 },
      },
    },
  })
  flush()
  expect(gameCommandIntent('session-a')).toBeUndefined()
  expect(gameCommandIntent('session-b')).toBeUndefined() // an old association cannot authorize a newer status frame
  expect(gameSettingsObservation('session-a', 'native-game-a')).toBeNull()
  await companion.game({ kind: 'unpair' }, selected)
  expect(native.invoke).toHaveBeenCalledWith('companion_game', {
    action: { kind: 'unpair' },
    session: 'session-a',
    intent: 'native-game-a',
  })
})

test('pre-association hints are selected, fresh, bounded and never carry network identities', async () => {
  const initial = {
    game: {
      version: 100,
      enabled: true,
      connected: true,
      phase: 'lobby',
      observationIntent: 'selected-a',
      observedAt: Date.now(),
      dllVersion: 'synthetic',
      observedSlots: [{ slot: 61, team: 1, human: true, leader: 'LEADER_SYNTHETIC', network_id: 'must-not-leak' }],
    },
    upload: {},
  } as unknown as CompanionState
  native.invoke.mockImplementation((command: string) =>
    Promise.resolve(command === 'companion_state' ? structuredClone(initial) : []),
  )
  await refreshCompanion()
  flush()
  expect(gameCommandIntent('session-a')).toBeUndefined()
  expect(gameSlotObservation('selected-a')?.slots).toEqual([
    { slot: 61, team: 1, human: true, leader: 'LEADER_SYNTHETIC' },
  ])
  expect(gameSlotObservation('old-selection')).toBeNull()
  initial.game.version++
  initial.game.observedAt = Date.now() - 15_001
  await refreshCompanion()
  flush()
  expect(gameSlotObservation('selected-a')).toBeNull()
  initial.game.version++
  initial.game.observedAt = Date.now()
  initial.game.observedSlots!.push({ ...initial.game.observedSlots![0]! })
  await refreshCompanion()
  flush()
  expect(gameSlotObservation('selected-a')).toBeNull()
})
