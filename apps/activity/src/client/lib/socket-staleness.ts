/** A socket must have been open this long before an HTTP answer can show that it missed an update. */
export const STALE_SOCKET_MIN_OPEN_MS = 2_000
/** How long a broadcast may trail the HTTP answer for the same change before the socket counts as behind. */
export const STALE_SOCKET_GRACE_MS = 1_000
/** A connection that missed updates is replaced at most this often. */
export const STALE_SOCKET_REPLACE_INTERVAL_MS = 10_000
/** Replacements in a row whose new socket did not catch up before the connection stops and waits for the player. */
export const STALE_SOCKET_REPLACE_LIMIT = 3

export interface StaleSocketGuardOptions {
  /** Opens a new connection in place of the one that missed updates. */
  replace: () => void
  /** Replacing did not help. The connection should stop so the player can reconnect. */
  giveUp: () => void
  now?: () => number
}

export interface StaleSocketGuard {
  /** The current socket opened. */
  opened: () => void
  /** The current socket closed or is being replaced. A pending check is dropped. */
  closed: () => void
  /** The current socket delivered state. A replacement that caught up ends the run of replacements. */
  delivered: () => void
  /**
   * An HTTP answer may be newer than what the socket delivered. `isBehind` is checked again after a short grace
   * period, so a broadcast still on its way is not mistaken for a missed one.
   */
  report: (isBehind: () => boolean) => void
  /** Starts over, for a connection opened on purpose rather than as a replacement. */
  reset: () => void
  stop: () => void
}

/**
 * Notices a socket that stays open but stopped delivering, using only HTTP answers the page receives anyway. It never
 * sends anything and only sets a timer after such an answer.
 */
export function createStaleSocketGuard(options: StaleSocketGuardOptions): StaleSocketGuard {
  const now = () => options.now?.() ?? Date.now()
  let openedAt: number | null = null
  let lastReplacedAt = Number.NEGATIVE_INFINITY
  let replacedInARow = 0
  let pending: (() => boolean) | null = null
  // The evidence behind the last replacement; the new socket has caught up once it no longer holds.
  let replacedFor: (() => boolean) | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  function clearTimer() {
    if (!timer) return
    clearTimeout(timer)
    timer = null
  }

  function schedule(delayMs: number) {
    clearTimer()
    timer = setTimeout(run, Math.max(0, delayMs))
  }

  function run() {
    timer = null
    const isBehind = pending
    if (!isBehind || openedAt === null) return
    if (!isBehind()) {
      pending = null
      return
    }
    const at = now()
    const openFor = at - openedAt
    if (openFor < STALE_SOCKET_MIN_OPEN_MS) {
      schedule(STALE_SOCKET_MIN_OPEN_MS - openFor)
      return
    }
    pending = null
    if (at - lastReplacedAt < STALE_SOCKET_REPLACE_INTERVAL_MS) return
    if (replacedInARow >= STALE_SOCKET_REPLACE_LIMIT) {
      options.giveUp()
      return
    }
    replacedInARow += 1
    lastReplacedAt = at
    replacedFor = isBehind
    openedAt = null
    options.replace()
  }

  return {
    opened() {
      openedAt = now()
    },
    closed() {
      openedAt = null
      pending = null
      clearTimer()
    },
    delivered() {
      if (replacedFor && !replacedFor()) {
        replacedFor = null
        replacedInARow = 0
      }
      if (pending && !pending()) {
        pending = null
        clearTimer()
      }
    },
    report(isBehind) {
      if (openedAt === null || !isBehind()) return
      pending = isBehind
      if (!timer) schedule(STALE_SOCKET_GRACE_MS)
    },
    reset() {
      clearTimer()
      pending = null
      replacedFor = null
      replacedInARow = 0
      lastReplacedAt = Number.NEGATIVE_INFINITY
    },
    stop() {
      clearTimer()
      pending = null
      openedAt = null
    },
  }
}
