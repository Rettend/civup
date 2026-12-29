import type { LocalAlert } from '../src/client/client/notification-dispatcher'
import { createRoot, flush } from 'solid-js'
import { afterEach, expect, test, vi } from 'vite-plus/test'
import { createLocalDelivery } from '../src/client/platform/notification-adapter'
vi.mock('../../../config/brand.json', () => ({ default: { name: 'Test Match Client' } }))
const native = vi.hoisted(() => ({ desktop: false, embedded: false, invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }))
vi.mock('../src/client/platform/desktop-platform', () => ({
  isDesktop: () => native.desktop,
  isEmbedded: () => native.embedded,
}))

const alert: LocalAlert = { keys: ['test'], event: 'friend_request', createdAt: 1 }
afterEach(() => {
  native.desktop = false
  native.embedded = false
  native.invoke.mockReset()
})
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return { promise, resolve }
}
function browser(permission: NotificationPermission = 'default') {
  const request = vi.fn(async () => permission)
  const close = vi.fn()
  const show = vi.fn()
  class FakeNotification {
    static permission = permission
    static requestPermission = request
    constructor(...args: unknown[]) {
      show(...args)
    }
    close = close
  }
  vi.stubGlobal('Notification', FakeNotification)
  vi.stubGlobal('isSecureContext', true)
  return { request, close, show, Notification: FakeNotification }
}
const create = () => createRoot(dispose => ({ ...createLocalDelivery(() => 'Friend request'), dispose }))

test('inspection and event delivery never request browser permission', async () => {
  const platform = browser()
  const local = create()
  await local.inspect()
  flush()
  await local.adapter.deliver('system', alert, () => true)
  expect(local.system()).toBe('default')
  expect(platform.request).not.toHaveBeenCalled()
  expect(platform.show).not.toHaveBeenCalled()
  await local.requestSystem()
  flush()
  expect(platform.request).toHaveBeenCalledTimes(1)
  local.dispose()
})

test('insecure, embedded and absent browser capabilities stay unavailable without prompts', async () => {
  const platform = browser('granted')
  const local = create()
  vi.stubGlobal('isSecureContext', false)
  await local.inspect()
  flush()
  expect(local.system()).toBe('unavailable')
  vi.stubGlobal('isSecureContext', true)
  native.embedded = true
  await local.inspect()
  flush()
  expect(local.system()).toBe('unavailable')
  native.embedded = false
  vi.stubGlobal('Notification', undefined)
  await local.inspect()
  flush()
  expect(local.system()).toBe('unavailable')
  expect(platform.show).not.toHaveBeenCalled()
  expect(platform.request).not.toHaveBeenCalled()
  local.dispose()
})

test('permission denied and revoked permission do not claim delivery', async () => {
  const platform = browser('denied')
  const local = create()
  await local.inspect()
  flush()
  expect(local.system()).toBe('denied')
  await local.adapter.deliver('system', alert, () => true)
  expect(platform.show).not.toHaveBeenCalled()
  platform.Notification.permission = 'granted'
  await local.inspect()
  flush()
  platform.Notification.permission = 'denied'
  await local.adapter.deliver('system', alert, () => true)
  flush()
  expect(local.system()).toBe('denied')
  expect(platform.show).not.toHaveBeenCalled()
  local.dispose()
})

test('identity reset rejects a delayed browser permission result', async () => {
  const platform = browser()
  const pending = deferred<NotificationPermission>()
  platform.request.mockImplementation(() => pending.promise)
  const local = create()
  await local.inspect()
  flush()
  const request = local.requestSystem()
  await local.requestSystem()
  expect(platform.request).toHaveBeenCalledTimes(1)
  local.adapter.reset()
  pending.resolve('granted')
  await request
  flush()
  expect(local.system()).not.toBe('granted')
  expect(platform.show).not.toHaveBeenCalled()
  local.dispose()
})

test('browser alerts use localized labels only, one replacement slot, no links or server text', async () => {
  const platform = browser('granted')
  const local = create()
  await local.inspect()
  flush()
  await local.adapter.deliver('system', alert, () => false)
  expect(platform.show).not.toHaveBeenCalled()
  await local.adapter.deliver('system', alert, () => true)
  await local.adapter.deliver('system', alert, () => true)
  expect(platform.show.mock.calls[0]).toEqual([
    'Test Match Client',
    { body: 'Friend request', tag: 'civup-local', silent: true },
  ])
  expect(platform.close).toHaveBeenCalledTimes(1)
  local.adapter.reset()
  expect(platform.close).toHaveBeenCalledTimes(2)
  local.dispose()
})

test('native checks are read-only, in-flight delivery is bounded and reset fences a delayed check', async () => {
  native.desktop = true
  native.invoke.mockResolvedValue('granted')
  const local = create()
  await local.inspect()
  flush()
  expect(native.invoke.mock.calls).toEqual([['notification_permission']])
  const pending = deferred<string>()
  native.invoke.mockImplementation(() => pending.promise)
  const delivery = local.adapter.deliver('system', alert, () => true)
  await local.adapter.deliver('system', alert, () => true)
  expect(native.invoke).toHaveBeenCalledTimes(2)
  local.adapter.reset()
  pending.resolve('granted')
  await delivery
  expect(native.invoke.mock.calls.some(call => call[0] === 'notification_show')).toBe(false)
  local.dispose()
})

test('native permission read failures remain visible and recover without requesting permission', async () => {
  const platform = browser('granted')
  native.desktop = true
  native.invoke.mockRejectedValue(new Error('internal native failure'))
  const local = create()
  await local.inspect()
  flush()
  expect(local.system()).toBe('failed')
  expect(platform.request).not.toHaveBeenCalled()
  native.invoke.mockResolvedValue('granted')
  await local.inspect()
  flush()
  expect(local.system()).toBe('granted')
  expect(native.invoke.mock.calls).toEqual([['notification_permission'], ['notification_permission']])
  native.invoke.mockRejectedValue(new Error('internal native failure'))
  await local.requestSystem()
  flush()
  expect(local.system()).toBe('failed')
  expect(platform.request).not.toHaveBeenCalled()
  local.dispose()
})

test('audio unlock is gesture-only; suspended audio never auto-resumes, resets close it', async () => {
  const resume = vi.fn(async () => {})
  const close = vi.fn(async () => {})
  const start = vi.fn()
  let state = 'suspended'
  const node = () => ({
    connect: vi.fn(),
    disconnect: vi.fn(),
    frequency: { value: 0 },
    gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
    start,
    stop: vi.fn(),
    addEventListener: vi.fn(),
  })
  class FakeAudio {
    get state() {
      return state
    }
    currentTime = 0
    destination = {}
    resume = resume
    close = close
    createOscillator = node
    createGain = node
  }
  vi.stubGlobal('AudioContext', FakeAudio)
  const local = create()
  await local.inspect()
  flush()
  await local.adapter.deliver('sound', alert, () => true)
  expect(resume).not.toHaveBeenCalled()
  expect(start).not.toHaveBeenCalled()
  await local.enableSound()
  flush()
  expect(local.sound()).toBe('locked')
  state = 'running'
  await local.enableSound()
  flush()
  expect(local.sound()).toBe('ready')
  await local.adapter.deliver('sound', alert, () => true)
  await local.adapter.deliver('sound', alert, () => true)
  expect(start).toHaveBeenCalledTimes(1)
  state = 'suspended'
  await local.adapter.deliver('sound', alert, () => true)
  flush()
  expect(local.sound()).toBe('locked')
  expect(resume).toHaveBeenCalledTimes(2)
  local.adapter.reset()
  expect(close).toHaveBeenCalledTimes(1)
  local.dispose()
})

test('audio unavailable and rejected unlock are reflected truthfully', async () => {
  vi.stubGlobal('AudioContext', undefined)
  const local = create()
  await local.inspect()
  flush()
  expect(local.sound()).toBe('unavailable')
  vi.stubGlobal(
    'AudioContext',
    class {
      resume = () => Promise.reject(new Error('autoplay blocked'))
      close = async () => {}
    },
  )
  await local.enableSound()
  flush()
  expect(local.sound()).toBe('failed')
  local.adapter.reset()
  local.dispose()
})
