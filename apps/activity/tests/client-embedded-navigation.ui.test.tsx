import type { ParentProps } from 'solid-js'
import { screen } from '@solidjs/testing-library'
import userEvent from '@testing-library/user-event'
import { expect, test, vi } from 'vitest'
import { api } from '@civup/utils'
import { renderUi as render } from './ui-fixtures'

const mocks = vi.hoisted(() => ({ get: vi.fn(), mounts: 0 }))
vi.mock('../src/client/client/ScoutingProvider', () => import('./scouting-off'))
vi.mock('../src/client/lib/activity-request', () => ({ activityApiGet: mocks.get, activityApiPost: vi.fn() }))
vi.mock('../src/client/client/account', () => ({ account: () => null }))
vi.mock('../src/client/components/ui/UiScaleController', () => ({ UiScaleController: () => null }))
vi.mock('../src/client/activity/ActivityShell', async () => {
  const { configureClientPlatform } = await import('../src/client/platform/runtime')
  const { ActivityControllerContext } = await import('../src/client/activity/activity-context')
  return {
    default: (props: ParentProps) => {
      mocks.mounts++
      configureClientPlatform('discord-embedded', 'token')
      return (
        <ActivityControllerContext value={{ selectedSession: () => null } as any}>
          <section aria-label="Embedded Activity">{props.children}</section>
        </ActivityControllerContext>
      )
    },
  }
})
vi.mock('../src/client/activity/routes/ActivityIndexRoute', async () => {
  const { useNavigate } = await import('@solidjs/router')
  return {
    default: () => {
      const navigate = useNavigate()
      return <button onClick={() => navigate('/match/match-1')}>Open match</button>
    },
  }
})
vi.mock('../src/client/client/ClientShell', () => ({ default: () => <h1>Unexpected standalone shell</h1> }))
vi.mock('../src/client/client/LiveMatchPage', () => ({ default: () => <h1>Unexpected standalone match</h1> }))
vi.mock('../src/client/client/MatchPage', async () => {
  const { MatchActions } = await import('../src/client/client/MatchActions')
  return { MatchPageView: () => <MatchActions matchId="match-1" /> }
})

test('embedded navigation without frame_id keeps the Activity route and its Discord identity for match controls', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ enabled: true })
  window.history.replaceState({}, '', '/?frame_id=synthetic-frame')
  const { setAuthenticatedUser } = await import('../src/client/stores/user-store')
  setAuthenticatedUser({ userId: 'player-a', displayName: 'Alex', avatarUrl: null })
  mocks.get.mockImplementation(async (path: string) => {
    if (path.endsWith('/changes')) {
      return {
        revision: 1,
        version: 3,
        roster: ['player-a'],
        resultToken: 'token',
        phase: 'reported',
        hostId: 'player-a',
        pending: null,
        appModerator: false,
        canCorrect: true,
        canScrap: true,
        canSubstitute: false,
      }
    }
    if (path.endsWith('/history')) return { changes: [] }
    return {
      match: { id: 'match-1', gameMode: 'ffa', status: 'completed', createdAt: 1, completedAt: 2 },
      participants: [{ matchId: 'match-1', playerId: 'player-a', team: null, civId: null, placement: 1 }],
    }
  })
  const { default: App } = await import('../src/client/App')
  await Promise.all([
    import('../src/client/activity/ActivityShell'),
    import('../src/client/activity/routes/ActivityIndexRoute'),
    import('../src/client/client/MatchPage'),
  ])
  const user = userEvent.setup()
  render(() => <App />)
  await user.click(await screen.findByRole('button', { name: 'Open match' }))
  await screen.findByRole('button', { name: 'Correct result' })
  expect(window.location.search).toBe('')
  expect(mocks.mounts).toBe(1)
  expect(screen.getByLabelText('Embedded Activity')).toBeTruthy()
  expect(screen.queryByRole('heading', { name: /Unexpected standalone/ })).toBeNull()
  expect(mocks.get).toHaveBeenCalledWith('/api/match/match-1/changes')
}, 15_000)
