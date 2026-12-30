import type { InboxItem, NotificationPreferences, SessionServerMessage } from '@civup/session'
import { render, waitFor } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test'
import { createDraft, default2v2, EMPTY_MAP_VOTE_SNAPSHOT } from '@civup/game'
import {
  localDelivery,
  NotificationRuntime,
  notifications,
  notifyBgeUpdate,
  selectedDraftAlert,
} from '../src/client/client/notification-runtime'
import { social } from '../src/client/client/social-state'

const bridge = vi.hoisted(() => ({
  receivers: [] as Array<{ session: string; accept: (message: SessionServerMessage) => void }>,
  cleanup: vi.fn(),
  get: vi.fn<(path: string) => Promise<unknown>>(),
}))
vi.mock('../src/client/stores/connection-store', () => ({
  subscribeSelectedNotifications: (session: string, accept: (message: SessionServerMessage) => void) => {
    bridge.receivers.push({ session, accept })
    return bridge.cleanup
  },
}))
vi.mock('../src/client/lib/activity-request', () => ({
  activityApiGet: bridge.get,
  activityApiPost: vi.fn(),
  activityFetch: vi.fn(),
}))

const prefs: NotificationPreferences = {
  channels: { friend_request: ['sound'], ready_check: ['sound'] },
  quietHours: { enabled: false, startMinute: 0, endMinute: 0, timeZone: 'UTC' },
  deferWhilePlaying: true,
}
const state = createDraft(
  'match-1',
  default2v2,
  [
    { playerId: '100', displayName: 'Player A', team: 0 },
    { playerId: '200', displayName: 'Player B', team: 0 },
    { playerId: '300', displayName: 'Player C', team: 1 },
    { playerId: '400', displayName: 'Player D', team: 1 },
  ],
  ['a', 'b', 'c', 'd'],
)
const update: SessionServerMessage = {
  type: 'update',
  state: { ...state, status: 'active' },
  events: [{ type: 'DRAFT_STARTED' }],
  previews: { bans: {}, picks: {} },
  timerEndsAt: null,
  completedAt: null,
  mapVote: EMPTY_MAP_VOTE_SNAPSHOT,
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(100_000)
  bridge.receivers = []
  bridge.cleanup.mockClear()
  social.dispose()
  notifications.dispose()
  flush()
  bridge.get.mockReset().mockImplementation(async path => {
    if (path === '/api/social/me') return { privacy: { presence: 'friends' } }
    if (path === '/api/social/preferences') return prefs
    if (path.endsWith('/counts')) return { unread: 1, actionable: 1, moreUnread: false, moreActionable: false }
    return { items: [], nextCursor: null }
  })
  vi.spyOn(document, 'hasFocus').mockReturnValue(false)
})
afterEach(() => {
  social.dispose()
  notifications.dispose()
  flush()
})

test('one short in-app notification shows the installed BGE version', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const view = render(() => <NotificationRuntime />)
    notifyBgeUpdate('1.2.3')
    flush()
    expect(view.getByRole('status').textContent).toBe('BGE updated to 1.2.3')
    vi.advanceTimersByTime(5000)
    flush()
    expect(view.queryByRole('status')).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

test('selected events ignore init/reconnect/history and unrelated events; stable live start key', () => {
  const init: SessionServerMessage = { ...update, type: 'init', seatIndex: 0 }
  expect(selectedDraftAlert('room-1', init, 1001)).toBeNull()
  expect(selectedDraftAlert('room-1', { ...update, events: [{ type: 'DRAFT_COMPLETE' }] }, 1001)).toBeNull()
  expect(selectedDraftAlert('room-1', { ...update, state: { ...state, status: 'cancelled' } }, 1001)).toBeNull()
  expect(selectedDraftAlert('room-1', { ...update, state: { ...state, status: 'complete' } }, 1001)).toBeNull()
  expect(selectedDraftAlert('room-1', update, 1001)).toEqual({
    keys: ['draft-start:room-1'],
    event: 'ready_check',
    label: 'social_drafting',
    sessionId: 'room-1',
    createdAt: 1001,
  })
})

test('one runtime reuses cached preferences and existing inbox reads with no alert polling/history reads', async () => {
  social.identify('100')
  social.setSessionContext('room-1', 'draft')
  flush()
  const delivered = vi.spyOn(localDelivery.adapter, 'deliver').mockImplementation(() => {})
  const view = render(() => <NotificationRuntime />)
  await waitFor(() => {
    flush()
    expect(social.preferences()).toEqual(prefs)
  })
  expect(bridge.get.mock.calls.some(([path]) => path.includes('/inbox?'))).toBe(false)
  expect(bridge.receivers.at(-1)?.session).toBe('room-1')
  vi.setSystemTime(100_001)
  bridge.receivers.at(-1)!.accept(update)
  bridge.receivers.at(-1)!.accept(update)
  expect(delivered).toHaveBeenCalledTimes(1)
  const note: InboxItem = {
    id: 'note-1',
    event: 'friend_request',
    createdAt: 100_001,
    readAt: null,
    actionable: true,
    actionId: 'request-1',
    payload: {},
    channels: ['sound'],
  }
  bridge.get.mockImplementation(async path =>
    path.includes('/inbox?') ? { items: [note], nextCursor: null } : { unread: 1 },
  )
  await social.loadInbox('all', false, true)
  flush()
  await social.loadInbox('unread', false, true)
  flush()
  expect(delivered).toHaveBeenCalledTimes(2)
  const count = bridge.get.mock.calls.length
  view.unmount()
  window.dispatchEvent(new Event('blur'))
  expect(bridge.get).toHaveBeenCalledTimes(count)
  expect(bridge.cleanup).toHaveBeenCalledTimes(1)
  expect(notifications.capture()).toBeNull()
})

test('old selected callback and deferred inbox read cannot alert after identity changes before effects flush', async () => {
  social.identify('100')
  social.setSessionContext('room-1', 'draft')
  flush()
  const delivered = vi.spyOn(localDelivery.adapter, 'deliver').mockImplementation(() => {})
  render(() => <NotificationRuntime />)
  await waitFor(() => {
    flush()
    expect(social.preferences()).toEqual(prefs)
  })
  const receiver = bridge.receivers.at(-1)!.accept
  let resolve!: (value: unknown) => void
  bridge.get.mockImplementation(async path =>
    path.includes('/inbox?')
      ? new Promise(done => {
          resolve = done
        })
      : { privacy: { presence: 'friends' } },
  )
  const loading = social.loadInbox('all', false, true)
  vi.setSystemTime(100_001)
  social.identify('200')
  receiver(update)
  resolve({
    items: [
      {
        id: 'old',
        event: 'friend_request',
        createdAt: 100_001,
        readAt: null,
        actionable: true,
        payload: {},
        channels: [],
      },
    ],
    nextCursor: null,
  })
  await loading
  flush()
  expect(delivered).not.toHaveBeenCalled()
})

test('identity reset revokes a pending native delivery synchronously, before reactive cleanup', async () => {
  social.identify('100')
  social.setSessionContext('room-1', 'draft')
  flush()
  const delivered = vi.spyOn(localDelivery.adapter, 'deliver').mockImplementation(() => {})
  render(() => <NotificationRuntime />)
  await waitFor(() => {
    flush()
    expect(social.preferences()).toEqual(prefs)
  })
  vi.setSystemTime(100_001)
  bridge.receivers.at(-1)!.accept(update)
  const current = delivered.mock.calls[0]![2]
  expect(current()).toBe(true)
  social.identify('200')
  expect(current()).toBe(false)
  expect(notifications.capture()).toBeNull()
})
