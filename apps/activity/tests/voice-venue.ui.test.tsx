import type { VoiceVenueServices } from '../src/client/client/voice-venue-state'
import type { VoiceSessionView } from '@civup/session'
import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { createRoot, flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test'
import { ApiError } from '@civup/utils'
import { chooseLanguage } from '../src/client/client/preferences'
import { createVoiceVenueState, voiceLink } from '../src/client/client/voice-venue-state'
import { VoiceVenueControl } from '../src/client/client/VoiceVenue'

const external = vi.hoisted(() => ({ open: vi.fn(async () => true) }))
vi.mock('../src/client/platform/external-links', () => ({ openExternalLink: external.open }))
const disposers: (() => void)[] = []
beforeEach(() => {
  chooseLanguage('en')
  external.open.mockClear()
})
afterEach(() => disposers.splice(0).forEach(dispose => dispose()))
const view = (overrides: Partial<VoiceSessionView> = {}): VoiceSessionView => ({
  sessionId: 'match-one',
  revision: 1,
  phase: 'open',
  venue: { kind: 'disabled' },
  roomKeys: ['all'],
  canManage: false,
  canJoin: true,
  removed: false,
  cleanupPending: false,
  placement: null,
  ...overrides,
})
function setup(initial = view()) {
  const services: VoiceVenueServices = {
    get: vi.fn(async () => initial),
    save: vi.fn(async (_id, input) => view({ revision: 2, venue: input.venue, canManage: true })),
    moderate: vi.fn(async () => initial),
  }
  const state = createRoot(dispose => {
    disposers.push(dispose)
    return createVoiceVenueState(services)
  })
  state.select('match-one', 'account-one')
  render(() => <VoiceVenueControl state={state} />)
  return { state, services }
}

test('mixed-client external voice shows room links, never claims external membership, and opens through platform policy', async () => {
  setup(view({ venue: { kind: 'external', rooms: [{ key: 'all', url: 'https://example.com/voice' }] } }))
  await screen.findByText('External voice')
  expect(screen.queryByText('Voice presence is not available for external rooms.')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'All' }))
  expect(external.open).toHaveBeenCalledWith('https://example.com/voice')
  expect(screen.queryByText('Connected')).toBeNull()
  expect(screen.queryByRole('combobox')).toBeNull()
})

test('under a heading the control keeps its name without repeating it on screen', async () => {
  const state = createRoot(dispose => {
    disposers.push(dispose)
    return createVoiceVenueState({
      get: vi.fn(async () => view({ canManage: true })),
      save: vi.fn(async () => view()),
      moderate: vi.fn(async () => view()),
    })
  })
  state.select('match-one', 'account-one')
  render(() => <VoiceVenueControl headed state={state} />)
  await screen.findByRole('combobox', { name: 'Voice rooms' })
  expect(screen.queryByText('Voice rooms')).toBeNull()
})

test('host saves exact current room keys and a click-captured voice revision without affecting match teams', async () => {
  const { services } = setup(view({ canManage: true, revision: 7, roomKeys: ['all', 'team:0', 'team:1'] }))
  const destination = await screen.findByRole('combobox', { name: 'Voice rooms' })
  fireEvent.keyDown(destination, { key: 'e' })
  flush()
  fireEvent.keyDown(destination, { key: 'Enter' })
  flush()
  for (const label of ['All', 'Team 1', 'Team 2']) {
    fireEvent.input(screen.getByLabelText(label), {
      target: { value: `https://example.com/${label.replace(' ', '-')}` },
    })
  }
  flush()
  fireEvent.click(screen.getByRole('button', { name: 'Save settings' }))
  await waitFor(() => expect(services.save).toHaveBeenCalledTimes(1))
  expect(vi.mocked(services.save).mock.calls[0]).toEqual([
    'match-one',
    {
      expectedRevision: 7,
      requestId: expect.any(String),
      venue: {
        kind: 'external',
        rooms: [
          { key: 'all', url: 'https://example.com/All' },
          { key: 'team:0', url: 'https://example.com/Team-1' },
          { key: 'team:1', url: 'https://example.com/Team-2' },
        ],
      },
    },
  ])
})

test('host can open the saved external room while editing its link', async () => {
  setup(
    view({ canManage: true, venue: { kind: 'external', rooms: [{ key: 'all', url: 'https://example.com/room' }] } }),
  )
  const button = await screen.findByRole('button', { name: 'All' })
  expect(screen.getByRole('combobox', { name: 'Voice rooms' })).toBeVisible()
  fireEvent.input(screen.getByLabelText('All'), { target: { value: 'https://example.com/unsaved-room' } })
  flush()
  fireEvent.click(button)
  expect(external.open).toHaveBeenCalledWith('https://example.com/room')
})

test('late venue actions cannot restore another account or selected match', async () => {
  const { state, services } = setup(view({ canManage: true }))
  await screen.findByRole('combobox', { name: 'Voice rooms' })
  let resolve!: (value: VoiceSessionView) => void
  vi.mocked(services.save).mockReturnValueOnce(
    new Promise(yes => {
      resolve = yes
    }),
  )
  const saving = state.save({ kind: 'native' })
  state.select('match-two', 'account-two')
  resolve(view({ revision: 8, venue: { kind: 'native' }, canManage: true }))
  expect(await saving).toBe(false)
  flush()
  expect(state.view()).toBeNull()
  expect(screen.queryByRole('combobox', { name: 'Voice rooms' })).toBeNull()
})

test('unsafe external destinations are not opened even if a stale server response contains them', async () => {
  setup(view({ venue: { kind: 'external', rooms: [{ key: 'all', url: 'https://user:pass@example.com/' }] } }))
  const button = await screen.findByRole('button', { name: 'All' })
  expect(button.hasAttribute('disabled')).toBe(true)
  expect(external.open).not.toHaveBeenCalled()
  for (const url of ['javascript:alert(1)', 'http://example.com', 'file:///C:/test', 'https://user@example.com'])
    expect(voiceLink(url)).toBeNull()
})

test('an unrelated voice revision preserves a host’s link edits while Save captures the current displayed revision', async () => {
  const { state, services } = setup(view({ canManage: true }))
  const destination = await screen.findByRole('combobox', { name: 'Voice rooms' })
  fireEvent.keyDown(destination, { key: 'e' })
  flush()
  fireEvent.keyDown(destination, { key: 'Enter' })
  flush()
  fireEvent.input(screen.getByLabelText('All'), { target: { value: 'https://example.com/room' } })
  flush()
  state.receive(view({ canManage: true, revision: 6, phase: 'draft' }))
  flush()
  expect(screen.getByLabelText('All')).toHaveProperty('value', 'https://example.com/room')
  fireEvent.click(screen.getByRole('button', { name: 'Save settings' }))
  await waitFor(() => expect(services.save).toHaveBeenCalled())
  expect(vi.mocked(services.save).mock.calls[0]?.[1]).toEqual({
    requestId: expect.any(String),
    expectedRevision: 6,
    venue: { kind: 'external', rooms: [{ key: 'all', url: 'https://example.com/room' }] },
  })
})

test('a slower initial read cannot replace a newer selected-socket venue', async () => {
  let resolve!: (value: VoiceSessionView) => void
  const state = createRoot(dispose => {
    disposers.push(dispose)
    return createVoiceVenueState({
      get: () =>
        new Promise(yes => {
          resolve = yes
        }),
      save: vi.fn(),
      moderate: vi.fn(),
    })
  })
  state.select('match-one', 'account-one')
  render(() => <VoiceVenueControl state={state} />)
  state.receive(
    view({ revision: 5, venue: { kind: 'external', rooms: [{ key: 'all', url: 'https://example.com/room' }] } }),
  )
  await screen.findByText('External voice')
  resolve(view({ revision: 1 }))
  await Promise.resolve()
  flush()
  expect(screen.getByText('External voice')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'All' })).toBeTruthy()
})

test('an incompatible voice response reports an unavailable room list instead of crashing the shared screen', async () => {
  const state = createRoot(dispose => {
    disposers.push(dispose)
    return createVoiceVenueState({
      get: async () => ({ error: 'private response detail' }) as unknown as VoiceSessionView,
      save: vi.fn(),
      moderate: vi.fn(),
    })
  })
  state.select('match-one', 'account-one')
  render(() => <VoiceVenueControl state={state} />)
  await screen.findByText('Could not load voice rooms.')
  expect(screen.queryByText('private response detail')).toBeNull()
  expect(screen.queryByRole('combobox')).toBeNull()
})

test("a server that doesn't let the app change voice rooms says so, and other failures stay generic", async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const { state, services } = setup(view({ canManage: true }))
  await screen.findByRole('combobox', { name: 'Voice rooms' })
  const refusal = "Voice rooms can't be changed in the app yet."
  vi.mocked(services.save).mockRejectedValueOnce(new ApiError(refusal, 403, { error: refusal }))
  await state.save({ kind: 'native' })
  flush()
  expect(screen.getByRole('alert').textContent).toBe(refusal)
  vi.mocked(services.save).mockRejectedValueOnce(new ApiError('Database is locked.', 500))
  await state.save({ kind: 'native' })
  flush()
  expect(screen.getByRole('alert').textContent).not.toContain('Database')
})
