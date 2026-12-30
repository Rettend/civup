import type { SocialServices } from '../src/client/client/social-state'
import type {
  ChatClientMessage,
  ChatMessage,
  ChatServerMessage,
  Friendship,
  InboxItem,
  SocialPage,
} from '@civup/session'
import { createRoot, flush } from 'solid-js'
import { afterEach, expect, test, vi } from 'vite-plus/test'
import { createChatState } from '../src/client/client/chat-state'
import { createSocialState, startSocialPresence } from '../src/client/client/social-state'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})
const item: InboxItem = {
  id: 'note-1',
  event: 'friend_request',
  createdAt: 1,
  readAt: null,
  actionable: true,
  actionId: 'request-1',
  payload: { fromPlayerId: '200' },
  channels: [],
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return { promise, resolve }
}
function socialHarness(overrides: Partial<SocialServices> = {}) {
  const calls: Array<{ path: string; method: string; body?: unknown }> = []
  const services: SocialServices = {
    get: async <T>(path: string) => {
      if (path === '/api/social/me') return { privacy: { presence: 'friends' } } as T
      if (path.includes('/inbox?')) return { items: [{ ...item }], nextCursor: 'page-2' } as T
      if (path.endsWith('/counts')) return { unread: 1, actionable: 1, moreUnread: false, moreActionable: false } as T
      return { items: [], nextCursor: null } as T
    },
    write: async <T>(path: string, method: string, body?: unknown) => {
      calls.push({ path, method, body })
      return { ok: true } as T
    },
    ...overrides,
  }
  const state = createRoot(dispose => ({ ...createSocialState(services), disposeRoot: dispose }))
  state.identify('100')
  flush()
  return { state, calls, services }
}

test('reading a durable inbox action never accepts or resolves it; filters retain independent pages', async () => {
  const { state, calls } = socialHarness()
  await state.loadInbox('all')
  await state.loadInbox('actionable')
  await state.loadInbox('unread')
  flush()
  expect(await state.markRead([item.id])).toBe(true)
  flush()
  expect(state.inbox().all.items[0]?.readAt).not.toBeNull()
  expect(state.inbox().actionable.items[0]?.actionable).toBe(true)
  expect(state.inbox().actionable.nextCursor).toBe('page-2')
  expect(state.inbox().unread.items).toEqual([])
  expect(calls).toEqual([{ path: '/api/social/inbox/read', method: 'POST', body: { ids: ['note-1'] } }])
  await state.respond(state.inbox().actionable.items[0]!, 'accept')
  flush()
  expect(state.inbox().all.items[0]?.actionable).toBe(false)
  expect(state.inbox().actionable.items).toEqual([])
  expect(calls.at(-1)?.path).toBe('/api/social/friends/requests/request-1/accept')
  state.dispose()
  state.disposeRoot()
})

test('an accepted invite cannot escape its identity generation while relationship refresh is pending', async () => {
  const refreshing = deferred<void>()
  const friends = deferred<SocialPage<Friendship>>()
  const { state } = socialHarness({
    get: async <T>(path: string) => {
      if (path.includes('/friends?state=accepted')) {
        refreshing.resolve()
        return (await friends.promise) as T
      }
      if (path === '/api/social/me') return { privacy: { presence: 'friends' } } as T
      return { items: [], nextCursor: null } as T
    },
    write: async <T>() => ({ id: 'invite-1', sessionId: 'room-1', state: 'accepted' }) as T,
  })
  const response = state.respond({ ...item, event: 'invite', actionId: 'invite-1' }, 'accept')
  await refreshing.promise
  state.identify('101')
  flush()
  friends.resolve({ items: [], nextCursor: null })
  expect(await response).toBeNull()
  expect(state.identity()).toBe('101')
  state.dispose()
  state.disposeRoot()
})

test.each(['accept', 'dismiss', 'remove', 'block'] as const)(
  'inbox membership and freshness follow a friend %s without marking notifications read',
  async kind => {
    const invite: InboxItem = { ...item, id: 'note-2', event: 'invite', actionId: 'invite-1' }
    let changed = false
    let newNotification = false
    const { state } = socialHarness({
      get: async <T>(path: string) => {
        if (path === '/api/social/me') return { privacy: { presence: 'friends' } } as T
        if (path.includes('/inbox?')) {
          const filter = new URL(path, 'https://example.test').searchParams.get('filter')
          const items = [structuredClone(item), structuredClone(invite)]
          for (const value of items) value.actionable = changed ? value.event === 'invite' && kind !== 'block' : true
          if (newNotification) items.push({ ...invite, id: 'note-3', actionId: 'invite-2', actionable: true })
          return {
            items: filter === 'actionable' ? items.filter(value => value.actionable) : items,
            nextCursor: 'page-2',
          } as T
        }
        return { items: [], nextCursor: null } as T
      },
      write: async <T>() => {
        changed = true
        return { ok: true } as T
      },
    })
    await state.loadInbox('all')
    await state.loadInbox('unread')
    await state.loadInbox('actionable')
    flush()
    if (kind === 'block') await state.control('200', { blocked: true })
    else await state.friendAction(kind, kind === 'remove' ? '200' : 'request-1')
    flush()
    expect(state.inbox().actionable.items.map(value => value.id)).toEqual(kind === 'block' ? [] : ['note-2'])
    expect(state.inbox().unread.items).toHaveLength(2)
    expect(state.inbox().all.items[0]).toMatchObject({ readAt: null, actionable: false })
    expect(state.inbox().actionable.nextCursor).toBe('page-2')
    newNotification = true
    await state.loadInbox('actionable')
    flush()
    expect(state.inbox().actionable.items.some(value => value.id === 'note-3')).toBe(true)
    state.dispose()
    state.disposeRoot()
  },
)

test('a pending unread snapshot cannot restore an item after its read is saved', async () => {
  const snapshot = deferred<SocialPage<InboxItem>>()
  let hold = false
  const { state } = socialHarness({
    get: async <T>(path: string) => {
      if (path === '/api/social/me') return { privacy: { presence: 'friends' } } as T
      if (path.includes('/inbox?'))
        return (hold ? await snapshot.promise : { items: [{ ...item }], nextCursor: 'page-2' }) as T
      return {} as T
    },
  })
  await state.loadInbox('unread')
  flush()
  hold = true
  const reading = state.loadInbox('unread', false, true)
  await state.markRead([item.id])
  flush()
  snapshot.resolve({ items: [{ ...item }], nextCursor: 'page-2' })
  await reading
  flush()
  expect(state.inbox().unread.items).toEqual([])
  state.dispose()
  state.disposeRoot()
})

test('marking as read updates the list and count at once, sends batches of 50, and undoes only a failed batch', async () => {
  const items = Array.from({ length: 60 }, (_, index) => ({ ...item, id: `note-${index}`, createdAt: 100 - index }))
  const sent: string[][] = []
  const saving = deferred<void>()
  let unread = 60
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const { state } = socialHarness({
    get: async <T>(path: string) => {
      if (path === '/api/social/me') return { privacy: { presence: 'friends' } } as T
      if (path.endsWith('/counts')) return { unread, actionable: 0, moreUnread: false, moreActionable: false } as T
      return { items: structuredClone(items), nextCursor: null } as T
    },
    write: async <T>(_path: string, _method: string, body?: unknown) => {
      const { ids } = body as { ids: string[] }
      sent.push(ids)
      if (sent.length === 1) {
        await saving.promise
        unread -= ids.length
        return { ok: true } as T
      }
      throw new Error('offline')
    },
  })
  await state.loadInbox('all')
  flush()
  const marking = state.markRead(items.map(value => value.id))
  flush()
  expect(state.counts().unread).toBe(0)
  expect(state.inbox().all.items.every(value => value.readAt !== null)).toBe(true)
  saving.resolve()
  expect(await marking).toBe(false)
  flush()
  expect(sent.map(ids => ids.length)).toEqual([50, 10])
  expect(state.counts().unread).toBe(10)
  expect(
    state
      .inbox()
      .all.items.filter(value => value.readAt === null)
      .map(value => value.id),
  ).toEqual(sent[1])
  state.dispose()
  state.disposeRoot()
})

test('notifications seen in the Unread list stay there until the panel closes', async () => {
  const { state } = socialHarness()
  await state.loadInbox('unread')
  flush()
  await state.viewInbox([item.id])
  flush()
  expect(state.inbox().unread.items[0]?.readAt).not.toBeNull()
  state.closeInbox()
  flush()
  expect(state.inbox().unread.items).toEqual([])
  state.dispose()
  state.disposeRoot()
})

test.each(['accept', 'decline'] as const)(
  'an invite %s resolves its action independently of its saved read state',
  async response => {
    const invite = { ...item, event: 'invite' as const, actionId: 'invite-1' }
    const { state } = socialHarness({
      get: async <T>(path: string) => {
        if (path === '/api/social/me') return { privacy: { presence: 'friends' } } as T
        return { items: path.includes('/inbox?') ? [invite] : [], nextCursor: null } as T
      },
      write: async <T>() =>
        ({ id: 'invite-1', sessionId: 'room-1', state: response === 'accept' ? 'accepted' : 'declined' }) as T,
    })
    await state.loadInbox('all')
    await state.loadInbox('unread')
    await state.loadInbox('actionable')
    flush()
    await state.markRead([invite.id])
    flush()
    expect(state.inbox().unread.items).toEqual([])
    expect(state.inbox().actionable.items[0]?.actionable).toBe(true)
    await state.respond(invite, response)
    flush()
    expect(state.inbox().actionable.items).toEqual([])
    expect(state.inbox().all.items[0]?.actionable).toBe(false)
    expect(state.inbox().all.items[0]?.readAt).not.toBeNull()
    state.dispose()
    state.disposeRoot()
  },
)

test('personal mute and unmute refresh only controls, without polling friendships or the inbox', async () => {
  const reads: string[] = []
  let muted = false
  const { state } = socialHarness({
    get: async <T>(path: string) => {
      reads.push(path)
      if (path === '/api/social/me') return { privacy: { presence: 'friends' } } as T
      return {
        items: muted
          ? [{ playerId: '200', username: 'example', displayName: 'Example', avatarUrl: null, muted, blocked: false }]
          : [],
      } as T
    },
    write: async <T>(_path: string, _method: string, body: unknown) => {
      muted = (body as { muted: boolean }).muted
      return { ok: true } as T
    },
  })
  reads.length = 0
  await state.control('200', { muted: true })
  flush()
  expect(state.controls()[0]?.muted).toBe(true)
  await state.control('200', { muted: false })
  flush()
  expect(state.controls()).toEqual([])
  expect(reads).toEqual(['/api/social/controls', '/api/social/controls'])
  state.dispose()
  state.disposeRoot()
})

test('cached live presence expires even if the friends panel stays open, without friendship polling', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(100_000)
  const reads: string[] = []
  const { state } = socialHarness({
    get: async <T>(path: string) => {
      reads.push(path)
      if (path === '/api/social/me') return { privacy: { presence: 'friends' } } as T
      if (path.includes('/friends?')) {
        return {
          items: [
            {
              id: 'friend-1',
              state: 'accepted',
              player: { playerId: '200', username: 'example', displayName: 'Example', avatarUrl: null },
            },
          ],
          nextCursor: null,
        } as T
      }
      return { items: [{ playerId: '200', state: 'online', sessionId: null }] } as T
    },
  })
  await state.loadFriends('accepted')
  flush()
  expect(state.presence()[0]?.state).toBe('online')
  await vi.advanceTimersByTimeAsync(180_000)
  flush()
  expect(state.presence()).toEqual([])
  expect(reads.filter(path => path.includes('/friends?'))).toHaveLength(1)
  state.dispose()
  state.disposeRoot()
})

test('ambiguous invite failure keeps its idempotency key and exposes an action error without a false success', async () => {
  const writes: unknown[] = []
  let fail = true
  const { state } = socialHarness({
    write: async <T>(_path: string, _method: string, body?: unknown) => {
      writes.push(body)
      if (fail) throw new Error('private internal detail')
      return {} as T
    },
  })
  state.setSessionId('room-1')
  flush()
  expect(await state.invite('200')).toBe(false)
  flush()
  expect(state.errors()).toContain('invite:200')
  fail = false
  expect(await state.invite('200')).toBe(true)
  flush()
  expect(writes[0]).toEqual(writes[1])
  expect(state.errors()).not.toContain('invite:200')
  state.dispose()
  state.disposeRoot()
})

test('sign-out aborts in-flight search and prevents an old account from repopulating state', async () => {
  let resolve!: (value: unknown) => void
  let signal: AbortSignal | undefined
  const { state } = socialHarness({
    get: <T>(path: string, currentSignal?: AbortSignal) => {
      if (path.includes('/players')) {
        signal = currentSignal
        return new Promise<T>(done => {
          resolve = done as (value: unknown) => void
        })
      }
      return Promise.resolve({ privacy: { presence: 'friends' } } as T)
    },
  })
  const searching = state.search('someone')
  state.identify(null)
  flush()
  expect(signal?.aborted).toBe(true)
  resolve({ items: [{ playerId: '200', displayName: 'Old account result' }] })
  await searching
  flush()
  expect(state.searchResults()).toEqual([])
  expect(state.pending()).toEqual([])
  state.disposeRoot()
})

test('presence follows actual focus, sends no per-render writes, and cleans up its heartbeat', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(100_000)
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  const write = vi.fn(async (_path: string, _method: string, _body?: unknown) => ({ ok: true }))
  const stop = startSocialPresence(() => 'room-1', {
    get: async <T>() => ({}) as T,
    write: async <T>(path: string, method: string, body?: unknown) => (await write(path, method, body)) as T,
  })
  window.dispatchEvent(new Event('focus'))
  window.dispatchEvent(new Event('focus'))
  expect(write).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(write).toHaveBeenCalledTimes(2)
  window.dispatchEvent(new Event('blur'))
  expect(write.mock.calls.at(-1)).toEqual(['/api/social/presence', 'POST', { foreground: false }])
  stop()
  await vi.advanceTimersByTimeAsync(180_000)
  expect(write).toHaveBeenCalledTimes(3)
})

test('canonical session and phase changes update presence immediately while unchanged foreground remains throttled', () => {
  vi.useFakeTimers()
  vi.setSystemTime(100_000)
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  let session = 'room-1',
    phase = 'draft'
  const writes: unknown[] = []
  const stop = startSocialPresence(
    () => session,
    {
      get: async <T>() => ({}) as T,
      write: async <T>(_path: string, _method: string, body?: unknown) => {
        writes.push(body)
        return {} as T
      },
    },
    () => phase,
  )
  for (let i = 0; i < 5; i++) stop.update()
  expect(writes).toEqual([{ foreground: true, sessionId: 'room-1' }])
  phase = 'active'
  stop.update()
  stop.update()
  session = 'room-2'
  stop.update()
  stop.update()
  expect(writes).toEqual([
    { foreground: true, sessionId: 'room-1' },
    { foreground: true, sessionId: 'room-1' },
    { foreground: true, sessionId: 'room-2' },
  ])
  stop()
})

function chatHarness() {
  let accept!: (message: ChatServerMessage) => void
  const send = vi.fn((_message: ChatClientMessage) => true)
  let nextSequence = 7
  const history = vi.fn(async () => ({
    type: 'chat-history' as const,
    sessionId: 'room-1',
    messages: [],
    nextBefore: null,
    nextSequence,
  }))
  const unsubscribe = vi.fn()
  const chat = createRoot(dispose => ({
    ...createChatState('room-1', {
      history,
      send,
      subscribe: callback => {
        accept = callback
        return unsubscribe
      },
    }),
    disposeRoot: dispose,
  }))
  return {
    chat,
    send,
    history,
    unsubscribe,
    accept: (message: ChatServerMessage) => accept(message),
    sequence: (value: number) => {
      nextSequence = value
    },
  }
}

test('disconnect retry sends the exact actor/session sequence even when reconnect history has advanced', async () => {
  const { chat, send, accept, sequence } = chatHarness()
  await chat.refresh()
  flush()
  expect(chat.send({ text: '<img src=x onerror=alert(1)>' })).toBe(true)
  chat.disconnected()
  sequence(8)
  await chat.refresh()
  flush()
  expect(chat.send({ text: 'a different message' })).toBe(false)
  chat.retry()
  expect(send.mock.calls[0]).toEqual(send.mock.calls[1])
  expect(send.mock.calls[1]?.[0]).toMatchObject({ sequence: 7 })
  accept({ type: 'chat-ack', sessionId: 'another-room', sequence: 7, nextSequence: 8, alreadyApplied: true })
  flush()
  expect(chat.pending()).toBe(true)
  accept({ type: 'chat-ack', sessionId: 'room-1', sequence: 7, nextSequence: 8, alreadyApplied: true })
  flush()
  expect(chat.pending()).toBe(false)
  expect(chat.send({ text: 'Two minutes' })).toBe(true)
  expect(send.mock.calls.at(-1)?.[0]).toMatchObject({ sequence: 8, text: 'Two minutes' })
  chat.dispose()
  chat.disposeRoot()
})

test.each(['This match is closed.', 'This match is private.'])('blocks chat after refusal: %s', async message => {
  const { chat, accept } = chatHarness()
  await chat.refresh()
  flush()
  chat.send({ text: 'hello' })
  accept({ type: 'chat-error', message })
  flush()
  expect(chat.blocked()).toBe(true)
  chat.dispose()
  chat.disposeRoot()
})

test('rejected stale sequence refreshes history but does not automatically resend with a new sequence', async () => {
  const { chat, send, accept, sequence, history, unsubscribe } = chatHarness()
  await chat.refresh()
  chat.send({ text: 'hello' })
  sequence(15)
  accept({ type: 'chat-error', message: 'Chat changed on another device. Reload chat before sending this message.' })
  await Promise.resolve()
  await Promise.resolve()
  flush()
  expect(history).toHaveBeenCalledTimes(2)
  expect(send).toHaveBeenCalledTimes(1)
  expect(chat.error()).toBe('changed')
  chat.send({ text: 'reviewed message' })
  expect(send.mock.calls.at(-1)?.[0]).toMatchObject({ sequence: 15 })
  chat.dispose()
  chat.disposeRoot()
  expect(unsubscribe).toHaveBeenCalledOnce()
})

test('chat validates UTF-8 length before sending and aborts pending history on unmount', async () => {
  let signal: AbortSignal | undefined
  const send = vi.fn(() => true)
  const chat = createRoot(dispose => ({
    ...createChatState('room-1', {
      send,
      subscribe: () => () => {},
      history: (_before, value) => {
        signal = value
        return new Promise(() => {})
      },
    }),
    disposeRoot: dispose,
  }))
  void chat.refresh()
  expect(chat.send({ text: '界'.repeat(200) })).toBe(false)
  chat.dispose()
  chat.disposeRoot()
  expect(signal?.aborted).toBe(true)
  expect(send).not.toHaveBeenCalled()
})

test('a deletion arriving before deferred initial history redacts every later merge of that message', async () => {
  const history = deferred<Extract<ChatServerMessage, { type: 'chat-history' }>>()
  let accept!: (message: ChatServerMessage) => void
  const message: ChatMessage = {
    id: 9,
    player: { playerId: '200', username: 'example', displayName: 'Example', avatarUrl: null },
    createdAt: 1,
    text: 'removed text',
    deleted: false,
  }
  const chat = createRoot(dispose => ({
    ...createChatState('room-1', {
      history: () => history.promise,
      send: () => true,
      subscribe: callback => {
        accept = callback
        return () => {}
      },
    }),
    disposeRoot: dispose,
  }))
  const reading = chat.refresh()
  accept({ type: 'chat-moderated', sessionId: 'room-1', action: 'delete_message', targetId: '200', messageId: 9 })
  history.resolve({ type: 'chat-history', sessionId: 'room-1', messages: [message], nextSequence: 1, nextBefore: null })
  await reading
  flush()
  expect(chat.messages()[0]).toMatchObject({ id: 9, deleted: true, text: null })
  accept({ type: 'chat-message', sessionId: 'room-1', message: { ...message, text: 'removed text' } })
  flush()
  expect(chat.messages()[0]).toMatchObject({ deleted: true, text: null })
  chat.dispose()
  chat.disposeRoot()
})

test.each([false, true])(
  'pruned deletions cannot resurrect from stale history with an already-loaded row: %s',
  async loaded => {
    const history = deferred<Extract<ChatServerMessage, { type: 'chat-history' }>>()
    let accept!: (message: ChatServerMessage) => void
    const message: ChatMessage = {
      id: 9,
      player: { playerId: '200', username: 'example', displayName: 'Example', avatarUrl: null },
      createdAt: 1,
      text: 'removed text from delayed snapshot',
      deleted: false,
    }
    const chat = createRoot(dispose => ({
      ...createChatState('room-1', {
        history: () => history.promise,
        send: () => true,
        subscribe: callback => {
          accept = callback
          return () => {}
        },
      }),
      disposeRoot: dispose,
    }))
    if (loaded) {
      accept({ type: 'chat-message', sessionId: 'room-1', message })
      flush()
    }
    const reading = chat.refresh()
    // Other authors' text frames may be personally filtered while their moderation frames still arrive.
    for (let id = 9; id <= 265; id++)
      accept({ type: 'chat-moderated', sessionId: 'room-1', action: 'delete_message', targetId: '200', messageId: id })
    history.resolve({
      type: 'chat-history',
      sessionId: 'room-1',
      messages: [message, { ...message, id: 300, text: 'still visible' }],
      nextSequence: 1,
      nextBefore: null,
    })
    await reading
    flush()
    const old = chat.messages().find(value => value.id === 9)
    if (loaded) expect(old).toMatchObject({ deleted: true, text: null })
    else expect(old).toBeUndefined()
    expect(chat.messages().find(value => value.id === 300)?.text).toBe('still visible')
    accept({ type: 'chat-message', sessionId: 'room-1', message })
    flush()
    expect(chat.messages().some(value => value.id === 9 && !value.deleted)).toBe(false)
    chat.dispose()
    chat.disposeRoot()
  },
)

test.each([new Error('native outgoing queue full'), new TypeError('transport interrupted')])(
  'synchronous send failure retains an immutable exact retry: %s',
  async cause => {
    const { chat, send, accept } = chatHarness()
    await chat.refresh()
    flush()
    send.mockImplementationOnce(() => {
      throw cause
    })
    const draft = { text: 'public hello' }
    expect(chat.send(draft)).toBe(false)
    draft.text = 'edited after failure'
    flush()
    expect(chat.pending()).toBe(true)
    expect(chat.error()).toBe('write')
    expect(chat.send({ text: 'new message' })).toBe(false)
    expect(chat.retry()).toBe(true)
    expect(send.mock.calls[1]?.[0]).toBe(send.mock.calls[0]?.[0])
    expect(send.mock.calls[1]?.[0]).toEqual({ type: 'chat-send', sequence: 7, text: 'public hello' })
    expect(Object.isFrozen(send.mock.calls[1]?.[0])).toBe(true)
    accept({ type: 'chat-ack', sessionId: 'room-1', sequence: 7, nextSequence: 8, alreadyApplied: true })
    flush()
    expect(chat.pending()).toBe(false)
    expect(chat.send({ text: 'Two minutes' })).toBe(true)
    chat.dispose()
    chat.disposeRoot()
  },
)
