import { beforeEach, expect, test, vi } from 'vite-plus/test'
import {
  bootstrapDesktopSession,
  desktopPlatform,
  DesktopSignInRequiredError,
} from '../src/client/platform/desktop-platform'
import { getAuthTransport, getClientSurface } from '../src/client/platform/runtime'
const bridge = vi.hoisted(() => ({ invoke: vi.fn(), request: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: bridge.invoke, isTauri: () => true }))
vi.mock('../src/client/platform/native-transport', () => ({ nativeApiRequest: bridge.request }))
beforeEach(() => {
  bridge.invoke.mockReset()
  bridge.request.mockReset()
})
test('native bootstrap matches browser shape and uses the player identity without a guild', async () => {
  bridge.invoke.mockResolvedValue({
    configured: true,
    user: { playerId: 'synthetic-player', displayName: 'Synthetic', avatarUrl: null },
  })
  const context = { status: 'ended', sessionId: 'synthetic-session', matchId: null, phase: 'cancelled' }
  bridge.request.mockResolvedValue(context)
  await expect(bootstrapDesktopSession('synthetic-session')).resolves.toEqual({
    configured: true,
    identity: {
      userId: 'synthetic-player',
      displayName: 'Synthetic',
      avatarUrl: null,
      guildId: null,
      guildPermissions: null,
    },
    context,
  })
  expect(bridge.request).toHaveBeenCalledWith('/api/activity/session/synthetic-session')
  expect(getAuthTransport()).toBe('native')
  expect(getClientSurface()).toBe('desktop')
})
test('missing native sign-in is an explicit action rather than an automatic provider launch', async () => {
  bridge.invoke.mockResolvedValue({ configured: true, user: null })
  await expect(bootstrapDesktopSession('synthetic-session')).rejects.toBeInstanceOf(DesktopSignInRequiredError)
  bridge.invoke.mockResolvedValue({ configured: false, user: null })
  await expect(bootstrapDesktopSession('synthetic-session')).rejects.toMatchObject({ configured: false })
  expect(bridge.request).not.toHaveBeenCalled()
})
test('cold-start links use only the sanitized native command', async () => {
  bridge.invoke.mockResolvedValue(['civup://match/synthetic-session'])
  await expect(desktopPlatform.currentLinks()).resolves.toEqual(['civup://match/synthetic-session'])
  expect(bridge.invoke).toHaveBeenCalledWith('current_match_links')
})
