import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { cacheActivitySessionToken, clearActivitySessionToken } from '../src/client/lib/activity-session'
import { configureClientPlatform } from '../src/client/platform/runtime'
import { LOBBY_CHANGE_TIMEOUT_MS, placeLobbySlot, updateLobbyConfig } from '../src/client/stores/connection-store'

const TIMEOUT_MESSAGE = 'Your change took too long and was undone. Check the lobby, then try again.'
const seatChange = { lobbyId: 'lobby-1', userId: 'player-1', targetSlot: 2 }

beforeEach(() => {
  configureClientPlatform('discord-embedded', 'token')
  cacheActivitySessionToken('session-token')
  vi.useFakeTimers()
})

afterEach(() => {
  clearActivitySessionToken()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** A bot that never answers until the page gives up and aborts the request. */
function hangingFetch() {
  const signals: AbortSignal[] = []
  const fetchMock = vi.fn(
    (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        const signal = init?.signal
        if (signal) {
          signals.push(signal)
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        }
      }),
  )
  vi.stubGlobal('fetch', fetchMock)
  return { fetchMock, signals }
}

describe('lobby change timeout', () => {
  test('a seat change the bot never answers fails with a short message and is cancelled', async () => {
    const { signals } = hangingFetch()
    let settled = false
    const result = placeLobbySlot('ffa', seatChange).finally(() => {
      settled = true
    })

    await vi.advanceTimersByTimeAsync(LOBBY_CHANGE_TIMEOUT_MS - 1)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)

    await expect(result).resolves.toEqual({ ok: false, error: TIMEOUT_MESSAGE })
    expect(signals).toHaveLength(1)
    expect(signals[0]!.aborted).toBe(true)
  })

  test('a settings change the bot never answers fails the same way', async () => {
    hangingFetch()
    const result = updateLobbyConfig('ffa', 'lobby-1', 'player-1', { mapVoteEnabled: true })
    await vi.advanceTimersByTimeAsync(LOBBY_CHANGE_TIMEOUT_MS)
    await expect(result).resolves.toEqual({ ok: false, error: TIMEOUT_MESSAGE })
  })

  test('a slow answer within the limit still lands', async () => {
    const lobby = { id: 'lobby-1', revision: 2 }
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>(resolve =>
            setTimeout(() => resolve(Response.json({ lobby, transferNotice: null })), LOBBY_CHANGE_TIMEOUT_MS - 100),
          ),
      ),
    )
    const result = placeLobbySlot('ffa', seatChange)
    await vi.advanceTimersByTimeAsync(LOBBY_CHANGE_TIMEOUT_MS + 1_000)
    await expect(result).resolves.toEqual({ ok: true, lobby, transferNotice: null })
  })
})
