import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { beforeEach, expect, test, vi } from 'vite-plus/test'
import { cancelAccount, refreshAccount } from '../src/client/client/account'
import { AccountPanel } from '../src/client/client/AccountPanel'
import { chooseLanguage } from '../src/client/client/preferences'

const bridge = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: bridge.invoke }))
vi.mock('../src/client/platform/desktop-platform', () => ({
  isDesktop: () => true,
  desktopPlatform: { setLocale: () => Promise.resolve() },
}))
const user = {
  accountId: 'synthetic-account',
  playerId: 'synthetic-player',
  discordId: 'synthetic-discord',
  displayName: 'Synthetic Player',
  avatarUrl: null,
  steamId: '123456789',
  isModerator: false,
}

beforeEach(async () => {
  bridge.invoke.mockReset()
  bridge.invoke.mockResolvedValue({ user, configured: true })
  chooseLanguage('en')
  await cancelAccount()
  await refreshAccount()
  flush()
})
function renderPanel() {
  window.history.replaceState(null, '', '/settings/account')
  const Router = createRouter({ routes: [{ path: '/settings/account', component: AccountPanel }] })
  render(() => <Router />)
}

test('only a browser handoff shows the browser instruction and Cancel', async () => {
  renderPanel()
  fireEvent.click(screen.getByRole('button', { name: 'Replace Steam link' }))
  flush()
  expect(screen.getByRole('status').textContent).toBe('Finish sign-in or linking in your browser.')
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
})
test.each([
  { command: 'account_unlink_steam', label: 'Disconnect Steam' },
  { command: 'account_sign_out', label: 'Sign out' },
])('$label shows ordinary progress without a browser instruction or undo-like Cancel', async ({ command, label }) => {
  let finish!: () => void
  bridge.invoke.mockImplementation((name: string) => {
    if (name === command) {
      return new Promise<void>(resolve => {
        finish = resolve
      })
    }
    return Promise.resolve({ user, configured: true })
  })
  renderPanel()
  fireEvent.click(screen.getByRole('button', { name: label }))
  await waitFor(() => expect(finish).toEqual(expect.any(Function)))
  expect(screen.getByRole('status').textContent).toBe('Loading…')
  expect(screen.queryByText('Finish sign-in or linking in your browser.')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
  finish()
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
})
