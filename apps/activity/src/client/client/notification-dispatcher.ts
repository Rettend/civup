import type { InboxItem, NotificationEvent, NotificationPreferences } from '@civup/session'

export type DeliveryChannel = 'sound' | 'system'
export interface LocalAlert {
  keys: readonly string[]
  event: NotificationEvent
  createdAt: number
  label?: 'social_drafting'
  sessionId?: string
  /** Canonical inbox eligibility already accounts for personal mute/block controls. */
  channels?: readonly DeliveryChannel[]
}
export interface DeliveryContext {
  foreground: boolean
  playing: boolean
  /** Only an actual native foreground-process signal may set this; null means unknown. */
  gameFocused: boolean | null
  sessionId?: string | null
}
export interface DeliveryAdapter {
  deliver: (channel: DeliveryChannel, alert: LocalAlert, current: () => boolean) => void | Promise<void>
  reset: () => void
}
const MAX_SEEN = 512
const MAX_PENDING = 16
export const ALERT_FRESH_MS = 90_000

/** Start inclusive, end exclusive; equal endpoints mean all day. Invalid zones fail closed. */
export function inQuietHours(now: number, hours: NotificationPreferences['quietHours']): boolean {
  if (!hours.enabled) return false
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: hours.timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(now))
    const minute =
      Number(parts.find(part => part.type === 'hour')?.value) * 60 +
      Number(parts.find(part => part.type === 'minute')?.value)
    const { startMinute: start, endMinute: end } = hours
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end < 0 ||
      start >= 1440 ||
      end >= 1440 ||
      !Number.isFinite(minute)
    )
      return true
    return start === end || (start < end ? minute >= start && minute < end : minute >= start || minute < end)
  } catch {
    return true
  }
}

/** Both the durable ID and the exact accepted result revision fence repeated HTTP/socket delivery. */
export function inboxAlert(item: InboxItem): LocalAlert | null {
  const keys = [`inbox:${item.id}`]
  if (item.event === 'result_reported' || item.event === 'result_revised') {
    const { matchId, revision } = item.payload
    if (typeof matchId !== 'string' || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0)
      return null
    keys.push(`result:${matchId}:${revision}`)
  }
  return {
    keys,
    event: item.event,
    createdAt: item.createdAt,
    channels: item.channels.filter(
      (channel): channel is DeliveryChannel => channel === 'sound' || channel === 'system',
    ),
  }
}

/** One identity-owned, bounded dispatcher. No timers, historical reads, or delivery retries. */
export function createNotificationDispatcher(adapter: DeliveryAdapter, now = () => Date.now()) {
  let owner: { id: string; generation: number } | null = null
  let generation = 0
  let startedAt = Infinity
  let prunedThrough = -Infinity
  let seen = new Map<string, number>()
  // Identity-lifetime conservative memory: pruning cannot make an old key new again.
  // False positives only suppress an optional alert; no false negative can replay one.
  let remembered = new Uint8Array(8192)
  const bits = (key: string) => {
    let a = 2166136261
    let b = 5381
    for (let i = 0; i < key.length; i++) {
      a = Math.imul(a ^ key.charCodeAt(i), 16777619)
      b = Math.imul(b, 33) ^ key.charCodeAt(i)
    }
    return [a >>> 0, b >>> 0].map(hash => hash % (remembered.length * 8))
  }
  const known = (key: string) => bits(key).every(bit => (remembered[bit >>> 3]! & (1 << (bit & 7))) !== 0)
  const remember = (key: string) => {
    for (const bit of bits(key)) remembered[bit >>> 3]! |= 1 << (bit & 7)
  }
  let pending: LocalAlert[] = []
  let preferences: NotificationPreferences | null = null
  let context: DeliveryContext = { foreground: true, playing: false, gameFocused: null }

  function identify(id: string | null) {
    if (id === (owner?.id ?? null)) return
    generation++
    owner = id ? { id, generation } : null
    startedAt = now()
    prunedThrough = -Infinity
    seen = new Map()
    remembered = new Uint8Array(8192)
    pending = []
    preferences = null
    adapter.reset()
  }
  const capture = () => owner
  const isCurrent = (token: ReturnType<typeof capture>) => token !== null && token === owner
  const fresh = (alert: LocalAlert) =>
    alert.createdAt > startedAt && alert.createdAt <= now() && now() - alert.createdAt <= ALERT_FRESH_MS
  function deliver(alert: LocalAlert) {
    if (!owner || !preferences || !fresh(alert) || inQuietHours(now(), preferences.quietHours)) return
    if (alert.sessionId && alert.sessionId !== context.sessionId) return
    if (alert.channels && !alert.channels.length) return
    if (context.foreground) return
    const blockedByGame = context.gameFocused === true || (preferences.deferWhilePlaying && context.playing)
    if (blockedByGame) {
      if (preferences.deferWhilePlaying) pending = [...pending, alert].slice(-MAX_PENDING)
      return
    }
    const token = owner
    for (const channel of ['sound', 'system'] as const) {
      if (!preferences.channels[alert.event]?.includes(channel)) continue
      if (alert.channels && !alert.channels.includes(channel)) continue
      // Recheck context/identity at the adapter's final side-effect boundary too.
      const current = () =>
        isCurrent(token) &&
        fresh(alert) &&
        preferences !== null &&
        (!alert.sessionId || alert.sessionId === context.sessionId) &&
        preferences.channels[alert.event]?.includes(channel) === true &&
        !context.foreground &&
        context.gameFocused !== true &&
        !(preferences.deferWhilePlaying && context.playing) &&
        !inQuietHours(now(), preferences.quietHours)
      try {
        void Promise.resolve(adapter.deliver(channel, alert, current)).catch(error =>
          console.error('Local alert failed', error),
        )
      } catch (error) {
        console.error('Local alert failed', error)
      }
    }
  }
  function accept(alert: LocalAlert, token = capture()) {
    if (!isCurrent(token) || !fresh(alert) || alert.createdAt <= prunedThrough || !alert.keys.length) return
    if (alert.keys.some(key => seen.has(key) || known(key))) return
    for (const key of alert.keys) {
      seen.set(key, alert.createdAt)
      remember(key)
    }
    while (seen.size > MAX_SEEN) {
      // A conservative timestamp watermark prevents replays after pruning, including tied times.
      let oldestKey = ''
      let oldest = Infinity
      for (const [key, time] of seen) {
        if (time < oldest) {
          oldestKey = key
          oldest = time
        }
      }
      seen.delete(oldestKey)
      prunedThrough = Math.max(prunedThrough, oldest)
    }
    deliver(alert)
  }
  return {
    identify,
    capture,
    isCurrent,
    accept,
    inbox(items: readonly InboxItem[], token = capture()) {
      for (const item of items) {
        if (item.readAt !== null) continue
        if ((item.event === 'invite' || item.event === 'friend_request') && !item.actionable) continue
        const alert = inboxAlert(item)
        if (alert) accept(alert, token)
      }
    },
    configure(value: NotificationPreferences | null) {
      preferences = value
    },
    updateContext(value: DeliveryContext) {
      context = value
      const queued = pending
      pending = []
      for (const alert of queued) deliver(alert)
    },
    dispose() {
      identify(null)
    },
    // Small diagnostic surface, also exercises resource bounds without exposing player data.
    sizes: () => ({ seen: seen.size, pending: pending.length }),
  }
}
