import type { ApiRequestInit } from '@civup/utils'
import { Channel, invoke } from '@tauri-apps/api/core'
import { ApiError } from '@civup/utils'

const MAX_BODY_BYTES = 256 * 1024
// Match the native HTTP reservation limit; shell startup can overlap ten requests.
const MAX_REQUESTS = 16
interface NativeResponse {
  status: number
  body: string
  contentType: string | null
}
interface NativeSocketEvent {
  kind: 'open' | 'message' | 'close'
  data: string | null
  code: number
  retryCount: number
  terminal: boolean
  epoch: number
}
export interface ClientSocket {
  readonly readyState: number
  readonly shouldReconnect: boolean
  readonly retryCount: number
  addEventListener<K extends keyof WebSocketEventMap>(type: K, listener: (event: WebSocketEventMap[K]) => void): void
  send(data: string): void
  close(code?: number, reason?: string): void
}
const sockets = new Set<NativeSocket>()
const requests = new Set<string>()
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    for (const socket of sockets) socket.close()
    for (const id of requests) void invoke('client_cancel', { id }).catch(() => {})
  })
}

export async function nativeFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const id = crypto.randomUUID()
  const signal = init.signal
  signal?.throwIfAborted()
  if (requests.size >= MAX_REQUESTS) throw new Error('Too many requests. Try again in a moment.')
  const method = (init.method ?? 'GET').toUpperCase()
  const headers = new Headers(init.headers)
  // Native owns authentication and headers. Never accept credentials from callers.
  for (const key of headers.keys())
    if (!['accept', 'content-type'].includes(key)) throw new Error('This request header is not supported in the app.')
  if (headers.has('content-type') && !headers.get('content-type')?.startsWith('application/json'))
    throw new Error('This request body is not supported in the app.')
  const body = init.body == null ? null : init.body
  if (body !== null && (typeof body !== 'string' || new TextEncoder().encode(body).byteLength > MAX_BODY_BYTES))
    throw new Error('This request body is not supported in the app.')
  let abort: (() => void) | undefined
  requests.add(id)
  try {
    await invoke('client_prepare', { id })
    signal?.throwIfAborted()
    const pending = invoke<NativeResponse>('client_request', { id, method, path, body }).catch((error: unknown) => {
      if (error === 'Sign in with Discord to continue.') throw new ApiError(error, 401)
      throw error
    })
    const aborted = new Promise<never>((_resolve, reject) => {
      abort = () => {
        void invoke('client_cancel', { id }).catch(() => {})
        // Also cancel after registration if abort overtook the original command.
        void pending.finally(() => invoke('client_cancel', { id }).catch(() => {})).catch(() => {})
        reject(signal?.reason ?? new DOMException('The request was cancelled.', 'AbortError'))
      }
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
    })
    const value = await Promise.race([pending, aborted])
    signal?.throwIfAborted()
    const bytes = Uint8Array.from(atob(value.body), c => c.charCodeAt(0))
    return new Response([204, 205, 304].includes(value.status) ? null : bytes, {
      status: value.status,
      headers: value.contentType ? { 'Content-Type': value.contentType } : undefined,
    })
  } finally {
    requests.delete(id)
    void invoke('client_cancel', { id }).catch(() => {})
    if (abort) signal?.removeEventListener('abort', abort)
  }
}
export async function nativeApiRequest<T>(path: string, init: ApiRequestInit = {}): Promise<T> {
  const body = init.body == null ? undefined : typeof init.body === 'string' ? init.body : JSON.stringify(init.body)
  const response = await nativeFetch(path, { ...init, body })
  if (!response.ok) {
    const data: unknown = await response.json().catch(() => null)
    // Only deliberately written JSON validation messages are shown, never HTML/exception bodies.
    const message =
      data && typeof data === 'object' && 'error' in data && typeof data.error === 'string'
        ? data.error
        : 'Could not complete the request. Try again.'
    throw new ApiError(message, response.status, data, response.headers)
  }
  if (response.status === 204) return null as T
  switch (init.parse ?? 'json') {
    case 'response':
      return response as T
    case 'text':
      return response.text() as Promise<T>
    case 'blob':
      return response.blob() as Promise<T>
    case 'arrayBuffer':
      return response.arrayBuffer() as Promise<T>
    default:
      return response.json() as Promise<T>
  }
}

/** Rust owns the host, bearer, reconnect loop, size limits and bounded queues. */
export class NativeSocket extends EventTarget implements ClientSocket {
  readonly id = crypto.randomUUID()
  readyState = 0
  shouldReconnect = true
  retryCount = 0
  private disposed = false
  private opening: Promise<unknown> | null = null
  private pendingSends = 0
  private epoch = 0
  constructor(party: 'session' | 'activity', room: string) {
    super()
    if (sockets.size >= 8) throw new Error('Too many match connections.')
    sockets.add(this)
    queueMicrotask(() => {
      if (!this.disposed) this.open(party, room)
    })
  }
  override addEventListener<K extends keyof WebSocketEventMap>(
    type: K,
    listener: (event: WebSocketEventMap[K]) => void,
  ): void {
    super.addEventListener(type, listener as EventListener)
  }
  private open(party: 'session' | 'activity', room: string) {
    const events = new Channel<NativeSocketEvent>()
    // oxlint-disable-next-line unicorn/prefer-add-event-listener -- Tauri IPC Channel is not an EventTarget.
    events.onmessage = value => {
      if (this.disposed) return
      this.retryCount = value.retryCount
      if (value.kind === 'message') {
        try {
          this.dispatchEvent(new MessageEvent('message', { data: value.data }))
        } finally {
          void invoke('client_socket_ack', { id: this.id }).catch(() => this.close())
        }
      } else if (value.kind === 'open') {
        this.epoch = value.epoch
        this.readyState = 1
        this.dispatchEvent(new Event('open'))
      } else {
        this.epoch = 0
        this.shouldReconnect = !value.terminal
        this.readyState = value.terminal ? 3 : 0
        this.dispatchEvent(new CloseEvent('close', { code: value.code }))
        if (value.terminal) this.dispose()
      }
    }
    this.opening = invoke('client_socket_open', { id: this.id, path: `/parties/${party}/${room}`, events }).catch(
      error => {
        if (this.disposed) return
        console.error('Native match connection failed', error)
        this.shouldReconnect = false
        this.readyState = 3
        this.dispatchEvent(new Event('error'))
        this.dispose()
      },
    )
  }
  send(data: string) {
    const epoch = this.epoch
    if (this.readyState !== 1 || this.disposed || !epoch)
      throw new DOMException('The match is disconnected.', 'InvalidStateError')
    if (new TextEncoder().encode(data).byteLength > MAX_BODY_BYTES)
      throw new RangeError('The match message was too large.')
    if (this.pendingSends >= 32) throw new Error('The match connection is busy. Try again.')
    ++this.pendingSends
    void invoke<boolean>('client_socket_send', { id: this.id, data, epoch })
      .catch(error => {
        if (this.disposed || this.epoch !== epoch) return
        console.error('Native match message failed', error)
        this.shouldReconnect = false
        this.dispatchEvent(new Event('error'))
        this.close()
      })
      .finally(() => {
        --this.pendingSends
      })
  }
  close(code = 1000, reason = '') {
    if (this.disposed) return
    this.shouldReconnect = false
    this.readyState = 3
    this.dispose()
    const close = () => invoke('client_socket_close', { id: this.id }).catch(() => {})
    void close()
    void this.opening?.finally(close)
    this.dispatchEvent(new CloseEvent('close', { code, reason }))
  }
  private dispose() {
    this.epoch = 0
    this.disposed = true
    sockets.delete(this)
  }
}
