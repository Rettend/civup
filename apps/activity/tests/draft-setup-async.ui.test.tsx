/** @jsxImportSource @solidjs/web */

import type { LobbySnapshot, RankedRoleOptionSnapshot } from '../src/client/stores'
import { screen, waitFor } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { chooseMotion } from '../src/client/client/preferences'
import {
  createLobbySnapshot,
  dragSeat,
  createWaitingDraftState,
  fireUiEvent as fireEvent,
  renderUi as render,
} from './ui-fixtures'
import { resetUiMocks, storeSpies, uiMockState } from './ui-mocks'

const { DraftSetupPage } = await import('../src/client/pages/draft-setup')

const fourPlayers = [
  { playerId: 'host-1', displayName: 'Host Player', avatarUrl: null },
  { playerId: 'player-2', displayName: 'Player 2', avatarUrl: null },
  { playerId: 'player-3', displayName: 'Player 3', avatarUrl: null },
  { playerId: 'player-4', displayName: 'Player 4', avatarUrl: null },
]

const rankRoles: RankedRoleOptionSnapshot[] = [
  { tier: 'bronze', rank: 1, roleId: 'bronze', label: 'Bronze', color: '#cd7f32' },
  { tier: 'gold', rank: 2, roleId: 'gold', label: 'Gold', color: '#facc15' },
]

function renderLobby(initial: LobbySnapshot) {
  let setLobby: (lobby: LobbySnapshot) => void = () => {}
  const result = render(() => {
    const [lobby, updateLobby] = createSignal(initial)
    setLobby = updateLobby
    return <DraftSetupPage lobby={lobby()} prefetchedRankedRoleOptions={rankRoles} />
  })
  return {
    ...result,
    setLobby: (lobby: LobbySnapshot) => {
      setLobby(lobby)
      flush()
    },
  }
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return { promise, resolve }
}

function seatOf(name: string) {
  const seat = Array.from(document.querySelectorAll('.draft-setup-seat')).find(
    element => element.querySelector('.draft-setup-seat-name')?.textContent === name,
  )
  if (!seat) throw new Error(`No seat for ${name}`)
  return seat as HTMLElement
}

async function openDropdown(label: string) {
  const trigger = screen.getByRole('combobox', { name: label })
  vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 220, 34))
  fireEvent.click(trigger)
  await screen.findByRole('listbox')
  return trigger
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20))

describe('lobby setup without blocking', () => {
  beforeEach(() => {
    resetUiMocks()
    uiMockState.draftState = createWaitingDraftState()
    chooseMotion('full')
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const slot = Number(this.getAttribute('data-slot') ?? 0)
      return new DOMRect(0, slot * 48, 200, 40)
    })
  })

  test.each([
    { button: 'Shuffle players', strategy: 'randomize' as const },
    { button: 'Auto-balance teams', strategy: 'balance' as const },
  ])('$button moves the existing seats and animates them', async ({ button, strategy }) => {
    const animate = vi.fn(() => ({ cancel() {}, finish() {} }) as unknown as Animation)
    vi.spyOn(Element.prototype, 'animate').mockImplementation(animate)
    const initial = createLobbySnapshot({ mode: '2v2', entries: fourPlayers, repeatDraft: null })
    const arranged: LobbySnapshot = {
      ...initial,
      revision: 2,
      entries: [fourPlayers[0]!, fourPlayers[2]!, fourPlayers[1]!, fourPlayers[3]!],
      lastArrange: { strategy, at: 5 },
    }
    storeSpies.arrangeLobbySlots.mockImplementation(async () => ({ ok: true, lobby: arranged }))
    const { setLobby } = renderLobby(initial)
    await settle()
    const seatsBefore = fourPlayers.map(player => seatOf(player.displayName))

    fireEvent.click(screen.getByRole('button', { name: button }))
    await waitFor(() => expect(storeSpies.arrangeLobbySlots).toHaveBeenCalled())
    setLobby(arranged)
    await settle()
    // Players who change teams move to another column; everyone else keeps their element.
    const seatsArranged = fourPlayers.map(player => seatOf(player.displayName))
    expect(seatsArranged[0]).toBe(seatsBefore[0])
    expect(seatsArranged[3]).toBe(seatsBefore[3])
    expect(seatOf('Player 3').getAttribute('data-slot')).toBe('1')

    // The session feed and the lobby list both deliver the arranged lobby; the second copy has no repeat state.
    // It must not replace the seats that are animating.
    setLobby({ ...arranged, repeatDraft: undefined })
    await settle()
    expect(fourPlayers.map(player => seatOf(player.displayName))).toEqual(seatsArranged)
    const animated = animate.mock.contexts as Element[]
    expect(animated).toEqual(expect.arrayContaining([seatOf('Player 2'), seatOf('Player 3')]))
    expect(animated.every(element => element.isConnected)).toBe(true)
  })

  test('keeps hovered seats and controls as the same elements across snapshots', async () => {
    const initial = createLobbySnapshot()
    const { setLobby } = renderLobby(initial)
    const seat = seatOf('Player 2')
    const random = screen.getByRole('switch', { name: 'Random draft' })
    fireEvent.pointerEnter(seat)
    fireEvent.mouseOver(seat)
    const stats = screen.getByRole('dialog', { name: 'Player 2 stats' })

    setLobby({
      ...initial,
      revision: 2,
      entries: [initial.entries[0]!, { ...initial.entries[1]!, avatarUrl: 'https://example.com/a.png' }, null, null],
    })
    expect(stats.isConnected).toBe(true)
    expect(stats.querySelector('img')?.src).toBe('https://example.com/a.png')
    setLobby({ ...initial, revision: 3, steamLobbyLink: null })
    expect(screen.getByRole('dialog', { name: 'Player 2 stats' })).toBe(stats)

    expect(seatOf('Player 2')).toBe(seat)
    expect(seat.isConnected).toBe(true)
    expect(screen.getByRole('switch', { name: 'Random draft' })).toBe(random)
  })

  test('keeps an open dropdown open while a save finishes and a snapshot arrives', async () => {
    const save = deferred<void>()
    storeSpies.updateLobbyConfig.mockImplementation(async () => {
      await save.promise
      return {
        ok: true,
        lobby: createLobbySnapshot({ revision: 2, draftConfig: { ...initial.draftConfig, randomDraft: true } }),
      }
    })
    const initial = createLobbySnapshot()
    const { setLobby } = renderLobby(initial)

    fireEvent.click(screen.getByRole('switch', { name: 'Random draft' }))
    await waitFor(() => expect(storeSpies.updateLobbyConfig).toHaveBeenCalledTimes(1))
    const trigger = await openDropdown('Minimum matchmaking rank')
    const listbox = screen.getByRole('listbox')
    expect(trigger).toHaveAttribute('aria-expanded', 'true')

    save.resolve()
    await settle()
    flush()
    setLobby({ ...initial, revision: 3, draftConfig: { ...initial.draftConfig, randomDraft: true } })
    await settle()

    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('listbox')).toBe(listbox)
    expect(screen.getByRole('combobox', { name: 'Minimum matchmaking rank' })).toBe(trigger)
  })

  test('closes a dropdown as soon as an option is picked, before the save finishes', async () => {
    const save = deferred<void>()
    const initial = createLobbySnapshot()
    storeSpies.updateLobbyMode.mockImplementation(async () => {
      await save.promise
      return {
        ok: true,
        lobby: createLobbySnapshot({
          mode: '3v3',
          revision: 2,
          targetSize: 6,
          entries: [...initial.entries, null, null],
        }),
      }
    })
    renderLobby(initial)
    const trigger = await openDropdown('Game Mode')
    fireEvent.click(screen.getByRole('option', { name: '3v3' }))
    // The close lands in the next update, while the save is still running.
    await Promise.resolve()
    flush()

    expect(storeSpies.updateLobbyMode).toHaveBeenCalled()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(trigger).toHaveTextContent('3v3')
    save.resolve()
    await settle()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).toBeEnabled()
  })

  test('a seat move shows at once and leaves every setting enabled', async () => {
    const placed = deferred<void>()
    const [host, player2] = createLobbySnapshot().entries
    const initial = createLobbySnapshot({ entries: [host!, null, player2!, null] })
    const moved = createLobbySnapshot({ revision: 2, entries: [host!, null, null, player2!] })
    storeSpies.placeLobbySlot.mockImplementation(async () => {
      await placed.promise
      return { ok: true, lobby: moved, transferNotice: null }
    })
    renderLobby(initial)
    const controlStates = () =>
      Array.from(document.querySelectorAll('button, input')).map(
        element =>
          `${element.getAttribute('aria-label') ?? element.textContent}:${(element as HTMLButtonElement).disabled}`,
      )
    const statesBefore = controlStates()
    const seat = seatOf('Player 2')
    const target = document.querySelector('.draft-setup-seat[data-slot="3"]') as HTMLElement
    dragSeat(seat, target)
    await waitFor(() => expect(storeSpies.placeLobbySlot).toHaveBeenCalled())

    expect(seatOf('Player 2')).toBe(seat)
    expect(seat.getAttribute('data-slot')).toBe('3')
    expect(screen.getByRole('switch', { name: 'Random draft' })).toBeEnabled()
    expect(screen.getByRole('combobox', { name: 'Game Mode' })).toBeEnabled()
    expect(screen.getByRole('combobox', { name: 'Minimum matchmaking rank' })).toBeEnabled()
    expect(screen.getByRole('spinbutton', { name: 'Ban Timer (minutes)' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Cancel lobby' })).toBeEnabled()
    expect(controlStates().filter(state => state.endsWith(':true'))).toEqual(
      statesBefore.filter(state => state.endsWith(':true')),
    )

    placed.resolve()
    await settle()
    expect(seatOf('Player 2')).toBe(seat)
    expect(seat.getAttribute('data-slot')).toBe('3')
    expect(screen.getByRole('switch', { name: 'Random draft' })).toBeEnabled()
  })

  test('quick seat moves end on the last seat and only send the seats that still matter', async () => {
    const [host, player2] = createLobbySnapshot().entries
    const initial = createLobbySnapshot({
      mode: '3v3',
      targetSize: 6,
      entries: [host!, player2!, null, null, null, null],
    })
    const answers: ReturnType<typeof deferred<void>>[] = []
    let revision = 1
    storeSpies.placeLobbySlot.mockImplementation(async (_mode, payload) => {
      const answer = deferred<void>()
      answers.push(answer)
      await answer.promise
      revision += 1
      const entries: LobbySnapshot['entries'] = [host!, null, null, null, null, null]
      entries[payload.targetSlot] = player2!
      return {
        ok: true,
        lobby: createLobbySnapshot({ mode: '3v3', targetSize: 6, revision, entries }),
        transferNotice: null,
      }
    })
    renderLobby(initial)
    const moveTo = (slot: number) => {
      const target = document.querySelector(`.draft-setup-seat[data-slot="${slot}"]`) as HTMLElement
      dragSeat(seatOf('Player 2'), target)
    }

    moveTo(2)
    await waitFor(() => expect(storeSpies.placeLobbySlot).toHaveBeenCalledTimes(1))
    moveTo(3)
    moveTo(4)
    await settle()
    expect(seatOf('Player 2').getAttribute('data-slot')).toBe('4')
    // The move to seat 3 was replaced before it was sent, and seat 4 waits for the first answer.
    expect(storeSpies.placeLobbySlot).toHaveBeenCalledTimes(1)

    answers[0]!.resolve()
    await waitFor(() => expect(storeSpies.placeLobbySlot).toHaveBeenCalledTimes(2))
    expect(storeSpies.placeLobbySlot.mock.calls.map(call => call[1].targetSlot)).toEqual([2, 4])
    expect(seatOf('Player 2').getAttribute('data-slot')).toBe('4')

    answers[1]!.resolve()
    await settle()
    expect(seatOf('Player 2').getAttribute('data-slot')).toBe('4')
  })

  test('a refused seat move that was already replaced shows no error', async () => {
    const [host, player2] = createLobbySnapshot().entries
    const initial = createLobbySnapshot({ entries: [host!, player2!, null, null] })
    const answers: ReturnType<typeof deferred<void>>[] = []
    storeSpies.placeLobbySlot.mockImplementation(async (_mode, payload) => {
      const answer = deferred<void>()
      answers.push(answer)
      await answer.promise
      if (payload.targetSlot === 2) return { ok: false, error: 'That seat is taken.' }
      return {
        ok: true,
        lobby: createLobbySnapshot({ revision: 2, entries: [host!, null, null, player2!] }),
        transferNotice: null,
      }
    })
    renderLobby(initial)
    for (const slot of [2, 3]) {
      const target = document.querySelector(`.draft-setup-seat[data-slot="${slot}"]`) as HTMLElement
      dragSeat(seatOf('Player 2'), target)
    }
    await waitFor(() => expect(answers).toHaveLength(1))
    answers[0]!.resolve()
    await waitFor(() => expect(answers).toHaveLength(2))
    answers[1]!.resolve()
    await settle()
    expect(seatOf('Player 2').getAttribute('data-slot')).toBe('3')
    expect(screen.queryByText('That seat is taken.')).toBeNull()
  })

  test('a setting changed during a seat move is sent after the move', async () => {
    const [host, player2] = createLobbySnapshot().entries
    const initial = createLobbySnapshot({ entries: [host!, player2!, null, null] })
    const placed = deferred<void>()
    storeSpies.placeLobbySlot.mockImplementation(async () => {
      await placed.promise
      return {
        ok: true,
        lobby: createLobbySnapshot({ revision: 2, entries: [host!, null, null, player2!] }),
        transferNotice: null,
      }
    })
    storeSpies.updateLobbyConfig.mockImplementation(async () => ({
      ok: true,
      lobby: createLobbySnapshot({
        revision: 3,
        entries: [host!, null, null, player2!],
        draftConfig: { ...initial.draftConfig, randomDraft: true },
      }),
    }))
    renderLobby(initial)
    const target = document.querySelector('.draft-setup-seat[data-slot="3"]') as HTMLElement
    dragSeat(seatOf('Player 2'), target)
    await waitFor(() => expect(storeSpies.placeLobbySlot).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('switch', { name: 'Random draft' }))
    await settle()
    expect(storeSpies.updateLobbyConfig).not.toHaveBeenCalled()
    expect(seatOf('Player 2').getAttribute('data-slot')).toBe('3')

    placed.resolve()
    await waitFor(() => expect(storeSpies.updateLobbyConfig).toHaveBeenCalledTimes(1))
    await settle()
    expect(seatOf('Player 2').getAttribute('data-slot')).toBe('3')
    expect(screen.getByRole('switch', { name: 'Random draft' })).toHaveAttribute('aria-checked', 'true')
  })

  test('rapid changes end at the last value', async () => {
    const saves: { patch: Record<string, unknown>; done: ReturnType<typeof deferred<void>> }[] = []
    let revision = 1
    const initial = createLobbySnapshot()
    storeSpies.updateLobbyConfig.mockImplementation(async (_mode, _id, _userId, patch) => {
      const done = deferred<void>()
      saves.push({ patch, done })
      await done.promise
      revision += 1
      return {
        ok: true,
        lobby: createLobbySnapshot({
          revision,
          draftConfig: { ...initial.draftConfig, randomDraft: patch.randomDraft === true },
        }),
      }
    })
    renderLobby(initial)
    const random = screen.getByRole('switch', { name: 'Random draft' })
    fireEvent.click(random)
    fireEvent.click(random)
    fireEvent.click(random)
    expect(random).toHaveAttribute('aria-checked', 'true')
    expect(random).toBeEnabled()

    // Finish each save as it is sent. Every answer is older than the latest choice until the last one.
    for (let round = 0; round < 5; round++) {
      await waitFor(() => expect(saves.length).toBeGreaterThan(0))
      saves.shift()!.done.resolve()
      await settle()
      expect(random).toHaveAttribute('aria-checked', 'true')
      if (!saves.length) break
    }
    expect(saves).toHaveLength(0)
    expect(storeSpies.updateLobbyConfig.mock.lastCall?.[3]).toMatchObject({ randomDraft: true })
    expect(random).toHaveAttribute('aria-checked', 'true')
  })

  test('Start draft waits for a settings save instead of being disabled', async () => {
    const save = deferred<void>()
    const initial = createLobbySnapshot({ mode: '2v2', entries: fourPlayers })
    storeSpies.updateLobbyConfig.mockImplementation(async () => {
      await save.promise
      return {
        ok: true,
        lobby: { ...initial, revision: 2, draftConfig: { ...initial.draftConfig, randomDraft: true } },
      }
    })
    renderLobby(initial)
    fireEvent.click(screen.getByRole('switch', { name: 'Random draft' }))
    const start = screen.getByRole('button', { name: 'Start draft' })
    expect(start).toBeEnabled()
    fireEvent.click(start)
    await settle()
    expect(storeSpies.startLobbyDraft).not.toHaveBeenCalled()

    save.resolve()
    await waitFor(() => expect(storeSpies.startLobbyDraft).toHaveBeenCalledWith('2v2', 'lobby-1', 'host-1'))
    expect(storeSpies.updateLobbyConfig).toHaveBeenCalledTimes(1)
  })
})
