import { flush } from 'solid-js'
import { beforeEach, expect, test, vi } from 'vite-plus/test'
import {
  account,
  accountConfigured,
  accountFailed,
  accountBusy,
  accountHandoff,
  beginAccount,
  cancelAccount,
  endAccount,
  refreshAccount,
} from '../src/client/client/account'
const bridge = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: bridge.invoke }))
vi.mock('../src/client/platform/desktop-platform', () => ({ isDesktop: () => true }))
beforeEach(() => {
  bridge.invoke.mockReset()
})
test('startup network failure keeps sign-in available and a successful retry clears the error', async () => {
  bridge.invoke.mockRejectedValueOnce(new Error('offline'))
  await refreshAccount()
  flush()
  expect(accountConfigured()).not.toBe(false)
  expect(accountFailed()).toBe(true)
  bridge.invoke.mockResolvedValueOnce({ user: null, configured: true })
  await refreshAccount()
  flush()
  expect(accountConfigured()).toBe(true)
  expect(accountFailed()).toBe(false)
})
test('unconfigured builds remain distinct from an unauthenticated session', async () => {
  bridge.invoke.mockResolvedValueOnce({ user: null, configured: false })
  await refreshAccount()
  flush()
  expect(accountConfigured()).toBe(false)
  bridge.invoke.mockResolvedValueOnce({ user: null, configured: true })
  await refreshAccount()
  flush()
  expect(accountConfigured()).toBe(true)
})
test('a failed begin finishing after cancellation cannot overwrite the new UI state', async () => {
  let reject!: (error: Error) => void
  bridge.invoke.mockImplementation((command: string) =>
    command === 'account_begin'
      ? new Promise((_resolve, fail) => {
          reject = fail
        })
      : Promise.resolve(1),
  )
  const pending = beginAccount()
  await Promise.resolve()
  flush()
  await cancelAccount()
  flush()
  reject(new Error('late begin'))
  await pending
  flush()
  expect(accountBusy()).toBe(false)
  expect(accountFailed()).toBe(false)
})
test('sign-out invalidates an older startup refresh', async () => {
  let finish!: (value: unknown) => void
  let sessions = 0
  bridge.invoke.mockImplementation((command: string) =>
    command === 'account_session' && ++sessions === 1
      ? new Promise(resolve => {
          finish = resolve
        })
      : Promise.resolve({ user: null, configured: true }),
  )
  const pending = refreshAccount()
  await endAccount()
  flush()
  finish({ user: { playerId: 'old-player' }, configured: true })
  await pending
  flush()
  expect(account()).toBeNull()
})
test('cancellation before native preparation completes never starts the async handoff', async () => {
  let finish!: (generation: number) => void
  bridge.invoke.mockImplementation((command: string) =>
    command === 'account_prepare'
      ? new Promise<number>(resolve => {
          finish = resolve
        })
      : Promise.resolve(),
  )
  const pending = beginAccount()
  await cancelAccount()
  finish(7)
  await pending
  flush()
  expect(bridge.invoke.mock.calls.some(([command]) => command === 'account_begin')).toBe(false)
  expect(accountBusy()).toBe(false)
})
test('Steam unlink uses a prepared native request and releases its reservation', async () => {
  bridge.invoke.mockResolvedValue({ user: null, configured: true })
  await endAccount(true)
  flush()
  const prepared = bridge.invoke.mock.calls.find(([command]) => command === 'client_prepare')?.[1]
  expect(prepared?.id).toEqual(expect.any(String))
  expect(bridge.invoke.mock.calls.find(([command]) => command === 'account_unlink_steam')?.[1]).toEqual(prepared)
  expect(bridge.invoke.mock.calls.find(([command]) => command === 'client_cancel')?.[1]).toEqual(prepared)
  expect(accountBusy()).toBe(false)
})
test('cancelling a queued Steam unlink never starts it after preparation settles', async () => {
  let finish!: () => void
  bridge.invoke.mockImplementation((command: string) =>
    command === 'client_prepare'
      ? new Promise<void>(resolve => {
          finish = resolve
        })
      : Promise.resolve(),
  )
  const pending = endAccount(true)
  await cancelAccount()
  finish()
  await pending
  flush()
  expect(bridge.invoke.mock.calls.some(([command]) => command === 'account_unlink_steam')).toBe(false)
  expect(bridge.invoke.mock.calls.some(([command]) => command === 'client_cancel')).toBe(true)
  expect(accountBusy()).toBe(false)
})
test('cancelling after unlink dispatch cancels its native reservation before the RPC settles', async () => {
  let rejectUnlink!: (error: Error) => void
  bridge.invoke.mockImplementation((command: string) =>
    command === 'account_unlink_steam'
      ? new Promise((_resolve, reject) => {
          rejectUnlink = reject
        })
      : Promise.resolve(),
  )
  const pending = endAccount(true)
  await Promise.resolve()
  flush()
  const unlink = bridge.invoke.mock.calls.find(([command]) => command === 'account_unlink_steam')?.[1]
  expect(unlink?.id).toEqual(expect.any(String))
  expect(accountBusy()).toBe(true)
  expect(accountHandoff()).toBe(false)
  expect(bridge.invoke.mock.calls.some(([command]) => command === 'client_cancel')).toBe(false)

  // The async native unlink exists, but its deferred invocation has not settled
  // (and may not have been polled). Cancel must reach Rust now, not in finally.
  await cancelAccount()
  expect(bridge.invoke.mock.calls.find(([command]) => command === 'client_cancel')?.[1]).toEqual(unlink)
  rejectUnlink(new Error('The request was cancelled.'))
  await pending
  flush()
  expect(accountBusy()).toBe(false)
  expect(accountHandoff()).toBe(false)
  expect(accountFailed()).toBe(false)
})
