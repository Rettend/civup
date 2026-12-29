import type { SessionStateSnapshot } from '@civup/session'
import type { ParentProps } from 'solid-js'
import { createRouter } from '@solidjs/router'
import { cleanup, screen } from '@solidjs/testing-library'
import userEvent from '@testing-library/user-event'
import { flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createActiveDraftState, renderUi as render, TEST_LEADER_IDS } from './ui-fixtures'

const mocks = vi.hoisted(() => ({ selected: null as SessionStateSnapshot | null, reconnect: vi.fn(async () => {}) }))
vi.mock('../src/client/client/MatchProvider', () => ({
  useMatches: () => ({ selected: () => mocks.selected, reconnect: mocks.reconnect }),
}))
vi.mock('../src/client/client/account', () => ({ account: () => ({ accountId: 'account-1', playerId: 'host-1' }) }))

const { default: MatchMiniView } = await import('../src/client/client/MatchMiniView')
const { initDraft, resetDraft, updateDraft } = await import('../src/client/stores/draft-store')
const { gridOpen, setGridOpen } = await import('../src/client/stores/ui-store')
const { setConnectionStatus } = await import('../src/client/stores/connection-store')
const Router = createRouter({
  routes: [
    {
      path: '/',
      component: (props: ParentProps) => (
        <>
          <MatchMiniView />
          {props.children}
        </>
      ),
      children: [
        { path: '/', component: () => null },
        { path: '/match/:sessionId/:tab?', component: () => null },
      ],
    },
  ],
})

beforeEach(() => {
  window.history.replaceState({}, '', '/')
  localStorage.clear()
  mocks.selected = {
    session: {
      sessionId: 'session-1',
      matchId: 'match-1',
      phase: 'draft',
      mode: '1v1',
      hostId: 'host-1',
      version: 1,
      participantCount: 4,
      targetSize: 4,
      closed: false,
      createdAt: 1,
      updatedAt: 1,
    },
    roster: ['host-1', 'player-2', 'player-3', 'player-4'].map((playerId, slotIndex) => ({
      playerId,
      slotIndex,
      displayName: playerId,
      avatarUrl: null,
    })),
  }
  resetDraft()
  setGridOpen(false)
  setConnectionStatus('connected')
  flush()
})
afterEach(() => {
  cleanup()
  resetDraft()
  setGridOpen(false)
  flush()
  vi.useRealTimers()
})

function draft(deadline: number) {
  initDraft(createActiveDraftState(), 'live', 'host-1', 0, deadline, null, { bans: {}, picks: {} }, null)
  flush()
}

test('a remote pick updates the floating match card in place', () => {
  const state = createActiveDraftState({
    steps: [1, 0].map(seat => ({ action: 'pick', seats: [seat], count: 1, timer: 90 })),
  })
  initDraft(state, 'live', 'host-1', 0, null, null, { bans: {}, picks: {} }, null)
  render(() => <Router />)
  const rows = screen.getAllByRole('listitem')
  expect(rows).toHaveLength(4)
  const next = structuredClone(state)
  next.currentStepIndex = 1
  next.picks = [{ seatIndex: 1, civId: TEST_LEADER_IDS.abrahamLincoln, stepIndex: 0 }]
  updateDraft(next, 'live', 'host-1', [], null, null, { bans: {}, picks: {} }, null)
  flush()
  expect(rows.filter(row => !row.isConnected)).toHaveLength(0)
  expect(screen.getByAltText('Abraham Lincoln').closest('li')).toBe(rows[1])
})

test('mini view deadlines tick without socket updates and dispose their timer', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000)
  draft(61_000)
  const { unmount } = render(() => <Router />)
  expect(screen.getByLabelText('Time remaining').textContent).toBe('1:00')
  await vi.advanceTimersByTimeAsync(1_000)
  flush()
  expect(screen.getByLabelText('Time remaining').textContent).toBe('0:59')
  unmount()
  expect(vi.getTimerCount()).toBe(0)
})

test('Choose bans navigates to this match and opens the original grid without submitting anything', async () => {
  draft(Date.now() + 30_000)
  const user = userEvent.setup()
  render(() => <Router />)
  await user.click(screen.getByRole('button', { name: 'Choose bans' }))
  expect(window.location.pathname).toBe('/match/session-1/draft')
  expect(gridOpen()).toBe(true)
})

test('opening accepted results intentionally clears only the local view state', async () => {
  mocks.selected!.session.phase = 'reported'
  const user = userEvent.setup()
  render(() => <Router />)
  await user.click(screen.getByRole('button', { name: 'See results' }))
  expect(window.location.pathname).toBe('/results/match-1')
  expect(screen.queryByRole('button', { name: 'See results' })).toBeNull()
  expect(mocks.selected!.session.phase).toBe('reported')
  expect(mocks.selected!.session.version).toBe(1)
})

test('the mini view stays out of the way on the match page itself', () => {
  draft(Date.now() + 30_000)
  window.history.replaceState({}, '', '/match/session-1/game')
  render(() => <Router />)
  expect(screen.queryByRole('region', { name: 'Your match' })).toBeNull()
  expect(screen.queryByLabelText('Time remaining')).toBeNull()
})

test('collapsing keeps only the status pill and is remembered for the next start', async () => {
  draft(Date.now() + 30_000)
  const user = userEvent.setup()
  const first = render(() => <Router />)
  expect(screen.getAllByRole('listitem')).toHaveLength(4)
  await user.click(screen.getByRole('button', { name: 'Minimize' }))
  expect(screen.queryAllByRole('listitem')).toHaveLength(0)
  expect(screen.queryByRole('button', { name: 'Choose bans' })).toBeNull()
  expect(screen.getByLabelText('Time remaining')).toBeTruthy()
  first.unmount()

  render(() => <Router />)
  expect(screen.getByRole('button', { name: 'Expand' })).toBeTruthy()
  await user.click(screen.getByRole('button', { name: 'Expand' }))
  expect(screen.getByRole('button', { name: 'Choose bans' })).toBeTruthy()
  expect(localStorage.getItem('civup.mini-view')).toBe('expanded')
})
