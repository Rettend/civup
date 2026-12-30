import type { JSX } from '@solidjs/web'
import { cleanup, screen, waitFor } from '@solidjs/testing-library'
import userEvent from '@testing-library/user-event'
import { flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createCompleteDraftState, createWaitingDraftState, renderUi as render, TEST_LEADER_IDS } from './ui-fixtures'
import { resetUiMocks, storeSpies, uiMockState } from './ui-mocks'

// A completed draft checks whether its result is already reported before showing the report controls.
vi.mock('../src/client/lib/activity-request', () => ({ activityApiGet: vi.fn(async () => ({ reported: false })) }))
vi.mock('../src/client/client/Link', () => ({
  A: (props: { href: string; children: JSX.Element }) => <a href={props.href}>{props.children}</a>,
}))

const { DraftPage } = await import('../src/client/pages/draft')

beforeEach(() => {
  resetUiMocks()
  uiMockState.connectionStatus = 'connected'
  uiMockState.draftState = createCompleteDraftState({ formatId: '2v2' })
  uiMockState.draftSeatIndex = 0
  uiMockState.userId = 'host-1'
  uiMockState.draftHostId = 'host-1'
})
afterEach(cleanup)

test('workspace draft completion cannot select or report a result, but direct swaps retain their existing command', async () => {
  const user = userEvent.setup()
  uiMockState.canSwapLeaderSeatIndices = [2]
  uiMockState.gridOpen = true
  const { container } = render(() => (
    <DraftPage
      presentation="workspace"
      matchId="match-1"
      autoStart={false}
      steamLobbyLink={null}
      lobbyId="session-1"
      lobbyMode="teamers"
    />
  ))
  expect(screen.getByRole('heading', { name: 'Draft complete' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Report result' })).toBeNull()
  expect(container.querySelector('.h-screen')).toBeNull()
  expect(container.querySelector('[aria-label="UI Scale"]')).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Swap leaders Player 3' }))
  expect(storeSpies.sendLeaderSwap).toHaveBeenCalledWith(2)
  expect(storeSpies.reportMatchResult).not.toHaveBeenCalled()
})

test('workspace Result keeps the initial participant report path rather than requiring correction permission', async () => {
  const user = userEvent.setup()
  uiMockState.userId = 'player-2'
  uiMockState.draftSeatIndex = 1
  const onReported = vi.fn()
  render(() => (
    <DraftPage
      presentation="workspace"
      resultMode
      matchId="match-1"
      autoStart={false}
      steamLobbyLink={null}
      lobbyId="session-1"
      lobbyMode="teamers"
      onReported={onReported}
    />
  ))
  uiMockState.selectedWinningTeam = 0
  flush()
  await user.click(await screen.findByRole('button', { name: 'Report result' }))
  await waitFor(() => expect(storeSpies.reportMatchResult).toHaveBeenCalledWith('match-1', 'player-2', 'A', undefined))
  expect(onReported).toHaveBeenCalledTimes(1)
})

test('hidden random reporting still requires actual leader assignments and passes them to the existing report service', async () => {
  const user = userEvent.setup()
  uiMockState.hiddenDraft = true
  uiMockState.draftState = createCompleteDraftState({ formatId: '2v2', picks: [] })
  render(() => (
    <DraftPage
      presentation="workspace"
      resultMode
      matchId="match-1"
      autoStart={false}
      steamLobbyLink={null}
      lobbyId="session-1"
      lobbyMode="teamers"
    />
  ))
  uiMockState.selectedWinningTeam = 1
  flush()
  expect(((await screen.findByRole('button', { name: 'Report result' })) as HTMLButtonElement).disabled).toBe(true)
  uiMockState.hiddenDraftLeaderSelections = [
    TEST_LEADER_IDS.abrahamLincoln,
    TEST_LEADER_IDS.johnCurtin,
    TEST_LEADER_IDS.saladinVizier,
    TEST_LEADER_IDS.montezuma,
  ]
  flush()
  await user.click(screen.getByRole('button', { name: 'Report result' }))
  await waitFor(() =>
    expect(storeSpies.reportMatchResult).toHaveBeenCalledWith('match-1', 'host-1', 'B', {
      'host-1': TEST_LEADER_IDS.abrahamLincoln,
      'player-3': TEST_LEADER_IDS.johnCurtin,
      'player-2': TEST_LEADER_IDS.saladinVizier,
      'player-4': TEST_LEADER_IDS.montezuma,
    }),
  )
})

test('a stale draft init cannot render another match or auto-start it on a new selected route', () => {
  uiMockState.draftState = createWaitingDraftState({ matchId: 'previous-match' })
  render(() => (
    <DraftPage
      presentation="workspace"
      matchId="next-match"
      autoStart
      steamLobbyLink={null}
      lobbyId="next-session"
      lobbyMode="teamers"
    />
  ))
  expect(screen.getByRole('status', { name: 'Joining the draft…' })).toBeTruthy()
  expect(screen.queryByText('Host Player')).toBeNull()
  expect(storeSpies.sendStart).not.toHaveBeenCalled()
})
