import type { RecordingApprovalBody } from '../src/client/client/game-recording-setup'
import type { GameRecordingSetupProps } from '../src/client/client/GameRecordingSetup'
import { cleanup, screen, waitFor, within } from '@solidjs/testing-library'
import userEvent from '@testing-library/user-event'
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { installTestRecordingWebLocks } from './recording-journal-lock'
import { renderUi as render } from './ui-fixtures'

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))
vi.mock('../src/client/lib/activity-request', () => ({ activityApiGet: mocks.get, activityApiPost: mocks.post }))
const { GameRecordingSetup } = await import('../src/client/client/GameRecordingSetup')
const roster = [
  { playerId: 'player-a', displayName: 'Alex', team: 0 },
  { playerId: 'player-b', displayName: 'Blair', team: 1 },
]
const props = (): GameRecordingSetupProps => ({
  sessionId: 'session-a',
  hostId: 'player-a',
  version: 7,
  phase: 'active',
  roster: structuredClone(roster),
  currentPlayerId: 'player-a',
  accountId: null,
})
async function selectSlot(user: ReturnType<typeof userEvent.setup>, control: HTMLElement, slot: string) {
  vi.spyOn(control, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 220, 34))
  await user.click(control)
  await user.click(await screen.findByRole('option', { name: new RegExp(`^Game slot ${slot}(?: ·|$)`) }))
}
let value: GameRecordingSetupProps
let confirmed: boolean
let approvedBody: RecordingApprovalBody | null
let locks: ReturnType<typeof installTestRecordingWebLocks>
function context() {
  const base = {
    schemaVersion: 1,
    accountId: value.accountId,
    playerId: value.currentPlayerId,
    sessionId: value.sessionId,
    sessionVersion: value.version,
    expiresAt: Date.now() + 120000,
  }
  return confirmed
    ? {
        ...base,
        status: 'associated',
        matchId: 'match-a',
        attemptId: 'attempt-a',
        revision: 7,
        phase: 'active',
        settingsRevision: 1,
        settings: null,
        publication: 'public-after-match',
        slots: approvedBody!.slots.map(slot => ({
          slot: slot.slot,
          playerId: slot.playerId,
          team: roster.find(p => p.playerId === slot.playerId)!.team,
        })),
      }
    : { ...base, status: 'awaiting-host', currentAttemptId: null, reason: 'not-confirmed' }
}
beforeEach(() => {
  locks = installTestRecordingWebLocks()
  value = props()
  confirmed = false
  approvedBody = null
  vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.get.mockReset().mockImplementation(async () => context())
  mocks.post.mockReset().mockImplementation(async (_path: string, body: RecordingApprovalBody) => {
    approvedBody = structuredClone(body)
    confirmed = true
    return { attempt: { id: 'attempt-a', command_key: body.commandKey, session_version: body.expectedVersion } }
  })
})
afterEach(() => locks.restore())

test('host explicitly chooses actual game slots, not lobby order; hints do not select identities', async () => {
  const user = userEvent.setup()
  const approved = vi.fn()
  render(() => (
    <GameRecordingSetup
      {...value}
      observedSlots={[{ slot: 4, leader: 'Leader Four', human: true, team: 6 }]}
      onApproved={approved}
    />
  ))
  const alex = await screen.findByLabelText('Alex — Game slot')
  const blair = screen.getByLabelText('Blair — Game slot')
  expect(alex.textContent).toContain('Choose a slot')
  expect(blair.textContent).toContain('Choose a slot')
  expect(screen.getByRole('button', { name: 'Confirm players' }).matches(':disabled')).toBe(true)
  vi.spyOn(alex, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 220, 34))
  await user.click(alex)
  await user.click(await screen.findByRole('option', { name: 'Game slot 4 · Leader Four · Game team 6 · Human' }))
  await selectSlot(user, blair, '4')
  expect(screen.getByRole('button', { name: 'Confirm players' }).matches(':disabled')).toBe(true)
  await selectSlot(user, blair, '61')
  await user.click(screen.getByRole('button', { name: 'Confirm players' }))
  await screen.findByText('Players confirmed for recording.')
  expect(mocks.post).toHaveBeenCalledWith(
    '/api/games/session-a/attempts',
    expect.objectContaining({
      expectedVersion: 7,
      slots: [
        { slot: 4, playerId: 'player-a' },
        { slot: 61, playerId: 'player-b' },
      ],
    }),
  )
  expect(approved).toHaveBeenCalledTimes(1)
  expect(screen.getByText('Alex — Game slot 4')).toBeTruthy()
  expect(screen.getByText('Blair — Game slot 61')).toBeTruthy()
  await user.click(await screen.findByRole('button', { name: 'Change players' }))
  expect(screen.getByLabelText('Alex — Game slot').textContent).toContain('Game slot 4')
  expect(screen.getByLabelText('Blair — Game slot').textContent).toContain('Game slot 61')
})

test('nonhost sees the host next step without disabled host controls or recording gates on play', async () => {
  value.currentPlayerId = 'player-b'
  render(() => <GameRecordingSetup {...value} />)
  await screen.findByText(/the host can confirm their game slots/)
  expect(screen.queryByRole('button', { name: 'Confirm players' })).toBeNull()
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(mocks.post).not.toHaveBeenCalled()
})

test('confirmed nonhosts see the approved mapping; discovering it never pairs a game', async () => {
  value.currentPlayerId = 'player-b'
  confirmed = true
  approvedBody = {
    expectedVersion: 7,
    commandKey: 'earlier-confirmation',
    slots: [
      { slot: 4, playerId: 'player-a' },
      { slot: 61, playerId: 'player-b' },
    ],
  }
  const approved = vi.fn()
  render(() => <GameRecordingSetup {...value} onApproved={approved} />)
  await screen.findByText('Players confirmed for recording.')
  expect(screen.getByText('Alex — Game slot 4')).toBeTruthy()
  expect(screen.getByText('Blair — Game slot 61')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Confirm players' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Change players' })).toBeNull()
  expect(mocks.post).not.toHaveBeenCalled()
  expect(approved).not.toHaveBeenCalled()
})

test('anonymous and completed mounts perform no private setup reads', async () => {
  value.currentPlayerId = null
  const [current, setCurrent] = createSignal(value)
  render(() => <GameRecordingSetup {...current()} />)
  flush()
  setCurrent({ ...props(), phase: 'reported' })
  flush()
  await Promise.resolve()
  expect(mocks.get).not.toHaveBeenCalled()
  expect(screen.queryByRole('region', { name: 'Game recording' })).toBeNull()
})

test('remount after a lost response shows original mapping and retries the immutable intent', async () => {
  const user = userEvent.setup()
  const approved = vi.fn()
  mocks.post.mockImplementationOnce(async (_path: string, body: RecordingApprovalBody) => {
    approvedBody = structuredClone(body)
    confirmed = true
    throw new TypeError('Synthetic response lost')
  })
  render(() => <GameRecordingSetup {...value} onApproved={approved} />)
  await selectSlot(user, await screen.findByLabelText('Alex — Game slot'), '0')
  await selectSlot(user, screen.getByLabelText('Blair — Game slot'), '9')
  await user.click(screen.getByRole('button', { name: 'Confirm players' }))
  await screen.findByRole('button', { name: 'Retry confirmation' })
  const original = JSON.stringify(mocks.post.mock.calls[0]![1])
  cleanup()
  value.version++
  render(() => <GameRecordingSetup {...value} onApproved={approved} />)
  await screen.findByRole('button', { name: 'Retry confirmation' })
  expect(approved).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: 'Confirm players' })).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Retry confirmation' }))
  await waitFor(() => expect(approved).toHaveBeenCalledTimes(1))
  expect(JSON.stringify(mocks.post.mock.calls[1]![1])).toBe(original)
})

test('identity and session replacement cannot receive a late confirmation callback or another mapping', async () => {
  const user = userEvent.setup()
  const approved = vi.fn()
  let resolve!: (value: unknown) => void
  mocks.post.mockImplementationOnce(
    () =>
      new Promise(done => {
        resolve = done
      }),
  )
  const [current, setCurrent] = createSignal(value)
  render(() => <GameRecordingSetup {...current()} onApproved={approved} />)
  await selectSlot(user, await screen.findByLabelText('Alex — Game slot'), '4')
  await selectSlot(user, screen.getByLabelText('Blair — Game slot'), '61')
  await user.click(screen.getByRole('button', { name: 'Confirm players' }))
  const body = mocks.post.mock.calls[0]![1] as RecordingApprovalBody
  value = {
    ...props(),
    sessionId: 'session-b',
    accountId: 'account-b',
    currentPlayerId: 'player-b',
    hostId: 'player-b',
  }
  setCurrent(value)
  flush()
  await waitFor(() => expect(mocks.get).toHaveBeenLastCalledWith('/api/games/session-b/capture-context'))
  resolve({ attempt: { id: 'attempt-a', command_key: body.commandKey, session_version: 7 } })
  await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm players' }).matches(':disabled')).toBe(true))
  expect(approved).not.toHaveBeenCalled()
  expect(screen.getByLabelText('Alex — Game slot').textContent).toContain('Choose a slot')
  expect(screen.getByLabelText('Blair — Game slot').textContent).toContain('Choose a slot')
})

const journalKey = 'civup.recording-setup.v1'
function earlierEntries(count: number, accountId: string | null = null) {
  return Array.from({ length: count }, (_, index) => ({
    scope: JSON.stringify([accountId, 'player-a', `earlier-${index}`]),
    json: JSON.stringify({
      expectedVersion: 7,
      commandKey: `earlier-command-${index}`,
      slots: [
        { slot: 0, playerId: 'player-a' },
        { slot: 1, playerId: 'player-b' },
      ],
    }),
    players: [{ ...roster[0]!, displayName: `Earlier Alex ${index}` }, roster[1]!],
    status: 'retry',
  }))
}

test('a full journal exposes explicit earlier-match checks and local retirement so the next match can confirm', async () => {
  const user = userEvent.setup()
  localStorage.setItem(journalKey, JSON.stringify(earlierEntries(16)))
  mocks.get.mockImplementation(async (path: string) =>
    path.startsWith('/api/sessions/')
      ? { session: { sessionId: path.split('/').at(-1), phase: 'reported', hostId: 'player-a', version: 9 } }
      : context(),
  )
  render(() => <GameRecordingSetup {...value} />)
  await selectSlot(user, await screen.findByLabelText('Alex — Game slot'), '0')
  await selectSlot(user, screen.getByLabelText('Blair — Game slot'), '1')
  await user.click(screen.getByRole('button', { name: 'Confirm players' }))
  await screen.findByText('Could not save your confirmation for retries.')
  expect(mocks.post).not.toHaveBeenCalled()
  const reads = mocks.get.mock.calls.length
  await user.click(screen.getByRole('button', { name: 'Review saved retries' }))
  expect(mocks.get).toHaveBeenCalledTimes(reads)
  const row = screen.getByText('Earlier Alex 0, Blair').closest('li')!
  expect(within(row).queryByRole('button', { name: 'Stop saving this retry' })).toBeNull()
  await user.click(within(row).getByRole('button', { name: 'Check match' }))
  await screen.findByText('This match ended or has a different host. You can remove its saved retry from this device.')
  expect(screen.getByText(/It does not cancel the match or remove recordings/)).toBeTruthy()
  await user.click(
    within(screen.getByText('Earlier Alex 0, Blair').closest('li')!).getByRole('button', {
      name: 'Stop saving this retry',
    }),
  )
  expect(screen.queryByText('Earlier Alex 0, Blair')).toBeNull()
  expect(JSON.parse(localStorage.getItem(journalKey)!)).toHaveLength(15)
  await user.click(screen.getByRole('button', { name: 'Confirm players' }))
  await screen.findByText('Players confirmed for recording.')
  expect(mocks.post).toHaveBeenCalledTimes(1)
})

test('foreign-owned capacity reports the owner restriction without exposing names or removal controls', async () => {
  const user = userEvent.setup()
  localStorage.setItem(journalKey, JSON.stringify(earlierEntries(16, 'account-other')))
  render(() => <GameRecordingSetup {...value} />)
  await screen.findByLabelText('Alex — Game slot')
  await user.click(screen.getByRole('button', { name: 'Review saved retries' }))
  await screen.findByText(
    'Some saved retries belong to another player or account. Use the same sign-in that saved them to manage them.',
  )
  expect(screen.queryByText('Earlier Alex 0, Blair')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Stop saving this retry' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Check match' })).toBeNull()
  expect(JSON.parse(localStorage.getItem(journalKey)!)).toHaveLength(16)
})

test('missing origin-wide locks disable recording writes without disabling manual play or status reads', async () => {
  Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined })
  render(() => <GameRecordingSetup {...value} />)
  await screen.findByText(
    'Recording confirmations cannot be saved safely in this browser. You can still play and report results.',
  )
  await screen.findByLabelText('Alex — Game slot')
  expect(screen.getByRole('button', { name: 'Confirm players' }).matches(':disabled')).toBe(true)
  expect(screen.getByRole('alert')).toHaveTextContent('You can still play and report results.')
  expect(mocks.get).toHaveBeenCalledTimes(1)
  expect(mocks.post).not.toHaveBeenCalled()
  expect(localStorage.getItem(journalKey)).toBeNull()
})

test('a local retirement waits visibly for the origin lock without changing the saved entry early', async () => {
  const user = userEvent.setup()
  const saved = JSON.stringify(earlierEntries(1))
  localStorage.setItem(journalKey, saved)
  mocks.get.mockImplementation(async (path: string) =>
    path.startsWith('/api/sessions/')
      ? { session: { sessionId: 'earlier-0', hostId: 'player-a', phase: 'reported', version: 9 } }
      : context(),
  )
  render(() => <GameRecordingSetup {...value} />)
  await user.click(await screen.findByRole('button', { name: 'Review saved retries' }))
  await user.click(screen.getByRole('button', { name: 'Check match' }))
  const remove = await screen.findByRole('button', { name: 'Stop saving this retry' })
  const release = locks.pause()
  await user.click(remove)
  expect(localStorage.getItem(journalKey)).toBe(saved)
  expect(screen.getByRole('button', { name: 'Check match' }).matches(':disabled')).toBe(true)
  expect(screen.queryByRole('button', { name: 'Stop saving this retry' })).toBeNull()
  expect(mocks.post).not.toHaveBeenCalled()
  release()
  await waitFor(() => expect(screen.queryByText('Earlier Alex 0, Blair')).toBeNull())
  expect(JSON.parse(localStorage.getItem(journalKey)!)).toEqual([])
})
