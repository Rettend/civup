import type { SelectedMatch } from '../src/client/client/match-controller'
import { createRouter } from '@solidjs/router'
import { cleanup, screen } from '@solidjs/testing-library'
import userEvent from '@testing-library/user-event'
import { flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createCompleteDraftState, renderUi as render } from './ui-fixtures'
import '@testing-library/jest-dom/vitest'

const mocks = vi.hoisted(() => ({
  current: null as SelectedMatch | null,
  open: vi.fn(async () => {}),
  draftOwners: vi.fn(),
}))
vi.mock('../src/client/client/MatchProvider', () => ({
  useMatches: () => ({
    selected: () => mocks.current,
    open: mocks.open,
    busy: () => false,
    signInRequired: () => false,
    failed: () => false,
    voiceSelection: () => false,
    autoStart: () => false,
    isMember: () => true,
  }),
}))
vi.mock('../src/client/client/account', () => ({
  account: () => ({ playerId: 'host-1', accountId: 'account-1', isModerator: false }),
}))
vi.mock('../src/client/client/VoiceProvider', () => ({ useVoice: () => null }))
vi.mock('../src/client/client/MatchSignIn', () => ({ MatchSignIn: () => null }))
vi.mock('../src/client/pages/draft', () => ({
  DraftPage: (props: { resultMode?: boolean }) => {
    mocks.draftOwners()
    return <div data-testid={props.resultMode ? 'initial-result' : 'draft-board'} />
  },
}))
vi.mock('../src/client/client/SelectedMatchActions', () => ({
  SelectedMatchActions: () => <div data-testid="match-controls" />,
}))
vi.mock('../src/client/client/MatchChat', () => ({
  MatchChat: (props: { readOnly?: boolean }) => (
    <div data-testid="match-chat" data-readonly={String(!!props.readOnly)} />
  ),
}))

const { default: LiveMatchPage } = await import('../src/client/client/LiveMatchPage')
const { initDraft, resetDraft } = await import('../src/client/stores/draft-store')
const { setConnectionStatus } = await import('../src/client/stores/connection-store')
const Router = createRouter({ routes: [{ path: '/match/:sessionId/:tab?', component: LiveMatchPage }] })

beforeEach(() => {
  mocks.open.mockClear()
  mocks.draftOwners.mockClear()
  mocks.current = {
    session: {
      sessionId: 'session-1',
      matchId: 'match-1',
      phase: 'active',
      mode: '1v1',
      hostId: 'host-1',
      version: 3,
      participantCount: 4,
      targetSize: 4,
      closed: false,
      createdAt: 1,
      updatedAt: 3,
    },
    roster: ['host-1', 'player-2', 'player-3', 'player-4'].map((playerId, slotIndex) => ({
      playerId,
      slotIndex,
      displayName: playerId,
      avatarUrl: null,
    })),
    lobby: null,
    socketPath: '/session-1',
    sessionAccessToken: null,
  }
  initDraft(createCompleteDraftState(), 'live', 'host-1', 0, null, 1, { bans: {}, picks: {} }, null)
  setConnectionStatus('connected')
  flush()
})
afterEach(() => {
  cleanup()
  resetDraft()
  flush()
})

test('explicit tabs are exclusive during active setup and do not reopen the selected-session transport', async () => {
  window.history.replaceState({}, '', '/match/session-1')
  const user = userEvent.setup()
  render(() => <Router />)
  expect(screen.getAllByTestId('match-controls')).toHaveLength(1)
  expect(screen.getAllByTestId('match-chat')).toHaveLength(1)
  expect(screen.getByTestId('draft-board')).not.toBeVisible()
  expect(screen.queryByTestId('initial-result')).toBeNull()
  await user.click(screen.getByRole('link', { name: 'Draft' }))
  expect(screen.getByTestId('draft-board')).toBeTruthy()
  expect(screen.queryByTestId('match-controls')).toBeNull()
  expect(screen.queryByTestId('match-chat')).toBeNull()
  await user.click(screen.getByRole('link', { name: 'Result' }))
  expect(screen.getByTestId('initial-result')).toBeTruthy()
  expect(screen.queryByTestId('draft-board')).toBeNull()
  expect(screen.queryByTestId('match-controls')).toBeNull()
  expect(mocks.open).toHaveBeenCalledTimes(1)
  expect(mocks.draftOwners).toHaveBeenCalledTimes(1)
})

test('a pending terminal command never mounts an initial-report editor', () => {
  mocks.current!.terminalPending = true
  window.history.replaceState({}, '', '/match/session-1/result')
  render(() => <Router />)
  expect(screen.queryByTestId('initial-result')).toBeNull()
  expect(screen.getByText('Saving the match')).toBeTruthy()
})

test('the Game tab does not offer hosting or match controls before the draft finishes', () => {
  mocks.current!.session.phase = 'draft'
  window.history.replaceState({}, '', '/match/session-1/game')
  render(() => <Router />)
  expect(screen.queryByTestId('match-controls')).toBeNull()
  expect(screen.getByTestId('match-chat')).toBeVisible()
  expect(screen.getByRole('link', { name: 'View draft' }).getAttribute('href')).toBe('/match/session-1/draft')
})

test('cancelled matches retain a read-only chat', () => {
  mocks.current!.session.phase = 'cancelled'
  window.history.replaceState({}, '', '/match/session-1')
  render(() => <Router />)
  expect(screen.getByTestId('match-chat')).toBeVisible()
  expect(screen.queryByTestId('match-controls')).toBeNull()
  expect(screen.getByTestId('match-chat').getAttribute('data-readonly')).toBe('true')
})
