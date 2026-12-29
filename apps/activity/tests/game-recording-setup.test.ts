import type {
  RecordingApprovalBody,
  RecordingSetupApi,
  RecordingSetupScope,
  RecordingJournalLock,
} from '../src/client/client/game-recording-setup'
import type { AssociatedGameCaptureContext, GameCaptureContext } from '@civup/session/game-archive'
import { createRoot, flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ApiError } from '@civup/utils'
import {
  completeRecordingSlots,
  createGameRecordingSetupController,
  RECORDING_SETUP_JOURNAL,
  RECORDING_SETUP_LOCK,
} from '../src/client/client/game-recording-setup'
import { createTestRecordingJournalLock, installTestRecordingWebLocks } from './recording-journal-lock'

const disposers: (() => void)[] = []
let shared = createTestRecordingJournalLock()
beforeEach(() => {
  shared = createTestRecordingJournalLock()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  disposers.splice(0).forEach(dispose => dispose())
  vi.restoreAllMocks()
})
const players = [
  { playerId: 'player-a', displayName: 'Alex', team: 0 },
  { playerId: 'player-b', displayName: 'Blair', team: 1 },
]
const slots = [
  { slot: 4, playerId: 'player-a' },
  { slot: 61, playerId: 'player-b' },
]
function scope(overrides: Partial<RecordingSetupScope> = {}): RecordingSetupScope {
  return {
    sessionId: 'session-a',
    hostId: 'player-a',
    version: 7,
    phase: 'active',
    roster: structuredClone(players),
    currentPlayerId: 'player-a',
    accountId: 'account-a',
    ...overrides,
  }
}
function awaiting(bound = scope(), predecessor: string | null = null): GameCaptureContext {
  return {
    schemaVersion: 1,
    status: 'awaiting-host',
    reason: predecessor ? 'settings-changed' : 'not-confirmed',
    currentAttemptId: predecessor,
    accountId: bound.accountId,
    playerId: bound.currentPlayerId!,
    sessionId: bound.sessionId,
    sessionVersion: bound.version,
    expiresAt: Date.now() + 120000,
  }
}
function associated(bound = scope(), attemptId = 'attempt-a', revision = 7): AssociatedGameCaptureContext {
  return {
    ...awaiting(bound),
    status: 'associated',
    matchId: 'match-a',
    attemptId,
    revision,
    settingsRevision: 1,
    phase: 'active',
    slots: slots.map(slot => ({ ...slot, team: bound.roster.find(p => p.playerId === slot.playerId)!.team })),
    settings: null,
    publication: 'public-after-match',
  } as AssociatedGameCaptureContext
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (value: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
function make(
  api: RecordingSetupApi,
  onApproved = vi.fn(),
  storage?: Pick<Storage, 'getItem' | 'setItem'>,
  journalLock: RecordingJournalLock | null = shared.lock,
  prepareApproval?: () => Promise<(context: AssociatedGameCaptureContext) => void | Promise<void>>,
  seatLeaders?: (after: number, slots: number[]) => Promise<string[] | null>,
) {
  return createRoot(dispose => {
    const controller = createGameRecordingSetupController(api, {
      onApproved,
      storage,
      prepareApproval,
      seatLeaders,
      ...(journalLock ? { journalLock } : {}),
    })
    disposers.push(() => {
      controller.dispose()
      dispose()
    })
    return controller
  })
}
function harness(bound = scope()) {
  let context = awaiting(bound)
  const onApproved = vi.fn()
  const api: RecordingSetupApi = {
    get: vi.fn(async () => structuredClone(context)) as RecordingSetupApi['get'],
    post: vi.fn(async (_path, body: RecordingApprovalBody) => {
      const saved = JSON.parse(localStorage.getItem(RECORDING_SETUP_JOURNAL)!)
      expect(saved[0].json).toBe(JSON.stringify(body))
      context = associated(bound, 'attempt-a', body.expectedVersion)
      return { attempt: { id: 'attempt-a', command_key: body.commandKey, session_version: body.expectedVersion } }
    }) as RecordingSetupApi['post'],
  }
  return {
    api,
    controller: make(api, onApproved),
    onApproved,
    setContext: (value: GameCaptureContext) => {
      context = value
    },
  }
}

test('explicit native follow-up is captured before journal/HTTP awaits and never sampled at success', async () => {
  const h = harness()
  const old = vi.fn(),
    newer = vi.fn(),
    capture = deferred<(context: AssociatedGameCaptureContext) => void>()
  let current = old
  const controller = make(h.api, vi.fn(), undefined, shared.lock, () => {
    const original = current
    return capture.promise.then(() => original)
  })
  await controller.bind(scope())
  expect(old).not.toHaveBeenCalled()
  const pending = controller.submit(slots)
  current = newer
  expect(h.api.post).not.toHaveBeenCalled()
  capture.resolve(newer)
  await pending
  expect(old).toHaveBeenCalledOnce()
  expect(newer).not.toHaveBeenCalled()
  expect(controller.status()).toBe('confirmed')
})

test('the confirmation carries the leaders read from the game, and a retry repeats them', async () => {
  const h = harness()
  h.setContext({ ...awaiting(), saveWindow: { after: 100, before: null } } as GameCaptureContext)
  const seatLeaders = vi.fn(async () => ['LEADER_SYNTHETIC_B', 'LEADER_SYNTHETIC_A'])
  const controller = make(h.api, vi.fn(), undefined, shared.lock, undefined, seatLeaders)
  await controller.bind(scope())
  vi.mocked(h.api.post).mockRejectedValueOnce(new TypeError('Synthetic lost response'))
  await controller.submit([...slots].reverse())
  await controller.retry()
  const [first, retried] = vi.mocked(h.api.post).mock.calls.map(call => call[1] as RecordingApprovalBody)
  const sorted = [...slots].sort((a, b) => a.slot - b.slot)
  expect(seatLeaders).toHaveBeenCalledOnce()
  expect(seatLeaders).toHaveBeenCalledWith(
    100,
    sorted.map(slot => slot.slot),
  )
  expect(first!.slots).toEqual([
    { ...sorted[0]!, leader: 'LEADER_SYNTHETIC_B' },
    { ...sorted[1]!, leader: 'LEADER_SYNTHETIC_A' },
  ])
  expect(retried).toEqual(first)
})

test('account replacement while native approval preparation is queued sends no old confirmation', async () => {
  const h = harness(),
    capture = deferred<(context: AssociatedGameCaptureContext) => void>()
  const controller = make(h.api, vi.fn(), undefined, shared.lock, () => capture.promise)
  await controller.bind(scope())
  const pending = controller.submit(slots)
  await controller.bind(scope({ accountId: 'account-b' }))
  const followUp = vi.fn()
  capture.resolve(followUp)
  await pending
  expect(h.api.post).not.toHaveBeenCalled()
  expect(followUp).not.toHaveBeenCalled()
})

test.each([null, 'account-a'])(
  'explicit complete host approval persists first and supports Activity or Gau (%s)',
  async accountId => {
    const bound = scope({ accountId })
    const h = harness(bound)
    await h.controller.bind(bound)
    expect(h.api.post).not.toHaveBeenCalled()
    expect(h.onApproved).not.toHaveBeenCalled()
    await h.controller.submit(slots)
    expect(h.api.post).toHaveBeenCalledWith('/api/games/session-a/attempts', {
      expectedVersion: 7,
      commandKey: expect.any(String),
      slots,
    })
    expect(h.controller.status()).toBe('confirmed')
    expect(h.onApproved).toHaveBeenCalledWith(
      expect.objectContaining({
        attemptId: 'attempt-a',
        slots: [
          { slot: 4, playerId: 'player-a', team: 0 },
          { slot: 61, playerId: 'player-b', team: 1 },
        ],
      }),
    )
    expect(JSON.parse(localStorage.getItem(RECORDING_SETUP_JOURNAL)!)).toEqual([])
  },
)

test('lost response and reload keep the same exact intent after the canonical version changes', async () => {
  const h = harness()
  vi.mocked(h.api.post).mockRejectedValueOnce(new TypeError('Synthetic lost response'))
  await h.controller.bind(scope())
  const selected = structuredClone(slots)
  await h.controller.submit(selected)
  const original = JSON.stringify(vi.mocked(h.api.post).mock.calls[0]![1])
  selected[0]!.slot = 20
  h.controller.pendingBody()!.slots[0]!.slot = 21
  h.controller.dispose()
  const nextScope = scope({ version: 8 })
  h.setContext(associated(nextScope))
  const reloaded = make(h.api, h.onApproved)
  await reloaded.bind(nextScope)
  expect(reloaded.status()).toBe('retry')
  expect(h.onApproved).not.toHaveBeenCalled()
  await reloaded.submit([{ slot: 20, playerId: 'player-a' }, slots[1]!])
  expect(h.api.post).toHaveBeenCalledTimes(1)
  vi.mocked(h.api.post).mockImplementationOnce((async (_path, body) => ({
    attempt: { id: 'attempt-a', command_key: (body as RecordingApprovalBody).commandKey, session_version: 7 },
  })) as RecordingSetupApi['post'])
  await reloaded.retry()
  expect(JSON.stringify(vi.mocked(h.api.post).mock.calls[1]![1])).toBe(original)
  expect(reloaded.status()).toBe('confirmed')
  expect(h.onApproved).toHaveBeenCalledTimes(1)
})

test('lost response followed by settings change keeps old retry reachable; 409 requires fresh explicit review', async () => {
  const h = harness()
  vi.mocked(h.api.post).mockRejectedValueOnce(new TypeError('Synthetic lost response'))
  await h.controller.bind(scope())
  await h.controller.submit(slots)
  const original = JSON.stringify(vi.mocked(h.api.post).mock.calls[0]![1])
  const changed = scope({ version: 8 })
  h.setContext(awaiting(changed, 'attempt-a'))
  await h.controller.bind(changed)
  vi.mocked(h.api.post).mockRejectedValueOnce(new ApiError('The game players changed.', 409))
  await h.controller.retry()
  expect(JSON.stringify(vi.mocked(h.api.post).mock.calls[1]![1])).toBe(original)
  expect(h.controller.status()).toBe('review')
  await h.controller.submit(slots)
  expect(h.api.post).toHaveBeenCalledTimes(2)
  vi.mocked(h.api.get).mockRejectedValueOnce(new TypeError('Synthetic refresh failure'))
  await h.controller.review()
  expect(h.controller.status()).toBe('review')
  await h.controller.review()
  expect(h.controller.status()).toBe('editing')
  vi.mocked(h.api.post).mockRejectedValueOnce(new TypeError('Synthetic second lost response'))
  await h.controller.submit(slots)
  const replacement = vi.mocked(h.api.post).mock.calls[2]![1] as RecordingApprovalBody
  expect(replacement).toMatchObject({ expectedVersion: 8, previousAttemptId: 'attempt-a', slots })
  expect(replacement.commandKey).not.toBe(JSON.parse(original).commandKey)
})

test.each([
  { accountId: 'account-b' },
  { currentPlayerId: 'player-b', hostId: 'player-b', accountId: 'account-b' },
  { sessionId: 'session-b' },
  { version: 8 },
  { roster: [players[0]!, { ...players[1]!, team: 2 }] },
])('late submission cannot replace another identity/session/version/roster form: %j', async replacement => {
  const h = harness()
  const pending = deferred<{ attempt: { id: string; command_key: string; session_version: number } }>()
  vi.mocked(h.api.post).mockImplementationOnce(() => pending.promise)
  await h.controller.bind(scope())
  const sending = h.controller.submit(slots)
  await vi.waitFor(() => expect(h.api.post).toHaveBeenCalledTimes(1))
  const body = vi.mocked(h.api.post).mock.calls[0]![1] as RecordingApprovalBody
  const next = scope(replacement)
  h.setContext(awaiting(next))
  await h.controller.bind(next)
  pending.resolve({ attempt: { id: 'attempt-a', command_key: body.commandKey, session_version: 7 } })
  await sending
  expect(h.onApproved).not.toHaveBeenCalled()
  expect(h.controller.context()).toMatchObject({
    status: 'awaiting-host',
    sessionId: next.sessionId,
    sessionVersion: next.version,
    accountId: next.accountId,
  })
  expect(h.controller.busy()).toBe(false)
  // Stale replies keep the original durable request; a later exact retry recovers its receipt.
  const entries = JSON.parse(localStorage.getItem(RECORDING_SETUP_JOURNAL)!)
  expect(entries[0].json).toBe(JSON.stringify(body))
  expect(entries[0].acceptedAttemptId).toBeUndefined()
})

test('late discovery is fenced and account/session scopes restore only their own intent', async () => {
  const h = harness()
  const old = deferred<GameCaptureContext>()
  vi.mocked(h.api.get).mockImplementationOnce(() => old.promise)
  const first = h.controller.bind(scope())
  const next = scope({ sessionId: 'session-b', accountId: 'account-b' })
  h.setContext(awaiting(next))
  await h.controller.bind(next)
  old.resolve(associated())
  await first
  expect(h.controller.context()).toMatchObject({
    sessionId: 'session-b',
    accountId: 'account-b',
    status: 'awaiting-host',
  })
  vi.mocked(h.api.post).mockRejectedValueOnce(new TypeError('Synthetic loss'))
  await h.controller.submit(slots)
  h.setContext(awaiting())
  await h.controller.bind(scope())
  expect(h.controller.pendingBody()).toBeNull()
  h.setContext(awaiting(next))
  await h.controller.bind(next)
  expect(h.controller.status()).toBe('retry')
})

test.each(['attempt', 'revision', 'slots', 'team', 'identity', 'receipt'])(
  'unrelated approval %s cannot trigger desktop association',
  async mismatch => {
    const h = harness()
    await h.controller.bind(scope())
    vi.mocked(h.api.post).mockImplementationOnce((async (_path, body) => {
      const value = associated()
      if (mismatch === 'attempt') value.attemptId = 'attempt-other'
      if (mismatch === 'revision') value.revision++
      if (mismatch === 'slots') value.slots = [{ ...value.slots[0]!, slot: 3 }, value.slots[1]!]
      if (mismatch === 'team') value.slots[0]!.team = 9
      if (mismatch === 'identity') value.accountId = 'account-other'
      h.setContext(value)
      return {
        attempt: {
          id: 'attempt-a',
          command_key: mismatch === 'receipt' ? 'other-command' : (body as RecordingApprovalBody).commandKey,
          session_version: 7,
        },
      }
    }) as RecordingSetupApi['post'])
    await h.controller.submit(slots)
    expect(['review', 'retry']).toContain(h.controller.status())
    expect(h.controller.pendingBody()).not.toBeNull()
    expect(h.onApproved).not.toHaveBeenCalled()
  },
)

test('callback failure does not undo successful server approval or resend it', async () => {
  const h = harness()
  h.onApproved.mockRejectedValueOnce(new Error('Synthetic companion failure'))
  await h.controller.bind(scope())
  await h.controller.submit(slots)
  expect(h.controller.status()).toBe('confirmed')
  expect(h.controller.callbackFailed()).toBe(true)
  expect(h.controller.pendingBody()).toBeNull()
  await h.controller.retry()
  expect(h.api.post).toHaveBeenCalledTimes(1)
})

test('nonhosts, incomplete/duplicate/out-of-range slots, older metadata and wrong context identity cannot approve', async () => {
  const h = harness()
  await h.controller.bind(scope())
  for (const choices of [
    [],
    [slots[0]!],
    [slots[0]!, { ...slots[1]!, slot: 4 }],
    [{ ...slots[0]!, slot: -1 }, slots[1]!],
    [{ ...slots[0]!, slot: 62 }, slots[1]!],
    [{ ...slots[0]!, slot: 0.5 }, slots[1]!],
  ])
    await h.controller.submit(choices)
  expect(completeRecordingSlots(players, slots)).toBe(true)
  const old = awaiting()
  if (old.status === 'awaiting-host') delete old.currentAttemptId
  h.setContext(old)
  await h.controller.load()
  await h.controller.submit(slots)
  h.setContext({ ...awaiting(), accountId: 'wrong-account' })
  await h.controller.load()
  expect(h.controller.loadFailed()).toBe(true)
  const guest = scope({ currentPlayerId: 'player-b' })
  h.setContext(awaiting(guest))
  await h.controller.bind(guest)
  await h.controller.submit(slots)
  expect(h.api.post).not.toHaveBeenCalled()
  expect(h.controller.context()?.status).toBe('awaiting-host')
  const reads = vi.mocked(h.api.get).mock.calls.length
  await h.controller.bind(scope({ currentPlayerId: null }))
  await h.controller.bind(scope({ phase: 'reported' }))
  expect(h.api.get).toHaveBeenCalledTimes(reads)
})

test('failed durable storage prevents any POST; unresolved journal entries are bounded and never evicted', async () => {
  const h = harness()
  const unavailable = make(h.api, vi.fn(), {
    getItem: () => null,
    setItem: () => {
      throw new Error('Synthetic quota failure')
    },
  })
  await unavailable.bind(scope())
  await unavailable.submit(slots)
  expect(unavailable.storageFailed()).toBe(true)
  expect(h.api.post).not.toHaveBeenCalled()
  vi.mocked(h.api.post).mockRejectedValue(new TypeError('Synthetic loss'))
  for (let index = 0; index < 16; index++) {
    const bound = scope({ sessionId: `session-${index}` })
    h.setContext(awaiting(bound))
    await h.controller.bind(bound)
    await h.controller.submit(slots)
  }
  const saved = localStorage.getItem(RECORDING_SETUP_JOURNAL)
  const full = scope({ sessionId: 'session-overflow' })
  h.setContext(awaiting(full))
  await h.controller.bind(full)
  await h.controller.submit(slots)
  expect(h.controller.storageFailed()).toBe(true)
  expect(h.api.post).toHaveBeenCalledTimes(16)
  expect(localStorage.getItem(RECORDING_SETUP_JOURNAL)).toBe(saved)
})

test('viewing confirmation as a nonhost does not require local journal access', async () => {
  const bound = scope({ currentPlayerId: 'player-b' })
  const h = harness(bound)
  const guest = make(h.api, h.onApproved, {
    getItem: () => {
      throw new Error('Synthetic blocked storage')
    },
    setItem: () => {
      throw new Error('Unexpected journal write')
    },
  })
  await guest.bind(bound)
  expect(guest.context()?.status).toBe('awaiting-host')
  expect(guest.storageFailed()).toBe(false)
  await guest.submit(slots)
  expect(h.api.post).not.toHaveBeenCalled()
})

function savedConfirmation(sessionId: string, accountId: string | null = 'account-a', playerId = 'player-a') {
  return {
    scope: JSON.stringify([accountId, playerId, sessionId]),
    json: JSON.stringify({ expectedVersion: 7, commandKey: `saved-${sessionId}`, slots }),
    players: structuredClone(players),
    status: 'retry' as const,
  }
}
const savedState = (sessionId: string, phase = 'reported', hostId = 'player-a') => ({
  session: { sessionId, hostId, phase, version: 9 },
})

test('16 ended or transferred confirmations can be explicitly retired locally, allowing the 17th match to confirm', async () => {
  const h = harness()
  const entries = Array.from({ length: 16 }, (_, index) => savedConfirmation(`earlier-${index}`))
  localStorage.setItem(RECORDING_SETUP_JOURNAL, JSON.stringify(entries))
  await h.controller.bind(scope())
  await h.controller.submit(slots)
  expect(h.controller.storageFailed()).toBe(true)
  expect(h.api.post).not.toHaveBeenCalled()
  const reads = vi.mocked(h.api.get).mock.calls.length
  h.controller.openRecovery()
  flush()
  expect(h.api.get).toHaveBeenCalledTimes(reads)
  expect(h.controller.earlierConfirmations()).toHaveLength(16)
  vi.mocked(h.api.get).mockImplementation((async path => {
    const id = path.split('/').at(-1)!
    if (path.startsWith('/api/sessions/')) {
      const index = Number(id.split('-').at(-1))
      return savedState(
        id,
        index % 3 === 0 ? 'reported' : index % 3 === 1 ? 'cancelled' : 'active',
        index % 3 === 2 ? 'player-b' : 'player-a',
      )
    }
    return h.controller.context()
  }) as RecordingSetupApi['get'])
  for (const entry of entries) {
    await h.controller.checkEarlier(entry.scope)
    expect(h.controller.earlierConfirmations().find(value => value.key === entry.scope)?.state).toBe('retired')
    await h.controller.retireEarlier(entry.scope)
    flush()
  }
  expect(JSON.parse(localStorage.getItem(RECORDING_SETUP_JOURNAL)!)).toEqual([])
  expect(h.controller.storageFailed()).toBe(false)
  expect(h.api.post).not.toHaveBeenCalled()
  vi.mocked(h.api.get).mockResolvedValue(associated())
  await h.controller.submit(slots)
  expect(h.api.post).toHaveBeenCalledTimes(1)
  expect(h.controller.status()).toBe('confirmed')
})

test('a known active-host retry and the currently selected match retain the exact original intent', async () => {
  const h = harness()
  const earlier = savedConfirmation('earlier-active')
  const current = savedConfirmation('session-a')
  const json = JSON.stringify([earlier, current])
  localStorage.setItem(RECORDING_SETUP_JOURNAL, json)
  await h.controller.bind(scope())
  h.controller.openRecovery()
  flush()
  expect(h.controller.earlierConfirmations()).toHaveLength(1)
  vi.mocked(h.api.get).mockResolvedValueOnce(savedState('earlier-active', 'active'))
  await h.controller.checkEarlier(earlier.scope)
  await h.controller.retireEarlier(earlier.scope)
  await h.controller.retireEarlier(current.scope)
  expect(localStorage.getItem(RECORDING_SETUP_JOURNAL)).toBe(json)
  vi.mocked(h.api.get).mockRejectedValueOnce(new ApiError('Synthetic lost permission', 403))
  await h.controller.checkEarlier(earlier.scope)
  expect(h.controller.earlierConfirmations()[0]!.state).toBe('active')
  await h.controller.retireEarlier(earlier.scope)
  expect(localStorage.getItem(RECORDING_SETUP_JOURNAL)).toBe(json)
  expect(h.controller.pendingBody()!.commandKey).toBe('saved-session-a')
})

test('unknown earlier state requires deliberate owner-local disposition and never retires the current match', async () => {
  const h = harness()
  const old = savedConfirmation('earlier-unknown')
  const current = savedConfirmation('session-a')
  localStorage.setItem(RECORDING_SETUP_JOURNAL, JSON.stringify([old, current]))
  await h.controller.bind(scope())
  h.controller.openRecovery()
  flush()
  await h.controller.retireEarlier(old.scope)
  expect(JSON.parse(localStorage.getItem(RECORDING_SETUP_JOURNAL)!)).toHaveLength(2)
  vi.mocked(h.api.get).mockRejectedValueOnce(new ApiError('Synthetic inaccessible match', 403))
  await h.controller.checkEarlier(old.scope)
  expect(h.controller.earlierConfirmations()[0]!.state).toBe('unknown')
  expect(JSON.parse(localStorage.getItem(RECORDING_SETUP_JOURNAL)!)).toHaveLength(2)
  await h.controller.retireEarlier(old.scope)
  expect(JSON.parse(localStorage.getItem(RECORDING_SETUP_JOURNAL)!)).toEqual([current])
  expect(h.controller.pendingBody()!.commandKey).toBe('saved-session-a')
  expect(h.api.post).not.toHaveBeenCalled()
})

test('other account/player entries cannot be viewed or removed, even when all 16 slots belong to them', async () => {
  const h = harness()
  const entries = Array.from({ length: 16 }, (_, index) =>
    savedConfirmation(
      `foreign-${index}`,
      index % 2 ? 'account-other' : 'account-a',
      index % 2 ? 'player-a' : 'player-other',
    ),
  )
  const json = JSON.stringify(entries)
  localStorage.setItem(RECORDING_SETUP_JOURNAL, json)
  await h.controller.bind(scope())
  await h.controller.submit(slots)
  h.controller.openRecovery()
  flush()
  expect(h.controller.earlierConfirmations()).toEqual([])
  expect(h.controller.foreignConfirmations()).toBe(true)
  for (const entry of entries) {
    await h.controller.checkEarlier(entry.scope)
    await h.controller.retireEarlier(entry.scope)
  }
  expect(localStorage.getItem(RECORDING_SETUP_JOURNAL)).toBe(json)
  expect(h.api.post).not.toHaveBeenCalled()
})

test.each([{ accountId: 'account-other' }, { currentPlayerId: 'player-b' }, { sessionId: 'session-other' }])(
  'stale recovery replies cannot remove entries after scope replacement: %j',
  async replacement => {
    const h = harness()
    const entry = savedConfirmation('earlier')
    const json = JSON.stringify([entry])
    localStorage.setItem(RECORDING_SETUP_JOURNAL, json)
    await h.controller.bind(scope())
    h.controller.openRecovery()
    flush()
    const pending = deferred<unknown>()
    vi.mocked(h.api.get).mockImplementationOnce((() => pending.promise) as RecordingSetupApi['get'])
    const checking = h.controller.checkEarlier(entry.scope)
    const next = scope(replacement)
    h.setContext(awaiting(next))
    await h.controller.bind(next)
    pending.resolve(savedState('earlier'))
    await checking
    await h.controller.retireEarlier(entry.scope)
    expect(localStorage.getItem(RECORDING_SETUP_JOURNAL)).toBe(json)
    expect(h.controller.earlierConfirmations()).toEqual([])
  },
)

test.each(['command', 'receipt'])(
  'local retirement checks full intent identity, including a changed %s',
  async replacement => {
    const h = harness()
    const entry = savedConfirmation('earlier')
    localStorage.setItem(RECORDING_SETUP_JOURNAL, JSON.stringify([entry]))
    await h.controller.bind(scope())
    h.controller.openRecovery()
    flush()
    const pending = deferred<unknown>()
    vi.mocked(h.api.get).mockImplementationOnce((() => pending.promise) as RecordingSetupApi['get'])
    const checking = h.controller.checkEarlier(entry.scope)
    const changed = {
      ...entry,
      ...(replacement === 'command'
        ? { json: entry.json.replace('saved-earlier', 'replacement-command') }
        : { acceptedAttemptId: 'accepted-after-check-started' }),
    }
    const json = JSON.stringify([changed])
    localStorage.setItem(RECORDING_SETUP_JOURNAL, json)
    pending.resolve(savedState('earlier'))
    await checking
    await h.controller.retireEarlier(entry.scope)
    flush()
    expect(localStorage.getItem(RECORDING_SETUP_JOURNAL)).toBe(json)
    expect(h.controller.recoveryFailed()).toBe(true)
  },
)

test('failed retirement persistence retains the entry and prevents a new confirmation POST', async () => {
  const h = harness()
  const entry = savedConfirmation('earlier')
  const json = JSON.stringify([entry])
  localStorage.setItem(RECORDING_SETUP_JOURNAL, json)
  const controller = make(h.api, h.onApproved, {
    getItem: key => localStorage.getItem(key),
    setItem: () => {
      throw new Error('Synthetic quota failure')
    },
  })
  await controller.bind(scope())
  controller.openRecovery()
  flush()
  vi.mocked(h.api.get).mockResolvedValueOnce(savedState('earlier'))
  await controller.checkEarlier(entry.scope)
  await controller.retireEarlier(entry.scope)
  flush()
  expect(controller.recoveryFailed()).toBe(true)
  expect(controller.storageFailed()).toBe(true)
  expect(localStorage.getItem(RECORDING_SETUP_JOURNAL)).toBe(json)
  expect(controller.earlierConfirmations()).toHaveLength(1)
  await controller.submit(slots)
  expect(h.api.post).not.toHaveBeenCalled()
})

test('a late approval reply cannot resurrect an explicitly retired earlier local retry', async () => {
  const h = harness()
  const pending = deferred<unknown>()
  vi.mocked(h.api.post).mockImplementationOnce((() => pending.promise) as RecordingSetupApi['post'])
  await h.controller.bind(scope())
  const sending = h.controller.submit(slots)
  await vi.waitFor(() => expect(h.api.post).toHaveBeenCalledTimes(1))
  const body = vi.mocked(h.api.post).mock.calls[0]![1] as RecordingApprovalBody
  const next = scope({ sessionId: 'session-next' })
  h.setContext(awaiting(next))
  await h.controller.bind(next)
  h.controller.openRecovery()
  flush()
  const entry = h.controller.earlierConfirmations()[0]!
  vi.mocked(h.api.get).mockResolvedValueOnce(savedState('session-a'))
  await h.controller.checkEarlier(entry.key)
  await h.controller.retireEarlier(entry.key)
  expect(JSON.parse(localStorage.getItem(RECORDING_SETUP_JOURNAL)!)).toEqual([])
  pending.resolve({ attempt: { id: 'attempt-a', command_key: body.commandKey, session_version: 7 } })
  await sending
  expect(JSON.parse(localStorage.getItem(RECORDING_SETUP_JOURNAL)!)).toEqual([])
  expect(h.onApproved).not.toHaveBeenCalled()
})

test('the local removal write boundary also checks receipt identity after a competing journal update', async () => {
  const h = harness()
  const entry = savedConfirmation('earlier')
  const replacement = { ...entry, acceptedAttemptId: 'new-receipt-at-write-boundary' }
  let armed = false
  let reads = 0
  localStorage.setItem(RECORDING_SETUP_JOURNAL, JSON.stringify([entry]))
  const controller = make(h.api, h.onApproved, {
    getItem: key => {
      if (armed && ++reads === 2) localStorage.setItem(key, JSON.stringify([replacement]))
      return localStorage.getItem(key)
    },
    setItem: (key, value) => localStorage.setItem(key, value),
  })
  await controller.bind(scope())
  controller.openRecovery()
  flush()
  vi.mocked(h.api.get).mockResolvedValueOnce(savedState('earlier'))
  await controller.checkEarlier(entry.scope)
  armed = true
  await controller.retireEarlier(entry.scope)
  flush()
  expect(JSON.parse(localStorage.getItem(RECORDING_SETUP_JOURNAL)!)).toEqual([replacement])
  expect(controller.recoveryFailed()).toBe(true)
})

test('an older mounted form cannot resend an intent explicitly removed by another owned view', async () => {
  const h = harness()
  vi.mocked(h.api.post).mockRejectedValueOnce(new TypeError('Synthetic lost response'))
  await h.controller.bind(scope())
  await h.controller.submit(slots)
  const next = scope({ sessionId: 'session-next' })
  h.setContext(awaiting(next))
  const recovery = make(h.api)
  await recovery.bind(next)
  recovery.openRecovery()
  flush()
  const entry = recovery.earlierConfirmations()[0]!
  vi.mocked(h.api.get).mockResolvedValueOnce(savedState('session-a'))
  await recovery.checkEarlier(entry.key)
  await recovery.retireEarlier(entry.key)
  await h.controller.retry()
  expect(h.api.post).toHaveBeenCalledTimes(1)
  expect(JSON.parse(localStorage.getItem(RECORDING_SETUP_JOURNAL)!)).toEqual([])
})

function pendingApi(bound: RecordingSetupScope): RecordingSetupApi {
  return {
    get: vi.fn(async () => awaiting(bound)) as RecordingSetupApi['get'],
    post: vi.fn(async () => {
      expect(shared.held()).toBe(false)
      throw new TypeError('Synthetic lost response')
    }) as RecordingSetupApi['post'],
  }
}

test('two independent controllers serialize overlapping origin-wide writes and preserve other owners', async () => {
  const foreign = savedConfirmation('foreign', 'account-foreign', 'player-foreign')
  localStorage.setItem(RECORDING_SETUP_JOURNAL, JSON.stringify([foreign]))
  const aScope = scope()
  const bScope = scope({ sessionId: 'session-b', accountId: 'account-b' })
  const aApi = pendingApi(aScope),
    bApi = pendingApi(bScope)
  const a = make(aApi),
    b = make(bApi)
  await Promise.all([a.bind(aScope), b.bind(bScope)])
  const release = shared.pause()
  const first = a.submit(slots),
    second = b.submit(slots)
  expect(JSON.parse(localStorage.getItem(RECORDING_SETUP_JOURNAL)!)).toEqual([foreign])
  release()
  await Promise.all([first, second])
  const entries = JSON.parse(localStorage.getItem(RECORDING_SETUP_JOURNAL)!)
  expect(entries).toHaveLength(3)
  expect(entries).toContainEqual(foreign)
  expect(entries.map((entry: { scope: string }) => JSON.parse(entry.scope)[2]).sort()).toEqual([
    'foreign',
    'session-a',
    'session-b',
  ])
  expect(aApi.post).toHaveBeenCalledTimes(1)
  expect(bApi.post).toHaveBeenCalledTimes(1)
  expect(new Set(shared.names)).toEqual(new Set([RECORDING_SETUP_LOCK]))
})

test('overlapping same-scope submissions cannot overwrite the first saved intent or POST the losing body', async () => {
  const aApi = pendingApi(scope()),
    bApi = pendingApi(scope())
  const a = make(aApi),
    b = make(bApi)
  await Promise.all([a.bind(scope()), b.bind(scope())])
  const release = shared.pause()
  const first = a.submit(slots),
    second = b.submit([
      { slot: 5, playerId: 'player-a' },
      { slot: 60, playerId: 'player-b' },
    ])
  release()
  await Promise.all([first, second])
  expect(aApi.post).toHaveBeenCalledTimes(1)
  expect(bApi.post).not.toHaveBeenCalled()
  const entries = JSON.parse(localStorage.getItem(RECORDING_SETUP_JOURNAL)!)
  expect(entries).toHaveLength(1)
  expect(entries[0].json).toBe(JSON.stringify(vi.mocked(aApi.post).mock.calls[0]![1]))
  expect(b.storageFailed()).toBe(true)
})

test('a competing controller queued after another read cannot be overwritten by that writer', async () => {
  const earlier = savedConfirmation('earlier-a')
  let journal = JSON.stringify([earlier])
  const bScope = scope({ sessionId: 'current-b' }),
    cScope = scope({ sessionId: 'other-tab-c' })
  const bApi = pendingApi(bScope),
    cApi = pendingApi(cScope)
  let interleaved = false
  let competing: Promise<void> | undefined
  let c!: ReturnType<typeof make>
  const store = {
    getItem: () => journal,
    setItem: (_key: string, value: string) => {
      expect(shared.held()).toBe(true)
      if (!interleaved) {
        interleaved = true
        competing = c.submit(slots)
      }
      journal = value
    },
  }
  const b = make(bApi, vi.fn(), store)
  c = make(cApi, vi.fn(), store)
  await Promise.all([b.bind(bScope), c.bind(cScope)])
  await b.submit(slots)
  await competing
  expect(interleaved).toBe(true)
  expect(
    JSON.parse(journal)
      .map((entry: { scope: string }) => JSON.parse(entry.scope)[2])
      .sort(),
  ).toEqual(['current-b', 'earlier-a', 'other-tab-c'])
  expect(bApi.post).toHaveBeenCalledTimes(1)
  expect(cApi.post).toHaveBeenCalledTimes(1)
})

test.each([true, false])(
  'receipt updates and earlier retirement preserve unrelated scopes in either lock order (%s)',
  async receiptFirst => {
    const current = savedConfirmation('session-a'),
      earlier = savedConfirmation('earlier')
    const foreign = savedConfirmation('foreign', 'account-other')
    localStorage.setItem(RECORDING_SETUP_JOURNAL, JSON.stringify([current, earlier, foreign]))
    const receipt = deferred<unknown>()
    const aApi: RecordingSetupApi = {
      get: vi.fn(async () => associated()) as RecordingSetupApi['get'],
      post: vi.fn(() => receipt.promise) as RecordingSetupApi['post'],
    }
    const a = make(aApi)
    const bScope = scope({ sessionId: 'session-next' })
    const bApi = pendingApi(bScope),
      b = make(bApi)
    await Promise.all([a.bind(scope()), b.bind(bScope)])
    b.openRecovery()
    flush()
    vi.mocked(bApi.get).mockResolvedValueOnce(savedState('earlier'))
    await b.checkEarlier(earlier.scope)
    const retrying = a.retry()
    await vi.waitFor(() => expect(aApi.post).toHaveBeenCalledTimes(1))
    const release = shared.pause()
    const response = { attempt: { id: 'attempt-a', command_key: 'saved-session-a', session_version: 7 } }
    let retiring: Promise<void>
    if (receiptFirst) {
      const count = shared.names.length
      receipt.resolve(response)
      await vi.waitFor(() => expect(shared.names.length).toBeGreaterThan(count))
      retiring = b.retireEarlier(earlier.scope)
    } else {
      retiring = b.retireEarlier(earlier.scope)
      receipt.resolve(response)
    }
    release()
    await Promise.all([retrying, retiring])
    expect(JSON.parse(localStorage.getItem(RECORDING_SETUP_JOURNAL)!)).toEqual([foreign])
    expect(a.status()).toBe('confirmed')
  },
)

test.each(['before-post', 'receipt'])(
  'same-scope replacement fences a stale operation waiting for the lock (%s)',
  async stage => {
    const original = savedConfirmation('session-a')
    const replacement = { ...original, json: original.json.replace('saved-session-a', 'replacement-command') }
    const foreign = savedConfirmation('foreign', 'account-other')
    localStorage.setItem(RECORDING_SETUP_JOURNAL, JSON.stringify([original, foreign]))
    const api = pendingApi(scope()),
      controller = make(api)
    const receipt = deferred<unknown>()
    if (stage === 'receipt')
      vi.mocked(api.post).mockImplementationOnce((() => receipt.promise) as RecordingSetupApi['post'])
    await controller.bind(scope())
    let retrying: Promise<void> | undefined
    if (stage === 'receipt') {
      retrying = controller.retry()
      await vi.waitFor(() => expect(api.post).toHaveBeenCalledTimes(1))
    }
    const release = shared.pause()
    const replacing = shared.lock.request(RECORDING_SETUP_LOCK, () =>
      localStorage.setItem(RECORDING_SETUP_JOURNAL, JSON.stringify([replacement, foreign])),
    )
    if (stage === 'receipt')
      receipt.resolve({ attempt: { id: 'attempt-a', command_key: 'saved-session-a', session_version: 7 } })
    else retrying = controller.retry()
    release()
    await Promise.all([replacing, retrying])
    expect(JSON.parse(localStorage.getItem(RECORDING_SETUP_JOURNAL)!)).toEqual([replacement, foreign])
    expect(api.post).toHaveBeenCalledTimes(stage === 'receipt' ? 1 : 0)
    expect(controller.status()).not.toBe('confirmed')
  },
)

test.each(['missing', 'denied', 'getter-denied', 'denied-sync'])(
  'unsupported or denied production Web Locks fail closed (%s)',
  async failure => {
    vi.stubGlobal(
      'navigator',
      failure === 'missing'
        ? {}
        : failure === 'getter-denied'
          ? Object.defineProperty({}, 'locks', {
              get() {
                throw new Error('Synthetic lock getter denied')
              },
            })
          : {
              locks: {
                request: () => {
                  if (failure === 'denied-sync') throw new Error('Synthetic synchronous lock denial')
                  return Promise.reject(new Error('Synthetic lock denied'))
                },
              },
            },
    )
    const api = pendingApi(scope()),
      controller = make(api, vi.fn(), undefined, null)
    await controller.bind(scope())
    await controller.submit(slots)
    expect(api.post).not.toHaveBeenCalled()
    expect(localStorage.getItem(RECORDING_SETUP_JOURNAL)).toBeNull()
    expect(controller.storageUnavailable()).toBe(true)
    const guestScope = scope({ currentPlayerId: 'player-b' }),
      guestApi = pendingApi(guestScope)
    const guest = make(guestApi, vi.fn(), undefined, null)
    await guest.bind(guestScope)
    expect(guest.context()?.status).toBe('awaiting-host')
    expect(guest.storageFailed()).toBe(false)
    const earlier = savedConfirmation('earlier')
    const setItem = vi.fn()
    const recovery = make(api, vi.fn(), { getItem: () => JSON.stringify([earlier]), setItem }, null)
    await recovery.bind(scope())
    recovery.openRecovery()
    flush()
    vi.mocked(api.get).mockResolvedValueOnce(savedState('earlier'))
    await recovery.checkEarlier(earlier.scope)
    await recovery.retireEarlier(earlier.scope)
    expect(setItem).not.toHaveBeenCalled()
    expect(recovery.recoveryFailed()).toBe(true)
  },
)

test.each([{ sessionId: 'session-next' }, { accountId: 'account-next' }, { version: 8 }])(
  'scope replacement while waiting for a lock cannot save or POST the old intent: %j',
  async replacement => {
    let bound = scope()
    const api = pendingApi(bound)
    vi.mocked(api.get).mockImplementation((async () => awaiting(bound)) as RecordingSetupApi['get'])
    const controller = make(api)
    await controller.bind(bound)
    const release = shared.pause()
    const stale = controller.submit(slots)
    bound = scope(replacement)
    await controller.bind(bound)
    const fresh = controller.submit(slots)
    release()
    await Promise.all([stale, fresh])
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.post).mock.calls[0]![0]).toBe(`/api/games/${bound.sessionId}/attempts`)
    const entries = JSON.parse(localStorage.getItem(RECORDING_SETUP_JOURNAL)!)
    expect(entries).toHaveLength(1)
    expect(entries[0].scope).toBe(JSON.stringify([bound.accountId, bound.currentPlayerId, bound.sessionId]))
    expect(JSON.parse(entries[0].json).expectedVersion).toBe(bound.version)
  },
)

test('disposed controllers do not write after their queued lock is granted', async () => {
  const api = pendingApi(scope()),
    controller = make(api)
  await controller.bind(scope())
  const release = shared.pause()
  const submitting = controller.submit(slots)
  controller.dispose()
  release()
  await submitting
  expect(api.post).not.toHaveBeenCalled()
  expect(localStorage.getItem(RECORDING_SETUP_JOURNAL)).toBeNull()
})

test('the production adapter uses one shared exclusive Web Lock and releases it before HTTP', async () => {
  const native = installTestRecordingWebLocks()
  try {
    const firstScope = scope(),
      secondScope = scope({ sessionId: 'session-other' })
    const receipt = deferred<unknown>()
    const api = pendingApi(firstScope),
      otherApi = pendingApi(secondScope)
    vi.mocked(api.post).mockImplementationOnce((() => {
      expect(native.held()).toBe(false)
      return receipt.promise
    }) as RecordingSetupApi['post'])
    vi.mocked(otherApi.post).mockImplementation((async () => {
      expect(native.held()).toBe(false)
      throw new TypeError('Synthetic second lost response')
    }) as RecordingSetupApi['post'])
    const first = make(api, vi.fn(), undefined, null),
      second = make(otherApi, vi.fn(), undefined, null)
    await Promise.all([first.bind(firstScope), second.bind(secondScope)])
    const sending = first.submit(slots)
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledTimes(1))
    await second.submit(slots)
    expect(otherApi.post).toHaveBeenCalledTimes(1)
    expect(JSON.parse(localStorage.getItem(RECORDING_SETUP_JOURNAL)!)).toHaveLength(2)
    receipt.reject(new TypeError('Synthetic first lost response'))
    await sending
    expect(new Set(native.names)).toEqual(new Set([RECORDING_SETUP_LOCK]))
  } finally {
    native.restore()
  }
})

test('an earlier retirement queued for a lock is cancelled by session replacement', async () => {
  const earlier = savedConfirmation('earlier'),
    foreign = savedConfirmation('foreign', 'account-other')
  const json = JSON.stringify([earlier, foreign])
  localStorage.setItem(RECORDING_SETUP_JOURNAL, json)
  const h = harness()
  await h.controller.bind(scope())
  h.controller.openRecovery()
  flush()
  vi.mocked(h.api.get).mockResolvedValueOnce(savedState('earlier'))
  await h.controller.checkEarlier(earlier.scope)
  const release = shared.pause()
  const retiring = h.controller.retireEarlier(earlier.scope)
  const next = scope({ sessionId: 'session-next' })
  h.setContext(awaiting(next))
  await h.controller.bind(next)
  release()
  await retiring
  expect(localStorage.getItem(RECORDING_SETUP_JOURNAL)).toBe(json)
  expect(h.controller.earlierConfirmations()).toEqual([])
})

test('a queued retirement cannot remove a receipt replaced by another lock holder', async () => {
  const earlier = savedConfirmation('earlier'),
    foreign = savedConfirmation('foreign', 'account-other')
  localStorage.setItem(RECORDING_SETUP_JOURNAL, JSON.stringify([earlier, foreign]))
  const h = harness()
  await h.controller.bind(scope())
  h.controller.openRecovery()
  flush()
  vi.mocked(h.api.get).mockResolvedValueOnce(savedState('earlier'))
  await h.controller.checkEarlier(earlier.scope)
  const release = shared.pause()
  const replacement = { ...earlier, acceptedAttemptId: 'replacement-receipt' }
  const replacing = shared.lock.request(RECORDING_SETUP_LOCK, () =>
    localStorage.setItem(RECORDING_SETUP_JOURNAL, JSON.stringify([replacement, foreign])),
  )
  const retiring = h.controller.retireEarlier(earlier.scope)
  release()
  await Promise.all([replacing, retiring])
  expect(JSON.parse(localStorage.getItem(RECORDING_SETUP_JOURNAL)!)).toEqual([replacement, foreign])
  expect(h.controller.recoveryFailed()).toBe(true)
})

test('a receipt already queued for a lock cannot update an account-replaced form', async () => {
  const h = harness()
  const receipt = deferred<unknown>()
  vi.mocked(h.api.post).mockImplementationOnce((() => receipt.promise) as RecordingSetupApi['post'])
  await h.controller.bind(scope())
  const submitting = h.controller.submit(slots)
  await vi.waitFor(() => expect(h.api.post).toHaveBeenCalledTimes(1))
  const original = localStorage.getItem(RECORDING_SETUP_JOURNAL)
  const body = vi.mocked(h.api.post).mock.calls[0]![1] as RecordingApprovalBody
  const release = shared.pause(),
    count = shared.names.length
  receipt.resolve({ attempt: { id: 'attempt-a', command_key: body.commandKey, session_version: 7 } })
  await vi.waitFor(() => expect(shared.names.length).toBeGreaterThan(count))
  const next = scope({ accountId: 'account-next' })
  h.setContext(awaiting(next))
  await h.controller.bind(next)
  release()
  await submitting
  expect(localStorage.getItem(RECORDING_SETUP_JOURNAL)).toBe(original)
  expect(h.controller.pendingBody()).toBeNull()
  expect(h.onApproved).not.toHaveBeenCalled()
})
