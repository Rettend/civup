import { afterEach, expect, test, vi } from 'vitest'

afterEach(() => {
  vi.resetModules()
  window.history.replaceState({}, '', '/')
})

test('embedded launch detection survives query removal before bootstrap and then follows the established surface', async () => {
  vi.resetModules()
  window.history.replaceState({}, '', '/?frame_id=synthetic-frame')
  const { isEmbedded } = await import('../src/client/platform/desktop-platform')
  const { configureClientPlatform } = await import('../src/client/platform/runtime')
  expect(isEmbedded()).toBe(true)
  window.history.replaceState({}, '', '/match/match-1')
  expect(isEmbedded()).toBe(true)
  configureClientPlatform('discord-embedded', 'token')
  expect(isEmbedded()).toBe(true)
})

test('initial browser detection does not mistake the legacy runtime default or a later query for an embedded launch', async () => {
  vi.resetModules()
  window.history.replaceState({}, '', '/')
  const { isEmbedded } = await import('../src/client/platform/desktop-platform')
  const { configureClientPlatform, getClientSurface } = await import('../src/client/platform/runtime')
  expect(getClientSurface()).toBe('discord-embedded')
  expect(isEmbedded()).toBe(false)
  window.history.replaceState({}, '', '/match/match-1?frame_id=later-query')
  expect(isEmbedded()).toBe(false)
  configureClientPlatform('web', 'cookie')
  expect(isEmbedded()).toBe(false)
})
