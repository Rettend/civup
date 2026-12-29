/** @jsxImportSource @solidjs/web */

import { screen, waitFor } from '@solidjs/testing-library'
import userEvent from '@testing-library/user-event'
import { createSignal, flush } from 'solid-js'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import {
  createActiveDraftState,
  createCompleteDraftState,
  fireUiEvent as fireEvent,
  renderUi as render,
  TEST_LEADER_IDS,
} from './ui-fixtures'
import { resetUiMocks, storeSpies, uiMockState, updateUiMocks } from './ui-mocks'

const onSwitchTarget = vi.fn(() => {})

const { DraftHeader } = await import('../src/client/components/draft/DraftHeader')
const { pageCornerClass } = await import('../src/client/components/ui/page-corner')

describe('DraftHeader UI', () => {
  beforeEach(() => {
    resetUiMocks()
    onSwitchTarget.mockClear()
  })

  test('flashes on an active phase change and clears the timeout on disposal', async () => {
    vi.useFakeTimers()
    uiMockState.draftState = createActiveDraftState({ currentStepIndex: 0 })
    const { container, unmount } = render(() => <DraftHeader />)
    expect(container.querySelector('.anim-phase-flash')).toBeNull()

    uiMockState.draftState = createActiveDraftState({ currentStepIndex: 1 })
    expect(container.querySelector('.anim-phase-flash')).toBeTruthy()
    await vi.advanceTimersByTimeAsync(220)
    expect(container.querySelector('.anim-phase-flash')).toBeNull()

    uiMockState.draftState = createActiveDraftState({ currentStepIndex: 0 })
    expect(container.querySelector('.anim-phase-flash')).toBeTruthy()
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  test('moves the timer line every frame instead of in transition steps', () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback))
    vi.stubGlobal('cancelAnimationFrame', () => {})
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const runFrame = (elapsedMs: number) => {
      now += elapsedMs
      const pending = frames.splice(0)
      for (const callback of pending) callback(now)
    }
    uiMockState.timerEndsAt = now + 10_000
    uiMockState.draftState = createActiveDraftState({
      currentStepIndex: 0,
      steps: [{ action: 'ban', count: 1, timer: 10, seats: [0] }],
    })

    render(() => <DraftHeader />)
    const line = screen.getByTestId('draft-timer-line')
    expect(line.className).not.toContain('transition')
    expect(line.style.width).toBe('100%')

    runFrame(16)
    expect(Number.parseFloat(line.style.width)).toBeCloseTo(99.84, 2)
    runFrame(16)
    expect(Number.parseFloat(line.style.width)).toBeCloseTo(99.68, 2)
    expect(frames).toHaveLength(1)
  })

  test('Revert stays armed until Escape, focus loss or a change of host', async () => {
    uiMockState.userId = 'host-1'
    uiMockState.draftHostId = 'host-1'
    uiMockState.draftState = createActiveDraftState()
    const { container } = render(() => <DraftHeader />)
    const revert = screen.getByRole('button', { name: 'Revert' })
    const hint = 'Click again to confirm.'
    vi.useFakeTimers()
    try {
      fireEvent.click(revert)
      expect(document.activeElement).toBe(revert)
      await vi.advanceTimersByTimeAsync(5000)
      flush()
      expect(container.textContent).toContain(hint)
      fireEvent.keyDown(revert, { key: 'Escape' })
      expect(container.textContent).not.toContain(hint)
    } finally {
      vi.useRealTimers()
    }
    fireEvent.click(revert)
    screen.getByRole('button', { name: 'Scrub' }).focus()
    flush()
    expect(container.textContent).not.toContain(hint)
    fireEvent.click(revert)
    expect(container.textContent).toContain(hint)
    uiMockState.draftHostId = 'player-2'
    uiMockState.draftHostId = 'host-1'
    expect(container.textContent).not.toContain(hint)
    expect(storeSpies.sendRevert).not.toHaveBeenCalled()
  })

  test('a draft Scrub confirmation cannot carry over to a completed match', async () => {
    const user = userEvent.setup()
    uiMockState.userId = 'host-1'
    uiMockState.draftHostId = 'host-1'
    uiMockState.draftState = createActiveDraftState({ formatId: '2v2' })
    render(() => <DraftHeader />)
    await user.click(screen.getByRole('button', { name: 'Scrub' }))
    uiMockState.draftState = createCompleteDraftState({ formatId: '2v2' })
    await user.click(screen.getByRole('button', { name: 'Scrub' }))
    expect(storeSpies.scrubMatchResult).not.toHaveBeenCalled()
    await user.keyboard('{Escape}')
    expect(screen.getByRole('button', { name: 'Scrub' })).toBeTruthy()
  })

  test('keeps active revert pending after confirmation', async () => {
    const user = userEvent.setup()
    uiMockState.userId = 'host-1'
    uiMockState.draftHostId = 'host-1'
    uiMockState.timerEndsAt = Date.now() + 30_000
    uiMockState.draftState = createActiveDraftState({
      currentStepIndex: 1,
      steps: [0, 1, 2].map(seat => ({ action: 'pick', seats: [seat], count: 1, timer: 90 })),
      bans: [
        { seatIndex: 0, civId: 'america', stepIndex: 0 },
        { seatIndex: 1, civId: 'rome', stepIndex: 0 },
      ],
      formatId: '2v2',
    })

    render(() => <DraftHeader steamLobbyLink="steam://joinlobby/289070/example" onSwitchTarget={onSwitchTarget} />)

    await user.click(screen.getByRole('button', { name: 'Lobby overview' }))
    expect(onSwitchTarget).toHaveBeenCalledTimes(1)

    const revertButton = screen.getByRole('button', { name: 'Revert' }) as HTMLButtonElement
    await user.click(revertButton)
    expect(storeSpies.sendRevert).toHaveBeenCalledTimes(0)

    updateUiMocks(draft => {
      draft.draftState!.picks.push({ seatIndex: 1, civId: TEST_LEADER_IDS.abrahamLincoln, stepIndex: 1 })
      draft.draftState!.currentStepIndex++
    })
    await user.click(revertButton)
    await waitFor(() => expect(storeSpies.sendRevert).toHaveBeenCalledTimes(1))

    expect(revertButton.disabled).toBe(true)
    expect(revertButton.getAttribute('aria-label')).toBe('Reverting')
    await user.click(revertButton)
    await user.click(screen.getByRole('button', { name: 'Scrub' }))
    expect(storeSpies.sendRevert).toHaveBeenCalledTimes(1)
    expect(storeSpies.sendScrub).toHaveBeenCalledTimes(0)
  })

  test('keeps active scrub pending after confirmation', async () => {
    const user = userEvent.setup()
    uiMockState.userId = 'host-1'
    uiMockState.draftHostId = 'host-1'
    uiMockState.timerEndsAt = Date.now() + 30_000
    uiMockState.draftState = createActiveDraftState({ formatId: '2v2' })

    render(() => <DraftHeader steamLobbyLink="steam://joinlobby/289070/example" onSwitchTarget={onSwitchTarget} />)

    const scrubButton = screen.getByRole('button', { name: 'Scrub' }) as HTMLButtonElement
    await user.click(scrubButton)
    expect(storeSpies.sendScrub).toHaveBeenCalledTimes(0)

    updateUiMocks(draft => {
      draft.draftState!.currentStepIndex++
    })
    await user.click(scrubButton)
    await waitFor(() => expect(storeSpies.sendScrub).toHaveBeenCalledTimes(1))

    expect(scrubButton.disabled).toBe(true)
    expect(scrubButton.getAttribute('aria-label')).toBe('Scrubbing')
    await user.click(scrubButton)
    await user.click(screen.getByRole('button', { name: 'Revert' }))
    expect(storeSpies.sendScrub).toHaveBeenCalledTimes(1)
    expect(storeSpies.sendRevert).toHaveBeenCalledTimes(0)
  })

  test('keeps mobile active host action pending after confirmation', async () => {
    const user = userEvent.setup()
    uiMockState.isMobileLayout = true
    uiMockState.userId = 'host-1'
    uiMockState.draftHostId = 'host-1'
    uiMockState.timerEndsAt = Date.now() + 30_000
    uiMockState.draftState = createActiveDraftState({ currentStepIndex: 1, formatId: '2v2' })

    render(() => <DraftHeader steamLobbyLink="steam://joinlobby/289070/example" onSwitchTarget={onSwitchTarget} />)

    const revertButton = screen.getByRole('button', { name: 'Revert' })
    fireEvent.keyDown(document.body, { key: 'Tab' })
    revertButton.focus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('tooltip').textContent).toBe('Revert')
    await user.keyboard('{Escape}')
    expect(screen.queryByText(/Click again to confirm/)).toBeNull()
    await user.click(revertButton)
    await user.click(revertButton)

    await waitFor(() => expect(storeSpies.sendRevert).toHaveBeenCalledTimes(1))
    await user.click(revertButton)
    expect(storeSpies.sendRevert).toHaveBeenCalledTimes(1)
  })

  test('shows host controls during map voting while the draft is still waiting', async () => {
    const user = userEvent.setup()
    uiMockState.userId = 'host-1'
    uiMockState.draftHostId = 'host-1'
    uiMockState.draftState = createActiveDraftState({ currentStepIndex: 1, formatId: '2v2' })
    updateUiMocks(draft => {
      draft.draftState!.status = 'waiting'
    })
    uiMockState.mapVotePhase = 'voting'
    uiMockState.mapVoteVotingEndsAt = Date.now() + 90_000

    render(() => <DraftHeader steamLobbyLink="steam://joinlobby/289070/example" onSwitchTarget={onSwitchTarget} />)

    await user.click(screen.getByRole('button', { name: 'Revert' }))
    await user.click(screen.getByRole('button', { name: 'Revert' }))

    await waitFor(() => expect(storeSpies.sendRevert).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: 'Scrub' })).toBeTruthy()
  })

  test('uses a shared desktop center cluster for the active phase badge and host actions', () => {
    uiMockState.userId = 'host-1'
    uiMockState.draftHostId = 'host-1'
    uiMockState.draftState = createActiveDraftState({ currentStepIndex: 1, formatId: '2v2' })
    uiMockState.timerEndsAt = Date.now() + 30_000
    uiMockState.mapVoteWinningType = 'east-vs-west'
    uiMockState.mapVoteWinningScript = 'lakes'

    render(() => <DraftHeader steamLobbyLink="steam://joinlobby/289070/example" onSwitchTarget={onSwitchTarget} />)

    const cluster = screen.getByTestId('draft-header-desktop-phase-cluster')
    const grid = cluster.parentElement as HTMLElement
    const leftCluster = cluster.querySelector('[data-testid="draft-header-desktop-phase-cluster-left"]') as HTMLElement
    const rightCluster = cluster.querySelector(
      '[data-testid="draft-header-desktop-phase-cluster-right"]',
    ) as HTMLElement

    // Leave room for the Steam and overview buttons in the page corners.
    expect(grid.className).toContain('pl-16')
    expect(grid.className).toContain('pr-16')
    expect(grid.className).not.toContain('px-24')
    expect(cluster.className).toContain('items-stretch')
    expect(leftCluster.className).toContain('items-center')
    expect(rightCluster.className).toContain('items-center')
    expect(leftCluster.textContent).toContain('Lakes EvW')
    expect(rightCluster.textContent).toContain('Revert')
    expect(cluster.textContent).toContain('Pick Phase')
  })

  test('puts the overview button in the same page corner as the lobby and overview pages', () => {
    render(() => <DraftHeader steamLobbyLink={null} onSwitchTarget={onSwitchTarget} />)

    const button = document.querySelector('[data-overview-button]') as HTMLElement
    expect(button.dataset.size).toBe('lg')
    expect(button.closest('.civup-tooltip-target')?.parentElement?.className).toBe(pageCornerClass('end', false))
  })

  test('keeps the same desktop corner anchors and row through draft phase changes', () => {
    uiMockState.userId = 'host-1'
    uiMockState.draftHostId = 'host-1'
    uiMockState.draftState = createActiveDraftState({ currentStepIndex: 0 })
    const [reportStatus, setReportStatus] = createSignal<'idle' | 'done'>('idle')
    const { container } = render(() => (
      <DraftHeader
        steamLobbyLink="steam://joinlobby/289070/example"
        onSwitchTarget={onSwitchTarget}
        reportResultStatus={reportStatus()}
      />
    ))
    const steam = screen.getByRole('button', { name: 'Open Steam link' })
    const overview = screen.getByRole('button', { name: 'Lobby overview' })
    const centerRow = () => container.querySelector('[data-draft-header-center]')?.parentElement
    const row = centerRow()

    expect(row?.classList.contains('h-9')).toBe(true)
    expect(row?.classList.contains('grid-rows-1')).toBe(true)
    expect(row?.parentElement?.classList.contains('pt-4')).toBe(true)
    expect(steam.closest('.absolute.z-20')?.className).toContain(pageCornerClass('start', false))
    expect(overview.closest('.absolute.z-20')?.className).toBe(pageCornerClass('end', false))

    uiMockState.draftState = createActiveDraftState({ currentStepIndex: 1 })
    expect(centerRow()).toBe(row)

    uiMockState.mapVotePhase = 'voting'
    expect(screen.getByText('MAP VOTING')).toBeTruthy()
    expect(centerRow()).toBe(row)

    uiMockState.mapVotePhase = 'idle'
    uiMockState.draftState = createCompleteDraftState()
    expect(row?.contains(screen.getByRole('button', { name: 'Confirm Result' }))).toBe(true)

    setReportStatus('done')
    flush()
    expect(row?.contains(screen.getByText('Result reported'))).toBe(true)
    expect(centerRow()).toBe(row)
    expect(screen.getByRole('button', { name: 'Open Steam link' })).toBe(steam)
    expect(screen.getByRole('button', { name: 'Lobby overview' })).toBe(overview)
  })

  test.each([false, true])('groups three teams by the banning player’s team in the header (mobile: %s)', mobile => {
    uiMockState.isMobileLayout = mobile
    uiMockState.draftState = createActiveDraftState({
      formatId: '2v2',
      currentStepIndex: 1,
      seats: Array.from({ length: 6 }, (_, i) => ({ playerId: `p${i}`, displayName: `Player ${i}`, team: i % 3 })),
      bans: [
        { seatIndex: 2, civId: TEST_LEADER_IDS.montezuma, stepIndex: 0 },
        { seatIndex: 0, civId: TEST_LEADER_IDS.abrahamLincoln, stepIndex: 0 },
        { seatIndex: 1, civId: TEST_LEADER_IDS.johnCurtin, stepIndex: 0 },
      ],
    })
    const { container } = render(() => <DraftHeader />)
    const group = (name: string) => screen.getByRole('group', { name })
    expect(group('Team A').contains(screen.getByAltText('Abraham Lincoln'))).toBe(true)
    updateUiMocks(draft => {
      draft.draftState!.bans.push({ seatIndex: 3, civId: TEST_LEADER_IDS.hammurabi, stepIndex: 0 })
    })
    expect(group('Team A').contains(screen.getByAltText('Hammurabi'))).toBe(true)
    expect(group('Team B').contains(screen.getByAltText('John Curtin'))).toBe(true)
    expect(group('Team C').contains(screen.getByAltText('Montezuma'))).toBe(true)
    expect(group('Team C').parentElement).toBe(group('Team A').parentElement)
    expect(group('Team C').parentElement).not.toBe(group('Team B').parentElement)
    expect(container.querySelectorAll('.civup-h-scroll')).toHaveLength(mobile ? 1 : 2)
  })

  test('shows bans from every captain in an expanded 2v2 lobby', () => {
    uiMockState.draftState = createActiveDraftState({
      formatId: '2v2',
      currentStepIndex: 1,
      seats: Array.from({ length: 8 }, (_, i) => ({ playerId: `p${i}`, displayName: `Player ${i}`, team: i % 4 })),
      bans: Object.values(TEST_LEADER_IDS)
        .slice(0, 4)
        .map((civId, seatIndex) => ({ civId, seatIndex, stepIndex: 0 })),
    })
    const { container } = render(() => <DraftHeader />)
    expect(container.querySelectorAll('img')).toHaveLength(4)
    expect(screen.getByRole('group', { name: 'Team D' }).querySelectorAll('img')).toHaveLength(1)
  })

  test('shows visible pending blind bans in the team header', () => {
    uiMockState.userId = 'player-3'
    uiMockState.draftSeatIndex = 2
    uiMockState.draftState = createActiveDraftState({
      formatId: '2v2',
      steps: [{ action: 'ban', seats: [0, 1], count: 3, timer: 120 }],
      pendingBlindBans: [
        { seatIndex: 0, civId: TEST_LEADER_IDS.abrahamLincoln, stepIndex: 0 },
        { seatIndex: 0, civId: TEST_LEADER_IDS.johnCurtin, stepIndex: 0 },
      ],
    })

    render(() => <DraftHeader steamLobbyLink="steam://joinlobby/289070/example" />)

    expect(screen.getByAltText('Abraham Lincoln')).toBeTruthy()
    expect(screen.getByAltText('John Curtin')).toBeTruthy()
  })

  test('keeps host controls available during map-vote reveal', async () => {
    const user = userEvent.setup()
    uiMockState.userId = 'host-1'
    uiMockState.draftHostId = 'host-1'
    uiMockState.draftState = createActiveDraftState({ currentStepIndex: 1, formatId: '2v2' })
    updateUiMocks(draft => {
      draft.draftState!.status = 'waiting'
    })
    uiMockState.mapVotePhase = 'reveal'
    uiMockState.mapVoteRevealEndsAt = Date.now() + 10_000

    render(() => <DraftHeader steamLobbyLink="steam://joinlobby/289070/example" onSwitchTarget={onSwitchTarget} />)

    await user.click(screen.getByRole('button', { name: 'Revert' }))
    await user.click(screen.getByRole('button', { name: 'Revert' }))

    await waitFor(() => expect(storeSpies.sendRevert).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: 'Scrub' })).toBeTruthy()
  })

  test('shows the winning map badge on the completed result header', () => {
    uiMockState.mapVoteWinningType = 'east-vs-west'
    uiMockState.mapVoteWinningScript = 'lakes'
    uiMockState.draftState = createCompleteDraftState({ formatId: '2v2' })

    render(() => <DraftHeader steamLobbyLink="steam://joinlobby/289070/example" />)

    expect(screen.getAllByText('Lakes EvW').length).toBeGreaterThan(0)
  })

  test('submits a completed team result for participants and reports success', async () => {
    const user = userEvent.setup()
    uiMockState.userId = 'player-2'
    uiMockState.draftHostId = 'host-1'
    uiMockState.selectedWinningTeam = 1
    uiMockState.draftState = createCompleteDraftState({ formatId: '2v2' })

    render(() => <DraftHeader steamLobbyLink="steam://joinlobby/289070/example" />)

    const confirmResultButton = screen.getByRole('button', { name: 'Confirm Result' })
    expect(confirmResultButton.hasAttribute('disabled')).toBe(false)

    await user.click(confirmResultButton)

    await waitFor(() => expect(storeSpies.reportMatchResult).toHaveBeenCalledTimes(1))
    expect(storeSpies.reportMatchResult.mock.calls[0]?.slice(0, 3)).toEqual(['match-1', 'player-2', 'B'])
  })

  test('shows mobile complete controls for the host and scrubs the reported match result', async () => {
    const user = userEvent.setup()
    uiMockState.isMobileLayout = true
    uiMockState.userId = 'host-1'
    uiMockState.draftHostId = 'host-1'
    uiMockState.selectedWinningTeam = 0
    uiMockState.draftState = createCompleteDraftState({ formatId: '2v2' })

    render(() => <DraftHeader steamLobbyLink="steam://joinlobby/289070/example" />)

    await user.click(screen.getByRole('button', { name: 'Scrub' }))
    expect(storeSpies.scrubMatchResult).toHaveBeenCalledTimes(0)

    uiMockState.draftState = createCompleteDraftState({ formatId: '2v2' })
    await user.click(screen.getByRole('button', { name: 'Confirm Scrub' }))

    await waitFor(() => expect(storeSpies.scrubMatchResult).toHaveBeenCalledWith('match-1', 'host-1'))
  })
})
