import type {
  ChangeApi,
  MatchChangeBody,
  MatchChangeControls,
  MatchChangeSnapshot,
} from '../src/client/client/match-changes'
import { createRoot, flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ApiError } from '@civup/utils'
import { clearMatchChangeAttempts, createMatchChangesController } from '../src/client/client/match-changes'
import { playerIdFromProfile, resultChoices, serializeResultChoices } from '../src/client/lib/result-placements'

const disposers: (() => void)[] = []
beforeEach(() => {
  clearMatchChangeAttempts()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  disposers.splice(0).forEach(dispose => dispose())
  clearMatchChangeAttempts()
  vi.restoreAllMocks()
})
const controls = (): MatchChangeControls => ({
  revision: 4,
  version: 19,
  roster: ['player-a', 'player-b'],
  resultToken: 'actual-result-token',
  phase: 'reported',
  hostId: 'player-a',
  pending: null,
  appModerator: false,
  canCorrect: true,
  canSubstitute: false,
  canScrap: true,
})
const snapshot = (): MatchChangeSnapshot => ({
  match: { id: 'match-1', gameMode: '1v1', status: 'completed', createdAt: 1, completedAt: 2 },
  participants: ['player-a', 'player-b'].map((playerId, team) => ({
    matchId: 'match-1',
    playerId,
    team,
    civId: null,
    placement: team + 1,
  })),
})
function setup() {
  const value = controls()
  const api: ChangeApi = {
    get: vi.fn(async (path: string) =>
      path.endsWith('/history') ? { changes: [] } : path.includes('/state/') ? snapshot() : structuredClone(value),
    ) as ChangeApi['get'],
    post: vi.fn(async () => ({ ok: true, acceptedAt: 3, appliedAt: 4 })) as ChangeApi['post'],
  }
  const controller = make(api)
  return { controller, api, value }
}
function make(api: ChangeApi) {
  return createRoot(dispose => {
    const controller = createMatchChangesController(api)
    disposers.push(() => {
      controller.dispose()
      dispose()
    })
    return controller
  })
}
const tick = async () => {
  await Promise.resolve()
  await Promise.resolve()
  flush()
}

test('uses actual capabilities and all concurrency tokens, and requires a reason', async () => {
  const { controller, api, value } = setup()
  await controller.bind('match-1', 'player-a')
  await controller.submit({ action: 'result', placements: 'B' }, '   ')
  await controller.submit({ action: 'substitute', playerId: 'player-b', incomingPlayerId: 'player-c' }, 'Replacement')
  expect(api.post).not.toHaveBeenCalled()
  value.canCorrect = false
  await controller.load()
  await controller.submit({ action: 'result', placements: 'B' }, 'Correction')
  expect(api.post).not.toHaveBeenCalled()
  value.canCorrect = true
  await controller.load()
  await controller.submit({ action: 'result', placements: 'B' }, ' Correct winner ')
  expect(api.post).toHaveBeenCalledWith('/api/match/match-1/changes', {
    action: 'result',
    placements: 'B',
    reason: 'Correct winner',
    requestId: expect.any(String),
    expectedRevision: 4,
    expectedVersion: 19,
    expectedRoster: ['player-a', 'player-b'],
    expectedResult: 'actual-result-token',
  })
  expect(controller.status()).toBe('applied')
})

test.each([new TypeError('Synthetic network interruption'), new ApiError('Unavailable', 503)])(
  'ambiguous error retains immutable body and request ID across refresh and remount: %s',
  async error => {
    const { controller, api, value } = setup()
    vi.mocked(api.post).mockRejectedValueOnce(error)
    await controller.bind('match-1', 'player-a')
    const action = { action: 'leaders' as const, leaderAssignments: { 'player-a': 'leader-a' } }
    await controller.submit(action, 'Correct leader')
    const first = JSON.stringify(vi.mocked(api.post).mock.calls[0]?.[1])
    action.leaderAssignments['player-a'] = 'edited-leader'
    controller.attempt()!.expectedRoster.push('edited-player')
    value.revision++
    value.version++
    value.resultToken = 'new-token'
    await controller.load()
    expect(controller.status()).toBe('retry')
    expect(controller.savedPending()).toBe(false)
    await controller.submit({ action: 'scrap' }, 'Different command')
    expect(api.post).toHaveBeenCalledTimes(1)
    controller.dispose()
    const restored = make(api)
    await restored.bind('match-1', 'player-a')
    await restored.retry()
    expect(JSON.stringify(vi.mocked(api.post).mock.calls[1]?.[1])).toBe(first)
    expect(restored.status()).toBe('applied')
  },
)

test('only established receipts say saved, and only an applied timestamp says applied', async () => {
  const { controller, api } = setup()
  await controller.bind('match-1', 'player-a')
  vi.mocked(api.post).mockResolvedValueOnce({ ok: true } as never)
  await controller.submit({ action: 'scrap' }, 'Invalid match')
  expect(controller.status()).toBe('retry')
  expect(controller.savedPending()).toBe(false)
  vi.mocked(api.post).mockRejectedValueOnce(
    new ApiError('The change is saved, but the match update still needs to finish. Check it again shortly.', 503),
  )
  await controller.retry()
  expect(controller.savedPending()).toBe(true)
  vi.mocked(api.post).mockRejectedValueOnce(new TypeError('Synthetic interruption'))
  await controller.retry()
  expect(controller.savedPending()).toBe(true)
  vi.mocked(api.post).mockResolvedValueOnce({ ok: true, acceptedAt: 3, appliedAt: null } as never)
  await controller.retry()
  expect(controller.status()).toBe('retry')
  await controller.retry()
  expect(controller.status()).toBe('applied')
})

test('409 keeps review required across navigation and a failed refresh; review then uses fresh tokens', async () => {
  const { controller, api, value } = setup()
  await controller.bind('match-1', 'player-a')
  vi.mocked(api.post).mockRejectedValueOnce(new ApiError('The players changed', 409))
  await controller.submit({ action: 'result', placements: 'B' }, 'Correct winner')
  await tick()
  const oldId = (vi.mocked(api.post).mock.calls[0]![1] as MatchChangeBody).requestId
  controller.dispose()
  const restored = make(api)
  await restored.bind('match-1', 'player-a')
  expect(restored.status()).toBe('review')
  await restored.submit({ action: 'scrap' }, 'Different command')
  await restored.retry()
  expect(api.post).toHaveBeenCalledTimes(1)
  vi.mocked(api.get).mockRejectedValueOnce(new ApiError('Unavailable', 503))
  await restored.review()
  expect(restored.status()).toBe('review')
  value.revision = 8
  value.version = 23
  value.resultToken = 'latest'
  await restored.review()
  await restored.submit({ action: 'result', placements: 'A' }, 'Reviewed winner')
  expect(vi.mocked(api.post).mock.calls[1]?.[1]).toMatchObject({
    expectedRevision: 8,
    expectedVersion: 23,
    expectedResult: 'latest',
  })
  expect((vi.mocked(api.post).mock.calls[1]![1] as MatchChangeBody).requestId).not.toBe(oldId)
})

test('two mounted panels share one in-flight command and its final outcome', async () => {
  const { controller, api } = setup()
  const other = make(api)
  await Promise.all([controller.bind('match-1', 'player-a'), other.bind('match-1', 'player-a')])
  let finish!: (value: unknown) => void
  vi.mocked(api.post).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      }) as never,
  )
  const sending = controller.submit({ action: 'result', placements: 'B' }, 'Correction')
  await other.submit({ action: 'scrap' }, 'Duplicate command')
  await other.retry()
  expect(api.post).toHaveBeenCalledTimes(1)
  expect(other.status()).toBe('submitting')
  controller.dispose()
  finish({ ok: true, acceptedAt: 3, appliedAt: 4 })
  await sending
  expect(other.status()).toBe('applied')
})

test('an authentication failure on a retry does not discard an earlier uncertain command', async () => {
  const { controller, api } = setup()
  await controller.bind('match-1', 'player-a')
  vi.mocked(api.post)
    .mockRejectedValueOnce(new TypeError('Synthetic interruption'))
    .mockRejectedValueOnce(new ApiError('Unauthorized', 401))
  await controller.submit({ action: 'scrap' }, 'Invalid match')
  const original = JSON.stringify(vi.mocked(api.post).mock.calls[0]?.[1])
  await controller.retry()
  expect(controller.status()).toBe('retry')
  await controller.retry()
  expect(JSON.stringify(vi.mocked(api.post).mock.calls[2]?.[1])).toBe(original)
})

test('anonymous binding sends no private requests, and sign-out discards stale reads and private receipts', async () => {
  const { controller, api } = setup()
  await controller.bind('match-1', null)
  expect(api.get).not.toHaveBeenCalled()
  let finish!: (value: unknown) => void
  vi.mocked(api.get).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      }) as never,
  )
  const loading = controller.bind('match-1', 'player-a')
  await controller.bind('match-1', null)
  finish(controls())
  await loading
  expect(controller.controls()).toBeNull()
  expect(controller.history()).toEqual([])
  expect(controller.loading()).toBe(false)
  await controller.bind('match-1', 'player-a')
  vi.mocked(api.post).mockRejectedValueOnce(new TypeError('Synthetic interruption'))
  await controller.submit({ action: 'scrap' }, 'Correction')
  await controller.bind('match-1', 'player-b')
  expect(controller.attempt()).toBeNull()
  await controller.bind('match-1', 'player-a')
  expect(controller.attempt()).toBeNull()
})

test('removed players can read their notified history without controls, and revoked controls clear stale state', async () => {
  const { controller, api } = setup()
  await controller.bind('match-1', 'player-a')
  vi.mocked(api.get).mockImplementation(async path => {
    if (path.endsWith('/history')) return { changes: [{ revision: 5 }] } as never
    throw new ApiError('Forbidden', 403)
  })
  await controller.load()
  expect(controller.controls()).toBeNull()
  expect(controller.snapshot()).toBeNull()
  expect(controller.history()).toEqual([{ revision: 5 }])
  await controller.submit({ action: 'scrap' }, 'No longer authorized')
  expect(api.post).not.toHaveBeenCalled()
})

test('result serialization requires all FFA players and all multi-team places, but only a two-team winner', () => {
  const state = snapshot()
  expect(resultChoices(state).map(choice => choice.token)).toEqual(['A', 'B'])
  expect(serializeResultChoices(state, ['B'])).toBe('B')
  state.match.gameMode = 'ffa'
  expect(serializeResultChoices(state, ['player-b'])).toBeNull()
  expect(serializeResultChoices(state, ['player-b', 'player-a'])).toBe('player-b\nplayer-a')
  expect(serializeResultChoices(state, ['player-b', 'player-b'])).toBeNull()
  state.match.gameMode = 'teamers'
  state.participants.push({ ...state.participants[0]!, playerId: 'player-c', team: 2 })
  expect(serializeResultChoices(state, ['C', 'A'])).toBeNull()
  expect(serializeResultChoices(state, ['C', 'A', 'B'])).toBe('C\nA\nB')
})

test('substitutions accept profile links or IDs, not arbitrary paths, schemes, or unescaped input', () => {
  expect(playerIdFromProfile('player-new')).toBe('player-new')
  expect(playerIdFromProfile('/p/player-new')).toBe('player-new')
  expect(playerIdFromProfile('https://example.invalid/p/player-new')).toBe('player-new')
  expect(playerIdFromProfile('javascript:alert(1)')).toBeNull()
  expect(playerIdFromProfile('/settings/player-new')).toBeNull()
  expect(playerIdFromProfile('/p/player%2Fnew')).toBeNull()
})
