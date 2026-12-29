import type { SessionServerMessage } from '@civup/session'
import { cleanup, screen } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { EMPTY_MAP_VOTE_SNAPSHOT } from '@civup/game'
import { DraftPage } from '../src/client/pages/draft'
import { configureClientPlatform } from '../src/client/platform/runtime'
import { connectToSession, disconnect } from '../src/client/stores/connection-store'
import { draftStore, resetDraft } from '../src/client/stores/draft-store'
import { setAuthenticatedUser } from '../src/client/stores/user-store'
import { createActiveDraftState, renderUi as render } from './ui-fixtures'

const { sockets, Socket } = vi.hoisted(() => {
  class TestSocket extends EventTarget {
    readyState = 0
    shouldReconnect = true
    retryCount = 0
    sent: string[] = []
    constructor() {
      super()
      instances.push(this)
    }
    send(data: string) {
      this.sent.push(data)
    }
    close() {
      this.readyState = 3
      this.shouldReconnect = false
    }
    message(value: SessionServerMessage) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }))
      flush()
    }
  }
  const instances: TestSocket[] = []
  return { sockets: instances, Socket: TestSocket }
})
vi.mock('partysocket', () => ({ default: Socket }))

beforeEach(() => {
  configureClientPlatform('web', 'cookie')
  disconnect()
  resetDraft()
  setAuthenticatedUser({ userId: 'host-1', displayName: 'Host', avatarUrl: null })
  flush()
  sockets.length = 0
})
afterEach(() => {
  cleanup()
  disconnect()
  resetDraft()
  flush()
})

test.each(['before', 'after'] as const)(
  'host auto-starts exactly once when init arrives %s the start response',
  order => {
    const [autoStart, setAutoStart] = createSignal(false)
    connectToSession({ host: 'activity.example', prefix: 'api/parties' }, 'session-1', null, { keepAfterDraft: true })
    const socket = sockets[0]!
    socket.readyState = 1
    socket.dispatchEvent(new Event('open'))
    flush()
    render(() => (
      <DraftPage matchId="match-1" autoStart={autoStart()} steamLobbyLink={null} lobbyId="session-1" lobbyMode="1v1" />
    ))
    expect(screen.getByText('Joining draft room...')).toBeTruthy()
    const started: SessionServerMessage = {
      type: 'session-started',
      lobbyId: 'session-1',
      matchId: 'match-1',
      mode: '1v1',
      steamLobbyLink: null,
      sessionAccessToken: null,
    }
    socket.message(started)
    expect(socket.sent).toHaveLength(0)
    if (order === 'after') {
      setAutoStart(true)
      flush()
      expect(socket.sent).toHaveLength(0)
    }
    const active = createActiveDraftState({ matchId: 'match-1' })
    const waiting = { ...active, status: 'waiting' as const, currentStepIndex: -1 }
    const init: SessionServerMessage = {
      type: 'init',
      state: waiting,
      hostId: 'host-1',
      seatIndex: 0,
      serverNow: Date.now(),
      timerEndsAt: null,
      completedAt: null,
      previews: { bans: {}, picks: {} },
      swapState: null,
      mapVote: EMPTY_MAP_VOTE_SNAPSHOT,
    }
    socket.message(init)
    if (order === 'before') {
      expect(screen.getByRole('button', { name: 'Start Draft' })).toBeTruthy()
      expect(socket.sent).toHaveLength(0)
      setAutoStart(true)
      flush()
    }
    expect(draftStore.state?.status).toBe('waiting')
    expect(socket.sent.map(value => JSON.parse(value))).toEqual([{ type: 'start' }])
    socket.message(started)
    expect(socket.sent).toHaveLength(1)
    socket.message({ ...init, type: 'update', state: active, events: [{ type: 'DRAFT_STARTED' }] })
    expect(screen.queryByText('Joining draft room...')).toBeNull()
    expect(screen.queryByText('Starting draft...')).toBeNull()
    expect(draftStore.state?.status).toBe('active')
    expect(sockets).toHaveLength(1)
  },
)
