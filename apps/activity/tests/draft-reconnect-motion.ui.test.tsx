/** @jsxImportSource @solidjs/web */
import type { SessionServerMessage } from '@civup/session'
import { cleanup } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { EMPTY_MAP_VOTE_SNAPSHOT } from '@civup/game'
import { DraftPage } from '../src/client/pages/draft'
import { configureClientPlatform } from '../src/client/platform/runtime'
import { connectToSession, disconnect } from '../src/client/stores/connection-store'
import { resetDraft } from '../src/client/stores/draft-store'
import { setGridOpen } from '../src/client/stores/ui-store'
import { setAuthenticatedUser } from '../src/client/stores/user-store'
import { createActiveDraftState, renderUi as render, TEST_LEADER_IDS } from './ui-fixtures'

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
  setAuthenticatedUser({ userId: 'player-2', displayName: 'P2', avatarUrl: null })
  flush()
  sockets.length = 0
})
afterEach(() => {
  cleanup()
  disconnect()
  resetDraft()
  flush()
})

function initMessage(): SessionServerMessage {
  const state = createActiveDraftState({
    matchId: 'match-1',
    currentStepIndex: 1,
    steps: [
      { action: 'pick', count: 1, timer: 60, seats: [0] },
      { action: 'pick', count: 1, timer: 60, seats: [1] },
    ],
    picks: [{ seatIndex: 0, civId: TEST_LEADER_IDS.abrahamLincoln, stepIndex: 0 }],
  })
  return {
    type: 'init',
    state,
    hostId: 'host-1',
    seatIndex: 1,
    serverNow: Date.now(),
    timerEndsAt: Date.now() + 50_000,
    completedAt: null,
    previews: { bans: {}, picks: {} },
    swapState: null,
    mapVote: EMPTY_MAP_VOTE_SNAPSHOT,
  }
}

function connectAndOpen() {
  connectToSession({ host: 'activity.example', prefix: 'api/parties' }, 'session-1', null, { keepAfterDraft: true })
  const socket = sockets.at(-1)!
  socket.readyState = 1
  socket.dispatchEvent(new Event('open'))
  flush()
  return socket
}

test('hiding the window and reconnecting keeps the draft, its portraits, glows and leader grid mounted', () => {
  const socket = connectAndOpen()
  render(() => (
    <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="session-1" lobbyMode="ffa" />
  ))
  socket.message(initMessage())
  setGridOpen(true)
  flush()

  const portraits = Array.from(document.querySelectorAll('img'))
  const animated = Array.from(document.querySelectorAll('[class*="anim-"]'))
  expect(portraits.length).toBeGreaterThan(0)
  expect(animated.some(element => element.className.includes('anim-overlay-in'))).toBe(true)
  expect(animated.some(element => element.className.includes('anim-glow-breathe'))).toBe(true)

  const added: string[] = []
  const record = (records: MutationRecord[]) => {
    for (const entry of records) {
      for (const node of entry.addedNodes) {
        if (!(node instanceof Element)) continue
        if (node.matches('[class*="anim-"], img') || node.querySelector('[class*="anim-"], img'))
          added.push(node.className)
      }
      if (entry.type === 'attributes' && entry.target instanceof Element) {
        const before = (entry.oldValue ?? '').split(' ').filter(name => name.startsWith('anim-'))
        const after = entry.target.className.split(' ').filter(name => name.startsWith('anim-'))
        if (after.some(name => !before.includes(name))) added.push(entry.target.className)
      }
    }
  }
  const observer = new MutationObserver(record)
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['class'],
    attributeOldValue: true,
  })

  // A hidden Activity closes its socket, then opens a new one and receives a fresh init when shown again.
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
  try {
    disconnect()
    flush()
  } finally {
    Reflect.deleteProperty(document, 'visibilityState')
  }
  connectAndOpen().message(initMessage())
  flush()
  record(observer.takeRecords())
  observer.disconnect()

  expect(portraits.every(element => element.isConnected)).toBe(true)
  expect(animated.every(element => element.isConnected)).toBe(true)
  expect(added).toEqual([])
})
