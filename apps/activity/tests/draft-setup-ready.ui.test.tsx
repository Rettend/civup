/** @jsxImportSource @solidjs/web */

import { screen, waitFor, within } from '@solidjs/testing-library'
import userEvent from '@testing-library/user-event'
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { chooseMotion } from '../src/client/client/preferences'
import {
  createLobbySnapshot,
  createWaitingDraftState,
  fireUiEvent as fireEvent,
  renderUi as render,
} from './ui-fixtures'
import { resetUiMocks, storeSpies, uiMockState } from './ui-mocks'

const { DraftSetupPage } = await import('../src/client/pages/draft-setup')

function seat(name: string) {
  return screen.getByText(name).closest<HTMLElement>('[data-slot]')!
}

describe('lobby ready marks', () => {
  beforeEach(() => {
    resetUiMocks()
    chooseMotion('full')
    uiMockState.draftState = createWaitingDraftState()
  })

  afterEach(() => {
    vi.useRealTimers()
    chooseMotion('system')
  })

  test('a seated player toggles ready beside Leave lobby and sees only indicators on seats', async () => {
    const user = userEvent.setup()
    uiMockState.userId = 'player-2'
    uiMockState.lobbyReady = { lobbyId: 'lobby-1', playerIds: ['host-1', 'player-3'] }
    const lobby = createLobbySnapshot()
    lobby.entries[2] = { playerId: 'player-3', displayName: 'Player 3', avatarUrl: null }
    render(() => <DraftSetupPage lobby={lobby} />)

    expect(within(seat('Host Player')).getByRole('img', { name: 'Host' })).toBeTruthy()
    expect(within(seat('Host Player')).queryByRole('img', { name: 'Ready' })).toBeNull()
    expect(within(seat('Host Player')).queryByRole('button')).toBeNull()
    expect(within(seat('Player 3')).getByRole('img', { name: 'Ready' })).toBeTruthy()
    expect(within(seat('Player 3')).queryByRole('button')).toBeNull()

    const toggle = screen.getByRole('button', { name: 'Ready' })
    expect(within(toggle.parentElement!).getByRole('button', { name: 'Leave lobby' })).toBeTruthy()
    expect(toggle.classList.contains('civup-button-primary')).toBe(true)
    expect(within(seat('Player 2')).queryByRole('img', { name: 'Ready' })).toBeNull()
    expect(screen.queryByText('1/2 ready')).toBeNull()
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    toggle.focus()
    await user.keyboard(' ')
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    await waitFor(() => expect(toggle.getAttribute('aria-pressed')).toBe('true'))
    expect(within(seat('Player 2')).getByRole('img', { name: 'Ready' })).toBeTruthy()
    expect(within(seat('Player 2')).queryByRole('button', { name: 'Ready' })).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()

    expect((toggle as HTMLButtonElement).disabled).toBe(false)
    await waitFor(() => expect(storeSpies.sendLobbyReady).toHaveBeenCalledWith('lobby-1', 'ffa', true))
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    await waitFor(() => expect(storeSpies.sendLobbyReady).toHaveBeenLastCalledWith('lobby-1', 'ffa', false), {
      timeout: 2500,
    })
    await waitFor(() => expect(toggle.getAttribute('aria-pressed')).toBe('false'))
    expect(within(seat('Player 2')).queryByRole('img', { name: 'Ready' })).toBeNull()
  })

  test('a burst ending at the confirmed value never leaves the client', async () => {
    uiMockState.userId = 'player-2'
    render(() => <DraftSetupPage lobby={createLobbySnapshot()} />)
    const toggle = screen.getByRole('button', { name: 'Ready' })
    vi.useFakeTimers()
    fireEvent.click(toggle)
    expect(toggle.querySelector('.animate-spin')).toBeTruthy()
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(toggle.querySelector('[role=status]')).toBeNull()
    await vi.advanceTimersByTimeAsync(2000)
    expect(storeSpies.sendLobbyReady).not.toHaveBeenCalled()
  })

  test('a late reply cannot flip the latest choice or send it twice', async () => {
    uiMockState.userId = 'player-2'
    let acknowledge!: (value: boolean) => void
    storeSpies.sendLobbyReady.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          acknowledge = resolve
        }),
    )
    render(() => <DraftSetupPage lobby={createLobbySnapshot()} />)
    const toggle = screen.getByRole('button', { name: 'Ready' })
    vi.useFakeTimers()
    fireEvent.click(toggle)
    await vi.advanceTimersByTimeAsync(180)
    expect(storeSpies.sendLobbyReady).toHaveBeenCalledTimes(1)
    fireEvent.click(toggle)
    fireEvent.click(toggle)
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    uiMockState.lobbyReady = { lobbyId: 'lobby-1', playerIds: ['player-2'] }
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(within(seat('Player 2')).queryByRole('img', { name: 'Ready' })).toBeNull()
    await vi.advanceTimersByTimeAsync(500)
    expect(storeSpies.sendLobbyReady).toHaveBeenCalledTimes(1)
    acknowledge(true)
    await vi.advanceTimersByTimeAsync(499)
    expect(storeSpies.sendLobbyReady).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    flush()
    expect(storeSpies.sendLobbyReady.mock.calls.map(call => call[2])).toEqual([true, false])
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(toggle.querySelector('[role=status]')).toBeNull()
  })

  test('changing mode cancels an unsent ready change', async () => {
    uiMockState.userId = 'player-2'
    const initial = createLobbySnapshot()
    const [lobby, setLobby] = createSignal(initial)
    render(() => <DraftSetupPage lobby={lobby()} />)
    const toggle = screen.getByRole('button', { name: 'Ready' })
    vi.useFakeTimers()
    fireEvent.click(toggle)
    flush(() => setLobby({ ...initial, revision: 2, mode: '2v2' }))
    await vi.advanceTimersByTimeAsync(1500)
    expect(storeSpies.sendLobbyReady).not.toHaveBeenCalled()
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
  })

  test('a change while a move is saving stays visible through the seat response', async () => {
    uiMockState.userId = 'player-2'
    const initial = createLobbySnapshot()
    let finish!: () => void
    const saved = new Promise<void>(resolve => {
      finish = resolve
    })
    storeSpies.placeLobbySlot.mockImplementation(async () => {
      await saved
      return {
        ok: true,
        transferNotice: null,
        lobby: { ...initial, revision: 2, entries: [initial.entries[0]!, null, initial.entries[1]!, null] },
      }
    })
    render(() => <DraftSetupPage lobby={initial} />)
    fireEvent.click(screen.getAllByText('[empty]')[0]!)
    const toggle = screen.getByRole('button', { name: 'Ready' })
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(seat('Player 2').dataset.slot).toBe('2')
    finish()
    await waitFor(() => expect(storeSpies.sendLobbyReady).toHaveBeenCalledTimes(1))
    expect(seat('Player 2').dataset.slot).toBe('2')
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
  })

  test('a cooldown retries only the current choice, even after moving seats', async () => {
    uiMockState.userId = 'player-2'
    storeSpies.sendLobbyReady.mockResolvedValueOnce({ retryAfterMs: 200 })
    const initial = createLobbySnapshot()
    const [lobby, setLobby] = createSignal(initial)
    render(() => <DraftSetupPage lobby={lobby()} />)
    const toggle = screen.getByRole('button', { name: 'Ready' })
    vi.useFakeTimers()
    fireEvent.click(toggle)
    await vi.advanceTimersByTimeAsync(180)
    flush(() => setLobby({ ...initial, revision: 3, entries: [initial.entries[0]!, null, initial.entries[1]!, null] }))
    expect(within(seat('Player 2')).getByRole('img', { name: 'Ready' })).toBeTruthy()
    await vi.advanceTimersByTimeAsync(999)
    expect(storeSpies.sendLobbyReady).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    flush()
    expect(storeSpies.sendLobbyReady).toHaveBeenCalledTimes(2)
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(toggle.querySelector('[role=status]')).toBeNull()
  })

  test.each(['Ready', 'Join lobby', 'Leave lobby'])('%s shows a still saving indicator under reduced motion', label => {
    chooseMotion('reduced')
    uiMockState.userId = label === 'Join lobby' ? 'viewer' : 'player-2'
    render(() => <DraftSetupPage lobby={createLobbySnapshot()} showJoinPending={label === 'Join lobby'} />)
    if (label !== 'Join lobby') fireEvent.click(screen.getByText(label))
    const button = screen.getByRole('button', { name: label })
    const saving = within(button).getByText('Saving…')
    expect(saving.classList.contains('sr-only')).toBe(false)
    expect(button.querySelector('[role=status] [aria-hidden=true]')).toBeTruthy()
    expect(button.querySelector('.animate-spin')).toBeNull()
  })

  test('the host counts as ready exactly once and can start with guests still waiting', async () => {
    uiMockState.lobbyReady = { lobbyId: 'lobby-1', playerIds: ['host-1', 'player-2', 'left-player'] }
    render(() => (
      <DraftSetupPage
        lobby={createLobbySnapshot({
          mode: '2v2',
          entries: [
            { playerId: 'host-1', displayName: 'Host Player', avatarUrl: null },
            { playerId: 'player-2', displayName: 'Player 2', avatarUrl: null },
            { playerId: 'player-3', displayName: 'Player 3', avatarUrl: null },
            { playerId: 'player-4', displayName: 'Player 4', avatarUrl: null },
          ],
        })}
      />
    ))

    expect(screen.getByText('2/4 ready')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Ready' })).toBeNull()
    expect(within(seat('Host Player')).getByRole('img', { name: 'Host' })).toBeTruthy()
    expect(within(seat('Host Player')).queryByRole('img', { name: 'Ready' })).toBeNull()
    expect(within(seat('Host Player')).queryByRole('button')).toBeNull()
    expect(within(seat('Player 2')).getByRole('img', { name: 'Ready' })).toBeTruthy()
    expect(within(seat('Player 2')).getByRole('button', { name: 'Make Player 2 host' })).toBeTruthy()
    expect(within(seat('Player 2')).getByRole('button', { name: 'Remove Player 2' })).toBeTruthy()
    expect(within(seat('Player 3')).queryByRole('img', { name: 'Ready' })).toBeNull()
    expect(within(seat('Player 3')).getByRole('button', { name: 'Remove Player 3' })).toBeTruthy()
    const start = screen.getByRole('button', { name: 'Start draft' })
    expect(start.classList.contains('civup-button-primary')).toBe(true)
    fireEvent.click(start)
    await waitFor(() => expect(storeSpies.startLobbyDraft).toHaveBeenCalledWith('2v2', 'lobby-1', 'host-1'))
  })

  test.each([
    ['host-1', 'Remove Player 2'],
    ['player-2', 'Leave lobby'],
  ])('the seat action for %s works with the keyboard while ready', async (userId, label) => {
    const user = userEvent.setup()
    uiMockState.userId = userId
    uiMockState.lobbyReady = { lobbyId: 'lobby-1', playerIds: ['player-2'] }
    render(() => <DraftSetupPage lobby={createLobbySnapshot()} />)
    const row = within(seat('Player 2'))
    fireEvent.click(row.getByRole('img', { name: 'Ready' }))
    expect(storeSpies.removeLobbySlot).not.toHaveBeenCalled()
    row.getByRole('button', { name: label }).focus()
    await user.keyboard('{Enter}')
    await waitFor(() =>
      expect(storeSpies.removeLobbySlot).toHaveBeenCalledWith('ffa', { lobbyId: 'lobby-1', userId, slot: 1 }),
    )
  })

  test('a ready change that could not be sent says so', async () => {
    uiMockState.userId = 'player-2'
    storeSpies.sendLobbyReady.mockResolvedValue(false)
    render(() => <DraftSetupPage lobby={createLobbySnapshot()} />)
    const toggle = screen.getByRole('button', { name: 'Ready' })
    fireEvent.click(toggle)
    expect(await screen.findByText('Could not change your ready status. Try again.')).toBeTruthy()
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(toggle.hasAttribute('disabled')).toBe(false)
  })

  test.each(['spectator-1', 'host-1'])('an unseated viewer (%s) cannot toggle ready', viewer => {
    uiMockState.userId = viewer
    const lobby = createLobbySnapshot()
    lobby.entries[0] = null
    render(() => <DraftSetupPage lobby={lobby} />)

    expect(screen.queryByRole('button', { name: 'Ready' })).toBeNull()
    expect(screen.getByRole('button', { name: viewer === 'host-1' ? 'Start draft' : 'Join lobby' })).toBeTruthy()
  })

  test('ready marks from another lobby are not shown', () => {
    uiMockState.lobbyReady = { lobbyId: 'lobby-2', playerIds: ['host-1', 'player-2'] }
    render(() => <DraftSetupPage lobby={createLobbySnapshot()} />)
    expect(screen.queryAllByRole('img', { name: 'Ready' })).toHaveLength(0)
    expect(screen.getByText('1/2 ready')).toBeTruthy()
  })
})
