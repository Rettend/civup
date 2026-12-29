import type { CompanionState } from '../src/client/platform/companion'
import { fireEvent, render, screen } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { beforeEach, expect, test, vi } from 'vite-plus/test'
import { GameConnectionSettings } from '../src/client/client/GameConnectionSettings'
import { RecordingSettings } from '../src/client/client/RecordingSettings'

const native = vi.hoisted(() => ({
  setState: (_state: CompanionState) => {},
  preferences: vi.fn(),
  gameEnable: vi.fn(),
  game: vi.fn(),
}))
vi.mock('../src/client/platform/desktop-platform', () => ({ isDesktop: () => true }))
vi.mock('../src/client/platform/companion', () => {
  const [current, setState] = createSignal<CompanionState | null>(null)
  native.setState = setState
  return { companionState: current, companionBusy: () => false, companion: native }
})
vi.mock('../src/client/client/GameHistory', () => ({ GameHistory: () => null }))
vi.mock('../src/client/client/CompanionFeedback', () => ({ CompanionFeedback: () => null }))

function state(): CompanionState {
  return {
    preferences: {
      record: true,
      autoUpload: false,
      retentionDays: 30,
      saveFolders: [],
      gameFolder: 'C:/Games/Example',
      bridgeEnabled: false,
      bridgeDx12: true,
      overlay: false,
    },
    storage: {
      sizeGb: 2,
      choose: false,
      unsure: false,
      keepForever: false,
      custom: false,
      movingTo: null,
      oldFolder: null,
      oldFolderBytes: null,
      waiting: null,
      moveError: null,
    },
    archiveFolder: 'C:/Example/private-archive',
    status: {
      available: true,
      recording: false,
      archive_bytes: 100,
      database_bytes: 100,
      pending_uploads: 0,
      staging_bytes: 0,
      upload_storage_bytes: 0,
      storage_truncated: false,
    },
    issues: [],
    error: null,
    association: null,
    associationIntent: null,
    upload: { state: 'idle', sentBytes: 0, totalBytes: 0, code: null },
    manualUploadPending: false,
    canonicalUploadPending: false,
    componentBusy: false,
    game: { version: 1, enabled: false, connected: false, candidates: [] },
  }
}
beforeEach(() => {
  vi.clearAllMocks()
  native.setState(state())
  flush()
})

test('game connection uses the real backend preference and current discovery generation', () => {
  render(() => <GameConnectionSettings />)
  fireEvent.click(screen.getByRole('switch', { name: 'Connect to Civ while it is running' }))
  expect(native.gameEnable).toHaveBeenCalledWith(true, true)
  const value = state()
  value.preferences.bridgeEnabled = true
  value.game.candidates = [{ index: 3, backend: 'dx12', phase: 'lobby', dllVersion: '1.2' }]
  value.game.discoveryGeneration = 7
  native.setState(value)
  flush()
  expect(screen.queryByRole('button')).toBeNull()
  expect(screen.queryByText('DirectX')).toBeNull()
  value.game.candidates = [value.game.candidates[0]!, { index: 4, backend: 'dx12', phase: 'lobby', dllVersion: '1.2' }]
  native.setState({ ...value, game: { ...value.game } })
  flush()
  fireEvent.click(screen.getAllByRole('button', { name: 'Select' })[0]!)
  expect(native.game).toHaveBeenCalledWith({ kind: 'select', index: 3, generation: 7 })
  native.setState({ ...value, game: { ...value.game, connected: true } })
  flush()
  expect(screen.getByRole('status').textContent).toBe('Connected to Civ')
  expect(screen.queryByRole('button')).toBeNull()
})

test('recording switches preserve upload and retention preferences when changing one value', async () => {
  render(() => <RecordingSettings />)
  fireEvent.click(screen.getByRole('switch', { name: 'Save my games automatically' }))
  expect(native.preferences).toHaveBeenCalledWith(false, false, 30)
  native.preferences.mockClear()
  fireEvent.click(screen.getByRole('switch', { name: 'Automatically send match analysis' }))
  const turnOn = await screen.findByRole('button', { name: 'Turn on' })
  expect(native.preferences).not.toHaveBeenCalled()
  fireEvent.click(turnOn)
  expect(native.preferences).toHaveBeenCalledWith(true, true, 30)
})
