import { afterEach, expect, test, vi } from 'vitest'

vi.mock('../src/client/discord', () => {
  throw new Error('Failed to fetch dynamically imported module')
})

afterEach(() => {
  vi.useRealTimers()
  sessionStorage.clear()
})

test('a Discord SDK file that cannot load reloads the page instead of showing an error', async () => {
  vi.useFakeTimers()
  const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const { bootstrapDiscordPlatform } = await import('../src/client/platform/discord-platform')
  const { buildStartupDiagnostics } = await import('../src/client/lib/startup-diagnostics')
  const settled = vi.fn()
  void bootstrapDiscordPlatform().then(settled, settled)
  await vi.advanceTimersByTimeAsync(1_000)

  expect(reload).toHaveBeenCalledTimes(1)
  expect(settled).not.toHaveBeenCalled()
  expect(buildStartupDiagnostics()).toContain('Console error')
})
