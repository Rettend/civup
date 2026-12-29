import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import userEvent from '@testing-library/user-event'
import { createRoot, flush } from 'solid-js'
import { expect, test, vi } from 'vite-plus/test'
import ClientShell from '../src/client/client/ClientShell'
import { nativeMatchPath } from '../src/client/client/match-links'
import {
  chooseLanguage,
  chooseMotion,
  effectiveMotion,
  initializeAppearance,
  matchLanguage,
} from '../src/client/client/preferences'
import { createPublicRead, readPublic } from '../src/client/client/public-data'
import SettingsPage from '../src/client/client/SettingsPage'
import { chooseDropdown } from './dropdown-fixtures'

test('language changes update the mounted shell and preserve its persistent voice dock', async () => {
  window.history.replaceState(null, '', '/settings')
  chooseLanguage('en')
  flush()
  const Router = createRouter({
    routes: [
      {
        path: '/settings/:section?',
        component: () => (
          <ClientShell>
            <SettingsPage />
          </ClientShell>
        ),
      },
    ],
  })
  render(() => <Router />)
  const dock = screen.getByRole('complementary', { name: 'Voice' })
  const user = userEvent.setup()
  await user.click(screen.getByRole('link', { name: 'Language' }))
  await chooseDropdown(user, 'Language', 'Deutsch')
  flush()
  await waitFor(() => expect(document.documentElement.lang).toBe('de'))
  expect(await screen.findByRole('heading', { name: 'Einstellungen' }, { timeout: 30_000 })).toBeTruthy()
  expect(screen.getByRole('complementary', { name: 'Sprachchat' })).toBe(dock)
  chooseLanguage('en')
  flush()
})

test('shell navigation exposes real destinations and icon actions remain named', async () => {
  window.history.replaceState(null, '', '/')
  chooseLanguage('en')
  flush()
  const Router = createRouter({
    routes: [
      {
        path: '/',
        component: () => (
          <ClientShell>
            <h1>Home page</h1>
          </ClientShell>
        ),
      },
    ],
  })
  render(() => <Router />)
  const navigation = screen.getByRole('navigation')
  expect(navigation.querySelector('a[aria-label="Lobbies"]')?.getAttribute('href')).toBe('/overview')
  expect(navigation.querySelector('a[href="/history"]')).toBeNull()
  expect(navigation.querySelector('a[aria-label="Leaderboards"]')?.getAttribute('href')).toBe('/leaderboards')
  expect(navigation.querySelector('a[href="/events"]')).toBeNull()
  expect(screen.getByRole('link', { name: 'Skip to content' }).getAttribute('href')).toBe('#client-content')
  const inbox = screen.getByRole('button', { name: 'Inbox' })
  fireEvent.click(inbox)
  const panel = await screen.findByRole('complementary', { name: 'Inbox' })
  fireEvent.focusIn(inbox)
  expect(screen.queryByRole('tooltip', { hidden: true })).toBeNull()
  expect(screen.getByRole('complementary', { name: 'Inbox' })).toBe(panel)
  fireEvent.keyDown(inbox, { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Inbox' })).toBeNull())
})

test('page errors are logged and retry preserves the shell and voice dock', async () => {
  window.history.replaceState(null, '', '/broken-page')
  chooseLanguage('en')
  flush()
  const error = new TypeError('Synthetic page render failure')
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  let broken = true
  const Page = () => {
    if (broken) throw error
    return <h1>Recovered page</h1>
  }
  const Router = createRouter({
    routes: [
      {
        path: '/broken-page',
        component: () => (
          <ClientShell>
            <Page />
          </ClientShell>
        ),
      },
    ],
  })
  render(() => <Router />)
  const retry = await screen.findByRole('button', { name: 'Try again' })
  const dock = screen.getByRole('complementary', { name: 'Voice' })
  expect(screen.getByRole('alert').textContent).toBe('Could not load this page.')
  await waitFor(() => expect(log).toHaveBeenCalledWith('Page rendering failed', error))
  broken = false
  fireEvent.click(retry)
  await screen.findByRole('heading', { name: 'Recovered page' })
  expect(screen.getByRole('complementary', { name: 'Voice' })).toBe(dock)
})

test('motion Full overrides system reduction and Reduced completes ongoing animations', () => {
  expect(effectiveMotion('full', true)).toBe('full')
  expect(effectiveMotion('system', true)).toBe('reduced')
  const finish = vi.fn()
  Object.defineProperty(document, 'getAnimations', { configurable: true, value: () => [{ finish }] })
  const cleanup = initializeAppearance()
  chooseMotion('full')
  flush()
  expect(document.documentElement.dataset.motion).toBe('full')
  chooseMotion('reduced')
  flush()
  expect(document.documentElement.dataset.motion).toBe('reduced')
  expect(finish).toHaveBeenCalled()
  cleanup()
  chooseMotion('system')
  flush()
  Reflect.deleteProperty(document, 'getAnimations')
})

test('automatic locale matching uses the first supported language and falls back without reloading', () => {
  expect(matchLanguage(['es-MX', 'ja-JP', 'de-DE'])).toBe('ja')
  expect(matchLanguage(['zh-Hant-TW'])).toBe('zh')
  expect(matchLanguage(['unknown'])).toBe('en')
})

test('native match links cannot route OAuth credentials or another origin into the client', () => {
  expect(nativeMatchPath('civup://match/sample-match')).toBe('/match/sample-match')
  for (const value of [
    'civup://oauth/callback?code=secret',
    'https://match/sample-match',
    'civup://match/sample-match?token=secret',
    'civup://match/../../settings',
    'civup://user@match/sample-match',
  ])
    expect(nativeMatchPath(value)).toBeNull()
})

test('public historical reads never send account credentials and report unavailable routes', async () => {
  const fetch = vi.fn(
    async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } }),
  )
  vi.stubGlobal('fetch', fetch)
  const controller = new AbortController()
  const result = await readPublic('/matches?limit=20', controller.signal)
  expect(result.status).toBe('missing')
  expect(fetch.mock.calls[0]?.[1]).toMatchObject({ credentials: 'omit' })
  expect(fetch.mock.calls[0]?.[1]?.headers).toEqual({ Accept: 'application/json' })
})

test('disposing a historical page aborts its request instead of leaving a refetch loop', async () => {
  let signal: AbortSignal | undefined
  vi.stubGlobal(
    'fetch',
    vi.fn((_url, init: RequestInit) => {
      signal = init.signal ?? undefined
      return new Promise(() => {})
    }),
  )
  const dispose = createRoot(cleanup => {
    createPublicRead(() => '/matches?limit=20')
    return cleanup
  })
  flush()
  await waitFor(() => expect(signal).toBeTruthy())
  dispose()
  expect(signal?.aborted).toBe(true)
})
