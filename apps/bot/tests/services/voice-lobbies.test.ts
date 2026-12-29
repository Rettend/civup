import { afterEach, expect, test } from 'bun:test'
import {
  addVoiceLobbyMember,
  createVoiceLobby,
  deleteVoiceLobby,
  LobbyRequestError,
  removeVoiceLobbyMember,
} from '../../src/services/discord/lobbies.ts'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

test('lobby redirects cancel their bodies and preserve uncertain creation without following or retrying', async () => {
  const actions = [
    () => createVoiceLobby('synthetic-bot', 'synthetic-match', 'all'),
    () => addVoiceLobbyMember('synthetic-bot', '200000000000000001', '100000000000000001'),
    () => removeVoiceLobbyMember('synthetic-bot', '200000000000000001', '100000000000000001'),
    () => deleteVoiceLobby('synthetic-bot', '200000000000000001'),
  ]
  for (const [index, action] of actions.entries()) {
    let calls = 0,
      cancelled = false
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls++
      expect(new URL(String(input)).origin).toBe('https://discord.com')
      expect(init?.redirect).toBe('manual')
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bot synthetic-bot')
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('private-provider-body'))
          },
          cancel() {
            cancelled = true
          },
        }),
        { status: 307, headers: { Location: 'https://redirect.invalid/private' } },
      )
    }) as typeof fetch
    let failure: unknown
    try {
      await action()
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(LobbyRequestError)
    expect(failure).toMatchObject({ httpStatus: 0, status: 409, code: 'voice_pending', uncertain: index === 0 })
    expect(cancelled).toBe(true)
    expect(calls).toBe(1)
  }
})
