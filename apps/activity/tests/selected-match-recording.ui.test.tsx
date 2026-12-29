import type { RecordingApprovalBody } from '../src/client/client/game-recording-setup'
import type { MatchChangeControls, MatchChangeSnapshot } from '../src/client/client/match-changes'
import type { SessionStateSnapshot } from '@civup/session'
import { cleanup, screen, waitFor } from '@solidjs/testing-library'
import userEvent from '@testing-library/user-event'
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { installTestRecordingWebLocks } from './recording-journal-lock'
import { renderUi as render } from './ui-fixtures'

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))
vi.mock('../src/client/lib/activity-request', () => ({ activityApiGet: mocks.get, activityApiPost: mocks.post }))
vi.mock('../src/client/client/account', () => ({ account: () => null }))
vi.mock('../src/client/platform/desktop-platform', () => ({ isEmbedded: () => false }))
vi.mock('../src/client/client/Link', () => ({
  A: (props: { href: string; children: string }) => <a href={props.href}>{props.children}</a>,
}))
const { SelectedMatchActions } = await import('../src/client/client/SelectedMatchActions')
const { clearMatchChangeAttempts } = await import('../src/client/client/match-changes')
let locks: ReturnType<typeof installTestRecordingWebLocks>
let selected: SessionStateSnapshot
let owner: string | null
let controls: MatchChangeControls
let state: MatchChangeSnapshot

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return { promise, resolve }
}
function context(accountId = owner) {
  return {
    schemaVersion: 1,
    sessionId: selected.session.sessionId,
    sessionVersion: selected.session.version,
    accountId,
    playerId: 'player-a',
    expiresAt: Date.now() + 120000,
    status: 'awaiting-host',
    currentAttemptId: null,
    reason: 'not-confirmed',
  }
}
beforeEach(() => {
  locks = installTestRecordingWebLocks()
  localStorage.clear()
  clearMatchChangeAttempts()
  owner = 'account-a'
  selected = {
    session: {
      sessionId: 'session-a',
      matchId: 'match-a',
      hostId: 'player-a',
      version: 7,
      phase: 'active',
      mode: '1v1',
      participantCount: 2,
      targetSize: 2,
      closed: false,
      createdAt: 1,
      updatedAt: 2,
    },
    roster: [
      { playerId: 'player-a', displayName: 'Alex', avatarUrl: null, slotIndex: 0 },
      { playerId: 'player-b', displayName: 'Blair', avatarUrl: null, slotIndex: 1 },
    ],
    terminalPending: false,
  }
  controls = {
    revision: 0,
    version: 7,
    roster: ['player-a', 'player-b'],
    resultToken: 'active',
    phase: 'active',
    hostId: 'player-a',
    pending: null,
    appModerator: false,
    canCorrect: false,
    canScrap: true,
    canSubstitute: true,
  }
  state = {
    match: { id: 'match-a', gameMode: '1v1', status: 'active', createdAt: 1, completedAt: null },
    participants: [
      { matchId: 'match-a', playerId: 'player-a', team: 7, civId: null, placement: null },
      { matchId: 'match-a', playerId: 'player-b', team: null, civId: null, placement: null },
    ],
  }
  mocks.get.mockReset().mockImplementation(async (path: string) => {
    if (path.endsWith('/changes')) return structuredClone(controls)
    if (path.includes('/state/')) return structuredClone(state)
    if (path.endsWith('/history')) return { changes: [] }
    if (path.endsWith('/capture-context')) return context()
    throw new Error(`Unexpected request: ${path}`)
  })
  mocks.post.mockReset()
})
afterEach(() => {
  cleanup()
  locks.restore()
  clearMatchChangeAttempts()
  flush()
})

test.each([
  'version',
  'host',
  'roster',
  'match',
  'participant-match',
  'missing-team',
  'pending',
  'terminal',
  'reported',
  'nonparticipant',
  'anonymous',
])('does not start recording reads from an unaccepted %s snapshot', async mismatch => {
  let playerId: string | null = 'player-a'
  if (mismatch === 'version') controls.version--
  if (mismatch === 'host') controls.hostId = 'player-b'
  if (mismatch === 'roster') state.participants[1]!.playerId = 'player-c'
  if (mismatch === 'match') state.match.id = 'match-b'
  if (mismatch === 'participant-match') state.participants[1]!.matchId = 'match-b'
  if (mismatch === 'missing-team') Reflect.deleteProperty(state.participants[0]!, 'team')
  if (mismatch === 'pending') controls.pending = { revision: 1, action: 'substitute', acceptedAt: 3 }
  if (mismatch === 'terminal') selected.terminalPending = true
  if (mismatch === 'reported') {
    selected.session.phase = 'reported'
    controls.phase = 'reported'
    state.match.status = 'completed'
  }
  if (mismatch === 'nonparticipant') playerId = 'player-c'
  if (mismatch === 'anonymous') playerId = null
  render(() => <SelectedMatchActions selected={selected} playerId={playerId} accountId={owner} />)
  if (playerId) await screen.findByRole('button', { name: 'Replace player' })
  await Promise.resolve()
  flush()
  expect(screen.queryByRole('region', { name: 'Game recording' })).toBeNull()
  expect(mocks.get.mock.calls.some(([path]) => String(path).endsWith('/capture-context'))).toBe(false)
  if (!playerId) expect(mocks.get).not.toHaveBeenCalled()
  expect(mocks.post).not.toHaveBeenCalled()
})

test('same-player account replacement cannot reuse the previous accepted controls or late context', async () => {
  const oldContext = deferred<ReturnType<typeof context>>()
  const newState = deferred<MatchChangeSnapshot>()
  let reads = 0
  mocks.get.mockImplementation(async (path: string) => {
    if (path.endsWith('/changes')) return structuredClone(controls)
    if (path.includes('/state/')) return ++reads === 1 ? structuredClone(state) : newState.promise
    if (path.endsWith('/history')) return { changes: [] }
    if (path.endsWith('/capture-context')) return owner === 'account-a' ? oldContext.promise : context()
    throw new Error(`Unexpected request: ${path}`)
  })
  const [accountId, setAccountId] = createSignal(owner)
  render(() => <SelectedMatchActions selected={selected} playerId="player-a" accountId={accountId()} />)
  await waitFor(() =>
    expect(mocks.get.mock.calls.some(([path]) => String(path).endsWith('/capture-context'))).toBe(true),
  )
  owner = 'account-b'
  setAccountId(owner)
  flush()
  expect(screen.queryByRole('region', { name: 'Game recording' })).toBeNull()
  oldContext.resolve({ ...context('account-a') })
  await oldContext.promise
  flush()
  expect(screen.queryByRole('region', { name: 'Game recording' })).toBeNull()
  expect(mocks.get.mock.calls.filter(([path]) => String(path).endsWith('/capture-context'))).toHaveLength(1)
  newState.resolve(structuredClone(state))
  await screen.findByLabelText('Alex — Game slot')
  expect(mocks.get.mock.calls.filter(([path]) => String(path).endsWith('/capture-context'))).toHaveLength(2)
  expect(mocks.post).not.toHaveBeenCalled()
})

test.each(['account', 'selection', 'version', 'roster'])(
  'an explicit confirmation reply cannot approve a replaced %s view',
  async replacement => {
    const response = deferred<{ attempt: { id: string; command_key: string; session_version: number } }>()
    const approved = vi.fn()
    mocks.post.mockReturnValue(response.promise)
    const [view, setView] = createSignal({ selected, owner })
    render(() => (
      <SelectedMatchActions
        selected={view().selected}
        playerId="player-a"
        accountId={view().owner}
        onApproved={approved}
      />
    ))
    const user = userEvent.setup()
    await user.click(await screen.findByLabelText('Alex — Game slot'))
    await user.keyboard('{ArrowDown}{Enter}')
    await user.click(screen.getByLabelText('Blair — Game slot'))
    await user.keyboard('{End}{Enter}')
    await user.click(screen.getByRole('button', { name: 'Confirm players' }))
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1))
    const original = mocks.post.mock.calls[0]![1] as RecordingApprovalBody
    const saved = localStorage.getItem('civup.recording-setup.v1')
    expect(saved).toContain(original.commandKey)
    selected = structuredClone(selected)
    if (replacement === 'account') owner = 'account-b'
    if (replacement === 'selection') {
      selected.session.sessionId = 'session-b'
      selected.session.matchId = 'match-b'
    }
    if (replacement === 'version') selected.session.version++
    if (replacement === 'roster') selected.roster[1]!.playerId = 'player-c'
    setView({ selected, owner })
    flush()
    response.resolve({
      attempt: { id: 'old-attempt', command_key: original.commandKey, session_version: original.expectedVersion },
    })
    await response.promise
    await Promise.resolve()
    flush()
    expect(approved).not.toHaveBeenCalled()
    expect(screen.queryByText('Players confirmed for recording.')).toBeNull()
    expect(localStorage.getItem('civup.recording-setup.v1')).toBe(saved)
    expect(mocks.post).toHaveBeenCalledTimes(1)
  },
)
