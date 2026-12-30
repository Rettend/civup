import { screen, waitFor } from '@solidjs/testing-library'
import { expect, test, vi } from 'vite-plus/test'

const native = vi.hoisted(() => ({ emit: (_pace: unknown) => {} }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => null }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (_event: string, handler: (event: { payload: unknown }) => void) => {
    native.emit = payload => handler({ payload })
    return () => {}
  },
}))
vi.mock('../src/client/platform/desktop-platform', () => ({
  isDesktop: () => true,
  isEmbedded: () => false,
  desktopPlatform: { close: async () => {}, setLocale: async () => {} },
}))

test('the pace window brings its own messages and draws the card with the leader portrait', async () => {
  // Test setup loads English; a fresh module registry starts as bare as the window does.
  vi.resetModules()
  localStorage.setItem('civup.language', 'de')
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 503 })),
  )
  const root = document.createElement('div')
  root.id = 'root'
  document.body.appendChild(root)

  const de = await import('@civup/i18n/messages/de')
  // Loading the card first keeps a slow transform out of the waits below.
  await import('../src/client/client/pace/PaceOverlayPage')
  await import('../src/client/overlay')
  await screen.findByText(de.pace_waiting({}), undefined, { timeout: 30_000 })
  expect(screen.getByRole('button', { name: de.pace_close({}) })).toBeTruthy()
  // A trackpad pinch arrives as a Ctrl+wheel and must not zoom the window.
  expect(root.dispatchEvent(new MouseEvent('wheel', { ctrlKey: true, bubbles: true, cancelable: true }))).toBe(false)

  native.emit({
    status: 'ready',
    leader: 'LEADER_TRAJAN',
    civilization: null,
    speed: 'GAMESPEED_ONLINE',
    sessionId: null,
    updatedAt: 1,
    rows: [{ turn: 40, metrics: { science: 50.5 } }],
  })
  await waitFor(() => expect(document.querySelector('.cu-cohort .cu-portrait img')).toBeTruthy(), { timeout: 30_000 })
  // German decimals show that the saved language is the one in use.
  expect(document.querySelector('.pace-grid [data-metric="science"]')?.textContent).toContain('50,5')

  // The match the app is linked to says which mode and rank to compare with.
  native.emit({
    status: 'ready',
    leader: 'LEADER_TRAJAN',
    civilization: null,
    speed: 'GAMESPEED_ONLINE',
    sessionId: 'session-1',
    updatedAt: 2,
    rows: [{ turn: 40, metrics: { science: 50.5 } }],
    match: { mode: 'duel', rankBand: 'elite', leaderName: 'Trajan' },
  })
  await waitFor(() =>
    expect(
      vi
        .mocked(fetch)
        .mock.calls.map(([url]) => String(url))
        .join(),
    ).toContain('mode=duel&rankBand=elite'),
  )
})
