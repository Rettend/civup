import type { Friendship, SocialPage } from '@civup/session'
import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test'
import { social } from '../src/client/client/social-state'
import { FriendsPanel, InboxPanel, SocialRuntime } from '../src/client/client/SocialPanel'
import { ANA, MATCH_DUEL } from '../src/client/gallery/fixtures'

const transport = vi.hoisted(() => ({
  get: vi.fn<(path: string, init?: unknown) => Promise<unknown>>(),
  post: vi.fn<(path: string, body: unknown) => Promise<unknown>>(),
}))
vi.mock('../src/client/lib/activity-request', () => ({
  activityApiGet: transport.get,
  activityApiPost: transport.post,
  activityFetch: vi.fn(),
}))

const observers = new Set<{ rows: Set<Element>; notify: (row: Element, isIntersecting: boolean) => void }>()
class RowObserver {
  readonly rows = new Set<Element>()
  constructor(private readonly callback: (entries: { target: Element; isIntersecting: boolean }[]) => void) {
    observers.add(this)
  }

  notify(target: Element, isIntersecting: boolean) {
    this.callback([{ target, isIntersecting }])
  }

  observe(row: Element) {
    this.rows.add(row)
  }

  unobserve(row: Element) {
    this.rows.delete(row)
  }

  disconnect() {
    observers.delete(this)
  }
}
function intersect(row: Element, visible: boolean) {
  for (const observer of observers) if (observer.rows.has(row)) observer.notify(row, visible)
}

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
  vi.stubGlobal('IntersectionObserver', RowObserver)
  vi.stubGlobal('fetch', async () => Response.json({ error: 'Not found.' }, { status: 404 }))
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

test('only notifications on screen are marked read, and they keep their new look until the panel closes', async () => {
  social.identify('100')
  flush()
  const view = panels()
  await screen.findByRole('button', { name: 'Accept and view match' })
  const reads = () => transport.post.mock.calls.filter(([path]) => path === '/api/social/inbox/read')
  expect(reads()).toHaveLength(0)
  expect(screen.queryByRole('button', { name: 'Mark as read' })).toBeNull()
  const row = view.container.querySelector('.inbox-row')!
  intersect(row, false)
  expect(reads()).toHaveLength(0)
  intersect(row, true)
  flush()
  expect(reads()).toEqual([['/api/social/inbox/read', { ids: ['100-note'] }]])
  expect(social.inbox().all.items[0]?.readAt).not.toBeNull()
  expect(row.hasAttribute('data-new')).toBe(true)
  expect(screen.getByRole('button', { name: 'Accept and view match' })).toBeTruthy()
})

test('a result shows as soon as its match is read, and the whole row opens it even when it cannot be', async () => {
  const note = (id: string, matchId: string) => ({
    id,
    event: 'result_reported',
    createdAt: 1_000,
    readAt: 1_000,
    actionable: false,
    actionId: null,
    payload: { matchId, sessionId: matchId, revision: 1 },
    channels: [],
  })
  transport.get.mockImplementation(async path =>
    path.includes('/inbox?')
      ? { items: [note('known', MATCH_DUEL.id), note('unknown', 'missing-match')], nextCursor: null }
      : reply(path, ANA.playerId),
  )
  const requests: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    requests.push(String(input))
    return String(input).includes('/matches?')
      ? Response.json({ items: [MATCH_DUEL], nextCursor: null })
      : Response.json({ error: 'Not found.' }, { status: 404 })
  })
  social.identify(ANA.playerId)
  flush()
  const open = vi.fn()
  const view = panels(open)
  await waitFor(() => expect(view.container.querySelector('.inbox-row[data-result]')).toBeTruthy())
  await screen.findByText('Match result reported')
  expect(requests.filter(url => url.includes('/matches?'))).toHaveLength(1)
  expect(requests.filter(url => url.includes(`/matches/${MATCH_DUEL.id}`))).toHaveLength(0)
  for (const button of view.container.querySelectorAll('.inbox-row-open')) fireEvent.click(button)
  expect(open.mock.calls).toEqual([[MATCH_DUEL.id], ['missing-match']])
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
