import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  createStaleSocketGuard,
  STALE_SOCKET_GRACE_MS,
  STALE_SOCKET_MIN_OPEN_MS,
  STALE_SOCKET_REPLACE_INTERVAL_MS,
  STALE_SOCKET_REPLACE_LIMIT,
} from '../src/client/lib/socket-staleness'

describe('stale socket guard', () => {
  let behind = false
  const replace = vi.fn()
  const giveUp = vi.fn()

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    behind = false
    replace.mockReset()
    giveUp.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function openGuard() {
    const guard = createStaleSocketGuard({ replace, giveUp })
    guard.opened()
    vi.advanceTimersByTime(STALE_SOCKET_MIN_OPEN_MS)
    return guard
  }

  test('sets no timer and replaces nothing while no HTTP answer says the socket is behind', () => {
    const guard = openGuard()
    guard.report(() => behind)
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(10 * 60_000)
    expect(replace).not.toHaveBeenCalled()
  })

  test('replaces a socket that is still behind after the grace period', () => {
    const guard = openGuard()
    behind = true
    guard.report(() => behind)
    vi.advanceTimersByTime(STALE_SOCKET_GRACE_MS - 1)
    expect(replace).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(replace).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  test('keeps a socket whose broadcast arrives within the grace period', () => {
    const guard = openGuard()
    behind = true
    guard.report(() => behind)
    behind = false
    guard.delivered()
    vi.advanceTimersByTime(60_000)
    expect(replace).not.toHaveBeenCalled()
  })

  test('waits until a new socket has been open for a moment before judging it', () => {
    const guard = createStaleSocketGuard({ replace, giveUp })
    guard.opened()
    behind = true
    guard.report(() => behind)
    vi.advanceTimersByTime(STALE_SOCKET_GRACE_MS)
    expect(replace).not.toHaveBeenCalled()
    vi.advanceTimersByTime(STALE_SOCKET_MIN_OPEN_MS - STALE_SOCKET_GRACE_MS)
    expect(replace).toHaveBeenCalledOnce()
  })

  test('ignores answers while the socket is closed', () => {
    const guard = openGuard()
    guard.closed()
    behind = true
    guard.report(() => behind)
    vi.advanceTimersByTime(60_000)
    expect(replace).not.toHaveBeenCalled()
  })

  test('replaces at most once per interval', () => {
    const guard = openGuard()
    behind = true
    guard.report(() => behind)
    vi.advanceTimersByTime(STALE_SOCKET_GRACE_MS)
    guard.opened()
    vi.advanceTimersByTime(STALE_SOCKET_MIN_OPEN_MS)
    guard.report(() => behind)
    vi.advanceTimersByTime(STALE_SOCKET_GRACE_MS)
    expect(replace).toHaveBeenCalledOnce()

    vi.advanceTimersByTime(STALE_SOCKET_REPLACE_INTERVAL_MS)
    guard.report(() => behind)
    vi.advanceTimersByTime(STALE_SOCKET_GRACE_MS)
    expect(replace).toHaveBeenCalledTimes(2)
  })

  test('gives up after replacements in a row that never caught up', () => {
    const guard = openGuard()
    behind = true
    for (let attempt = 0; attempt < STALE_SOCKET_REPLACE_LIMIT; attempt += 1) {
      guard.report(() => behind)
      vi.advanceTimersByTime(STALE_SOCKET_GRACE_MS)
      guard.opened()
      vi.advanceTimersByTime(STALE_SOCKET_REPLACE_INTERVAL_MS)
    }
    expect(replace).toHaveBeenCalledTimes(STALE_SOCKET_REPLACE_LIMIT)
    expect(giveUp).not.toHaveBeenCalled()

    guard.report(() => behind)
    vi.advanceTimersByTime(STALE_SOCKET_GRACE_MS)
    expect(replace).toHaveBeenCalledTimes(STALE_SOCKET_REPLACE_LIMIT)
    expect(giveUp).toHaveBeenCalledOnce()
  })

  test('a replacement that catches up starts the count over', () => {
    const guard = openGuard()
    for (let round = 0; round < 2; round += 1) {
      for (let attempt = 0; attempt < STALE_SOCKET_REPLACE_LIMIT; attempt += 1) {
        behind = true
        guard.report(() => behind)
        vi.advanceTimersByTime(STALE_SOCKET_GRACE_MS)
        guard.opened()
        vi.advanceTimersByTime(STALE_SOCKET_REPLACE_INTERVAL_MS)
      }
      behind = false
      guard.delivered()
    }
    expect(replace).toHaveBeenCalledTimes(STALE_SOCKET_REPLACE_LIMIT * 2)
    expect(giveUp).not.toHaveBeenCalled()
  })

  test('reset starts the count over for a connection opened on purpose', () => {
    const guard = openGuard()
    behind = true
    for (let attempt = 0; attempt < STALE_SOCKET_REPLACE_LIMIT; attempt += 1) {
      guard.report(() => behind)
      vi.advanceTimersByTime(STALE_SOCKET_GRACE_MS)
      guard.opened()
      vi.advanceTimersByTime(STALE_SOCKET_REPLACE_INTERVAL_MS)
    }
    guard.reset()
    guard.report(() => behind)
    vi.advanceTimersByTime(STALE_SOCKET_GRACE_MS)
    expect(replace).toHaveBeenCalledTimes(STALE_SOCKET_REPLACE_LIMIT + 1)
    expect(giveUp).not.toHaveBeenCalled()
  })
})
