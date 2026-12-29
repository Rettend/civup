/** @jsxImportSource @solidjs/web */

import type { ActivityControllerContextValue, ActivityState } from '../src/client/activity/activity-context'
import { cleanup, screen } from '@solidjs/testing-library'
import { createSignal, flush, onSettled } from 'solid-js'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { renderUi as render } from './ui-fixtures'

const mounts = vi.hoisted(() => ({ draft: 0, overview: 0 }))

vi.mock('@solidjs/router', async original => ({
  ...(await original<typeof import('@solidjs/router')>()),
  useParams: () => ({ matchId: 'match-1' }),
}))
vi.mock('../src/client/pages/draft', () => ({
  DraftPage: (props: { matchId: string; reported?: boolean; steamLobbyLink: string | null }) => {
    onSettled(() => {
      mounts.draft += 1
    })
    return (
      <h1>
        Draft {props.matchId} {props.reported ? 'reported' : 'live'} {props.steamLobbyLink ?? 'no link'}
      </h1>
    )
  },
}))
vi.mock('../src/client/pages/lobby-overview', () => ({
  LobbyOverviewPage: (props: { options: unknown[]; busy: boolean }) => {
    onSettled(() => {
      mounts.overview += 1
    })
    return (
      <h1>
        Overview {props.options.length} {props.busy ? 'busy' : 'idle'}
      </h1>
    )
  },
}))
vi.mock('../src/client/components/StatusScreen', async original => ({
  ...(await original<typeof import('../src/client/components/StatusScreen')>()),
  CancelledMatchScreen: () => <h1>Cancelled</h1>,
}))
vi.mock('../src/client/activity/SelectedActivityChat', () => ({ SelectedActivityChat: () => null }))
vi.mock('../src/client/activity/SelectedActivityMatchActions', () => ({ SelectedActivityMatchActions: () => null }))

const { ActivityControllerContext } = await import('../src/client/activity/activity-context')
const { default: DraftActivityRoute } = await import('../src/client/activity/routes/DraftActivityRoute')
const { default: LobbyOverviewRoute } = await import('../src/client/activity/routes/LobbyOverviewRoute')

function authenticated(overrides: Partial<Extract<ActivityState, { status: 'authenticated' }>> = {}): ActivityState {
  return {
    status: 'authenticated',
    matchId: 'match-1',
    autoStart: false,
    steamLobbyLink: null,
    sessionAccessToken: null,
    lobbyId: 'lobby-1',
    lobbyMode: 'ffa',
    reported: false,
    ...overrides,
  }
}

function controller(state: () => ActivityState, targets: () => unknown[] = () => [], busy = () => false) {
  return {
    newFeaturesEnabled: () => false,
    selectedSession: () => null,
    canSwitchTargets: true,
    canResumeSelection: () => false,
    state,
    availableTargets: targets,
    pickerBusy: busy,
    pickerError: () => null,
    lastResolvedSelection: () => null,
    currentTargetKey: () => null,
    openOverview: () => {},
    openPractice: () => {},
    openAutosaveUpload: () => {},
    openAutosaveFolderUpload: () => {},
    openAutosaveCatalog: () => {},
    canViewAutosaveCatalog: () => false,
    canExportPlayerData: () => false,
    exportPlayerData: async () => {},
    playerDataExportState: () => ({ status: 'idle' }),
    handleTargetSelection: async () => {},
    restoreLastSelection: async () => {},
    transitionToDraft: () => {},
  } as unknown as ActivityControllerContextValue
}

afterEach(() => {
  cleanup()
  mounts.draft = 0
  mounts.overview = 0
})

describe('Activity routes keep their page mounted while the activity refreshes', () => {
  test('a refocus refresh or session message does not mount the draft again', () => {
    const [state, setState] = createSignal<ActivityState>(authenticated())
    render(() => (
      <ActivityControllerContext value={controller(state)}>
        <DraftActivityRoute />
      </ActivityControllerContext>
    ))
    const heading = screen.getByRole('heading', { name: 'Draft match-1 live no link' })
    expect(mounts.draft).toBe(1)

    // Showing the window again refreshes the launch snapshot, and the reconnected socket sends session state.
    // Both replace the state object with the same values.
    setState(authenticated())
    flush()
    setState({ ...state() })
    flush()
    setState(authenticated({ steamLobbyLink: 'steam://joinlobby/289070/example', reported: true }))
    flush()

    expect(mounts.draft).toBe(1)
    expect(heading.isConnected).toBe(true)
    expect(heading.textContent).toBe('Draft match-1 reported steam://joinlobby/289070/example')
  })

  test('switches away from the draft when the match is cancelled', () => {
    const [state, setState] = createSignal<ActivityState>(authenticated())
    render(() => (
      <ActivityControllerContext value={controller(state)}>
        <DraftActivityRoute />
      </ActivityControllerContext>
    ))
    setState(authenticated({ cancelled: true }))
    flush()
    expect(screen.queryByRole('heading', { name: /^Draft/ })).toBeNull()
    expect(screen.getByRole('heading', { name: 'Cancelled' })).toBeTruthy()
  })

  test('refreshing the lobby list does not mount the overview again', () => {
    const [state, setState] = createSignal<ActivityState>({ status: 'overview' })
    const [targets, setTargets] = createSignal<unknown[]>([])
    const [busy, setBusy] = createSignal(false)
    render(() => (
      <ActivityControllerContext value={controller(state, targets, busy)}>
        <LobbyOverviewRoute />
      </ActivityControllerContext>
    ))
    const heading = screen.getByRole('heading', { name: 'Overview 0 idle' })

    setState({ status: 'overview' })
    setTargets([{}, {}])
    setBusy(true)
    flush()

    expect(mounts.overview).toBe(1)
    expect(heading.isConnected).toBe(true)
    expect(heading.textContent).toBe('Overview 2 busy')
  })
})
