import { cleanup, render } from '@solidjs/testing-library'
import { afterEach, expect, test, vi } from 'vitest'

const setup = vi.hoisted(() => ({ enableCapture: vi.fn(), running: false, ready: false }))
vi.mock('../src/client/platform/desktop-platform', () => ({ isDesktop: () => true }))
vi.mock('../src/client/platform/companion', () => ({
  companion: setup,
  companionBusy: () => false,
  companionError: () => null,
  companionState: () => ({
    preferences: { record: true, autoUpload: true, retentionDays: 30, saveFolders: [] },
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
    archiveFolder: 'C:/Example/archive',
    captureOptions: {
      logging: setup.ready,
      frequency: 1,
      keep: setup.ready ? 500 : 10,
      running: setup.running,
      ready: setup.ready,
    },
  }),
}))
const { RecordingSettings } = await import('../src/client/client/RecordingSettings')
afterEach(() => {
  cleanup()
  setup.enableCapture.mockClear()
  setup.running = setup.ready = false
})
test('only changes Civ settings on request while the game is closed', () => {
  const view = render(() => <RecordingSettings />)
  expect(view.getByRole('status').textContent).toContain('Game logs are off.')
  expect(view.getByRole('status').textContent).toContain('Saves kept: 10.')
  expect(setup.enableCapture).not.toHaveBeenCalled()
  view.getByRole('button', { name: 'Set up autosaves' }).click()
  expect(setup.enableCapture).toHaveBeenCalledOnce()
})
test('blocks setup while Civ is running', () => {
  setup.running = true
  const view = render(() => <RecordingSettings />)
  expect(view.getByText('Close Civ VI before changing these settings.')).toBeTruthy()
  view.getByRole('button', { name: 'Set up autosaves' }).click()
  expect(setup.enableCapture).not.toHaveBeenCalled()
})
test('shows configured logs and saves without offering another edit', () => {
  setup.ready = true
  const view = render(() => <RecordingSettings />)
  expect(view.getByRole('status').textContent).toContain('Game logs are on.')
  expect(view.queryByRole('button', { name: 'Set up autosaves' })).toBeNull()
})
