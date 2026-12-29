import type { RouterHistory } from '@solidjs/router'
import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { createRoot, flush } from 'solid-js'
import { expect, test, vi } from 'vite-plus/test'
import { createClientNavigationHistory } from '../src/client/client/navigation-history'

function setup() {
  window.history.replaceState(null, '', '/')
  let notify: (() => void) | undefined
  const entries: { path: string; state: unknown }[] = [{ path: '/', state: null }]
  let current = 0
  const go = vi.fn((delta: number) => {
    const next = current + delta
    if (next < 0 || next >= entries.length) return
    entries[current]!.state = window.history.state
    current = next
    window.history.replaceState(entries[current]!.state, '', entries[current]!.path)
    notify?.()
  })
  const base: RouterHistory = {
    get: () => window.location.pathname,
    set(next) {
      if (!next.replace) {
        entries[current]!.state = window.history.state
        entries.splice(current + 1)
        current++
      }
      entries[current] = { path: next.value, state: next.state }
      window.history.replaceState(next.state, '', next.value)
    },
    init(next) {
      notify = next
      return () => {
        notify = undefined
      }
    },
    utils: { go },
  }
  return { base, go }
}

test('owned history tracks back, forward, replacement and branching instead of browser length', () => {
  const { base, go } = setup()
  createRoot(dispose => {
    const navigation = createClientNavigationHistory(base)
    const unlisten = navigation.history.init!(() => {})
    flush()
    expect(navigation.available()).toEqual({ back: false, forward: false })
    navigation.forward()
    expect(go).not.toHaveBeenCalled()
    navigation.history.set({ value: '/history' })
    navigation.history.set({ value: '/leaders' })
    flush()
    expect(navigation.available()).toEqual({ back: true, forward: false })
    navigation.back()
    flush()
    expect(window.location.pathname).toBe('/history')
    expect(navigation.available()).toEqual({ back: true, forward: true })
    navigation.history.set({ value: '/history?mode=duel', replace: true })
    flush()
    expect(navigation.available().forward).toBe(true)
    navigation.history.set({ value: '/settings' })
    flush()
    expect(navigation.available().forward).toBe(false)
    navigation.back()
    flush()
    navigation.back()
    flush()
    expect(navigation.available()).toEqual({ back: false, forward: true })
    navigation.forward()
    flush()
    expect(window.location.pathname).toBe('/history')
    unlisten()
    dispose()
  })
})

test('reload restores the known forward range and unrelated initial browser entries remain disabled', () => {
  const { base } = setup()
  createRoot(dispose => {
    const first = createClientNavigationHistory(base)
    const stop = first.history.init!(() => {})
    first.history.set({ value: '/history', state: { filter: 'duel' } })
    first.history.set({ value: '/leaders' })
    flush()
    first.back()
    flush()
    stop()
    const restored = createClientNavigationHistory(base)
    const stopRestored = restored.history.init!(() => {})
    flush()
    expect(restored.available()).toEqual({ back: true, forward: true })
    expect(window.history.state.filter).toBe('duel')
    stopRestored()
    window.history.replaceState(null, '', '/settings')
    const fresh = createClientNavigationHistory(base)
    const stopFresh = fresh.history.init!(() => {})
    flush()
    expect(fresh.available()).toEqual({ back: false, forward: false })
    stopFresh()
    dispose()
  })
})

test('the browser adapter follows real router links and traversal events', async () => {
  window.history.replaceState(null, '', '/')
  let navigation: ReturnType<typeof createClientNavigationHistory> | undefined
  render(() => {
    navigation = createClientNavigationHistory()
    const Router = createRouter({
      history: navigation.history,
      scrollRestoration: false,
      routes: [
        { path: '/', component: () => <a href="/history">History</a> },
        { path: '/history', component: () => <h1>Match history</h1> },
      ],
    })
    return <Router />
  })
  fireEvent.click(screen.getByRole('link', { name: 'History' }))
  await screen.findByRole('heading', { name: 'Match history' })
  expect(navigation!.available()).toEqual({ back: true, forward: false })
  navigation!.back()
  await screen.findByRole('link', { name: 'History' })
  expect(navigation!.available()).toEqual({ back: false, forward: true })
  navigation!.forward()
  await screen.findByRole('heading', { name: 'Match history' })
  await waitFor(() => expect(navigation!.available()).toEqual({ back: true, forward: false }))
})
