import type { Friendship, SocialPage } from '@civup/session'
import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test'
import { social } from '../src/client/client/social-state'
import { FriendsPanel, InboxPanel, SocialRuntime } from '../src/client/client/SocialPanel'

const transport = vi.hoisted(() => ({
  get: vi.fn<(path: string, init?: unknown) => Promise<unknown>>(),
  post: vi.fn<(path: string, body: unknown) => Promise<unknown>>(),
}))
vi.mock('../src/client/lib/activity-request', () => ({
  activityApiGet: transport.get,
  activityApiPost: transport.post,
  activityFetch: vi.fn(),
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return { promise, resolve }
}
const friendPage = (actor: string): SocialPage<Friendship> => ({
  items: [
    {
      id: `${actor}-friendship`,
      state: 'accepted',
      player: { playerId: `${actor}2`, username: `player_${actor}`, displayName: `${actor} Friend`, avatarUrl: null },
    },
  ],
  nextCursor: null,
})
function reply(path: string, actor: string): unknown {
  if (path === '/api/social/me') return { privacy: { presence: 'friends' } }
  if (path.endsWith('/counts')) return { unread: 1, actionable: 1, moreUnread: false, moreActionable: false }
  if (path.includes('/friends?state=accepted')) return friendPage(actor)
  if (path.includes('/inbox?')) {
    return {
      items: [
        {
          id: `${actor}-note`,
          event: 'invite',
          createdAt: 1,
          readAt: null,
          actionable: true,
          actionId: `${actor}-invite`,
          payload: { sessionId: `${actor}-room` },
          channels: [],
        },
      ],
      nextCursor: null,
    }
  }
  return { items: [], nextCursor: null }
}
function panels(open = vi.fn()) {
  window.history.replaceState(null, '', '/social')
  const Router = createRouter({
    routes: [
      {
        path: '/social',
        component: () => (
          <>
            <FriendsPanel />
            <InboxPanel onOpenMatch={open} />
          </>
        ),
      },
    ],
  })
  return render(() => <Router />)
}
beforeEach(() => {
  social.dispose()
  flush()
  transport.get.mockReset().mockImplementation(async path => reply(path, '100'))
  transport.post.mockReset().mockResolvedValue({ ok: true })
})
afterEach(() => {
  social.dispose()
  flush()
})

test('open friends and inbox panels reload for a replacement identity and ignore the old deferred page', async () => {
  let actor = '100'
  const oldPage = deferred<SocialPage<Friendship>>()
  let oldSignal: AbortSignal | undefined
  transport.get.mockImplementation(async (path, init) => {
    const owner = actor
    if (owner === '100' && path.includes('/friends?state=accepted')) {
      oldSignal = (init as { signal?: AbortSignal })?.signal
      return oldPage.promise
    }
    return reply(path, owner)
  })
  social.identify(actor)
  flush()
  panels()
  await waitFor(() => expect(oldSignal).toBeTruthy())
  actor = '101'
  social.identify(actor)
  flush()
  await waitFor(() => expect(screen.getByText('101 Friend')).toBeTruthy())
  await waitFor(() => expect(social.inbox().all.items[0]?.id).toBe('101-note'))
  expect(oldSignal?.aborted).toBe(true)
  oldPage.resolve(friendPage('100'))
  for (let i = 0; i < 8; i++) await Promise.resolve()
  flush()
  expect(screen.queryByText('100 Friend')).toBeNull()
  expect(social.inbox().all.items[0]?.id).toBe('101-note')
})

test('accepting an invite cannot navigate a replacement account after its old relationship refresh completes', async () => {
  let actor = '100',
    hold = false
  const refreshing = deferred<void>()
  const oldRefresh = deferred<SocialPage<Friendship>>()
  transport.get.mockImplementation(async path => {
    const owner = actor
    if (owner === '100' && hold && path.includes('/friends?state=accepted')) {
      refreshing.resolve()
      return oldRefresh.promise
    }
    return reply(path, owner)
  })
  transport.post.mockResolvedValue({ id: '100-invite', sessionId: '100-room', state: 'accepted' })
  social.identify(actor)
  flush()
  const open = vi.fn()
  panels(open)
  await waitFor(() => expect(screen.getByRole('button', { name: 'Accept and view match' })).toBeTruthy())
  hold = true
  fireEvent.click(screen.getByRole('button', { name: 'Accept and view match' }))
  flush()
  await refreshing.promise
  actor = '101'
  social.identify(actor)
  flush()
  await waitFor(() => expect(screen.getByText('101 Friend')).toBeTruthy())
  oldRefresh.resolve(friendPage('100'))
  for (let i = 0; i < 12; i++) await Promise.resolve()
  flush()
  expect(open).not.toHaveBeenCalled()
  expect(social.inbox().all.items[0]?.id).toBe('101-note')
})

test('sign-in starts one presence heartbeat with immediate meaningful context changes and no untracked reads', async () => {
  const capture = OBSERVE?.diagnostics.capture()
  if (!capture) throw new Error('Expected Solid development diagnostics')
  try {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    const [playerId, setPlayerId] = createSignal<string | null>(null)
    const [context, setContext] = createSignal({ session: 'room-1', phase: 'draft' })
    const view = render(() => (
      <SocialRuntime playerId={playerId()} sessionId={context().session} sessionPhase={context().phase} />
    ))
    expect(transport.post).not.toHaveBeenCalled()
    setPlayerId('100')
    flush()
    await waitFor(() => expect(transport.post).toHaveBeenCalledTimes(1))
    expect(transport.post).toHaveBeenLastCalledWith('/api/social/presence', { foreground: true, sessionId: 'room-1' })
    setContext({ session: 'room-1', phase: 'draft' })
    flush()
    expect(transport.post).toHaveBeenCalledTimes(1)
    setContext({ session: 'room-1', phase: 'active' })
    flush()
    expect(transport.post).toHaveBeenCalledTimes(2)
    setContext({ session: 'room-2', phase: 'open' })
    flush()
    expect(transport.post).toHaveBeenCalledTimes(3)
    expect(transport.post).toHaveBeenLastCalledWith('/api/social/presence', { foreground: true, sessionId: 'room-2' })
    window.dispatchEvent(new Event('focus'))
    expect(transport.post).toHaveBeenCalledTimes(3)
    view.unmount()
    expect(transport.post).toHaveBeenLastCalledWith('/api/social/presence', { foreground: false })
    expect(capture.events.filter(event => event.code === 'STRICT_READ_UNTRACKED')).toEqual([])
  } finally {
    capture.stop()
  }
})

test('friends opens on the real list and keeps adding and privacy out of its default view', async () => {
  social.identify('100')
  flush()
  panels()
  await screen.findByText('100 Friend')
  expect(screen.queryByLabelText('Find a Discord username')).toBeNull()
  expect(screen.queryByLabelText('Who can see my activity')).toBeNull()
  expect(screen.queryByText('Join a match to invite friends.')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Add friend' }))
  flush()
  expect(screen.getByLabelText('Find a Discord username')).toBeTruthy()
  expect(screen.getByText('100 Friend')).toBeTruthy()
})

test('inbox separates unread filtering from response actions without repeating an actionable count', async () => {
  social.identify('100')
  flush()
  panels()
  await screen.findByRole('button', { name: 'Accept and view match' })
  expect(screen.queryByText('Needs a response: 1')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Unread' }))
  flush()
  await waitFor(() => expect(transport.get.mock.calls.some(([path]) => path.includes('filter=unread'))).toBe(true))
  expect(screen.getByRole('button', { name: 'Unread' }).getAttribute('aria-pressed')).toBe('true')
})

test('coming back refreshes friends and inbox even while the page still counts as hidden', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  try {
    social.identify('100')
    flush()
    panels()
    await screen.findByText('100 Friend')
    await screen.findByRole('button', { name: 'Accept and view match' })
    transport.get.mockClear()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000)
    window.dispatchEvent(new Event('focus'))
    clock.mockRestore()
    await waitFor(() => {
      const paths = transport.get.mock.calls.map(([path]) => path)
      expect(paths.some(path => path.includes('/friends?state=accepted'))).toBe(true)
      expect(paths.some(path => path.includes('/inbox?'))).toBe(true)
    })
  } finally {
    visibility.mockRestore()
  }
})
