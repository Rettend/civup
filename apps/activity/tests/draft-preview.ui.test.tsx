/** @jsxImportSource @solidjs/web */

import type { DraftState, DraftStep } from '@civup/game'
import type { SessionServerMessage } from '@civup/session'
import { cleanup, within } from '@solidjs/testing-library'
import { flush, snapshot } from 'solid-js'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { EMPTY_MAP_VOTE_SNAPSHOT } from '@civup/game'
import { LeaderGridOverlay } from '../src/client/components/draft/LeaderGridOverlay'
import { MapVoteOverlay } from '../src/client/components/draft/MapVoteOverlay'
import { PlayerSlot } from '../src/client/components/draft/PlayerSlot'
import { cacheActivitySessionToken, clearActivitySessionToken } from '../src/client/lib/activity-session'
import { configureClientPlatform } from '../src/client/platform/runtime'
import { connectToSession, disconnect } from '../src/client/stores/connection-store'
import { draftStore, getOptimisticSeatPick, resetDraft } from '../src/client/stores/draft-store'
import {
  clearSelections,
  hydratedPickPreviewToken,
  pickSelections,
  selectedLeader,
  setGridExpanded,
  setGridOpen,
  setGridViewMode,
  setHydratedPickPreviewToken,
  setSelectedLeader,
} from '../src/client/stores/ui-store'
import { createActiveDraftState, fireUiEvent as fireEvent, renderUi as render, TEST_LEADER_IDS } from './ui-fixtures'

const { sockets, FakePartySocket } = vi.hoisted(() => {
  interface SocketEvent {
    type: string
    data: string
    code: number
    reason: string
  }
  class Socket {
    readonly listeners = new Map<string, ((event: SocketEvent) => void)[]>()
    readonly sent: string[] = []
    readyState = 0
    shouldReconnect = true
    retryCount = 0

    constructor(_options: unknown) {
      instances.push(this)
    }

    addEventListener(type: string, listener: (event: SocketEvent) => void) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
    }

    send(data: string) {
      this.sent.push(data)
    }

    emit(type: string, event: Partial<SocketEvent> = {}) {
      if (type === 'open') this.readyState = 1
      if (type === 'close') this.readyState = 3
      for (const listener of this.listeners.get(type) ?? []) listener({ type, data: '', code: 0, reason: '', ...event })
    }

    close() {
      this.shouldReconnect = false
      this.emit('close')
    }

    message(message: SessionServerMessage) {
      this.emit('message', { data: JSON.stringify(message) })
      flush()
    }
  }
  const instances: Socket[] = []
  return { sockets: instances, FakePartySocket: Socket }
})

vi.mock('partysocket', () => ({ default: FakePartySocket }))

type InitMessage = Extract<SessionServerMessage, { type: 'init' }>
const pickStep: DraftStep = { action: 'pick', seats: 'all', count: 1, timer: 60 }
const target = { host: 'activity.example.com', prefix: 'api/parties' }

function initMessage(overrides: Partial<InitMessage> = {}): InitMessage {
  return {
    type: 'init',
    state: createActiveDraftState({ formatId: '2v2', steps: [pickStep] }),
    seatIndex: 0,
    hostId: 'host-1',
    serverNow: Date.now(),
    timerEndsAt: Date.now() + 60_000,
    completedAt: null,
    mapVote: EMPTY_MAP_VOTE_SNAPSHOT,
    previews: { bans: {}, picks: {} },
    swapState: null,
    ...overrides,
  }
}

function connect(overrides: Partial<InitMessage> = {}) {
  connectToSession(target, 'session-1', null)
  const socket = sockets.at(-1)!
  socket.emit('open')
  socket.message(initMessage(overrides))
  return socket
}

function mountDraft() {
  const ownSlot = render(() => <PlayerSlot seatIndex={0} />)
  const overlay = render(() => <LeaderGridOverlay />)
  const clickLeader = (name: string) => fireEvent.click(within(overlay.container).getByAltText(name).closest('button')!)
  return { ownSlot, overlay, clickLeader }
}

function echoPick(socket: InstanceType<typeof FakePartySocket>, civId: string) {
  socket.message({ type: 'preview', previews: { bans: {}, picks: { 0: [civId] } } })
}

function previewImage(container: HTMLElement, name: string) {
  const image = within(container).getByAltText(name)
  expect(image.className).toContain('anim-portrait-in')
  expect(image.className).not.toContain('opacity-0')
  expect(image.parentElement?.className).toContain('opacity-50')
  return image
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(10_000)
  vi.spyOn(navigator, 'sendBeacon').mockReturnValue(true)
  disconnect()
  resetDraft()
  clearSelections()
  setGridOpen(true)
  setGridExpanded(false)
  setGridViewMode('grid')
  flush()
  sockets.length = 0
  configureClientPlatform('discord-embedded', 'token')
  cacheActivitySessionToken('test-activity-session')
})

afterEach(() => {
  cleanup()
  disconnect()
  resetDraft()
  clearSelections()
  flush()
  clearActivitySessionToken()
})

describe('local draft pick previews', () => {
  test('updates map positions and slots before a reply and keeps newer clicks through stale updates', async () => {
    const state = createActiveDraftState({ status: 'waiting', formatId: '2v2' })
    const mapVote = { ...EMPTY_MAP_VOTE_SNAPSHOT, enabled: true, phase: 'voting' as const, endsAt: Date.now() + 90_000 }
    const socket = connect({ state, mapVote })
    const overlay = render(() => <MapVoteOverlay />)
    const own = render(() => <PlayerSlot seatIndex={0} />)
    const teammate = render(() => <PlayerSlot seatIndex={2} />)
    const controls = within(overlay.container)
    fireEvent.click(controls.getByRole('button', { name: 'Inland Sea' }))
    const group = within(controls.getByRole('group', { name: 'Inland Sea' }))
    const east = group.getByRole('button', { name: 'East vs West' })
    const close = group.getByRole('button', { name: 'Close teammates' })
    fireEvent.click(east)
    expect(east.getAttribute('aria-pressed')).toBe('true')
    expect(own.container.querySelector('.map-vote-preview img')?.getAttribute('src')).toContain('Map_Inland_Sea')
    fireEvent.click(close)
    expect(close.getAttribute('aria-pressed')).toBe('true')
    expect(draftStore.mapVote.selection).toBeNull()
    const sent = socket.sent.map(message => JSON.parse(message).selection)
    expect(sent.map(selection => selection.maps[0].position)).toEqual(['standard', 'east-vs-west', 'close-teammates'])
    const echo = (index: number, request: number | null, withTeam = false) =>
      socket.message({
        ...initMessage({
          state,
          mapVote: {
            ...mapVote,
            selection: sent[index],
            ...(withTeam ? { teammatePicks: { 2: sent[0].maps } } : {}),
          },
        }),
        type: 'update',
        mapVoteRequestId: request == null ? undefined : JSON.parse(socket.sent[request]!).requestId,
        events: [],
      })
    echo(0, 0, true)
    await vi.advanceTimersByTimeAsync(0)
    expect(teammate.container.querySelector('.map-vote-preview img')).toBeTruthy()
    echo(1, 1)
    await vi.advanceTimersByTimeAsync(0)
    expect(teammate.container.querySelector('.map-vote-preview')).toBeNull()
    expect(close.getAttribute('aria-pressed')).toBe('true')
    echo(2, 2)
    await vi.advanceTimersByTimeAsync(0)
    fireEvent.click(east)
    fireEvent.click(close)
    echo(2, null, true)
    await vi.advanceTimersByTimeAsync(0)
    echo(1, 3)
    await vi.advanceTimersByTimeAsync(0)
    expect(close.getAttribute('aria-pressed')).toBe('true')
    echo(2, 4)
    await vi.advanceTimersByTimeAsync(0)
    echo(1, 3)
    expect(close.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(east)
    echo(0, 5)
    await vi.advanceTimersByTimeAsync(0)
    expect(group.getByRole('button', { name: 'Standard' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(east)
    socket.emit('close')
    await vi.advanceTimersByTimeAsync(0)
    flush()
    expect(east.getAttribute('aria-pressed')).toBe('false')
  })

  test('only rejection of the latest map edit rolls back the preview', async () => {
    const state = createActiveDraftState({ status: 'waiting', formatId: '2v2' })
    const mapVote = { ...EMPTY_MAP_VOTE_SNAPSHOT, enabled: true, phase: 'voting' as const, endsAt: Date.now() + 90_000 }
    const socket = connect({ state, mapVote })
    const overlay = render(() => <MapVoteOverlay />)
    const own = render(() => <PlayerSlot seatIndex={0} />)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const controls = within(overlay.container)
    fireEvent.click(controls.getByRole('button', { name: 'Inland Sea' }))
    fireEvent.click(controls.getByRole('button', { name: 'Lakes' }))
    const reject = (index: number) =>
      socket.message({
        type: 'error',
        mapVoteRequestId: JSON.parse(socket.sent[index]!).requestId,
        message: 'Invalid map vote selection',
      })
    reject(0)
    await vi.advanceTimersByTimeAsync(0)
    expect(own.container.querySelectorAll('.map-vote-preview')).toHaveLength(2)
    reject(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(own.container.querySelectorAll('.map-vote-preview')).toHaveLength(0)
    error.mockRestore()
  })

  test('a new voting deadline clears the preview and discards late replies from the previous vote', async () => {
    const state = createActiveDraftState({ status: 'waiting', formatId: '2v2' })
    const mapVote = { ...EMPTY_MAP_VOTE_SNAPSHOT, enabled: true, phase: 'voting' as const, endsAt: Date.now() + 90_000 }
    const socket = connect({ state, mapVote })
    const overlay = render(() => <MapVoteOverlay />)
    const own = render(() => <PlayerSlot seatIndex={0} />)
    fireEvent.click(within(overlay.container).getByRole('button', { name: 'Inland Sea' }))
    const { requestId, selection } = JSON.parse(socket.sent[0]!)
    expect(own.container.querySelector('.map-vote-preview')).toBeTruthy()
    const update = { ...initMessage({ state }), type: 'update' as const, events: [] }
    const endsAt = mapVote.endsAt + 30_000
    socket.message({ ...update, mapVote: { ...mapVote, endsAt } })
    await vi.advanceTimersByTimeAsync(0)
    expect(own.container.querySelector('.map-vote-preview')).toBeNull()
    socket.message({ ...update, mapVote: { ...mapVote, selection }, mapVoteRequestId: requestId })
    expect(draftStore.mapVote.endsAt).toBe(endsAt)
    expect(own.container.querySelector('.map-vote-preview')).toBeNull()
  })

  test.each([false, true])(
    'a teammate can preview, clear and carry a pick through bans (blind picks: %s)',
    async blind => {
      const state = createActiveDraftState({
        formatId: '2v2',
        steps: [
          { action: 'ban', seats: [0, 1], count: 3, timer: 60 },
          { ...pickStep, blind },
        ],
      })
      const socket = connect({ state, seatIndex: 2 })
      const { clickLeader } = mountDraft()
      const own = render(() => <PlayerSlot seatIndex={2} />)
      clickLeader('Abraham Lincoln')
      previewImage(own.container, 'Abraham Lincoln')
      expect(own.container.querySelector('.i-ph-eye-bold')).toBeNull()
      expect(within(own.container).getByText('Abraham Lincoln')).toBeTruthy()
      await vi.advanceTimersByTimeAsync(60)
      clickLeader('Abraham Lincoln')
      await vi.advanceTimersByTimeAsync(60)
      clickLeader('John Curtin')
      await vi.advanceTimersByTimeAsync(60)
      expect(socket.sent.map(message => JSON.parse(message))).toEqual([
        { type: 'preview', action: 'pick', civIds: [TEST_LEADER_IDS.abrahamLincoln] },
        { type: 'preview', action: 'pick', civIds: [] },
        { type: 'preview', action: 'pick', civIds: [TEST_LEADER_IDS.johnCurtin] },
      ])
      socket.message({ ...initMessage({ state: { ...state, currentStepIndex: 1 } }), type: 'update', events: [] })
      previewImage(own.container, 'John Curtin')
    },
  )

  test.each([false, true])(
    'a captain switches from banning to previewing after submitting (blind picks: %s)',
    async blind => {
      const state = createActiveDraftState({
        formatId: '2v2',
        steps: [
          { action: 'ban', seats: [0, 1], count: 1, timer: 60 },
          { ...pickStep, blind },
        ],
      })
      const socket = connect({ state })
      const { clickLeader, ownSlot } = mountDraft()
      clickLeader('Abraham Lincoln')
      await vi.advanceTimersByTimeAsync(60)
      expect(JSON.parse(socket.sent.at(-1)!)).toEqual({
        type: 'preview',
        action: 'ban',
        civIds: [TEST_LEADER_IDS.abrahamLincoln],
      })
      const submitted = { ...state, submissions: { 0: [TEST_LEADER_IDS.abrahamLincoln] } }
      socket.message({ ...initMessage({ state: submitted }), type: 'update', events: [] })
      clickLeader('John Curtin')
      await vi.advanceTimersByTimeAsync(60)
      expect(JSON.parse(socket.sent.at(-1)!)).toEqual({
        type: 'preview',
        action: 'pick',
        civIds: [TEST_LEADER_IDS.johnCurtin],
      })
      previewImage(ownSlot.container, 'John Curtin')
    },
  )

  test.each([false, true])('starts the own preview before the throttle or server echo (blind: %s)', async blind => {
    const socket = connect({ state: createActiveDraftState({ formatId: '2v2', steps: [{ ...pickStep, blind }] }) })
    const { ownSlot, clickLeader } = mountDraft()

    clickLeader('Abraham Lincoln')

    const image = previewImage(ownSlot.container, 'Abraham Lincoln')
    expect(selectedLeader()).toBe(TEST_LEADER_IDS.abrahamLincoln)
    expect(snapshot(draftStore.previews.picks)).toEqual({})
    expect(socket.sent).toEqual([])

    await vi.advanceTimersByTimeAsync(59)
    expect(socket.sent).toEqual([])
    expect(within(ownSlot.container).getByAltText('Abraham Lincoln')).toBe(image)

    await vi.advanceTimersByTimeAsync(1)
    expect(socket.sent.map(message => JSON.parse(message))).toEqual([
      { type: 'preview', action: 'pick', civIds: [TEST_LEADER_IDS.abrahamLincoln] },
    ])
    echoPick(socket, TEST_LEADER_IDS.abrahamLincoln)
    expect(within(ownSlot.container).getByAltText('Abraham Lincoln')).toBe(image)
  })

  test.each(['2v2', '1v1', 'ffa'])('only hovers bans during the player’s ban turn in %s', async formatId => {
    const state = createActiveDraftState({
      formatId,
      steps: [{ action: 'ban', seats: 'all', count: 1, timer: 60 }, pickStep],
    })
    const socket = connect({ state })
    const { ownSlot, overlay, clickLeader } = mountDraft()
    const controls = within(overlay.container)
    expect(controls.queryByRole('button', { name: 'Preview pick' })).toBeNull()
    clickLeader('Abraham Lincoln')
    await vi.advanceTimersByTimeAsync(60)
    expect(socket.sent.map(message => JSON.parse(message))).toEqual([
      { type: 'preview', action: 'ban', civIds: [TEST_LEADER_IDS.abrahamLincoln] },
    ])
    socket.message({
      type: 'preview',
      previews: { bans: { 0: [TEST_LEADER_IDS.abrahamLincoln] }, picks: { 0: [TEST_LEADER_IDS.johnCurtin] } },
    })
    expect(within(ownSlot.container).getByAltText('Ban preview: Abraham Lincoln')).toBeTruthy()
    expect(ownSlot.container.textContent).not.toContain('John Curtin')
    expect(ownSlot.container.querySelectorAll('img')).toHaveLength(1)
    expect(pickSelections()).toEqual([])
    fireEvent.click(controls.getByRole('button', { name: 'Confirm Bans (1/1)' }))
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({ type: 'ban', civIds: [TEST_LEADER_IDS.abrahamLincoln] })
    expect(selectedLeader()).toBeNull()
  })

  test('an upcoming ban turn replaces the pick hover and cancels its pending send', async () => {
    const state = createActiveDraftState({
      formatId: '2v2',
      steps: [
        { action: 'ban', seats: [1], count: 1, timer: 60 },
        { action: 'ban', seats: [0], count: 1, timer: 60 },
        pickStep,
      ],
    })
    const socket = connect({ state })
    const { ownSlot, clickLeader } = mountDraft()
    clickLeader('John Curtin')
    previewImage(ownSlot.container, 'John Curtin')
    socket.message({ ...initMessage({ state: { ...state, currentStepIndex: 1 } }), type: 'update', events: [] })
    expect(ownSlot.container.querySelector('img')).toBeNull()
    expect(pickSelections()).toEqual([])
    clickLeader('Abraham Lincoln')
    await vi.advanceTimersByTimeAsync(60)
    expect(socket.sent.map(message => JSON.parse(message))).toEqual([
      { type: 'preview', action: 'ban', civIds: [TEST_LEADER_IDS.abrahamLincoln] },
    ])
  })

  test('a timed-out random ban does not preselect a random pick', () => {
    const state = createActiveDraftState({
      formatId: '2v2',
      steps: [{ action: 'ban', seats: [0], count: 1, timer: 60 }, pickStep],
    })
    const socket = connect({ state })
    const { overlay } = mountDraft()
    const buttons = within(overlay.container)
    fireEvent.click(buttons.getAllByRole('button', { name: 'Random' })[0]!)
    expect(buttons.getByRole('button', { name: 'Confirm Bans (1/1)' }).hasAttribute('disabled')).toBe(false)
    socket.message({ ...initMessage({ state: { ...state, currentStepIndex: 1 } }), type: 'update', events: [] })
    expect(buttons.getByRole('button', { name: 'Confirm Pick' }).hasAttribute('disabled')).toBe(true)
  })

  test('a random ban selection confirms as a ban', () => {
    const state = createActiveDraftState({
      formatId: '2v2',
      steps: [{ action: 'ban', seats: [0], count: 1, timer: 60 }, pickStep],
    })
    const socket = connect({ state })
    const { overlay } = mountDraft()
    const buttons = within(overlay.container)
    fireEvent.click(buttons.getAllByRole('button', { name: 'Random' })[0]!)
    fireEvent.click(buttons.getByRole('button', { name: 'Confirm Bans (1/1)' }))
    expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({ type: 'ban' })
    expect(selectedLeader()).toBeNull()
  })

  test.each([
    ['2v2', 0, 'ban', 1],
    ['2v2', 2, 'pick', 0],
    ['2v2', 2, 'pick', 1],
    ['1v1', 0, 'pick', 1],
    ['ffa', 0, 'pick', 1],
  ] as const)(
    'in %s seat %i can preview during another player’s %s (seat %i)',
    async (formatId, seatIndex, action, actor) => {
      const state = createActiveDraftState({
        formatId,
        steps: [
          { ...pickStep, action, seats: [actor] },
          { ...pickStep, action, seats: [seatIndex] },
        ],
      })
      const socket = connect({ state, seatIndex })
      const { clickLeader } = mountDraft()
      const own = render(() => <PlayerSlot seatIndex={seatIndex} />)
      clickLeader('John Curtin')
      previewImage(own.container, 'John Curtin')
      await vi.advanceTimersByTimeAsync(60)
      expect(socket.sent.map(message => JSON.parse(message))).toEqual([
        { type: 'preview', action: 'pick', civIds: [TEST_LEADER_IDS.johnCurtin] },
      ])
    },
  )

  test('keeps a newer local selection when an older server echo arrives', async () => {
    const socket = connect()
    const { ownSlot, overlay, clickLeader } = mountDraft()
    clickLeader('Abraham Lincoln')
    await vi.advanceTimersByTimeAsync(60)
    clickLeader('John Curtin')
    const image = previewImage(ownSlot.container, 'John Curtin')

    echoPick(socket, TEST_LEADER_IDS.abrahamLincoln)

    expect(snapshot(draftStore.previews.picks)).toEqual({ 0: [TEST_LEADER_IDS.abrahamLincoln] })
    expect(pickSelections()).toEqual([TEST_LEADER_IDS.johnCurtin])
    expect(within(ownSlot.container).queryByAltText('Abraham Lincoln')).toBeNull()
    expect(within(ownSlot.container).getByAltText('John Curtin')).toBe(image)
    overlay.unmount()
    render(() => <LeaderGridOverlay />)
    expect(pickSelections()).toEqual([TEST_LEADER_IDS.johnCurtin])
    expect(within(ownSlot.container).getByAltText('John Curtin')).toBe(image)
  })

  test('clears the own preview immediately and does not restore it from a delayed echo or overlay remount', async () => {
    const socket = connect()
    const { ownSlot, overlay, clickLeader } = mountDraft()
    clickLeader('Abraham Lincoln')
    await vi.advanceTimersByTimeAsync(60)
    clickLeader('Abraham Lincoln')

    expect(ownSlot.container.querySelector('img')).toBeNull()
    echoPick(socket, TEST_LEADER_IDS.abrahamLincoln)
    expect(snapshot(draftStore.previews.picks)).toEqual({ 0: [TEST_LEADER_IDS.abrahamLincoln] })
    expect(pickSelections()).toEqual([])
    expect(ownSlot.container.querySelector('img')).toBeNull()

    overlay.unmount()
    render(() => <LeaderGridOverlay />)
    expect(pickSelections()).toEqual([])
    expect(ownSlot.container.querySelector('img')).toBeNull()
    await vi.advanceTimersByTimeAsync(60)
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({ type: 'preview', action: 'pick', civIds: [] })
  })

  test('hydrates the own selection from a fresh reconnect snapshot', () => {
    const socket = connect({ previews: { bans: {}, picks: { 0: [TEST_LEADER_IDS.abrahamLincoln] } } })
    const { ownSlot, clickLeader } = mountDraft()
    clickLeader('John Curtin')
    previewImage(ownSlot.container, 'John Curtin')

    connectToSession(target, 'session-1', null, { forceReconnect: true })
    const reconnected = sockets.at(-1)!
    reconnected.emit('open')
    reconnected.message(initMessage({ previews: { bans: {}, picks: { 0: [TEST_LEADER_IDS.montezuma] } } }))

    expect(socket.shouldReconnect).toBe(false)
    expect(pickSelections()).toEqual([TEST_LEADER_IDS.montezuma])
    previewImage(ownSlot.container, 'Montezuma')
    expect(within(ownSlot.container).queryByAltText('John Curtin')).toBeNull()
  })

  test.each(['missing', 'previous init', 'previous step'] as const)(
    'uses the server preview while the local hydration context is %s',
    context => {
      connect({ previews: { bans: {}, picks: { 0: [TEST_LEADER_IDS.abrahamLincoln] } } })
      setSelectedLeader(TEST_LEADER_IDS.johnCurtin)
      if (context === 'previous init') setHydratedPickPreviewToken(`${draftStore.initVersion - 1}:0:0`)
      if (context === 'previous step') setHydratedPickPreviewToken(`${draftStore.initVersion}:1:0`)
      flush()

      const { container } = render(() => <PlayerSlot seatIndex={0} />)

      previewImage(container, 'Abraham Lincoln')
      expect(within(container).queryByAltText('John Curtin')).toBeNull()
    },
  )

  test('leaves teammates on server previews and does not populate an opponent slot', () => {
    const socket = connect({ previews: { bans: {}, picks: { 2: [TEST_LEADER_IDS.johnCurtin] } } })
    const teammate = render(() => <PlayerSlot seatIndex={2} />)
    const opponent = render(() => <PlayerSlot seatIndex={1} />)
    const { ownSlot, clickLeader } = mountDraft()

    clickLeader('Abraham Lincoln')

    previewImage(ownSlot.container, 'Abraham Lincoln')
    previewImage(teammate.container, 'John Curtin')
    expect(opponent.container.querySelector('img')).toBeNull()
    expect(socket.sent).toEqual([])
    socket.message({ type: 'preview', previews: { bans: {}, picks: { 2: [TEST_LEADER_IDS.montezuma] } } })
    previewImage(teammate.container, 'Montezuma')
    previewImage(ownSlot.container, 'Abraham Lincoln')
  })

  test('a captain confirms for a teammate without sending the selection as their own hover', async () => {
    const socket = connect({
      state: createActiveDraftState({ formatId: '2v2', steps: [{ ...pickStep, seats: [2] }] }),
      previews: { bans: {}, picks: { 0: [TEST_LEADER_IDS.johnCurtin], 2: [TEST_LEADER_IDS.montezuma] } },
    })
    const teammate = render(() => <PlayerSlot seatIndex={2} />)
    const { ownSlot, overlay, clickLeader } = mountDraft()
    const controls = within(overlay.container)
    const confirm = controls.getByRole('button', { name: 'Pick for Player 3' })
    expect(controls.queryByRole('button', { name: /Preview pick|Choose for/ })).toBeNull()
    expect(selectedLeader()).toBe(TEST_LEADER_IDS.montezuma)
    clickLeader('Abraham Lincoln')
    await vi.advanceTimersByTimeAsync(60)
    expect(socket.sent.map(message => JSON.parse(message))).toEqual([{ type: 'preview', action: 'pick', civIds: [] }])
    socket.message({ type: 'preview', previews: { bans: {}, picks: { 2: [TEST_LEADER_IDS.montezuma] } } })
    expect(ownSlot.container.querySelector('img')).toBeNull()
    previewImage(teammate.container, 'Montezuma')
    fireEvent.click(confirm)
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({ type: 'pick', civId: TEST_LEADER_IDS.abrahamLincoln })
    expect(getOptimisticSeatPick(2)).toBe(TEST_LEADER_IDS.abrahamLincoln)
  })

  test.each(['spectator', 'reveal', 'CivBlitz'] as const)('does not show a lingering local pick for %s', context => {
    connect({
      seatIndex: context === 'spectator' ? null : 0,
      state: createActiveDraftState({
        formatId: '2v2',
        steps: [{ ...pickStep, reveal: context === 'reveal', civBlitz: context === 'CivBlitz' }],
      }),
    })
    setSelectedLeader(TEST_LEADER_IDS.abrahamLincoln)
    setHydratedPickPreviewToken(`${draftStore.initVersion}:0:0`)
    flush()

    const { container } = render(() => <PlayerSlot seatIndex={0} />)

    expect(container.querySelector('img')).toBeNull()
  })

  test('keeps a confirmed optimistic pick ahead of local and echoed previews', async () => {
    const socket = connect({ previews: { bans: {}, picks: { 0: [TEST_LEADER_IDS.abrahamLincoln] } } })
    const { ownSlot, overlay, clickLeader } = mountDraft()
    clickLeader('John Curtin')
    const preview = previewImage(ownSlot.container, 'John Curtin')
    fireEvent.click(within(overlay.container).getByRole('button', { name: 'Confirm Pick' }))

    expect(getOptimisticSeatPick(0)).toBe(TEST_LEADER_IDS.johnCurtin)
    expect(selectedLeader()).toBeNull()
    expect(hydratedPickPreviewToken()).toBeNull()
    const image = within(ownSlot.container).getByAltText('John Curtin')
    expect(image).toBe(preview)
    expect(image.className).not.toContain('opacity-0')
    expect(image.parentElement?.className).not.toContain('opacity-50')
    expect(image.parentElement?.className).not.toContain('saturate-85')
    expect(within(ownSlot.container).queryByAltText('Abraham Lincoln')).toBeNull()
    await vi.advanceTimersByTimeAsync(60)
    expect(socket.sent.map(message => JSON.parse(message))).toEqual([
      { type: 'pick', civId: TEST_LEADER_IDS.johnCurtin },
    ])
    echoPick(socket, TEST_LEADER_IDS.abrahamLincoln)
    expect(selectedLeader()).toBeNull()
    expect(within(ownSlot.container).getByAltText('John Curtin')).toBe(image)

    const state = createActiveDraftState({
      formatId: '2v2',
      steps: [pickStep],
      picks: [
        { seatIndex: 0, civId: TEST_LEADER_IDS.johnCurtin, stepIndex: 0 },
        { seatIndex: 1, civId: TEST_LEADER_IDS.abrahamLincoln, stepIndex: 0 },
      ],
    })
    socket.message({ ...initMessage({ state }), type: 'update', events: [] })
    expect(within(ownSlot.container).getByAltText('John Curtin')).toBe(image)
    expect(image.className).not.toContain('opacity-0')
  })

  test.each(['locked', 'revealed', 'visible submission', 'hidden submission'] as const)(
    'keeps %s portraits ahead of the previous local preview',
    status => {
      const socket = connect()
      const { ownSlot, clickLeader } = mountDraft()
      clickLeader('Abraham Lincoln')
      const state = createActiveDraftState({ formatId: '2v2', steps: [{ ...pickStep, blind: true }] })
      if (status === 'locked') state.picks = [{ seatIndex: 0, civId: TEST_LEADER_IDS.johnCurtin, stepIndex: 0 }]
      if (status === 'visible submission') state.submissions = { 0: [TEST_LEADER_IDS.johnCurtin] }
      if (status === 'hidden submission') state.submissions = { 0: ['__blind__'] }
      if (status === 'revealed') {
        state.steps = [{ ...pickStep, reveal: true }]
        state.blindPickReveal = {
          round: 0,
          picks: [{ seatIndex: 0, civId: TEST_LEADER_IDS.johnCurtin, stepIndex: 0 }],
          conflictCivIds: [TEST_LEADER_IDS.johnCurtin],
          conflictedSeatIndexes: [0],
          maxRedrafts: 2,
        }
      }
      socket.message({ ...initMessage({ state }), type: 'update', events: [] })

      expect(within(ownSlot.container).queryByAltText('Abraham Lincoln')).toBeNull()
      expect(pickSelections()).toEqual([])
      if (status === 'hidden submission') {
        expect(ownSlot.container.querySelector('img')).toBeNull()
      } else {
        const image = within(ownSlot.container).getByAltText('John Curtin')
        expect(image.parentElement?.className).not.toContain('opacity-50')
        if (status === 'revealed') expect(image.parentElement?.className).toContain('opacity-80')
      }
    },
  )

  test.each([false, true])('drops a preview when the ban is revealed (duplicates: %s)', duplicateFactions => {
    const state = createActiveDraftState({
      formatId: '2v2',
      duplicateFactions,
      steps: [{ action: 'ban', seats: [0, 1], count: 1, timer: 60 }, pickStep],
    })
    const socket = connect({ state, seatIndex: 2 })
    const { clickLeader } = mountDraft()
    clickLeader('Abraham Lincoln')
    expect(pickSelections()).toEqual([TEST_LEADER_IDS.abrahamLincoln])
    const banned = TEST_LEADER_IDS.abrahamLincoln
    const next = {
      ...state,
      currentStepIndex: 1,
      bans: [{ civId: banned, seatIndex: 1, stepIndex: 0 }],
      availableCivIds: state.availableCivIds.filter(id => id !== banned),
    }
    socket.message({ ...initMessage({ state: next }), type: 'update', events: [] })
    expect(pickSelections()).toEqual([])
  })

  test('prunes a local preview when its leader is no longer available', () => {
    const socket = connect()
    const { ownSlot, clickLeader } = mountDraft()
    clickLeader('Abraham Lincoln')
    const state: DraftState = createActiveDraftState({
      formatId: '2v2',
      steps: [pickStep],
      availableCivIds: [TEST_LEADER_IDS.johnCurtin],
    })
    socket.message({ ...initMessage({ state }), type: 'update', events: [] })

    expect(pickSelections()).toEqual([])
    expect(ownSlot.container.querySelector('img')).toBeNull()
  })
})
