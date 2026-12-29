import type { ChatServerMessage } from '@civup/session'
import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, expect, test, vi } from 'vite-plus/test'
import { canModerateChat, MatchChat, measureChatText } from '../src/client/client/MatchChat'
import { chooseLanguage } from '../src/client/client/preferences'

const bridge = vi.hoisted(() => ({
  accept: null as ((message: ChatServerMessage) => void) | null,
  send: vi.fn((..._args: unknown[]) => true),
  cleanup: vi.fn(),
}))
vi.mock('../src/client/stores/connection-store', () => ({
  connectionStatus: () => 'connected',
  sendSelectedChat: (...args: unknown[]) => bridge.send(...args),
  subscribeSelectedChat: (_session: string, accept: (message: ChatServerMessage) => void) => {
    bridge.accept = accept
    return bridge.cleanup
  },
}))
const request = vi.hoisted(() =>
  vi.fn(async (_path: string, _init?: unknown) => ({
    type: 'chat-history',
    sessionId: 'room-1',
    nextSequence: 4,
    nextBefore: 8,
    messages: [
      {
        id: 9,
        player: { playerId: '200', username: 'example', displayName: 'Example', avatarUrl: null },
        createdAt: 1,
        text: '<img src=x onerror="alert(1)">',
        quickKey: null,
        deleted: false,
      },
      {
        id: 10,
        player: { playerId: '300', username: 'spectator', displayName: 'Spectator', avatarUrl: null },
        createdAt: 2,
        text: null,
        quickKey: 'two_minutes',
        deleted: false,
      },
    ],
  })),
)
vi.mock('../src/client/lib/activity-request', () => ({
  activityApiGet: request,
  activityApiPost: vi.fn(),
  activityFetch: vi.fn(),
}))
afterEach(() => {
  chooseLanguage('en')
  flush()
  bridge.accept = null
  vi.clearAllMocks()
})

test('chat displays persistent text as text, localizes quick messages, paginates history, and unsubscribes', async () => {
  chooseLanguage('en')
  flush()
  const view = render(() => (
    <MatchChat sessionId="room-1" playerId="100" hostId="100" participantIds={['100', '200']} />
  ))
  await waitFor(() => expect(screen.getByText('<img src=x onerror="alert(1)">')).toBeTruthy())
  expect(request.mock.calls.filter(([path]) => path.includes('/chat?'))).toHaveLength(1)
  expect(view.container.querySelector('.social-chat-text img')).toBeNull()
  expect(screen.getByText('Two minutes', { selector: 'p' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Older messages' }))
  flush()
  await waitFor(() => expect(request.mock.calls.some(([path]) => path.includes('before=8'))).toBe(true))
  await chooseLanguage('de')
  flush()
  expect(screen.getByText('Zwei Minuten', { selector: 'p' })).toBeTruthy()
  const signals = request.mock.calls.map(([, init]) => (init as { signal?: AbortSignal })?.signal).filter(Boolean)
  view.unmount()
  expect(bridge.cleanup).toHaveBeenCalledOnce()
  expect(signals.at(-1)?.aborted).toBe(true)
})

test('chat sends only public messages through the existing selected-session bridge and clears only acknowledged text', async () => {
  chooseLanguage('en')
  flush()
  render(() => <MatchChat sessionId="room-1" playerId="100" hostId="100" participantIds={['100', '200']} />)
  await waitFor(() => expect(screen.getByRole('button', { name: 'Two minutes' }).hasAttribute('disabled')).toBe(false))
  const field = screen.getByLabelText('Message') as HTMLTextAreaElement
  fireEvent.input(field, { target: { value: 'Public hello' } })
  flush()
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  flush()
  expect(bridge.send).toHaveBeenCalledWith('room-1', { type: 'chat-send', sequence: 4, text: 'Public hello' })
  fireEvent.input(field, { target: { value: 'Next thought' } })
  flush()
  bridge.accept?.({ type: 'chat-ack', sessionId: 'room-1', sequence: 4, nextSequence: 5, alreadyApplied: false })
  flush()
  expect(field.value).toBe('Next thought')
  expect(JSON.stringify(bridge.send.mock.calls)).not.toMatch(/preview|draft|leader|intent/)
})

test('participant moderation excludes fellow players and the host, while unknown rosters grant no participant powers', async () => {
  const participant = { playerId: '100', hostId: '200', participantIds: ['100', '200', '300'] }
  expect(canModerateChat(participant, '300')).toBe(false)
  expect(canModerateChat(participant, '200')).toBe(false)
  expect(canModerateChat(participant, '400')).toBe(true)
  expect(canModerateChat({ playerId: '100', hostId: '200' }, '400')).toBe(false)
  expect(canModerateChat({ ...participant, isModerator: true }, '300')).toBe(true)
  render(() => <MatchChat sessionId="room-1" playerId="100" hostId="900" participantIds={['100', '200']} />)
  await waitFor(() => expect(screen.getByText('Example')).toBeTruthy())
  const example = screen.getByText('Example').closest('li')!
  const spectator = screen.getByText('Spectator').closest('li')!
  expect(example.textContent).toContain('Mute for me')
  expect(example.textContent).not.toContain('Moderate chat')
  expect(spectator.textContent).toContain('Moderate chat')
})

test('changing verified identity disposes the old subscription and never carries an unconfirmed write into the new account', async () => {
  const [playerId, setPlayerId] = createSignal('100')
  render(() => <MatchChat sessionId="room-1" playerId={playerId()} hostId="900" participantIds={['100', '200']} />)
  await waitFor(() => expect(screen.getByRole('button', { name: 'Two minutes' }).hasAttribute('disabled')).toBe(false))
  const field = screen.getByLabelText('Message') as HTMLTextAreaElement
  fireEvent.input(field, { target: { value: 'Old account draft' } })
  flush()
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  flush()
  const oldReceiver = bridge.accept
  setPlayerId('101')
  flush()
  await waitFor(() => expect(bridge.accept).not.toBe(oldReceiver))
  expect(bridge.cleanup).toHaveBeenCalledOnce()
  expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('')
  oldReceiver?.({ type: 'chat-ack', sessionId: 'room-1', sequence: 4, nextSequence: 5, alreadyApplied: false })
  flush()
  expect(bridge.send).toHaveBeenCalledTimes(1)
})

test('chat shows characters only near its byte limit and refuses oversized multibyte messages', async () => {
  render(() => <MatchChat sessionId="room-1" playerId="100" hostId="100" participantIds={['100', '200']} />)
  await waitFor(() => expect(screen.getByRole('button', { name: 'Two minutes' }).hasAttribute('disabled')).toBe(false))
  const field = screen.getByLabelText('Message') as HTMLTextAreaElement
  expect(screen.queryByText(/characters$/)).toBeNull()
  fireEvent.input(field, { target: { value: '界'.repeat(140) } })
  flush()
  expect(screen.getByText('140 characters')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Send' })).toHaveProperty('disabled', false)
  fireEvent.input(field, { target: { value: '界'.repeat(171) } })
  flush()
  expect(screen.getByText('171 characters')).toBeTruthy()
  expect(screen.getByText('Shorten this message to send it. Some characters take more space.')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Send' })).toHaveProperty('disabled', true)
  fireEvent.submit(field.closest('form')!)
  flush()
  expect(bridge.send).not.toHaveBeenCalled()
  fireEvent.input(field, { target: { value: '界'.repeat(170) } })
  flush()
  fireEvent.submit(field.closest('form')!)
  flush()
  expect(bridge.send).toHaveBeenCalledWith('room-1', { type: 'chat-send', sequence: 4, text: '界'.repeat(170) })
})

test('visible character counts keep joined emoji and combining marks together without relaxing wire limits', () => {
  expect(measureChatText('e\u0301', 512)).toEqual({ characters: 1, nearLimit: false, tooLong: false })
  expect(measureChatText('👨‍👩‍👧‍👦', 512)).toEqual({ characters: 1, nearLimit: false, tooLong: false })
  expect(measureChatText('a'.repeat(512), 512).tooLong).toBe(false)
  expect(measureChatText('a'.repeat(513), 512).tooLong).toBe(true)
})
