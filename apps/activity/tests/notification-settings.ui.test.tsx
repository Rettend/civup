import type { NotificationPreferences } from '@civup/session'
import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test'
import { localDelivery } from '../src/client/client/notification-runtime'
import { NotificationSettings } from '../src/client/client/NotificationSettings'
import { social } from '../src/client/client/social-state'

const transport = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  resetDelivery: () => {},
  setDelivery: (_system: string, _sound: string) => {},
}))
const native = vi.hoisted(() => ({ voice: false }))
vi.mock('../src/client/client/VoiceProvider', () => ({
  useVoice: () => ({ snapshot: () => ({ capabilities: { voice: native.voice } }) }),
}))
vi.mock('../src/client/lib/activity-request', () => ({
  activityApiGet: transport.get,
  activityApiPost: transport.post,
  activityFetch: vi.fn(),
}))
vi.mock('../src/client/client/notification-runtime', () => {
  const [system, setSystem] = createSignal('default')
  const [sound, setSound] = createSignal('locked')
  transport.resetDelivery = () => {
    setSystem('default')
    setSound('locked')
  }
  transport.setDelivery = (systemState, soundState) => {
    setSystem(systemState)
    setSound(soundState)
  }
  return {
    localDelivery: {
      system,
      sound,
      requesting: () => false,
      inspect: vi.fn(),
      enableSound: vi.fn(async () => setSound('ready')),
      requestSystem: vi.fn(async () => setSystem('granted')),
    },
  }
})
const prefs: NotificationPreferences = {
  channels: {},
  quietHours: { enabled: false, startMinute: 1320, endMinute: 420, timeZone: 'UTC' },
  deferWhilePlaying: false,
}
beforeEach(() => {
  transport.resetDelivery()
  vi.mocked(localDelivery.requestSystem).mockClear()
  vi.mocked(localDelivery.enableSound).mockClear()
})
afterEach(() => {
  native.voice = false
  social.dispose()
  flush()
})

test('voice arrival settings offer sound only even with system permission, without discarding saved preferences', async () => {
  native.voice = true
  const initial: NotificationPreferences = {
    channels: { voice_join: ['system'], opponent_join: ['system'], friend_request: ['system'] },
    quietHours: { enabled: true, startMinute: 1300, endMinute: 400, timeZone: 'UTC' },
    deferWhilePlaying: true,
  }
  transport.get.mockImplementation(async (path: string) =>
    path === '/api/social/preferences' ? initial : { privacy: { presence: 'friends' } },
  )
  social.identify('player-notifications')
  await localDelivery.requestSystem()
  await localDelivery.enableSound()
  const save = vi.spyOn(social, 'savePreferences').mockResolvedValue(true)
  render(() => <NotificationSettings />)
  await waitFor(() => expect(screen.getByLabelText('Voice arrival: Sound')).toBeTruthy())
  expect(screen.getByLabelText('Friend request: System alert')).toHaveProperty('disabled', false)
  for (const label of ['Voice arrival', 'Opponent arrival']) {
    expect(screen.getByLabelText(`${label}: Sound`)).toHaveProperty('disabled', false)
    expect(screen.queryByLabelText(`${label}: System alert`)).toBeNull()
    fireEvent.click(screen.getByLabelText(`${label}: Sound`))
    flush()
  }
  fireEvent.submit(screen.getByRole('button', { name: 'Save preferences' }).closest('form')!)
  await waitFor(() => expect(save).toHaveBeenCalled())
  expect(save.mock.calls[0]![0]).toEqual({
    ...initial,
    channels: { ...initial.channels, voice_join: ['system', 'sound'], opponent_join: ['system', 'sound'] },
  })
})

test('local channels have explicit gesture controls, supported event choices and persistent save', async () => {
  transport.get.mockImplementation(async (path: string) =>
    path === '/api/social/preferences' ? prefs : { privacy: { presence: 'friends' } },
  )
  social.identify('100')
  flush()
  const save = vi.spyOn(social, 'savePreferences').mockResolvedValue(true)
  render(() => <NotificationSettings />)
  await waitFor(() => expect(screen.getByLabelText('Friend request: Sound')).toBeTruthy())
  expect(localDelivery.requestSystem).not.toHaveBeenCalled()
  expect(localDelivery.enableSound).not.toHaveBeenCalled()
  const system = screen.getByLabelText('Friend request: System alert') as HTMLButtonElement
  expect(system.disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Allow system alerts' }))
  flush()
  expect(localDelivery.requestSystem).toHaveBeenCalledTimes(1)
  expect(system.disabled).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Enable sound on this device' }))
  flush()
  expect(localDelivery.enableSound).toHaveBeenCalledTimes(1)
  expect(screen.queryByText('Sound enabled for this visit.')).toBeNull()
  fireEvent.click(screen.getByLabelText('Friend request: Sound'))
  flush()
  fireEvent.click(system)
  flush()
  expect(screen.queryByLabelText('Friend request: Discord DM')).toBeNull()
  expect(screen.queryByLabelText('Voice arrival: Sound')).toBeNull()
  expect(screen.queryByLabelText('Friend request: Celebration')).toBeNull()
  expect(screen.queryByText('Ready check')).toBeNull()
  expect(screen.getByText('Drafting')).toBeTruthy()
  fireEvent.submit(screen.getByRole('button', { name: 'Save preferences' }).closest('form')!)
  flush()
  await waitFor(() => expect(save).toHaveBeenCalled())
  expect(save.mock.calls[0]![0].channels.friend_request).toEqual(['sound', 'system'])
})

test('unsupported local delivery has no unavailable channels or future event rows', async () => {
  transport.setDelivery('unavailable', 'unavailable')
  transport.get.mockImplementation(async (path: string) =>
    path === '/api/social/preferences' ? prefs : { privacy: { presence: 'friends' } },
  )
  social.identify('200')
  flush()
  render(() => <NotificationSettings />)
  await waitFor(() => expect(social.preferences()).not.toBeNull())
  expect(screen.queryByRole('table')).toBeNull()
  expect(screen.queryByText('Not available')).toBeNull()
  expect(screen.queryByText('Discord DM')).toBeNull()
  expect(screen.queryByText('Ready check')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Allow system alerts' })).toBeNull()
})

test('delivery failure keeps the failed action and its retry visible rather than hiding the channel', async () => {
  transport.setDelivery('failed', 'failed')
  transport.get.mockImplementation(async (path: string) =>
    path === '/api/social/preferences' ? prefs : { privacy: { presence: 'friends' } },
  )
  social.identify('300')
  flush()
  render(() => <NotificationSettings />)
  await screen.findByLabelText('Friend request: Sound')
  expect(screen.getByRole('button', { name: 'Allow system alerts' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Enable sound on this device' })).toBeTruthy()
  expect(screen.getAllByRole('alert').length).toBeGreaterThan(0)
})
