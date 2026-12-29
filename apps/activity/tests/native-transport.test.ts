import { beforeEach, expect, test, vi } from 'vite-plus/test'
import { activityApiGet, activityApiPost } from '../src/client/lib/activity-request'
import { NativeSocket, nativeFetch } from '../src/client/platform/native-transport'
import { canFillLobbyWithTestPlayers } from '../src/client/stores/connection-store'
const bridge = vi.hoisted(() => ({ invoke: vi.fn(), channels: [] as { onmessage?: (value: unknown) => void }[] }))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: bridge.invoke,
  Channel: class {
    onmessage?: (value: unknown) => void
    constructor() {
      bridge.channels.push(this)
    }
  },
}))
vi.mock('../src/client/platform/desktop-platform', () => ({ isDesktop: () => true }))

beforeEach(() => {
  bridge.invoke.mockReset()
  bridge.channels.length = 0
})
const response = { status: 200, body: btoa('{}'), contentType: 'application/json' }
function holdRequests() {
  const pending: { resolve: (value: typeof response) => void; reject: (error: Error) => void }[] = []
  bridge.invoke.mockImplementation((command: string) =>
    command === 'client_request'
      ? new Promise((resolve, reject) => {
          pending.push({ resolve, reject })
        })
      : Promise.resolve(),
  )
  return pending
}
test('ten concurrent shell reads dispatch before any response settles', async () => {
  const pending = holdRequests()
  const results = Promise.allSettled(Array.from({ length: 10 }, () => activityApiGet('/api/sessions')))
  try {
    await Promise.resolve()
    expect(bridge.invoke.mock.calls.filter(([command]) => command === 'client_prepare')).toHaveLength(10)
    expect(bridge.invoke.mock.calls.filter(([command]) => command === 'client_request')).toHaveLength(10)
    expect(pending).toHaveLength(10)
  } finally {
    pending.forEach(request => request.resolve(response))
    expect((await results).every(result => result.status === 'fulfilled')).toBe(true)
  }
})
test.each(['success', 'failure', 'abort'] as const)(
  'HTTP capacity rejects request seventeen before preparation and recovers after %s',
  async outcome => {
    const pending = holdRequests()
    const controller = new AbortController()
    const requests = Array.from({ length: 16 }, (_, index) =>
      nativeFetch('/api/sessions', { signal: index === 0 ? controller.signal : undefined }),
    )
    const results = Promise.allSettled(requests)
    let replacement: Promise<Response> | undefined
    try {
      await Promise.resolve()
      expect(pending).toHaveLength(16)
      await expect(nativeFetch('/api/sessions')).rejects.toThrow('Too many requests')
      expect(bridge.invoke.mock.calls.filter(([command]) => command === 'client_prepare')).toHaveLength(16)
      expect(bridge.invoke.mock.calls.filter(([command]) => command === 'client_request')).toHaveLength(16)
      if (outcome === 'success') {
        pending[0]!.resolve(response)
        await expect(requests[0]).resolves.toHaveProperty('status', 200)
      } else if (outcome === 'failure') {
        pending[0]!.reject(new Error('Synthetic request failure'))
        await expect(requests[0]).rejects.toThrow('Synthetic request failure')
      } else {
        controller.abort()
        await expect(requests[0]).rejects.toMatchObject({ name: 'AbortError' })
      }
      const firstId = bridge.invoke.mock.calls.find(([command]) => command === 'client_prepare')?.[1].id
      expect(bridge.invoke).toHaveBeenCalledWith('client_cancel', { id: firstId })
      replacement = nativeFetch('/api/sessions')
      await Promise.resolve()
      expect(pending).toHaveLength(17)
      await expect(nativeFetch('/api/sessions')).rejects.toThrow('Too many requests')
      expect(bridge.invoke.mock.calls.filter(([command]) => command === 'client_prepare')).toHaveLength(17)
    } finally {
      pending.forEach(request => request.resolve(response))
      await results
      if (replacement) await replacement
    }
  },
)
test('failed preparation releases capacity without dispatching a request', async () => {
  const pending = holdRequests()
  const results = Promise.allSettled(Array.from({ length: 15 }, () => nativeFetch('/api/sessions')))
  let replacement: Promise<Response> | undefined
  try {
    await Promise.resolve()
    bridge.invoke.mockRejectedValueOnce(new Error('Synthetic preparation failure'))
    await expect(nativeFetch('/api/sessions')).rejects.toThrow('Synthetic preparation failure')
    const failedId = bridge.invoke.mock.calls.findLast(([command]) => command === 'client_prepare')?.[1].id
    expect(bridge.invoke).toHaveBeenCalledWith('client_cancel', { id: failedId })
    expect(bridge.invoke.mock.calls.filter(([command]) => command === 'client_request')).toHaveLength(15)
    replacement = nativeFetch('/api/sessions')
    await Promise.resolve()
    expect(pending).toHaveLength(16)
    await expect(nativeFetch('/api/sessions')).rejects.toThrow('Too many requests')
    expect(bridge.invoke.mock.calls.filter(([command]) => command === 'client_prepare')).toHaveLength(17)
  } finally {
    pending.forEach(request => request.resolve(response))
    await results
    if (replacement) await replacement
  }
})
test('shared API helpers send only relative requests and JSON, never JS credentials', async () => {
  bridge.invoke.mockResolvedValue({ status: 200, body: btoa('{"ok":true}'), contentType: 'application/json' })
  await expect(activityApiGet('/api/sessions')).resolves.toEqual({ ok: true })
  await expect(activityApiPost('/api/match/synthetic/report', { placements: [] })).resolves.toEqual({ ok: true })
  const calls = bridge.invoke.mock.calls.filter(([command]) => command === 'client_request')
  expect(calls[0]?.[1]).toMatchObject({ path: '/api/sessions', method: 'GET', body: null })
  expect(calls[1]?.[1]).toMatchObject({
    path: '/api/match/synthetic/report',
    method: 'POST',
    body: '{"placements":[]}',
  })
  await expect(nativeFetch('/api/sessions', { headers: { Authorization: 'Bearer forbidden' } })).rejects.toThrow(
    'header',
  )
  expect(bridge.invoke.mock.calls.filter(([command]) => command === 'client_request')).toHaveLength(2)
})
test('test-player availability reaches the native bridge without caller-owned headers', async () => {
  bridge.invoke.mockResolvedValue({ status: 204, body: '', contentType: null })
  await expect(canFillLobbyWithTestPlayers('2v2')).resolves.toBe(true)
  expect(bridge.invoke).toHaveBeenCalledWith('client_prepare', { id: expect.any(String) })
  expect(bridge.invoke).toHaveBeenCalledWith('client_request', {
    id: expect.any(String),
    method: 'GET',
    path: '/api/lobby/2v2/fill-test',
    body: null,
  })
})
test('test-player availability respects a disabled server response over the native bridge', async () => {
  bridge.invoke.mockResolvedValue({
    status: 404,
    body: btoa('{"error":"Not found"}'),
    contentType: 'application/json',
  })
  await expect(canFillLobbyWithTestPlayers('2v2')).resolves.toBe(false)
  expect(bridge.invoke).toHaveBeenCalledWith('client_request', expect.objectContaining({ method: 'GET' }))
})
test('aborting an HTTP request cancels the native request and ignores its late response', async () => {
  let finish!: (value: unknown) => void
  bridge.invoke.mockImplementation((command: string) =>
    command === 'client_request'
      ? new Promise(resolve => {
          finish = resolve
        })
      : Promise.resolve(),
  )
  const controller = new AbortController()
  const request = nativeFetch('/api/sessions', { signal: controller.signal })
  await Promise.resolve()
  controller.abort()
  await expect(request).rejects.toMatchObject({ name: 'AbortError' })
  expect(bridge.invoke.mock.calls.some(([command]) => command === 'client_cancel')).toBe(true)
  finish({ status: 200, body: btoa('{}'), contentType: 'application/json' })
  await Promise.resolve()
})
test('socket disposal before open completion closes native state and ignores late events', async () => {
  let finish!: () => void
  bridge.invoke.mockImplementation((command: string) =>
    command === 'client_socket_open'
      ? new Promise<void>(resolve => {
          finish = resolve
        })
      : Promise.resolve(),
  )
  const socket = new NativeSocket('session', 'synthetic-session')
  const messages = vi.fn()
  socket.addEventListener('message', messages)
  await Promise.resolve()
  socket.close()
  finish()
  await Promise.resolve()
  bridge.channels[0]?.onmessage?.({ kind: 'message', data: '{}', code: 0, retryCount: 0, terminal: false })
  expect(messages).not.toHaveBeenCalled()
  expect(socket.shouldReconnect).toBe(false)
  expect(
    bridge.invoke.mock.calls.filter(([command]) => command === 'client_socket_close').length,
  ).toBeGreaterThanOrEqual(1)
})
test('native reconnect/terminal state and message acknowledgement retain the socket interface', async () => {
  bridge.invoke.mockResolvedValue(undefined)
  const socket = new NativeSocket('activity', 'synthetic-channel')
  const opened = vi.fn()
  socket.addEventListener('open', opened)
  await Promise.resolve()
  const deliver = (value: unknown) => bridge.channels[0]?.onmessage?.(value)
  deliver({ kind: 'open', code: 0, retryCount: 1, terminal: false, epoch: 2 })
  expect(opened).toHaveBeenCalledOnce()
  expect(socket.readyState).toBe(1)
  socket.send('{"type":"subscribe"}')
  deliver({ kind: 'message', data: '{"type":"overview"}', code: 0, retryCount: 1, terminal: false })
  expect(bridge.invoke.mock.calls.some(([command]) => command === 'client_socket_ack')).toBe(true)
  deliver({ kind: 'close', code: 1006, retryCount: 2, terminal: false })
  expect(socket.shouldReconnect).toBe(true)
  expect(socket.readyState).toBe(0)
  deliver({ kind: 'close', code: 4401, retryCount: 2, terminal: true })
  expect(socket.shouldReconnect).toBe(false)
  expect(socket.readyState).toBe(3)
})
test('HTTP and socket payload bounds reject before dispatch', async () => {
  await expect(nativeFetch('/api/sessions', { method: 'POST', body: 'x'.repeat(256 * 1024 + 1) })).rejects.toThrow(
    'body',
  )
  bridge.invoke.mockResolvedValue(undefined)
  const socket = new NativeSocket('session', 'synthetic-session')
  await Promise.resolve()
  bridge.channels[0]?.onmessage?.({ kind: 'open', retryCount: 0, epoch: 1 })
  expect(() => socket.send('x'.repeat(256 * 1024 + 1))).toThrow('large')
  socket.close()
})
test('an abort while preparing cannot dispatch a later mutation', async () => {
  let finish!: () => void
  bridge.invoke.mockImplementation((command: string) =>
    command === 'client_prepare'
      ? new Promise<void>(resolve => {
          finish = resolve
        })
      : Promise.resolve(),
  )
  const controller = new AbortController()
  const request = nativeFetch('/api/sessions', { method: 'POST', body: '{}', signal: controller.signal })
  controller.abort()
  finish()
  await expect(request).rejects.toMatchObject({ name: 'AbortError' })
  expect(bridge.invoke.mock.calls.some(([command]) => command === 'client_request')).toBe(false)
  expect(bridge.invoke.mock.calls.some(([command]) => command === 'client_cancel')).toBe(true)
})
test('each send keeps the native epoch from call time even when IPC settles after reconnect', async () => {
  let rejectOldSend!: (error: Error) => void
  bridge.invoke.mockImplementation((command: string, args: { epoch?: number }) => {
    if (command === 'client_socket_send' && args.epoch === 1) {
      return new Promise((_resolve, reject) => {
        rejectOldSend = reject
      })
    }
    return Promise.resolve(true)
  })
  const socket = new NativeSocket('session', 'synthetic-session')
  await Promise.resolve()
  const deliver = (value: unknown) => bridge.channels[0]?.onmessage?.(value)
  deliver({ kind: 'open', retryCount: 0, epoch: 1 })
  socket.send('old-action')
  const oldArgs = bridge.invoke.mock.calls.find(([command]) => command === 'client_socket_send')?.[1]
  expect(oldArgs).toMatchObject({ data: 'old-action', epoch: 1 })
  deliver({ kind: 'close', code: 1006, retryCount: 0, terminal: false })
  deliver({ kind: 'open', retryCount: 1, epoch: 2 })
  expect(oldArgs?.epoch).toBe(1)
  rejectOldSend(new Error('Old IPC send failed'))
  await Promise.resolve()
  expect(socket.readyState).toBe(1)
  expect(socket.shouldReconnect).toBe(true)
  socket.send('new-action')
  expect(bridge.invoke.mock.calls.findLast(([command]) => command === 'client_socket_send')?.[1]).toMatchObject({
    data: 'new-action',
    epoch: 2,
  })
  socket.close()
})
