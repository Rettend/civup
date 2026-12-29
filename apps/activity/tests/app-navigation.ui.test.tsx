import type { ParentProps } from 'solid-js'
import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { flush, OBSERVE } from 'solid-js'
import { expect, test, vi } from 'vite-plus/test'

const route = vi.hoisted(() => {
  let resolve!: (module: { default: () => unknown }) => void
  const promise = new Promise<{ default: () => unknown }>(done => {
    resolve = done
  })
  return { promise, resolve }
})

vi.mock('../src/client/platform/desktop-platform', () => ({ isDesktop: () => true, isEmbedded: () => false }))
vi.mock('../src/client/components/ui/UiScaleController', () => ({ UiScaleController: () => null }))
vi.mock('../src/client/client/ClientShell', () => ({ default: (props: ParentProps) => <>{props.children}</> }))
vi.mock('../src/client/client/HomePage', () => ({
  default: () => (
    <>
      <h1>Home</h1>
      <a href="/leaders">Leaders</a>
    </>
  ),
}))
vi.mock('../src/client/client/LeadersPage', () => route.promise)

test('a held Leaders navigation shows progress while keeping the current route until the lazy page is ready', async () => {
  window.history.replaceState(null, '', '/')
  const { default: App } = await import('../src/client/App')
  render(() => <App />)
  await screen.findByRole('heading', { name: 'Home' })
  expect(screen.queryByRole('status')).toBeNull()
  const capture = OBSERVE?.diagnostics.capture()
  if (!capture) throw new Error('Expected Solid development diagnostics')
  try {
    fireEvent.click(screen.getByRole('link', { name: 'Leaders' }))
    flush()
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Loading/))
    expect(screen.getByRole('heading', { name: 'Home' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Leaders' })).toBeNull()
    expect(window.location.pathname).toBe('/')

    route.resolve({ default: () => <h1>Leaders</h1> })
    await screen.findByRole('heading', { name: 'Leaders' })
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
    expect(screen.queryByRole('heading', { name: 'Home' })).toBeNull()
    expect(window.location.pathname).toBe('/leaders')
    expect(capture.events.filter(event => event.code === 'STRICT_READ_UNTRACKED')).toEqual([])
  } finally {
    capture.stop()
  }
})
