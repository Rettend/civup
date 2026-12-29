import type { UpdateStatus } from '../src/client/platform/native-updates'
import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { beforeEach, expect, test, vi } from 'vite-plus/test'
import { chooseLanguage } from '../src/client/client/preferences'
import { UpdatesPanel } from '../src/client/client/UpdatesPanel'

const native = vi.hoisted(() => ({
  status: vi.fn(),
  check: vi.fn(),
  download: vi.fn(),
  install: vi.fn(),
  cancel: vi.fn(),
  subscribe: vi.fn(),
}))
vi.mock('../src/client/platform/native-updates', () => ({ nativeUpdates: native }))
vi.mock('../src/client/platform/desktop-platform', () => ({
  isDesktop: () => true,
  desktopPlatform: { setLocale: vi.fn(async () => {}) },
}))

const initial: UpdateStatus = {
  revision: 1,
  operationId: null,
  selectionId: null,
  payloadId: null,
  configured: true,
  installEnabled: true,
  currentVersion: '1.0.0',
  version: null,
  phase: 'idle',
  downloaded: 0,
  total: null,
}
beforeEach(() => {
  vi.resetAllMocks()
  chooseLanguage('en')
  native.status.mockResolvedValue(initial)
  native.subscribe.mockResolvedValue(vi.fn())
})

test('mount reads local status without checking or downloading an update', async () => {
  render(() => <UpdatesPanel />)
  await screen.findByText('Installed version: 1.0.0')
  expect(native.check).not.toHaveBeenCalled()
  expect(native.download).not.toHaveBeenCalled()
  expect(native.install).not.toHaveBeenCalled()
})

test('unconfigured builds do not offer a fake update check', async () => {
  native.status.mockResolvedValue({ ...initial, configured: false })
  const configured = vi.fn()
  render(() => <UpdatesPanel onConfigured={configured} />)
  await waitFor(() => expect(configured).toHaveBeenCalledWith(false))
  expect(screen.queryByRole('heading', { name: 'App updates' })).toBeNull()
  expect(screen.queryByText('App updates are not configured for this build.')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Check for updates' })).toBeNull()
})

test('a local status failure is not presented as an update check or a configuration problem', async () => {
  native.status.mockRejectedValue(new Error('private native details'))
  render(() => <UpdatesPanel />)
  await screen.findByText('App updates are unavailable right now.')
  expect(native.check).not.toHaveBeenCalled()
  expect(screen.queryByText('private native details')).toBeNull()
  expect(screen.queryByText('App updates are not configured for this build.')).toBeNull()
  native.status.mockResolvedValue({ ...initial, revision: 2 })
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  await screen.findByText('Installed version: 1.0.0')
  expect(native.check).not.toHaveBeenCalled()
})

test('installation is explicit, separate from download, and disabled without the native shutdown hook', async () => {
  native.status.mockResolvedValue({ ...initial, phase: 'available', version: '1.1.0', selectionId: 'selection-a' })
  native.download.mockResolvedValue({
    ...initial,
    revision: 2,
    phase: 'ready',
    version: '1.1.0',
    selectionId: 'selection-a',
    payloadId: 'payload-a',
    installEnabled: false,
  })
  render(() => <UpdatesPanel />)
  fireEvent.click(await screen.findByRole('button', { name: 'Download update' }))
  await screen.findByText('The update is ready to install.')
  expect(native.download).toHaveBeenCalledWith('selection-a')
  expect(native.install).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'Install update' }).hasAttribute('disabled')).toBe(true)
  await screen.findByText('Update installation is not available in this build.')
})

test('native progress and cancellation remain visible, and unknown errors never become UI copy', async () => {
  let receive: ((status: UpdateStatus) => void) | undefined
  native.subscribe.mockImplementation(async callback => {
    receive = callback
    return vi.fn()
  })
  native.cancel.mockResolvedValue({ ...initial, phase: 'downloading' })
  render(() => <UpdatesPanel />)
  await screen.findByRole('button', { name: 'Check for updates' })
  receive?.({
    ...initial,
    revision: 2,
    phase: 'downloading',
    version: '1.1.0',
    downloaded: 50,
    total: 100,
    operationId: 'operation-a',
  })
  flush()
  expect(screen.getByRole('progressbar').getAttribute('value')).toBe('50')
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(native.cancel).toHaveBeenCalledOnce()
  expect(native.cancel).toHaveBeenCalledWith('operation-a')
  receive?.({ ...initial, revision: 3, phase: 'cancelled' })
  flush()
  await screen.findByText('Update cancelled.')
  receive?.({ ...initial, revision: 2, phase: 'current' })
  flush()
  expect(screen.queryByText('No newer version is available.')).toBeNull()
  native.check.mockRejectedValue(new Error('private upstream response'))
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }))
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Could not complete the app update.'))
  expect(screen.queryByText('private upstream response')).toBeNull()
})

test('a ready update installs only after a click and cannot be installed twice concurrently', async () => {
  native.status.mockResolvedValue({
    ...initial,
    phase: 'ready',
    version: '1.1.0',
    selectionId: 'selection-a',
    payloadId: 'payload-a',
  })
  let finish: ((value: UpdateStatus) => void) | undefined
  native.install.mockImplementation(
    () =>
      new Promise(resolve => {
        finish = resolve
      }),
  )
  render(() => <UpdatesPanel />)
  const install = await screen.findByRole('button', { name: 'Install update' })
  expect(native.install).not.toHaveBeenCalled()
  await screen.findByText('Installing will close the app. Finish your game first.')
  fireEvent.click(install)
  fireEvent.click(install)
  expect(native.install).toHaveBeenCalledOnce()
  expect(native.install).toHaveBeenCalledWith('selection-a', 'payload-a')
  finish?.({ ...initial, revision: 2, phase: 'installFailed' })
  await screen.findByText('Could not finish installing the update. Close and reopen the app before trying again.')
  expect(screen.getByRole('button', { name: 'Check for updates' }).hasAttribute('disabled')).toBe(true)
})

test('cancel stays responsive during a pending action and captures the visible operation identity', async () => {
  let receive: ((status: UpdateStatus) => void) | undefined
  native.subscribe.mockImplementation(async callback => {
    receive = callback
    return vi.fn()
  })
  let finish: ((status: UpdateStatus) => void) | undefined
  native.check.mockImplementation(
    () =>
      new Promise(resolve => {
        finish = resolve
      }),
  )
  native.cancel.mockResolvedValue(initial)
  render(() => <UpdatesPanel />)
  fireEvent.click(await screen.findByRole('button', { name: 'Check for updates' }))
  receive?.({ ...initial, revision: 2, phase: 'checking', operationId: 'operation-a' })
  flush()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(native.cancel.mock.calls).toEqual([['operation-a'], ['operation-a']])
  // Later progress/state must not change either already-submitted cancel's identity.
  receive?.({ ...initial, revision: 3, phase: 'downloading', operationId: 'operation-b', selectionId: 'selection-b' })
  flush()
  expect(native.cancel.mock.calls).toEqual([['operation-a'], ['operation-a']])
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(native.cancel).toHaveBeenLastCalledWith('operation-b')
  finish?.({ ...initial, revision: 4, phase: 'cancelled' })
  await screen.findByText('Update cancelled.')
})
