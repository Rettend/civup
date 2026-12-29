import { describe, expect, test } from 'vitest'
import {
  browserChannelPath,
  browserPracticePath,
  browserSessionPath,
  parseBrowserLaunchRoute,
  parseBrowserReturnPath,
  RETURN_REFRESH_THROTTLE_MS,
  shouldFetchOnReturn,
  shouldWatchChannelFeed,
} from '../src/client/activity/route-policy'

describe('browser route policy', () => {
  test('parses only stable browser session and channel routes', () => {
    expect(parseBrowserLaunchRoute('/web/session/stable%2Fsession')).toEqual({
      kind: 'session',
      sessionId: 'stable/session',
    })
    expect(parseBrowserLaunchRoute('/web/channel/123/')).toEqual({ kind: 'channel', channelId: '123' })
    expect(parseBrowserLaunchRoute('/draft/match-id')).toBeNull()
    expect(parseBrowserLaunchRoute('/web/uploads')).toBeNull()
  })

  test('keeps one canonical session path across every lifecycle phase', () => {
    const sessionId = 'canonical/session'
    for (const phase of ['open', 'draft', 'swap', 'active', 'reported', 'cancelled']) {
      expect({ phase, path: browserSessionPath(sessionId) }.path).toBe('/web/session/canonical%2Fsession')
    }
  })

  test('builds a credential-free channel overview path', () => {
    expect(browserChannelPath('channel/id')).toBe('/web/channel/channel%2Fid')
    const overviewPath = browserChannelPath('channel/id', 'session/id')
    expect(parseBrowserReturnPath(new URL(overviewPath, 'https://activity.example.com').search, 'session')).toBe(
      '/web/session/session%2Fid',
    )

    const practicePath = browserPracticePath('channel/id', 'session/id')
    expect(parseBrowserReturnPath(new URL(practicePath, 'https://activity.example.com').search, 'channel')).toBe(
      overviewPath,
    )
  })

  test('rejects unsafe or mismatched browser return paths', () => {
    expect(parseBrowserReturnPath('?returnTo=https%3A%2F%2Fevil.example', 'session')).toBeNull()
    expect(parseBrowserReturnPath('?returnTo=%2F%2Fevil.example', 'session')).toBeNull()
    expect(parseBrowserReturnPath('?returnTo=%2Fweb%2Fchannel%2F123', 'session')).toBeNull()
    expect(parseBrowserReturnPath('?returnTo=%2Fweb%2Fsession%2F123%3Fevil%3D1', 'session')).toBeNull()
  })

  test('uses the channel feed for browser overview but not direct sessions', () => {
    expect(shouldWatchChannelFeed({ directSessionId: null, status: 'overview' })).toBe(true)
    expect(shouldWatchChannelFeed({ directSessionId: null, status: 'lobby-waiting' })).toBe(true)
    expect(shouldWatchChannelFeed({ directSessionId: 'session-1', status: 'overview' })).toBe(false)
    expect(shouldWatchChannelFeed({ directSessionId: 'session-1', status: 'lobby-waiting' })).toBe(false)
    expect(shouldWatchChannelFeed({ directSessionId: null, status: 'authenticated' })).toBe(false)
  })
})

describe('returning to the Activity', () => {
  test('fetches the current state only when the last fetch is older than the throttle', () => {
    const lastFetchAt = 50_000
    expect(shouldFetchOnReturn({ trigger: 'focus', lastFetchAt, now: lastFetchAt + 1_000 })).toBe(false)
    expect(
      shouldFetchOnReturn({ trigger: 'visible', lastFetchAt, now: lastFetchAt + RETURN_REFRESH_THROTTLE_MS - 1 }),
    ).toBe(false)
    expect(shouldFetchOnReturn({ trigger: 'online', lastFetchAt, now: lastFetchAt + RETURN_REFRESH_THROTTLE_MS })).toBe(
      true,
    )
    expect(shouldFetchOnReturn({ trigger: 'focus', lastFetchAt: Number.NEGATIVE_INFINITY, now: 0 })).toBe(true)
  })

  test('the Reconnect button always fetches', () => {
    expect(shouldFetchOnReturn({ trigger: 'reconnect', lastFetchAt: 50_000, now: 50_001 })).toBe(true)
  })
})
