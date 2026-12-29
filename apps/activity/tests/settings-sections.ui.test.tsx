import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { beforeEach, expect, test, vi } from 'vite-plus/test'
import SettingsPage from '../src/client/client/SettingsPage'

const native = vi.hoisted(() => ({ desktop: true, invoke: vi.fn(), status: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }))
vi.mock('../src/client/platform/desktop-platform', () => ({ isDesktop: () => native.desktop }))
vi.mock('../src/client/platform/native-updates', () => ({ nativeUpdates: { status: native.status } }))
vi.mock('../src/client/client/AccountPanel', () => ({ AccountPanel: () => <p data-testid="account-settings" /> }))
vi.mock('../src/client/client/VoiceSettings', () => ({ VoiceSettings: () => <p data-testid="voice-settings" /> }))
vi.mock('../src/client/client/NotificationSettings', () => ({
  NotificationSettings: () => <p data-testid="notification-settings" />,
}))
vi.mock('../src/client/client/RecordingSettings', () => ({
  RecordingSettings: () => <p data-testid="recording-settings" />,
}))
vi.mock('../src/client/client/ComponentSettings', () => ({
  ComponentSettings: () => <p data-testid="game-settings" />,
}))
vi.mock('../src/client/client/SocialPanel', () => ({
  SocialPrivacySettings: () => <p data-testid="privacy-settings" />,
}))
vi.mock('../src/client/client/UpdatesPanel', () => ({ UpdatesPanel: () => <p data-testid="update-settings" /> }))

function settings(path: string) {
  window.history.replaceState(null, '', path)
  const Router = createRouter({ routes: [{ path: '/settings/:section?', component: SettingsPage }] })
  return render(() => <Router />)
}
beforeEach(() => {
  native.invoke.mockReset().mockResolvedValue(false)
  native.desktop = true
  native.status.mockReset().mockResolvedValue({ configured: false })
})

test('settings uses route sections and mounts only the selected content', async () => {
  settings('/settings/voice')
  expect(screen.getByTestId('voice-settings')).toBeTruthy()
  expect(screen.queryByTestId('recording-settings')).toBeNull()
  expect(screen.queryByTestId('account-settings')).toBeNull()
  expect(screen.getByRole('link', { name: 'Voice' }).getAttribute('aria-current')).toBe('page')
  fireEvent.click(screen.getByRole('link', { name: 'Saving games' }))
  flush()
  await screen.findByTestId('recording-settings')
  expect(window.location.pathname).toBe('/settings/recording')
  expect(screen.queryByTestId('voice-settings')).toBeNull()
  expect(screen.getByRole('link', { name: 'Saving games' }).getAttribute('aria-current')).toBe('page')
})

test('settings omits an absent updater and unsupported desktop sections on the web', async () => {
  settings('/settings')
  await waitFor(() => expect(native.status).toHaveBeenCalledOnce())
  flush()
  expect(screen.queryByRole('link', { name: 'App updates' })).toBeNull()
  expect(screen.queryByTestId('update-settings')).toBeNull()
  expect(screen.getByRole('slider', { name: 'UI scale' })).toBeTruthy()
})

test('a configured updater remains reachable, while a failed capability read is not treated as absence', async () => {
  native.status.mockRejectedValue(new Error('native status failed'))
  settings('/settings')
  expect(await screen.findByRole('link', { name: 'App updates' })).toBeTruthy()
  fireEvent.click(screen.getByRole('link', { name: 'App updates' }))
  flush()
  await screen.findByTestId('update-settings')
})

test('web settings never inspect native updates or offer game and recording sections', () => {
  native.desktop = false
  settings('/settings/game')
  expect(native.invoke).not.toHaveBeenCalled()
  expect(native.status).not.toHaveBeenCalled()
  expect(screen.queryByRole('link', { name: 'Game' })).toBeNull()
  expect(screen.queryByRole('link', { name: 'Saving games' })).toBeNull()
  expect(screen.queryByTestId('game-settings')).toBeNull()
  expect(screen.getByRole('slider', { name: 'UI scale' })).toBeTruthy()
})

test('startup follows Windows on open and after a change', async () => {
  native.invoke.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  settings('/settings')
  const toggle = await screen.findByRole('switch', { name: 'Start with Windows' })
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  fireEvent.click(toggle)
  expect(native.invoke).toHaveBeenCalledWith('set_start_with_windows', { enabled: true })
  await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'))
  native.invoke.mockResolvedValueOnce(false)
  fireEvent.click(screen.getByRole('link', { name: 'Language' }))
  await screen.findByRole('combobox', { name: 'Language' })
  fireEvent.click(screen.getByRole('link', { name: 'Appearance' }))
  expect((await screen.findByRole('switch', { name: 'Start with Windows' })).getAttribute('aria-checked')).toBe('false')
})

test('a failed startup change restores the switch and a retry clears the error', async () => {
  native.invoke.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('Unavailable'))
  settings('/settings')
  const toggle = await screen.findByRole('switch', { name: 'Start with Windows' })
  fireEvent.click(toggle)
  expect((await screen.findByRole('alert')).textContent).toBe('Couldn’t change Start with Windows.')
  expect(toggle.getAttribute('aria-checked')).toBe('true')
  fireEvent.click(toggle)
  await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'))
  expect(screen.queryByRole('alert')).toBeNull()
})

test('an unreadable startup setting stays hidden', async () => {
  native.invoke.mockRejectedValueOnce(new Error('Unavailable'))
  settings('/settings')
  await waitFor(() => expect(native.invoke).toHaveBeenCalledWith('start_with_windows'))
  flush()
  expect(screen.queryByRole('switch', { name: 'Start with Windows' })).toBeNull()
})

const aiOff = { on: false, running: false, port: 12345, error: null, apps: [] }
const aiOn = { ...aiOff, on: true, running: true }
const aiLabel = 'Let AI apps read my games'

test('AI access starts off, needs confirmation and can be turned off immediately', async () => {
  native.invoke.mockResolvedValueOnce(aiOff).mockResolvedValueOnce(aiOn).mockResolvedValueOnce(aiOff)
  settings('/settings/privacy')
  const toggle = screen.getByRole('switch', { name: aiLabel })
  await waitFor(() => expect(toggle.matches(':disabled')).toBe(false))
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  expect(screen.queryByRole('button', { name: 'Copy setup for another app' })).toBeNull()
  fireEvent.click(toggle)
  const prompt = await screen.findByRole('dialog', { name: aiLabel })
  expect(prompt.textContent).toContain(
    "CivUp connects to the AI apps on this computer. They can read your profile, matches and finished games, but can't change anything.",
  )
  fireEvent.click(within(prompt).getByRole('button', { name: 'Cancel' }))
  flush()
  expect(native.invoke.mock.calls).toEqual([['ai_tools_state']])
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  fireEvent.click(toggle)
  fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }))
  await screen.findByRole('button', { name: 'Copy setup for another app' })
  expect(native.invoke).toHaveBeenLastCalledWith('ai_tools_enable', { on: true })
  fireEvent.click(toggle)
  await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'))
  expect(native.invoke).toHaveBeenLastCalledWith('ai_tools_enable', { on: false })
  expect(screen.queryByRole('dialog')).toBeNull()
})

test('refocusing Privacy leaves the turn-on dialog open without granting access', async () => {
  native.invoke.mockResolvedValue(aiOff)
  settings('/settings/privacy')
  const toggle = screen.getByRole('switch', { name: aiLabel })
  await waitFor(() => expect(toggle.matches(':disabled')).toBe(false))
  fireEvent.click(toggle)
  await screen.findByRole('dialog')
  window.dispatchEvent(new Event('focus'))
  await waitFor(() => expect(toggle.matches(':disabled')).toBe(false))
  expect(screen.getByRole('dialog', { name: aiLabel })).toBeTruthy()
  expect(native.invoke.mock.calls).toEqual([['ai_tools_state'], ['ai_tools_state']])
})

test('Privacy shows AI app status and refreshes on focus', async () => {
  native.invoke
    .mockResolvedValueOnce({
      ...aiOn,
      apps: [
        { name: 'OpenCode', connected: true },
        { name: 'Claude Code', connected: true, restart: true },
      ],
    })
    .mockResolvedValueOnce({ ...aiOn, apps: [{ name: 'Claude Code', connected: true }] })
  settings('/settings/privacy')
  const row = (name: string) => within(screen.getByText(name).parentElement!)
  await screen.findByText('OpenCode')
  expect(row('OpenCode').getByText('Connected')).toBeTruthy()
  expect(row('Claude Code').getByText('Restart it to connect')).toBeTruthy()
  window.dispatchEvent(new Event('focus'))
  await waitFor(() => expect(screen.queryByText('OpenCode')).toBeNull())
  expect(row('Claude Code').getByText('Connected')).toBeTruthy()
  expect(native.invoke.mock.calls).toEqual([['ai_tools_state'], ['ai_tools_state']])
})

test('turning off AI access shows only apps CivUp could not disconnect', async () => {
  native.invoke.mockResolvedValueOnce(aiOn).mockResolvedValueOnce({
    ...aiOff,
    apps: [
      { name: 'OpenCode', connected: false, leftover: true },
      { name: 'Claude Code', connected: false, restart: true },
      { name: 'Codex', connected: false },
    ],
  })
  settings('/settings/privacy')
  const copy = await screen.findByRole('button', { name: 'Copy setup for another app' })
  fireEvent.click(screen.getByRole('switch', { name: aiLabel }))
  const app = await screen.findByText('OpenCode')
  expect(within(app.parentElement!).getByText("Couldn't disconnect")).toBeTruthy()
  expect(screen.queryByText('Claude Code')).toBeNull()
  expect(screen.queryByText('Codex')).toBeNull()
  expect(copy.isConnected).toBe(false)
})

test('a disabled or removed AI connection is shown as not connected', async () => {
  native.invoke.mockResolvedValue({ ...aiOn, apps: [{ name: 'Codex', connected: false }] })
  settings('/settings/privacy')
  const app = await screen.findByText('Codex')
  expect(within(app.parentElement!).getByText('Not connected')).toBeTruthy()
})

test('without detected AI apps only the copy button appears below the switch', async () => {
  native.invoke.mockResolvedValue(aiOn)
  settings('/settings/privacy')
  const copy = await screen.findByRole('button', { name: 'Copy setup for another app' })
  expect(copy.closest('section')!.textContent).toBe(`${aiLabel}Copy setup for another app`)
})

test.each(['listen_failed', 'key_unavailable'])('AI error %s uses the general action failure', async error => {
  native.invoke.mockResolvedValue({ ...aiOff, on: true, error })
  settings('/settings/privacy')
  expect((await screen.findByRole('alert')).textContent).toBe('Could not complete this action. Try again.')
})

test('copy feedback stays on the button and resets', async () => {
  native.invoke.mockResolvedValueOnce(aiOn).mockResolvedValueOnce(undefined)
  settings('/settings/privacy')
  const copy = await screen.findByRole('button', { name: 'Copy setup for another app' })
  vi.useFakeTimers()
  try {
    fireEvent.click(copy)
    await vi.advanceTimersByTimeAsync(1)
    flush()
    expect(native.invoke).toHaveBeenLastCalledWith('ai_tools_copy_setup')
    expect(copy.textContent).toBe('Copied')
    await vi.advanceTimersByTimeAsync(2000)
    flush()
    expect(copy.textContent).toBe('Copy setup for another app')
  } finally {
    vi.useRealTimers()
  }
})

test('a blocked AI server shows the port error', async () => {
  native.invoke.mockResolvedValue({ ...aiOff, on: true, error: 'port_taken' })
  settings('/settings/privacy')
  expect((await screen.findByRole('alert')).textContent).toBe(
    'Another app is blocking this. Close it, then turn this on again.',
  )
})

test('a failed copy keeps access on and never displays native errors or success', async () => {
  native.invoke.mockResolvedValueOnce(aiOn).mockRejectedValueOnce(new Error('private details'))
  settings('/settings/privacy')
  fireEvent.click(await screen.findByRole('button', { name: 'Copy setup for another app' }))
  expect((await screen.findByRole('alert')).textContent).toBe('Could not complete this action. Try again.')
  expect(screen.getByRole('switch', { name: aiLabel }).getAttribute('aria-checked')).toBe('true')
  expect(screen.queryByText('Copied')).toBeNull()
})

test('web privacy never reads or offers AI access', () => {
  native.desktop = false
  settings('/settings/privacy')
  flush()
  expect(screen.queryByRole('switch', { name: aiLabel })).toBeNull()
  expect(native.invoke).not.toHaveBeenCalled()
})
