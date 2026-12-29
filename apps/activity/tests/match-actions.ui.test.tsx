import type { MatchChangeControls, MatchChangeHistory, MatchChangeSnapshot } from '../src/client/client/match-changes'
import { cleanup, screen, waitFor } from '@solidjs/testing-library'
import userEvent from '@testing-library/user-event'
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ApiError } from '@civup/utils'
import { createCompleteDraftState, renderUi as render, TEST_LEADER_IDS } from './ui-fixtures'

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), identity: (() => null) as () => string | null }))
vi.mock('../src/client/lib/activity-request', () => ({ activityApiGet: mocks.get, activityApiPost: mocks.post }))
vi.mock('../src/client/client/account', () => ({
  account: () =>
    mocks.identity() ? { accountId: mocks.identity(), playerId: mocks.identity(), isModerator: true } : null,
}))
vi.mock('../src/client/platform/desktop-platform', () => ({ isEmbedded: () => false }))
vi.mock('../src/client/client/Link', () => ({
  A: (props: { href: string; children: unknown }) => <a href={props.href}>{props.children as string}</a>,
}))
const { MatchActions, MatchChanges } = await import('../src/client/client/MatchActions')
const { default: ModeratorTools } = await import('../src/client/client/ModeratorTools')
const { clearMatchChangeAttempts } = await import('../src/client/client/match-changes')
const { draftStore, initDraft, resetDraft } = await import('../src/client/stores/draft-store')
const { selectedLeader, togglePickSelection } = await import('../src/client/stores/ui-store')
let controls: MatchChangeControls
let state: MatchChangeSnapshot
let identity: (value: string | null) => void
const players = [
  { playerId: 'player-a', displayName: 'Alex' },
  { playerId: 'player-b', displayName: 'Blair' },
]
beforeEach(() => {
  const [currentIdentity, setIdentity] = createSignal<string | null>('player-a')
  mocks.identity = currentIdentity
  identity = setIdentity
  resetDraft()
  clearMatchChangeAttempts()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  controls = {
    revision: 3,
    version: 17,
    roster: ['player-a', 'player-b'],
    resultToken: 'server-token',
    phase: 'reported',
    hostId: 'player-a',
    pending: null,
    appModerator: false,
    canCorrect: true,
    canScrap: true,
    canSubstitute: false,
  }
  state = {
    match: { id: 'match-1', gameMode: '1v1', status: 'completed', createdAt: 1, completedAt: 2 },
    participants: players.map((player, team) => ({
      ...player,
      matchId: 'match-1',
      team,
      civId: team ? TEST_LEADER_IDS.saladinVizier : TEST_LEADER_IDS.abrahamLincoln,
      placement: team + 1,
    })),
  }
  mocks.get.mockReset().mockImplementation(async (path: string) => {
    if (path === '/api/match/match-1/changes') return structuredClone(controls)
    if (path === '/api/match/state/match-1') return structuredClone(state)
    if (path.endsWith('/history')) return { changes: [] }
    if (path === '/api/moderation/accounts')
      return { moderators: [{ accountId: 'account-b', name: 'Blair', playerId: 'player-b' }] }
    if (path.startsWith('/api/moderation/')) return { changes: [] }
    throw new ApiError('Not found', 404)
  })
  mocks.post.mockReset().mockResolvedValue({ ok: true, acceptedAt: 3, appliedAt: 4 })
})
afterEach(() => {
  cleanup()
  clearMatchChangeAttempts()
  resetDraft()
  flush()
  vi.restoreAllMocks()
})

test('anonymous public panels issue no private requests', async () => {
  identity(null)
  render(() => <MatchActions matchId="match-1" players={players} />)
  await Promise.resolve()
  expect(mocks.get).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: 'Correct result' })).toBeNull()
})

test('host corrections require a reason and use server tokens without touching the first-report endpoint', async () => {
  const user = userEvent.setup()
  const applied = vi.fn()
  render(() => <MatchActions matchId="match-1" players={players} onApplied={applied} />)
  await screen.findByRole('button', { name: 'Correct result' })
  expect(screen.getByRole('button', { name: 'Save change' }).matches(':disabled')).toBe(true)
  await user.click(screen.getByRole('button', { name: 'Blair' }))
  await user.type(screen.getByLabelText('Reason'), 'Correct winner')
  await user.click(screen.getByRole('button', { name: 'Save change' }))
  await waitFor(() =>
    expect(mocks.post).toHaveBeenCalledWith('/api/match/match-1/changes', {
      action: 'result',
      placements: 'B',
      requestId: expect.any(String),
      reason: 'Correct winner',
      expectedRevision: 3,
      expectedVersion: 17,
      expectedRoster: ['player-a', 'player-b'],
      expectedResult: 'server-token',
    }),
  )
  await screen.findByText('Change applied')
  expect(applied).toHaveBeenCalledTimes(1)
  expect(mocks.post.mock.calls.every(([path]) => !path.endsWith('/report'))).toBe(true)
})

test('ambiguous 503 freezes editing and retries the exact original body', async () => {
  const user = userEvent.setup()
  mocks.post.mockRejectedValueOnce(new ApiError('Unavailable', 503))
  render(() => <MatchActions matchId="match-1" players={players} />)
  await screen.findByRole('button', { name: 'Correct result' })
  await user.type(screen.getByLabelText('Reason'), 'Correct winner')
  await user.click(screen.getByRole('button', { name: 'Save change' }))
  const retry = await screen.findByRole('button', { name: 'Retry same change' })
  expect(screen.getByText(/Could not confirm this change/)).toBeTruthy()
  expect(screen.getByLabelText('Reason').closest('fieldset')?.hasAttribute('disabled')).toBe(true)
  const original = JSON.stringify(mocks.post.mock.calls[0]?.[1])
  await user.click(retry)
  await screen.findByText('Change applied')
  expect(JSON.stringify(mocks.post.mock.calls[1]?.[1])).toBe(original)
})

test('409 requires explicit review before a new submission, and revoked capabilities remove controls', async () => {
  const user = userEvent.setup()
  mocks.post.mockRejectedValueOnce(new ApiError('Match changed', 409))
  render(() => <MatchActions matchId="match-1" players={players} />)
  await screen.findByRole('button', { name: 'Correct result' })
  await user.type(screen.getByLabelText('Reason'), 'Correct winner')
  await user.click(screen.getByRole('button', { name: 'Save change' }))
  const review = await screen.findByRole('button', { name: 'Review latest match' })
  expect(screen.getByLabelText('Reason').closest('fieldset')?.hasAttribute('disabled')).toBe(true)
  await user.click(review)
  await waitFor(() => expect(screen.getByLabelText('Reason').closest('fieldset')?.hasAttribute('disabled')).toBe(false))
  controls.canCorrect = false
  controls.canScrap = false
  await user.click(screen.getByRole('button', { name: 'Refresh' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Correct result' })).toBeNull())
})

test('active substitutions use a linked profile ID and never need a guild or report permission', async () => {
  const user = userEvent.setup()
  controls.phase = 'active'
  controls.canCorrect = false
  controls.canSubstitute = true
  state.match.status = 'active'
  render(() => <MatchActions matchId="match-1" players={players} />)
  await screen.findByRole('button', { name: 'Replace player' })
  await user.selectOptions(screen.getByLabelText('Player to replace'), 'player-b')
  await user.type(screen.getByLabelText('New player'), '/p/player-c')
  await user.type(screen.getByLabelText('Reason'), 'Agreed replacement')
  await user.click(screen.getByRole('button', { name: 'Save change' }))
  expect(mocks.post).toHaveBeenCalledWith(
    '/api/match/match-1/changes',
    expect.objectContaining({ action: 'substitute', playerId: 'player-b', incomingPlayerId: 'player-c' }),
  )
})

test('draft details are read once however many names are shown', async () => {
  const draftData = JSON.stringify({ state: { seats: players } })
  state.match.draftData = draftData
  const parse = vi.spyOn(JSON, 'parse')
  render(() => <MatchActions matchId="match-1" />)
  await screen.findByRole('button', { name: 'Blair' })
  expect(screen.getByRole('button', { name: /Alex/ })).toBeTruthy()
  expect(parse.mock.calls.filter(([source]) => source === draftData)).toHaveLength(1)
})
test('a match without available changes shows no buttons', async () => {
  Object.assign(controls, { canCorrect: false, canScrap: false, phase: 'active' })
  render(() => <MatchActions matchId="match-1" players={players} />)
  await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(3))
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
  expect(screen.queryAllByRole('button')).toEqual([])
})

test('canonical phase changes refresh capabilities through the existing owner without polling or another socket', async () => {
  controls.canCorrect = false
  controls.phase = 'active'
  controls.canSubstitute = true
  const [version, setVersion] = createSignal('active:17')
  render(() => <MatchActions matchId="match-1" players={players} refreshKey={version()} />)
  await screen.findByRole('button', { name: 'Replace player' })
  expect(screen.queryByRole('button', { name: 'Correct result' })).toBeNull()
  controls.canCorrect = true
  controls.phase = 'reported'
  controls.canSubstitute = false
  setVersion('reported:18')
  flush()
  await screen.findByRole('button', { name: 'Correct result' })
  expect(mocks.get).toHaveBeenCalledTimes(6)
})

test('leader correction reuses leader cards without submitting the form or changing a different live draft', async () => {
  const user = userEvent.setup()
  const live = createCompleteDraftState({ matchId: 'other-match' })
  initDraft(live, 'live', 'player-a', 0, null, 1, { bans: {}, picks: {} }, null)
  togglePickSelection(TEST_LEADER_IDS.saladinVizier)
  flush()
  const previous = selectedLeader()
  render(() => <MatchActions matchId="match-1" players={players} />)
  await user.click(await screen.findByRole('button', { name: 'Correct leaders' }))
  await user.type(screen.getByLabelText('Search leaders'), 'Hammurabi')
  await user.click(screen.getByRole('button', { name: 'Hammurabi' }))
  expect(mocks.post).not.toHaveBeenCalled()
  expect(draftStore.state?.matchId).toBe('other-match')
  expect(selectedLeader()).toBe(previous)
  await user.type(screen.getByLabelText('Reason'), 'Correct leader')
  await user.click(screen.getByRole('button', { name: 'Save change' }))
  expect(mocks.post).toHaveBeenCalledWith(
    '/api/match/match-1/changes',
    expect.objectContaining({ action: 'leaders', leaderAssignments: { 'player-a': TEST_LEADER_IDS.hammurabi } }),
  )
})

test('history shows actual old/new leader, placement and RP values, including outgoing players, never scraps', () => {
  const before = structuredClone(state)
  const after = structuredClone(state)
  before.participants[0] = {
    ...before.participants[0]!,
    ratingSystem: 'rp',
    publicRatingBefore: 100,
    publicRatingAfter: 120,
    publicRatingReady: true,
  }
  after.participants[0] = {
    ...after.participants[0]!,
    civId: TEST_LEADER_IDS.hammurabi,
    placement: 2,
    ratingSystem: 'rp',
    publicRatingBefore: 100,
    publicRatingAfter: 90,
    publicRatingReady: true,
  }
  const change: MatchChangeHistory = {
    matchId: 'match-1',
    revision: 4,
    actorId: 'player-a',
    authority: 'host',
    action: 'leaders',
    reason: 'Corrected leader',
    acceptedAt: 3,
    appliedAt: 4,
    before,
    after,
  }
  render(() => (
    <MatchChanges
      changes={[change, { ...change, revision: 5, action: 'scrap', reason: 'Private scrap reason' }]}
      players={players}
    />
  ))
  expect(screen.getByText(/Abraham Lincoln → Hammurabi/)).toBeTruthy()
  expect(screen.getByText('1 → 2')).toBeTruthy()
  expect(screen.getByText('120 → 90')).toBeTruthy()
  expect(screen.queryByText('Private scrap reason')).toBeNull()
})

test('moderator page trusts the server gate, not a cached role, and does not read private audit when denied', async () => {
  mocks.get.mockRejectedValue(new ApiError('Forbidden', 403))
  render(() => <ModeratorTools />)
  await screen.findByText('Only CivUp moderators can open these tools.')
  expect(mocks.get.mock.calls.map(([path]) => path)).toEqual(['/api/moderation/accounts'])
  expect(screen.queryByRole('button', { name: 'Assign moderator' })).toBeNull()
})

test('moderator audit labels initial reports and terminal scraps with nullable actors', async () => {
  const changes: MatchChangeHistory[] = [
    {
      matchId: 'match-1',
      revision: 0,
      action: 'report',
      authority: 'participant',
      actorId: null,
      reason: 'Result reported.',
      acceptedAt: 2,
      appliedAt: 2,
      before: { status: 'active' },
      after: state,
    },
    {
      matchId: 'match-1',
      revision: 1,
      action: 'scrap',
      authority: 'maintenance',
      actorId: null,
      reason: 'Unreported match expired.',
      acceptedAt: 3,
      appliedAt: 3,
      before: state,
      after: { ...state, match: { ...state.match, status: 'cancelled' } },
    },
  ]
  const originalGet = mocks.get.getMockImplementation()!
  mocks.get.mockImplementation(async (path: string) =>
    path === '/api/moderation/matches/audit' ? Response.json({ changes }).json() : originalGet(path),
  )
  render(() => <ModeratorTools />)
  await screen.findByText('match-1 #0, Result reported')
  expect(screen.getByText('match-1 #1, Scrap match')).toBeTruthy()
  expect(document.querySelector('a[href="/p/null"]')).toBeNull()
})

test('a moderator service outage does not incorrectly say the account lacks permission', async () => {
  mocks.get.mockRejectedValue(new ApiError('Unavailable', 503))
  render(() => <ModeratorTools />)
  await screen.findByText('Could not load the moderator tools.')
  expect(screen.queryByText('Only CivUp moderators can open these tools.')).toBeNull()
})

test('moderator role revocation clears private audit and management controls', async () => {
  const user = userEvent.setup()
  mocks.get.mockImplementation(async (path: string) => {
    if (path === '/api/moderation/accounts')
      return { moderators: [{ accountId: 'account-b', name: 'Blair', playerId: 'player-b' }] }
    if (path.endsWith('/audit')) return { changes: [] }
    throw new ApiError('Forbidden', 403)
  })
  render(() => <ModeratorTools />)
  await screen.findByRole('button', { name: 'Assign moderator' })
  await user.type(screen.getByLabelText('Match'), 'match-1')
  mocks.get.mockRejectedValue(new ApiError('Forbidden', 403))
  await user.click(screen.getByRole('button', { name: 'Inspect match' }))
  await screen.findByText('Only CivUp moderators can open these tools.')
  expect(screen.queryByRole('button', { name: 'Assign moderator' })).toBeNull()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => {
    resolve = yes
  })
  return { promise, resolve }
}

test('an old moderator review cannot unlock a replacement account role action while it is saving', async () => {
  const user = userEvent.setup()
  mocks.post.mockRejectedValueOnce(new TypeError('Synthetic interruption'))
  render(() => <ModeratorTools />)
  await user.type(await screen.findByLabelText('CivUp account ID'), 'account-c')
  await user.type(screen.getByLabelText('Reason'), 'Assign moderator')
  await user.click(screen.getByRole('button', { name: 'Assign moderator' }))
  const review = await screen.findByRole('button', { name: 'Review current roles' })
  await waitFor(() => expect(review.hasAttribute('disabled')).toBe(false))
  const oldAudit = deferred<{ changes: [] }>()
  const reading = deferred<void>()
  let held = false
  mocks.get.mockImplementation(async (path: string) => {
    if (path === '/api/moderation/accounts') return { moderators: [] }
    if (path === '/api/moderation/accounts/audit' && !held) {
      held = true
      reading.resolve()
      return oldAudit.promise
    }
    return { changes: [] }
  })
  await user.click(review)
  await reading.promise
  identity('player-b')
  flush()
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Review current roles' })).toBeNull())
  const saving = deferred<{ ok: boolean }>()
  mocks.post.mockImplementationOnce(() => saving.promise)
  await user.type(await screen.findByLabelText('CivUp account ID'), 'account-d')
  await user.type(screen.getByLabelText('Reason'), 'Another assignment')
  await user.click(screen.getByRole('button', { name: 'Assign moderator' }))
  expect(mocks.post).toHaveBeenCalledTimes(2)
  oldAudit.resolve({ changes: [] })
  await oldAudit.promise
  await Promise.resolve()
  flush()
  expect(screen.getByRole('button', { name: 'Assign moderator' }).hasAttribute('disabled')).toBe(true)
  saving.resolve({ ok: true })
  await screen.findByText('Moderator role saved.')
})

test('a failed moderator review remains uncertain until the current account completes a successful read', async () => {
  const user = userEvent.setup()
  mocks.post.mockRejectedValueOnce(new TypeError('Synthetic interruption'))
  render(() => <ModeratorTools />)
  await user.type(await screen.findByLabelText('CivUp account ID'), 'account-c')
  await user.type(screen.getByLabelText('Reason'), 'Assign moderator')
  await user.click(screen.getByRole('button', { name: 'Assign moderator' }))
  const review = await screen.findByRole('button', { name: 'Review current roles' })
  await waitFor(() => expect(review.hasAttribute('disabled')).toBe(false))
  mocks.get.mockRejectedValue(new ApiError('Unavailable', 503))
  await user.click(review)
  await screen.findByText('Could not load the moderator tools.')
  expect(
    screen.getByText('Could not confirm the role change. Review the current roles before trying again.'),
  ).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Assign moderator' })).toBeNull()
  mocks.get.mockImplementation(async (path: string) =>
    path === '/api/moderation/accounts' ? { moderators: [] } : { changes: [] },
  )
  await user.click(screen.getByRole('button', { name: 'Review current roles' }))
  await screen.findByRole('button', { name: 'Assign moderator' })
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Review current roles' })).toBeNull())
})
