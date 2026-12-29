import type { SelectedMatch } from '../src/client/client/match-controller'
import type { CompanionState } from '../src/client/platform/companion'
import { createRouter } from '@solidjs/router'
import { cleanup, fireEvent, screen, within } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createCompleteDraftState, renderUi as render } from './ui-fixtures'
import '@testing-library/jest-dom/vitest'

const mocks = vi.hoisted(() => ({
  current: null as SelectedMatch | null,
  open: vi.fn(async () => {}),
  draftOwners: vi.fn(),
  desktop: true,
  invoke: vi.fn(),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }))
vi.mock('../src/client/platform/desktop-platform', () => ({ isDesktop: () => mocks.desktop, isEmbedded: () => false }))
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
const { CompletedDraft } = await import('../src/client/client/CompletedDraft')
const { initDraft, resetDraft } = await import('../src/client/stores/draft-store')
const { refreshCompanion, setCompanionVisibleSession } = await import('../src/client/platform/companion')
const { setAuthenticatedUser } = await import('../src/client/stores/user-store')
const { setConnectionStatus } = await import('../src/client/stores/connection-store')
const Router = createRouter({
  routes: [
    { path: '/match/:sessionId/:tab?', component: LiveMatchPage },
    { path: '/completed', component: () => <CompletedDraft sessionId="session-1" steamLobbyLink={null} /> },
  ],
})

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

let version = 5000
async function civ(game: Partial<CompanionState['game']>, rest: Partial<CompanionState> = {}) {
  const state = {
    preferences: { bridgeEnabled: true, record: true },
    captureOptions: { running: true, logging: true },
    association: null,
    ...rest,
    game: { version: ++version, enabled: true, connected: true, observationIntent: 'intent', ...game },
  } as CompanionState
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'companion_state') return state
    return command === 'live_pace' ? null : []
  })
  await refreshCompanion(undefined, true)
  flush()
}
const lobby = {
  sessionId: 'session-1',
  key: 'players',
  revision: 1,
  bound: true,
  editable: true,
  link: false,
  seats: [
    {
      lobbySlot: 0,
      place: 0,
      draftSeat: 0,
      team: 0,
      player: 'Aster',
      leader: 'Trajan',
      slot: 0,
      status: 'matched' as const,
    },
  ],
  differences: [],
}
function open() {
  window.history.replaceState({}, '', '/match/session-1/game')
  setCompanionVisibleSession('session-1', 'account-1')
  render(() => <Router />)
}

test('the desktop game page is the Civ lobby until the game starts, then the live pace', async () => {
  mocks.desktop = true
  await civ({ phase: 'lobby', lobbyAvailable: true, lobby })
  open()
  expect(screen.getByRole('button', { name: 'Apply' })).toBeVisible()
  expect(document.querySelector('.civ-checklist')).toBeNull()
  expect(document.querySelector('.match-pace')).toBeNull()
  expect(screen.queryByText('Game integration')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Check for updates' })).toBeNull()
  expect(screen.getByRole('link', { name: 'Report result' })).toBeVisible()

  await civ({ phase: 'game', lobbyAvailable: false, lobby: null })
  expect(screen.queryByRole('region', { name: 'Civ lobby' })).toBeNull()
  expect(document.querySelector('.match-pace')).toBeTruthy()
  expect(screen.getByRole('link', { name: 'Report result' })).toBeVisible()
})

test('one button opens the guide for the drafted leaders before and during the game', async () => {
  mocks.desktop = true
  setAuthenticatedUser({ userId: 'host-1', displayName: 'host-1', avatarUrl: null })
  await civ({ phase: 'lobby', lobbyAvailable: true, lobby })
  open()
  fireEvent.click(screen.getByRole('button', { name: 'Leader guide' }))
  const people = within(await screen.findByRole('group', { name: 'Leaders' })).getAllByRole('button')
  expect(people[0]).toHaveAttribute('aria-pressed', 'true')
  expect(people[0]).toHaveAccessibleName(/, You$/)
  expect(people.at(-1)).toHaveAccessibleName(/, Opponent$/)
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))

  await civ({ phase: 'game', lobbyAvailable: false, lobby: null })
  expect(within(document.querySelector('.match-pace')!).getByRole('button', { name: 'Leader guide' })).toBeVisible()
  expect(screen.getAllByRole('button', { name: 'Leader guide' })).toHaveLength(1)
})

test("a hidden draft never shows other players' leaders in the guide", async () => {
  mocks.desktop = true
  setAuthenticatedUser({ userId: 'host-1', displayName: 'host-1', avatarUrl: null })
  const hidden = (picks = createCompleteDraftState().picks) => {
    const state = createCompleteDraftState({ picks })
    initDraft(state, 'live', 'host-1', 0, null, 1, { bans: {}, picks: {} }, null, undefined, null, false, true)
    flush()
  }
  hidden()
  await civ({ phase: 'lobby', lobbyAvailable: true, lobby })
  open()
  fireEvent.click(screen.getByRole('button', { name: 'Leader guide' }))
  expect(await screen.findByRole('region', { name: 'Leader guide' })).toBeVisible()
  expect(screen.queryByRole('group', { name: 'Leaders' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  hidden([])
  expect(screen.queryByRole('button', { name: 'Leader guide' })).toBeNull()
  cleanup()

  hidden()
  window.history.replaceState({}, '', '/completed')
  render(() => <Router />)
  expect(screen.getByRole('heading', { name: 'Draft complete' })).toBeVisible()
  expect(document.querySelector('.completed-draft-art')).toBeNull()
})

test('without a Civ lobby the page keeps the players and says why', async () => {
  mocks.desktop = true
  await civ(
    { connected: false },
    { captureOptions: { running: false, logging: true } as CompanionState['captureOptions'] },
  )
  open()
  expect(screen.getByText('Civ is not running.')).toBeVisible()
  expect(document.querySelector('.civ-checklist')).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
})

test('a connection error appears once', async () => {
  mocks.desktop = true
  await civ({ error: { code: 'bridge_failed' } as CompanionState['game']['error'] })
  open()
  expect(screen.getAllByRole('alert')).toHaveLength(1)
})

test('the browser page has the players but no Civ lobby or pace', () => {
  mocks.desktop = false
  open()
  expect(document.querySelector('.civ-checklist')).toBeTruthy()
  expect(screen.queryByRole('region', { name: 'Civ lobby' })).toBeNull()
  expect(document.querySelector('.match-pace')).toBeNull()
})
