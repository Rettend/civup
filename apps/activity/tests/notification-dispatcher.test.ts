import type { InboxItem, NotificationPreferences } from '@civup/session'
import { expect, test, vi } from 'vite-plus/test'
import {
  ALERT_FRESH_MS,
  createNotificationDispatcher,
  inboxAlert,
  inQuietHours,
} from '../src/client/client/notification-dispatcher'

const prefs = (): NotificationPreferences => ({
  channels: {
    friend_request: ['sound', 'system'],
    result_reported: ['system'],
    result_revised: ['system'],
    ready_check: ['sound'],
  },
  quietHours: { enabled: false, startMinute: 1320, endMinute: 420, timeZone: 'UTC' },
  deferWhilePlaying: true,
})
const item = (id = 'note-1', createdAt = 1001): InboxItem => ({
  id,
  createdAt,
  event: 'friend_request',
  readAt: null,
  actionable: true,
  actionId: 'request-1',
  payload: {},
  channels: ['sound', 'system'],
})
const background = { foreground: false, playing: false, gameFocused: null }
function harness() {
  let time = 1000
  const deliver = vi.fn()
  const reset = vi.fn()
  const dispatcher = createNotificationDispatcher({ deliver, reset }, () => time)
  dispatcher.identify('player-a')
  dispatcher.configure(prefs())
  dispatcher.updateContext(background)
  time = 1001
  return {
    dispatcher,
    deliver,
    reset,
    clock: (value: number) => {
      time = value
    },
  }
}

test('hydration, reconnect, repeated HTTP pages and socket duplicates do not replay alerts', () => {
  const { dispatcher, deliver } = harness()
  dispatcher.inbox([item('old', 1000), item('older', 1)])
  expect(deliver).not.toHaveBeenCalled()
  dispatcher.inbox([item()])
  dispatcher.inbox([item()])
  dispatcher.accept(inboxAlert(item())!)
  expect(deliver.mock.calls.map(call => call[0])).toEqual(['sound', 'system'])
})

test('accepted result revisions zero and N are exact, independent of IDs or event wording', () => {
  const { dispatcher, deliver } = harness()
  const result = { ...item(), event: 'result_reported' as const, payload: { matchId: 'match-1', revision: 0 } }
  dispatcher.inbox([result])
  dispatcher.inbox([{ ...result, id: 'another', event: 'result_revised' }])
  dispatcher.inbox([
    { ...result, id: 'correction', event: 'result_revised', payload: { matchId: 'match-1', revision: 7 } },
  ])
  expect(deliver).toHaveBeenCalledTimes(2)
  expect(deliver.mock.calls[0]![1].keys).toContain('result:match-1:0')
  expect(deliver.mock.calls[1]![1].keys).toContain('result:match-1:7')
  for (const revision of [-1, 0.5, NaN, Number.MAX_SAFE_INTEGER + 1, '0'])
    expect(inboxAlert({ ...result, payload: { matchId: 'match-1', revision } })).toBeNull()
})

test('read and resolved invitation/request history is silent, not a delivery request', () => {
  const { dispatcher, deliver } = harness()
  dispatcher.inbox([
    { ...item(), readAt: 1 },
    { ...item('resolved'), actionable: false },
    { ...item('invite'), event: 'invite', actionable: false },
  ])
  expect(deliver).not.toHaveBeenCalled()
})

test('canonical inbox channel eligibility cannot be bypassed by saved local preferences', () => {
  const { dispatcher, deliver } = harness()
  dispatcher.inbox([{ ...item('muted-or-blocked'), channels: [] }])
  expect(deliver).not.toHaveBeenCalled()
  dispatcher.inbox([{ ...item('only-system'), channels: ['system', 'discord_dm'] }])
  expect(deliver.mock.calls.map(call => call[0])).toEqual(['system'])
})

test('identity change clears queued delivery, preferences and async delivery ownership', () => {
  const { dispatcher, deliver, reset, clock } = harness()
  const token = dispatcher.capture()
  dispatcher.inbox([item()])
  const current = deliver.mock.calls[0]![2]
  expect(current()).toBe(true)
  dispatcher.updateContext({ ...background, playing: true })
  dispatcher.inbox([item('pending')])
  dispatcher.identify('player-b')
  expect(current()).toBe(false)
  expect(dispatcher.sizes().pending).toBe(0)
  clock(1002)
  dispatcher.accept(inboxAlert(item('stale', 1002))!, token)
  dispatcher.updateContext(background)
  expect(deliver).toHaveBeenCalledTimes(2)
  expect(reset).toHaveBeenCalledTimes(2)
})

test('signout/re-signin with the same player rejects the previous generation', () => {
  const { dispatcher, deliver } = harness()
  const token = dispatcher.capture()
  dispatcher.identify(null)
  dispatcher.identify('player-a')
  dispatcher.configure(prefs())
  dispatcher.accept(inboxAlert(item())!, token)
  expect(deliver).not.toHaveBeenCalled()
})

test('game deferral is bounded, fresh, and rechecks current channel preferences', () => {
  const { dispatcher, deliver, clock } = harness()
  dispatcher.updateContext({ ...background, playing: true })
  for (let n = 0; n < 30; n++) dispatcher.inbox([item(`pending-${n}`)])
  expect(dispatcher.sizes().pending).toBe(16)
  const changed = prefs()
  changed.channels.friend_request = ['system']
  dispatcher.configure(changed)
  dispatcher.updateContext(background)
  expect(deliver).toHaveBeenCalledTimes(16)
  expect(deliver.mock.calls.every(call => call[0] === 'system')).toBe(true)
  dispatcher.updateContext({ ...background, playing: true })
  dispatcher.inbox([item('expires')])
  clock(1001 + ALERT_FRESH_MS + 1)
  dispatcher.updateContext(background)
  expect(deliver).toHaveBeenCalledTimes(16)
  expect(dispatcher.sizes().pending).toBe(0)
})

test('foreground suppression is silent and does not queue a later duplicate', () => {
  const { dispatcher, deliver } = harness()
  dispatcher.updateContext({ ...background, foreground: true })
  dispatcher.inbox([item()])
  dispatcher.updateContext(background)
  dispatcher.inbox([item()])
  expect(deliver).not.toHaveBeenCalled()
  expect(dispatcher.sizes().pending).toBe(0)
})

test('foreground arrivals stay silent even when an active match would otherwise defer them', () => {
  const { dispatcher, deliver } = harness()
  dispatcher.configure({ ...prefs(), channels: { invite: ['sound', 'system'] } })
  const invite = { ...item('foreground-invite'), event: 'invite' as const }
  dispatcher.updateContext({ ...background, foreground: true, playing: true })
  dispatcher.inbox([invite])
  expect(dispatcher.sizes().pending).toBe(0)
  dispatcher.updateContext({ ...background, playing: true })
  dispatcher.updateContext(background)
  dispatcher.inbox([invite])
  expect(deliver).not.toHaveBeenCalled()
})

test('acquiring foreground drops game-deferred alerts instead of holding them for a later match end', () => {
  const { dispatcher, deliver } = harness()
  dispatcher.configure({ ...prefs(), channels: { invite: ['sound', 'system'] } })
  const invite = { ...item('background-invite'), event: 'invite' as const }
  dispatcher.updateContext({ ...background, playing: true })
  dispatcher.inbox([invite])
  expect(dispatcher.sizes().pending).toBe(1)
  dispatcher.updateContext({ ...background, foreground: true, playing: true })
  expect(dispatcher.sizes().pending).toBe(0)
  dispatcher.updateContext({ ...background, playing: true })
  dispatcher.updateContext(background)
  dispatcher.inbox([invite])
  expect(deliver).not.toHaveBeenCalled()
})

test('actual game focus suppresses regardless of preference; unknown is not fabricated focus', () => {
  const { dispatcher, deliver } = harness()
  dispatcher.configure({ ...prefs(), deferWhilePlaying: false })
  dispatcher.updateContext({ ...background, gameFocused: true })
  dispatcher.inbox([item()])
  expect(deliver).not.toHaveBeenCalled()
  expect(dispatcher.sizes().pending).toBe(0)
  dispatcher.updateContext({ ...background, gameFocused: null, playing: true })
  dispatcher.inbox([item('unknown')])
  expect(deliver).toHaveBeenCalledTimes(2)
})

test('quiet hours drop rather than defer and queued alerts recheck quiet hours', () => {
  const { dispatcher, deliver } = harness()
  const quiet = { ...prefs(), quietHours: { enabled: true, startMinute: 0, endMinute: 0, timeZone: 'UTC' } }
  dispatcher.configure(quiet)
  dispatcher.inbox([item()])
  expect(deliver).not.toHaveBeenCalled()
  expect(dispatcher.sizes().pending).toBe(0)
  dispatcher.configure(prefs())
  dispatcher.updateContext({ ...background, playing: true })
  dispatcher.inbox([item('queued')])
  dispatcher.configure(quiet)
  dispatcher.updateContext(background)
  expect(deliver).not.toHaveBeenCalled()
})

test('late async delivery rechecks foreground, preference and quiet-hour suppression', () => {
  const { dispatcher, deliver } = harness()
  dispatcher.inbox([item()])
  const current = deliver.mock.calls[0]![2]
  dispatcher.updateContext({ ...background, foreground: true })
  expect(current()).toBe(false)
  dispatcher.updateContext(background)
  dispatcher.configure({ ...prefs(), channels: {} })
  expect(current()).toBe(false)
})

test('bounded pruning cannot replay an evicted ID, even if an event claims a new receipt time', () => {
  const { dispatcher, deliver, clock } = harness()
  for (let n = 0; n < 600; n++) {
    clock(1001 + n)
    dispatcher.inbox([item(`note-${n}`, 1001 + n)])
  }
  const count = deliver.mock.calls.length
  expect(dispatcher.sizes().seen).toBeLessThanOrEqual(512)
  clock(1700)
  dispatcher.inbox([item('note-0', 1001), item('note-0', 1700), item('unseen-old', 1001)])
  expect(deliver).toHaveBeenCalledTimes(count)
})

test('quiet hours respect midnight, local time zone, DST and exact minute boundaries', () => {
  const hours = { enabled: true, startMinute: 1320, endMinute: 420, timeZone: 'Europe/Paris' }
  expect(inQuietHours(Date.parse('2026-11-05T20:59:59Z'), hours)).toBe(false)
  expect(inQuietHours(Date.parse('2026-11-05T21:00:00Z'), hours)).toBe(true)
  expect(inQuietHours(Date.parse('2026-11-06T05:59:59Z'), hours)).toBe(true)
  expect(inQuietHours(Date.parse('2026-11-06T06:00:00Z'), hours)).toBe(false)
  expect(inQuietHours(Date.parse('2026-07-05T20:00:00Z'), hours)).toBe(true)
  expect(inQuietHours(Date.parse('2026-10-25T01:30:00Z'), hours)).toBe(true)
  expect(inQuietHours(1, { ...hours, timeZone: 'invalid/zone' })).toBe(true)
  expect(inQuietHours(1, { ...hours, startMinute: 1440 })).toBe(true)
  expect(inQuietHours(1, { ...hours, enabled: false, timeZone: 'invalid' })).toBe(false)
  const daytime = { ...hours, timeZone: 'UTC', startMinute: 600, endMinute: 660 }
  expect(inQuietHours(Date.parse('2026-11-05T10:00:00Z'), daytime)).toBe(true)
  expect(inQuietHours(Date.parse('2026-11-05T11:00:00Z'), daytime)).toBe(false)
})

test('selected-session alerts cannot escape into a different selection during deferral or async delivery', () => {
  const { dispatcher, deliver } = harness()
  const alert = { keys: ['draft-start:room-a'], event: 'ready_check' as const, createdAt: 1001, sessionId: 'room-a' }
  dispatcher.updateContext({ ...background, sessionId: 'room-a' })
  dispatcher.accept(alert)
  expect(deliver).toHaveBeenCalledTimes(1)
  const current = deliver.mock.calls[0]![2]
  dispatcher.updateContext({ ...background, sessionId: 'room-b' })
  expect(current()).toBe(false)
  dispatcher.accept({ ...alert, keys: ['different'], sessionId: 'room-b' })
  dispatcher.updateContext({ ...background, sessionId: 'room-b', playing: true })
  dispatcher.accept({ ...alert, keys: ['pending'], sessionId: 'room-b' })
  dispatcher.updateContext({ ...background, sessionId: 'room-c' })
  expect(deliver).toHaveBeenCalledTimes(2)
  expect(dispatcher.sizes().pending).toBe(0)
})
