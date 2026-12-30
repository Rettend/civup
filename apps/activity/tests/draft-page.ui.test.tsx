/** @jsxImportSource @solidjs/web */

import { cleanup, screen, waitFor } from '@solidjs/testing-library'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import {
  createActiveDraftState,
  createCancelledDraftState,
  createCompleteDraftState,
  createWaitingDraftState,
  fireUiEvent as fireEvent,
  renderUi as render,
  TEST_LEADER_IDS,
} from './ui-fixtures'
import { resetUiMocks, storeSpies, uiMockState } from './ui-mocks'

const onSwitchTarget = vi.fn(() => {})

const checkReport = vi.fn(async () => ({ reported: false }))
vi.doMock('~/client/lib/activity-request', () => ({ activityApiGet: checkReport }))

const { DraftPage } = await import('../src/client/pages/draft')
const { pageCornerClass } = await import('../src/client/components/ui/page-corner')

function queryUiScaleControl() {
  return document.querySelector('[aria-label="UI Scale"]')
}

describe('DraftPage UI', () => {
  beforeEach(() => {
    cleanup()
    resetUiMocks()
    checkReport.mockReset()
    onSwitchTarget.mockClear()
  })

  test('shows the connecting shell', () => {
    uiMockState.connectionStatus = 'connecting'

    render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="ffa" />
    ))

    expect(screen.getByText('Joining draft room...')).toBeTruthy()
    expect(queryUiScaleControl()).toBeTruthy()
  })

  test.each(['connecting', 'connected'] as const)('shows a board while the workspace is %s without a draft', status => {
    uiMockState.connectionStatus = status
    uiMockState.draftState = null
    const { container } = render(() => (
      <DraftPage
        presentation="workspace"
        matchId="match-1"
        autoStart={false}
        steamLobbyLink={null}
        lobbyId="lobby-1"
        lobbyMode="4v4"
      />
    ))
    expect(container.querySelector('[role=status] .cu-skeleton')).toBeTruthy()
    expect(screen.queryByText('Joining draft room...')).toBeNull()
    expect(queryUiScaleControl()).toBeNull()
  })

  test('keeps the joining shell after socket connect until draft state hydrates', () => {
    uiMockState.connectionStatus = 'connected'
    uiMockState.draftState = null

    render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="ffa" />
    ))

    expect(screen.getByText('Joining draft room...')).toBeTruthy()
    expect(screen.queryByText('Waiting for host to start draft...')).toBeNull()
    expect(screen.queryByText('Preparing draft room...')).toBeNull()
  })

  test.each(['reported', 'cancelled'] as const)('keeps the page corners on the %s status screen', status => {
    uiMockState.connectionStatus = 'disconnected'
    if (status === 'cancelled') uiMockState.draftState = createCancelledDraftState('timeout')
    uiMockState.steamLobbyLink = 'steam://joinlobby/289070/example'
    render(() => (
      <DraftPage
        matchId="match-1"
        autoStart={false}
        reported={status === 'reported'}
        steamLobbyLink="steam://joinlobby/289070/example"
        lobbyId="lobby-1"
        lobbyMode="ffa"
        onSwitchTarget={onSwitchTarget}
      />
    ))

    const steam = screen.getByRole('button', { name: 'Open Steam link' })
    const overview = screen.getByRole('button', { name: 'Lobby overview' })
    expect(steam.closest('.absolute.z-20')?.className).toContain(pageCornerClass('start', false))
    expect(overview.closest('.absolute.z-20')?.className).toBe(pageCornerClass('end', false))
  })

  test('shows the reconnecting shell before draft state hydrates', () => {
    uiMockState.connectionStatus = 'reconnecting'

    render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="ffa" />
    ))

    expect(screen.getByText('Reconnecting to draft room...')).toBeTruthy()
  })

  test('shows the auto-start splash for the host waiting branch', () => {
    uiMockState.connectionStatus = 'connected'
    uiMockState.draftState = createWaitingDraftState()
    uiMockState.draftHostId = 'host-1'
    uiMockState.userId = 'host-1'

    render(() => <DraftPage matchId="match-1" autoStart steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="ffa" />)

    expect(screen.getByText('Starting draft...')).toBeTruthy()
  })

  test('shows the waiting shell instead of the old draft-setup half state', () => {
    uiMockState.connectionStatus = 'connected'
    uiMockState.draftState = createWaitingDraftState()
    uiMockState.userId = 'player-2'
    uiMockState.draftHostId = 'host-1'

    render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="ffa" />
    ))

    expect(screen.getByText('Waiting for host to start draft...')).toBeTruthy()
    expect(screen.queryByText('Ready to start')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Open leader grid' })).toBeNull()
  })

  test('lets the host manually start from the waiting shell without showing draft setup config', () => {
    uiMockState.connectionStatus = 'connected'
    uiMockState.draftState = createWaitingDraftState()
    uiMockState.userId = 'host-1'
    uiMockState.draftHostId = 'host-1'

    render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="ffa" />
    ))

    fireEvent.click(screen.getByRole('button', { name: 'Start Draft' }))

    expect(storeSpies.sendStart).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('Ready to start')).toBeNull()
  })

  test('renders the map vote view while the draft state is still waiting', () => {
    uiMockState.connectionStatus = 'connected'
    uiMockState.draftState = createWaitingDraftState({ formatId: '3v3' })
    uiMockState.mapVotePhase = 'voting'
    uiMockState.mapVoteSelectedMaps = []
    uiMockState.mapVoteVotingEndsAt = Date.now() + 90_000
    uiMockState.gridOpen = true

    render(() => <DraftPage matchId="match-1" autoStart steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="teamers" />)

    expect(screen.getByText('MAP VOTING')).toBeTruthy()
    expect(screen.queryByText('Starting draft...')).toBeNull()
    expect(screen.queryByText('Waiting for host to start draft...')).toBeNull()
  })

  test('closes the map vote overlay and hides the toggle while reveal results are showing', async () => {
    uiMockState.connectionStatus = 'connected'
    uiMockState.draftState = createWaitingDraftState({ formatId: '3v3' })
    uiMockState.mapVotePhase = 'reveal'
    uiMockState.mapVoteSeatVotes = [
      { seatIndex: 0, confirmed: true, maps: [{ map: 'inland-sea', position: 'east-vs-west' }] },
    ]
    uiMockState.mapVoteWinningType = 'east-vs-west'
    uiMockState.mapVoteWinningScript = 'inland-sea'
    uiMockState.mapVoteWinningTypeCandidate = 'east-vs-west'
    uiMockState.mapVoteWinningScriptCandidate = 'inland-sea'
    uiMockState.mapVoteRevealEndsAt = Date.now() + 10_000
    uiMockState.gridOpen = true

    render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="teamers" />
    ))

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Close map vote' })).toBeNull())
    expect(screen.queryByRole('button', { name: /map vote/i })).toBeNull()
  })

  test('shows the active draft shell with reconnect banner in the background reconnect case', () => {
    uiMockState.connectionStatus = 'reconnecting'
    uiMockState.timerEndsAt = Date.now() + 30_000
    uiMockState.gridOpen = true
    uiMockState.draftState = createActiveDraftState({ currentStepIndex: 1 })

    render(() => (
      <DraftPage
        matchId="match-1"
        autoStart={false}
        steamLobbyLink="steam://joinlobby/289070/example"
        lobbyId="lobby-1"
        lobbyMode="ffa"
        onSwitchTarget={onSwitchTarget}
      />
    ))

    expect(screen.getByText('Host Player')).toBeTruthy()
    expect((queryUiScaleControl() as HTMLButtonElement | null)?.disabled).toBe(true)
    expect(screen.getByRole('button', { name: 'Expand leader grid' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Filters' })).toBeTruthy()
    expect(screen.getByText('Reconnecting...')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Lobby overview' })).toBeTruthy()
  })

  test('keeps the draft on screen while a hidden activity reconnects', () => {
    uiMockState.connectionStatus = 'connected'
    uiMockState.draftState = createActiveDraftState({ currentStepIndex: 1 })

    render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="ffa" />
    ))
    const seat = screen.getByText('Host Player')

    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    try {
      uiMockState.connectionStatus = 'disconnected'
      expect(seat.isConnected).toBe(true)
    } finally {
      Reflect.deleteProperty(document, 'visibilityState')
    }

    uiMockState.connectionStatus = 'connecting'
    expect(seat.isConnected).toBe(true)
    expect(screen.getByText('Reconnecting...')).toBeTruthy()
    expect(screen.queryByText('Joining draft room...')).toBeNull()

    uiMockState.connectionStatus = 'connected'
    expect(seat.isConnected).toBe(true)
    expect(screen.queryByText('Reconnecting...')).toBeNull()
  })

  test('flashes a pick turn once, even when the draft view mounts again', () => {
    uiMockState.connectionStatus = 'connected'
    uiMockState.draftSeatIndex = 0
    uiMockState.draftState = createActiveDraftState({ matchId: 'match-turn-flash', currentStepIndex: 1 })
    const mount = () =>
      render(() => (
        <DraftPage
          matchId="match-turn-flash"
          autoStart={false}
          steamLobbyLink={null}
          lobbyId="lobby-1"
          lobbyMode="ffa"
        />
      ))

    const first = mount()
    expect(first.container.querySelector('.anim-turn-flash')).toBeTruthy()
    first.unmount()

    const second = mount()
    expect(second.container.querySelector('.anim-turn-flash')).toBeNull()
  })

  test('supports a real active draft pick flow through the page overlay', () => {
    uiMockState.connectionStatus = 'connected'
    uiMockState.gridOpen = true
    uiMockState.draftState = createActiveDraftState({ currentStepIndex: 1 })

    render(() => (
      <DraftPage
        matchId="match-1"
        autoStart={false}
        steamLobbyLink="steam://joinlobby/289070/example"
        lobbyId="lobby-1"
        lobbyMode="ffa"
        onSwitchTarget={onSwitchTarget}
      />
    ))

    expect(screen.getByText('Host Player')).toBeTruthy()
    expect(screen.getByText('Player 2')).toBeTruthy()

    fireEvent.click(screen.getByAltText('Abraham Lincoln').closest('button')!)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Pick' }))

    expect(storeSpies.sendPick).toHaveBeenCalledWith(TEST_LEADER_IDS.abrahamLincoln)
    expect(uiMockState.gridOpen).toBe(false)
  })

  test.each([false, true])('keeps the draft after reporting and rechecks only held results (held: %s)', async held => {
    uiMockState.userId = 'host-1'
    uiMockState.draftState = createCompleteDraftState({ formatId: '2v2' })
    storeSpies.reportMatchResult.mockResolvedValueOnce({ ok: true, held })
    render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="teamers" />
    ))
    fireEvent.click(screen.getByText('Host Player'))
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm Result' }))
    expect(await screen.findByText('Result reported')).toBeTruthy()
    expect(screen.getByText('Host Player')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Confirm Result' })).toBeNull()
    document.dispatchEvent(new Event('visibilitychange'))
    if (held) expect(await screen.findByRole('button', { name: 'Confirm Result' })).toBeTruthy()
    else expect(screen.getByText('Result reported')).toBeTruthy()
    expect(checkReport).toHaveBeenCalledTimes(held ? 2 : 1)
  })

  test('checks a reopened draft before showing controls and clears a dropped result on visibility', async () => {
    uiMockState.draftState = createCompleteDraftState()
    checkReport.mockResolvedValueOnce({ reported: true })
    render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="ffa" />
    ))
    expect(screen.queryByRole('button', { name: 'Confirm Result' })).toBeNull()
    expect(await screen.findByText('Result reported')).toBeTruthy()
    expect(screen.getByText('Host Player')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Scrub' })).toBeNull()
    expect(checkReport).toHaveBeenCalledTimes(1)
    document.dispatchEvent(new Event('visibilitychange'))
    expect(await screen.findByRole('button', { name: 'Confirm Result' })).toBeTruthy()
    expect(checkReport).toHaveBeenCalledTimes(2)
  })

  test('offers report controls if the status check fails', async () => {
    uiMockState.draftState = createCompleteDraftState()
    checkReport.mockRejectedValueOnce(new Error('offline'))
    render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="ffa" />
    ))
    expect(await screen.findByRole('button', { name: 'Confirm Result' })).toBeTruthy()
  })

  test('shows the complete draft shell even after a connection error', () => {
    uiMockState.connectionStatus = 'error'
    uiMockState.draftState = createCompleteDraftState()
    uiMockState.draftSeatIndex = 0

    render(() => (
      <DraftPage
        matchId="match-1"
        autoStart={false}
        steamLobbyLink="steam://joinlobby/289070/example"
        lobbyId="lobby-1"
        lobbyMode="ffa"
      />
    ))

    expect(screen.getByText('You can close the activity!')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Confirm Result' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Open leader grid' })).toBeTruthy()
  })

  test('offers one shared mod after a standard CivBlitz draft completes', () => {
    uiMockState.connectionStatus = 'connected'
    uiMockState.draftSeatIndex = 0
    uiMockState.swapWindowOpen = true
    uiMockState.draftState = createCompleteDraftState({
      formatId: 'civblitz-ffa',
      civBlitz: createCivBlitzState(true),
    })

    render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="ffa" />
    ))

    expect(screen.getByRole('button', { name: 'Download leaders mod' })).toBeTruthy()
    expect(screen.getByText('Everyone installs this same mod.')).toBeTruthy()
    expect(screen.queryByText('Finalizing player swaps...')).toBeNull()
  })

  test('does not offer a broken mod download for BBG Expanded or spectators', () => {
    let unmount = () => {}
    uiMockState.connectionStatus = 'connected'
    uiMockState.draftSeatIndex = 0
    uiMockState.draftState = createCompleteDraftState({
      formatId: 'civblitz-ffa',
      civBlitz: createCivBlitzState(false),
    })

    ;({ unmount } = render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="ffa" />
    )))
    expect(screen.getByText('Shared mod download is not available for BBG Expanded drafts.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Download leaders mod' })).toBeNull()

    unmount()
    uiMockState.isSpectator = true
    uiMockState.draftState = createCompleteDraftState({
      formatId: 'civblitz-ffa',
      civBlitz: createCivBlitzState(true),
    })
    render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="ffa" />
    ))
    expect(screen.queryByRole('button', { name: 'Download leaders mod' })).toBeNull()
  })

  test('supports selecting the winning team from the completed draft page slot strip', () => {
    uiMockState.connectionStatus = 'connected'
    uiMockState.userId = 'host-1'
    uiMockState.draftSeatIndex = 0
    uiMockState.draftState = createCompleteDraftState({ formatId: '2v2' })

    render(() => (
      <DraftPage
        matchId="match-1"
        autoStart={false}
        steamLobbyLink="steam://joinlobby/289070/example"
        lobbyId="lobby-1"
        lobbyMode="teamers"
      />
    ))

    expect(screen.getByText('VS')).toBeTruthy()

    fireEvent.click(screen.getByText('Host Player'))

    expect(uiMockState.selectedWinningTeam).toBe(0)
  })

  test('shows cancelled outcomes for scrubbed and reverted drafts in full and mini layouts', () => {
    let unmount = () => {}
    const mount = (steamLobbyLink: string | null) => {
      unmount()
      ;({ unmount } = render(() => (
        <DraftPage
          matchId="match-1"
          autoStart={false}
          steamLobbyLink={steamLobbyLink}
          lobbyId="lobby-1"
          lobbyMode="ffa"
          onSwitchTarget={onSwitchTarget}
        />
      )))
    }

    uiMockState.connectionStatus = 'connected'
    uiMockState.draftState = createCancelledDraftState('scrub')

    mount('steam://joinlobby/289070/example')

    expect(screen.getByRole('heading', { name: 'Match scrapped' })).toBeTruthy()
    expect(screen.getByText('The host ended this draft.')).toBeTruthy()

    uiMockState.isMiniView = true
    uiMockState.draftState = createCancelledDraftState('revert')
    mount(null)

    expect(screen.getByText('Draft Reverted')).toBeTruthy()
    expect(queryUiScaleControl()).toBeNull()
  })

  test('transitions from the auto-start splash into the active draft shell', () => {
    let unmount = () => {}
    const mount = () => {
      unmount()
      ;({ unmount } = render(() => (
        <DraftPage
          matchId="match-1"
          autoStart
          steamLobbyLink={null}
          lobbyId="lobby-1"
          lobbyMode="ffa"
          onSwitchTarget={onSwitchTarget}
        />
      )))
    }

    uiMockState.connectionStatus = 'connected'
    uiMockState.draftHostId = 'host-1'
    uiMockState.userId = 'host-1'
    uiMockState.draftState = createWaitingDraftState()

    mount()

    expect(screen.getByText('Starting draft...')).toBeTruthy()

    uiMockState.draftState = createActiveDraftState({ currentStepIndex: 1 })
    mount()

    expect(screen.queryByText('Starting draft...')).toBeNull()
    expect(screen.getByText('Host Player')).toBeTruthy()
  })

  test('shows spectator gating when the leader grid cannot be opened', () => {
    uiMockState.connectionStatus = 'connected'
    uiMockState.gridOpen = false
    uiMockState.canOpenLeaderGrid = false
    uiMockState.isSpectator = true
    uiMockState.draftState = createActiveDraftState({ currentStepIndex: 0 })

    render(() => (
      <DraftPage
        matchId="match-1"
        autoStart={false}
        steamLobbyLink="steam://joinlobby/289070/example"
        lobbyId="lobby-1"
        lobbyMode="ffa"
        onSwitchTarget={onSwitchTarget}
      />
    ))

    expect(screen.getByText('Spectating')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Open leader grid' }).hasAttribute('disabled')).toBe(true)
  })

  test('does not auto-open the leader grid for a teammate proxy-pick turn', async () => {
    uiMockState.connectionStatus = 'connected'
    uiMockState.gridOpen = false
    uiMockState.draftSeatIndex = 0
    uiMockState.draftState = createActiveDraftState({
      formatId: '2v2',
      currentStepIndex: 1,
      steps: [
        { action: 'ban', count: 1, timer: 60, seats: [0] },
        { action: 'pick', count: 1, timer: 90, seats: [2] },
      ],
    })

    render(() => (
      <DraftPage
        matchId="match-1"
        autoStart={false}
        steamLobbyLink="steam://joinlobby/289070/example"
        lobbyId="lobby-1"
        lobbyMode="teamers"
        onSwitchTarget={onSwitchTarget}
      />
    ))

    await waitFor(() => expect(screen.getByRole('button', { name: 'Open leader grid' })).toBeTruthy())
    expect(uiMockState.gridOpen).toBe(false)
  })

  test('shows cancel cancellation copy in the full cancelled draft screen', () => {
    uiMockState.connectionStatus = 'connected'
    uiMockState.draftState = createCancelledDraftState('cancel')

    render(() => (
      <DraftPage
        matchId="match-1"
        autoStart={false}
        steamLobbyLink="steam://joinlobby/289070/example"
        lobbyId="lobby-1"
        lobbyMode="ffa"
        onSwitchTarget={onSwitchTarget}
      />
    ))

    expect(screen.getByRole('heading', { name: 'Match scrapped' })).toBeTruthy()
    expect(screen.getByText('The host ended this draft.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Open Steam link' })).toBeTruthy()
  })

  test('shows timeout cancellation copy in the full cancelled draft screen', () => {
    uiMockState.connectionStatus = 'connected'
    uiMockState.draftState = createCancelledDraftState('timeout')

    render(() => (
      <DraftPage
        matchId="match-1"
        autoStart={false}
        steamLobbyLink="steam://joinlobby/289070/example"
        lobbyId="lobby-1"
        lobbyMode="ffa"
        onSwitchTarget={onSwitchTarget}
      />
    ))

    expect(screen.getByRole('heading', { name: 'Match scrapped' })).toBeTruthy()
    expect(screen.getByText('The draft ended because a player ran out of time.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Open Steam link' })).toBeTruthy()
  })

  test('lets the user leave a cancelled non-scrub draft back to lobby overview', async () => {
    const user = userEvent.setup()
    uiMockState.connectionStatus = 'connected'
    uiMockState.draftState = createCancelledDraftState('cancel')

    render(() => (
      <DraftPage
        matchId="match-1"
        autoStart={false}
        steamLobbyLink="steam://joinlobby/289070/example"
        lobbyId="lobby-1"
        lobbyMode="ffa"
        onSwitchTarget={onSwitchTarget}
      />
    ))

    expect(screen.getByRole('button', { name: 'Open Steam link' })).toBeTruthy()

    await user.click(screen.getByRole('button', { name: 'Lobby overview' }))

    expect(onSwitchTarget).toHaveBeenCalledTimes(1)
  })
})

function createCivBlitzState(
  excludeBbgExpanded: boolean,
): NonNullable<ReturnType<typeof createCompleteDraftState>['civBlitz']> {
  const options = {
    civilizationAbility: ['civblitz:civilizationAbility:america'],
    leaderAbility: ['civblitz:leaderAbility:rome-trajan'],
    infrastructure: ['civblitz:infrastructure:hansa'],
    unit: ['civblitz:unit:mamluk'],
  }
  return {
    optionCount: 4,
    excludeBbgExpanded,
    componentPools: options,
    optionsBySeat: { 0: options },
    submissions: {},
    lockedKits: {
      0: {
        civilizationAbility: options.civilizationAbility[0],
        leaderAbility: options.leaderAbility[0],
        infrastructure: options.infrastructure[0],
        unit: options.unit[0],
      },
    },
    reveal: null,
    conflictBans: [],
    maxRedrafts: 3,
  }
}
