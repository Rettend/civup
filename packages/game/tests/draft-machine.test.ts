import type { CivBlitzComponentPools, CivBlitzPartialKit, DraftSeat, DraftState } from '../src/types.ts'
import { describe, expect, test } from 'bun:test'
import {
  civBlitz2v2,
  default1v1,
  default1v1BlindPick,
  default2v2,
  default2v2BlindPick,
  default3v3,
  default4v4,
  defaultFfa,
  defaultFfaSimultaneous,
  redDeath2v2,
  redDeath2v2BlindPick,
} from '../src/draft-formats.ts'
import {
  canPreviewPick,
  createDraft,
  getBansForSeat,
  getCurrentStep,
  getPendingSeats,
  getPickSeatForPlayer,
  getPicksForSeat,
  isDraftError,
  isPlayerTurn,
  processDraftInput,
  swapSeatPicks,
} from '../src/draft-machine.ts'

// ── Test Setup Helpers ──────────────────────────────────────

function createTestCivPool(count = 50): string[] {
  return Array.from({ length: count }, (_, i) => `civ-${i + 1}`)
}

function createCivBlitzPools(count = 12): CivBlitzComponentPools {
  const ids = (prefix: string) => Array.from({ length: count }, (_, index) => `${prefix}-${index + 1}`)
  return {
    civilizationAbility: ids('ca'),
    leaderAbility: ids('la'),
    infrastructure: ids('ui'),
    unit: ids('uu'),
  }
}

function createCivBlitzKit(index: number, overrides: CivBlitzPartialKit = {}): CivBlitzPartialKit {
  return {
    civilizationAbility: `ca-${index}`,
    leaderAbility: `la-${index}`,
    infrastructure: `ui-${index}`,
    unit: `uu-${index}`,
    ...overrides,
  }
}

function createCivBlitzDraft(matchId = 'match-civblitz'): DraftState {
  const pools = createCivBlitzPools()
  return createDraft(matchId, civBlitz2v2, create2v2Seats(), Object.values(pools).flat(), {
    civBlitz: {
      componentPools: pools,
      optionCount: 4,
      random: () => 0,
    },
  })
}

function create2v2Seats(): DraftSeat[] {
  return [
    { playerId: 'a1', displayName: 'A1', team: 0 },
    { playerId: 'b1', displayName: 'B1', team: 1 },
    { playerId: 'a2', displayName: 'A2', team: 0 },
    { playerId: 'b2', displayName: 'B2', team: 1 },
  ]
}

function create3v3PlayerSeats(): DraftSeat[] {
  return [
    { playerId: 'a1', displayName: 'A1', team: 0 },
    { playerId: 'b1', displayName: 'B1', team: 1 },
    { playerId: 'a2', displayName: 'A2', team: 0 },
    { playerId: 'b2', displayName: 'B2', team: 1 },
    { playerId: 'a3', displayName: 'A3', team: 0 },
    { playerId: 'b3', displayName: 'B3', team: 1 },
  ]
}

function create4v4PlayerSeats(): DraftSeat[] {
  return [
    { playerId: 'a1', displayName: 'A1', team: 0 },
    { playerId: 'b1', displayName: 'B1', team: 1 },
    { playerId: 'a2', displayName: 'A2', team: 0 },
    { playerId: 'b2', displayName: 'B2', team: 1 },
    { playerId: 'a3', displayName: 'A3', team: 0 },
    { playerId: 'b3', displayName: 'B3', team: 1 },
    { playerId: 'a4', displayName: 'A4', team: 0 },
    { playerId: 'b4', displayName: 'B4', team: 1 },
  ]
}

function createDuelSeats(): DraftSeat[] {
  return [
    { playerId: 'player1', displayName: 'Player 1' },
    { playerId: 'player2', displayName: 'Player 2' },
  ]
}

function createFfaSeats(count = 8): DraftSeat[] {
  return Array.from({ length: count }, (_, i) => ({
    playerId: `player${i + 1}`,
    displayName: `Player ${i + 1}`,
  }))
}

function createRdSeats(count = 4): DraftSeat[] {
  return Array.from({ length: count }, (_, i) => ({
    playerId: `rd${i + 1}`,
    displayName: `RD ${i + 1}`,
    team: count === 8 ? Math.floor(i / 2) : Math.floor(i / 2),
  }))
}

// Helper to start a draft and return the started state
function startDraft(state: DraftState): DraftState {
  const result = processDraftInput(state, { type: 'START' })
  if (isDraftError(result)) throw new Error(result.error)
  return result.state
}

// ── createDraft ─────────────────────────────────────────────

describe('createDraft', () => {
  test('creates a draft in waiting state', () => {
    const seats = create2v2Seats()
    const civPool = createTestCivPool()
    const draft = createDraft('match-123', default2v2, seats, civPool)

    expect(draft.matchId).toBe('match-123')
    expect(draft.formatId).toBe('default-2v2')
    expect(draft.status).toBe('waiting')
    expect(draft.currentStepIndex).toBe(-1)
    expect(draft.seats).toEqual(seats)
    expect(draft.availableCivIds).toEqual(civPool)
    expect(draft.bans).toEqual([])
    expect(draft.picks).toEqual([])
    expect(draft.submissions).toEqual({})
    expect(draft.cancelReason).toBeNull()
    expect(draft.pendingBlindBans).toEqual([])
  })

  test('generates steps from format', () => {
    const seats = create2v2Seats()
    const draft = createDraft('match-123', default2v2, seats, createTestCivPool())

    // 2v2 has: ban([0,1]), then A1, B1+B2, A2 picks.
    expect(draft.steps.length).toBe(4)
    expect(draft.steps[0]!.action).toBe('ban')
    expect(draft.steps[0]!.seats).toEqual([0, 1])
    expect(draft.steps.slice(1).map(step => step.seats)).toEqual([[0], [1, 3], [2]])
  })

  test('creates draft with FFA format and correct number of steps', () => {
    const seats = createFfaSeats(8)
    const draft = createDraft('match-ffa', defaultFfa, seats, createTestCivPool())

    // Ffa: 1 shared ban step + 8 seat-order pick steps
    expect(draft.steps.length).toBe(9)
    expect(draft.steps[0]!.action).toBe('ban')
    expect(draft.steps[0]!.seats).toBe('all')
    expect(draft.steps[0]!).toEqual({ action: 'ban', seats: 'all', count: 2, timer: 120 })

    for (let i = 1; i <= 8; i++) {
      expect(draft.steps[i]!).toEqual({ action: 'pick', seats: [i - 1], count: 1, timer: 60 })
    }
  })

  test('creates draft with simultaneous FFA format and shared pick step', () => {
    const seats = createFfaSeats(8)
    const draft = createDraft('match-ffa-simultaneous', defaultFfaSimultaneous, seats, createTestCivPool())

    expect(draft.steps.length).toBe(2)
    expect(draft.steps[0]!).toEqual({ action: 'ban', seats: 'all', count: 2, timer: 120 })
    expect(draft.steps[1]!).toEqual({ action: 'pick', seats: 'all', count: 1, timer: 60 })
  })
})

// ── START ───────────────────────────────────────────────────

describe('processDraftInput — START', () => {
  test('starts draft and moves to first step', () => {
    const draft = createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool())
    const result = processDraftInput(draft, { type: 'START' })

    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.state.status).toBe('active')
    expect(result.state.currentStepIndex).toBe(0)
    expect(result.events).toContainEqual({ type: 'DRAFT_STARTED' })
    expect(result.events).toContainEqual({ type: 'STEP_ADVANCED', stepIndex: 0 })
  })

  test('fails if draft already started', () => {
    const draft = createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool())
    const started = startDraft(draft)

    const result = processDraftInput(started, { type: 'START' })

    expect(isDraftError(result)).toBe(true)
    if (!isDraftError(result)) return
    expect(result.error).toBe('Draft already started')
  })
})

describe('canPreviewPick', () => {
  for (const format of [default2v2, default2v2BlindPick]) {
    test(`${format.id}: each seat can preview outside its own ban selection until its own pick is locked`, () => {
      const waiting = createDraft('preview', format, create2v2Seats(), createTestCivPool())
      expect(canPreviewPick(waiting, 0)).toBe(false)
      const bans = startDraft(waiting)
      expect(canPreviewPick(bans, -1)).toBe(false)
      expect(canPreviewPick(bans, bans.seats.length)).toBe(false)
      const banned = resolveState(
        processDraftInput(bans, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true),
      )
      const picks = startDraftBanPhase(bans)
      const locked = resolveState(processDraftInput(picks, { type: 'PICK', seatIndex: 0, civId: 'civ-10' }))
      for (const seat of bans.seats.keys()) {
        expect(canPreviewPick(bans, seat)).toBe(seat >= 2)
        expect(canPreviewPick(banned, seat)).toBe(seat !== 1)
        expect(canPreviewPick(picks, seat)).toBe(true)
        expect(canPreviewPick(locked, seat)).toBe(seat !== 0)
      }
    })
  }

  test('sequential bans block pick previews only on the banning seat’s own turn', () => {
    let state = startDraft(createDraft('preview-seq', default2v2, create2v2Seats(), createTestCivPool()))
    state.steps = [
      { action: 'ban', seats: [0], count: 1, timer: 60 },
      { action: 'ban', seats: [1], count: 1, timer: 60 },
      { action: 'pick', seats: [0], count: 1, timer: 60 },
    ]
    expect([0, 1, 2, 3].map(seat => canPreviewPick(state, seat))).toEqual([false, true, true, true])
    state = resolveState(processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1'] }, false))
    expect([0, 1, 2, 3].map(seat => canPreviewPick(state, seat))).toEqual([true, false, true, true])
  })
})

describe('getPickSeatForPlayer', () => {
  test('returns own seat during the active player turn', () => {
    let state = startDraft(createDraft('match-own-pick', default2v2, create2v2Seats(), createTestCivPool()))
    state = startDraftBanPhase(state)

    expect(getPickSeatForPlayer(state, 0)).toBe(0)
    expect(getPickSeatForPlayer(state, 2)).toBeNull()
  })

  test('lets captains pick for a teammate on the current team turn', () => {
    let state = startDraft(createDraft('match-captain-pick', default2v2, create2v2Seats(), createTestCivPool()))
    state = startDraftBanPhase(state)
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-10' }, false))
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 1, civId: 'civ-11' }, false))
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 3, civId: 'civ-12' }, false))

    expect(getPickSeatForPlayer(state, 0)).toBe(2)
    expect(getPickSeatForPlayer(state, 2)).toBe(2)
    expect(getPickSeatForPlayer(state, 1)).toBeNull()
    expect(getPickSeatForPlayer(state, 3)).toBeNull()
  })

  test('does not allow non-captains to proxy pick for teammates', () => {
    let state = startDraft(createDraft('match-no-proxy', default3v3, create3v3PlayerSeats(), createTestCivPool()))
    state = startDraftBanPhase(state)
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-10' }, false))
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 1, civId: 'civ-11' }, false))
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 3, civId: 'civ-12' }, false))
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 4, civId: 'civ-13' }, false))

    expect(getPickSeatForPlayer(state, 0)).toBe(2)
    expect(getPickSeatForPlayer(state, 2)).toBe(2)
    expect(getPickSeatForPlayer(state, 4)).toBeNull()
  })

  test('lets captains proxy pick in Red Death', () => {
    let state = startDraft(createDraft('match-rd-captain', redDeath2v2, createRdSeats(), createTestCivPool()))
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-1' }, false))

    expect(getPickSeatForPlayer(state, 0)).toBe(1)
    expect(getPickSeatForPlayer(state, 1)).toBe(1)
  })

  test('lets captains proxy-pick during the initial blind pick after their own submission', () => {
    let state = startDraft(
      createDraft('match-blind-initial-proxy', default2v2BlindPick, create2v2Seats(), createTestCivPool()),
    )
    state = startDraftBanPhase(state)

    expect(getPickSeatForPlayer(state, 0)).toBe(0)
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-10' }))

    expect(getPickSeatForPlayer(state, 0)).toBe(2)
    expect(getPickSeatForPlayer(state, 2)).toBe(2)
    expect(getPickSeatForPlayer(state, 1)).toBe(1)
  })

  test('lets captains proxy-pick during blind redrafts', () => {
    let state = startDraft(
      createDraft('match-blind-redraft-proxy', default2v2BlindPick, create2v2Seats(), createTestCivPool()),
    )
    state = startDraftBanPhase(state)
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-10' }))
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 1, civId: 'civ-20' }))
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 2, civId: 'civ-30' }))
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 3, civId: 'civ-30' }))
    state = resolveState(processDraftInput(state, { type: 'TIMEOUT' }))

    expect(state.steps[state.currentStepIndex]).toEqual({
      action: 'pick',
      seats: [2, 3],
      count: 1,
      timer: 60,
      blind: true,
      blindPickRound: 1,
      fallbackPickOrder: [0, 1, 3, 2],
    })
    expect(getPickSeatForPlayer(state, 0)).toBe(2)
    expect(getPickSeatForPlayer(state, 1)).toBe(3)
    expect(getPickSeatForPlayer(state, 2)).toBe(2)
    expect(getPickSeatForPlayer(state, 3)).toBe(3)
  })
})

describe('processDraftInput — CANCEL', () => {
  test('cancels waiting draft with cancel reason', () => {
    const draft = createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool())
    const result = processDraftInput(draft, { type: 'CANCEL', reason: 'cancel' })

    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.state.status).toBe('cancelled')
    expect(result.state.cancelReason).toBe('cancel')
    expect(result.events).toContainEqual({ type: 'DRAFT_CANCELLED', reason: 'cancel' })
  })

  test('normalizes active cancel to scrub', () => {
    const state = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))
    const result = processDraftInput(state, { type: 'CANCEL', reason: 'cancel' })

    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.state.status).toBe('cancelled')
    expect(result.state.cancelReason).toBe('scrub')
    expect(result.events).toContainEqual({ type: 'DRAFT_CANCELLED', reason: 'scrub' })
  })

  test('preserves revert while still waiting', () => {
    const draft = createDraft('match-revert', default2v2, create2v2Seats(), createTestCivPool())
    const result = processDraftInput(draft, { type: 'CANCEL', reason: 'revert' })

    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.state.status).toBe('cancelled')
    expect(result.state.cancelReason).toBe('revert')
    expect(result.events).toContainEqual({ type: 'DRAFT_CANCELLED', reason: 'revert' })
  })

  test('allows scrubbing after draft completion', () => {
    let state = startDraft(createDraft('match-duel', default1v1, createDuelSeats(), createTestCivPool()))

    let result = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    result = processDraftInput(result.state, { type: 'BAN', seatIndex: 1, civIds: ['civ-4', 'civ-5', 'civ-6'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    result = processDraftInput(result.state, { type: 'PICK', seatIndex: 0, civId: 'civ-10' })
    if (isDraftError(result)) throw new Error(result.error)
    result = processDraftInput(result.state, { type: 'PICK', seatIndex: 1, civId: 'civ-11' })
    if (isDraftError(result)) throw new Error(result.error)
    state = result.state

    expect(state.status).toBe('complete')

    result = processDraftInput(state, { type: 'CANCEL', reason: 'scrub' })
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.state.status).toBe('cancelled')
    expect(result.state.cancelReason).toBe('scrub')
  })

  test('keeps active revert requests as revert', () => {
    const state = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))
    const result = processDraftInput(state, { type: 'CANCEL', reason: 'revert' })

    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.state.status).toBe('cancelled')
    expect(result.state.cancelReason).toBe('revert')
    expect(result.events).toContainEqual({ type: 'DRAFT_CANCELLED', reason: 'revert' })
  })
})

function resolveState(result: ReturnType<typeof processDraftInput>): DraftState {
  if (isDraftError(result)) throw new Error(result.error)
  return result.state
}

function startDraftBanPhase(state: DraftState): DraftState {
  let nextState = resolveState(
    processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true),
  )
  nextState = resolveState(
    processDraftInput(nextState, { type: 'BAN', seatIndex: 1, civIds: ['civ-4', 'civ-5', 'civ-6'] }, true),
  )
  return nextState
}

function completeDuelBlindBanPhase(state: DraftState): DraftState {
  let nextState = resolveState(
    processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true),
  )
  nextState = resolveState(
    processDraftInput(nextState, { type: 'BAN', seatIndex: 1, civIds: ['civ-4', 'civ-5', 'civ-6'] }, true),
  )
  return nextState
}

describe('swapSeatPicks', () => {
  test('swaps the locked picks between teammates', () => {
    const state: DraftState = {
      ...startDraft(createDraft('match-swap', default2v2, create2v2Seats(), createTestCivPool())),
      status: 'complete',
      currentStepIndex: 5,
      picks: [
        { civId: 'civ-10', seatIndex: 0, stepIndex: 1 },
        { civId: 'civ-20', seatIndex: 1, stepIndex: 2 },
        { civId: 'civ-11', seatIndex: 2, stepIndex: 4 },
        { civId: 'civ-21', seatIndex: 3, stepIndex: 3 },
      ],
    }

    const result = swapSeatPicks(state, 0, 2)
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.find(pick => pick.seatIndex === 0)?.civId).toBe('civ-11')
    expect(result.find(pick => pick.seatIndex === 2)?.civId).toBe('civ-10')
    expect(result.find(pick => pick.seatIndex === 1)?.civId).toBe('civ-20')
  })

  test('rejects swaps between non-teammates', () => {
    const state: DraftState = {
      ...startDraft(createDraft('match-swap', default2v2, create2v2Seats(), createTestCivPool())),
      status: 'complete',
      currentStepIndex: 5,
      picks: [
        { civId: 'civ-10', seatIndex: 0, stepIndex: 1 },
        { civId: 'civ-20', seatIndex: 1, stepIndex: 2 },
        { civId: 'civ-11', seatIndex: 2, stepIndex: 4 },
        { civId: 'civ-21', seatIndex: 3, stepIndex: 3 },
      ],
    }

    const result = swapSeatPicks(state, 0, 1)
    expect(isDraftError(result)).toBe(true)
    if (!isDraftError(result)) return
    expect(result.error).toBe('Only teammates can swap picks')
  })

  test('swaps locked picks in red death team drafts', () => {
    const state: DraftState = {
      ...startDraft(createDraft('match-rd-swap', redDeath2v2, createRdSeats(), createTestCivPool())),
      formatId: redDeath2v2.id,
      status: 'complete',
      currentStepIndex: 4,
      picks: [
        { civId: 'rd-faction-10', seatIndex: 0, stepIndex: 0 },
        { civId: 'rd-faction-20', seatIndex: 1, stepIndex: 1 },
        { civId: 'rd-faction-11', seatIndex: 2, stepIndex: 2 },
        { civId: 'rd-faction-21', seatIndex: 3, stepIndex: 3 },
      ],
      dealtCivIds: null,
    }

    const result = swapSeatPicks(state, 0, 2)
    expect(isDraftError(result)).toBe(true)
    if (!isDraftError(result)) return

    const teammateResult = swapSeatPicks(state, 0, 1)
    expect(isDraftError(teammateResult)).toBe(false)
    if (isDraftError(teammateResult)) return

    expect(teammateResult.find(pick => pick.seatIndex === 0)?.civId).toBe('rd-faction-20')
    expect(teammateResult.find(pick => pick.seatIndex === 1)?.civId).toBe('rd-faction-10')
  })
})

// ── BAN Flow (Blind Bans, Simultaneous) ─────────────────────

describe('processDraftInput — BAN (blind bans)', () => {
  test('team ban step only activates the first seat on each team', () => {
    const draft = startDraft(createDraft('match-captains', default2v2, create2v2Seats(), createTestCivPool()))

    expect(getPendingSeats(draft)).toEqual([0, 1])

    const nonCaptainResult = processDraftInput(
      draft,
      { type: 'BAN', seatIndex: 2, civIds: ['civ-1', 'civ-2', 'civ-3'] },
      true,
    )
    expect(isDraftError(nonCaptainResult)).toBe(true)
    if (!isDraftError(nonCaptainResult)) return
    expect(nonCaptainResult.error).toBe('Seat 2 is not active in this step')
  })

  test('accepts ban from active seat', () => {
    const draft = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))
    const result = processDraftInput(draft, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)

    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.state.submissions[0]).toEqual(['civ-1', 'civ-2', 'civ-3'])
    expect(result.events).toContainEqual({
      type: 'BAN_SUBMITTED',
      seatIndex: 0,
      civIds: ['civ-1', 'civ-2', 'civ-3'],
      blind: true,
    })
  })

  test('civ pool is not modified until all seats submit', () => {
    const draft = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))
    const result = processDraftInput(draft, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)

    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    // Civs should still be available (blind bans are pending)
    expect(result.state.availableCivIds).toContain('civ-1')
    expect(result.state.availableCivIds).toContain('civ-2')
    expect(result.state.availableCivIds).toContain('civ-3')
  })

  test('completes ban step when all seats submit', () => {
    let state = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))

    // Seat 0 bans
    let result = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return
    state = result.state

    // Seat 1 bans
    result = processDraftInput(state, { type: 'BAN', seatIndex: 1, civIds: ['civ-4', 'civ-5', 'civ-6'] }, true)
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    // Step should advance
    expect(result.state.currentStepIndex).toBe(1)
    // Bans recorded
    expect(result.state.bans).toHaveLength(6)
    // Civs removed from pool
    expect(result.state.availableCivIds).not.toContain('civ-1')
    expect(result.state.availableCivIds).not.toContain('civ-4')
    // Submissions cleared
    expect(result.state.submissions).toEqual({})
    // Blind bans revealed
    expect(result.events).toContainEqual(expect.objectContaining({ type: 'BLIND_BANS_REVEALED' }))
    expect(result.events).toContainEqual({ type: 'STEP_ADVANCED', stepIndex: 1 })
  })

  test('rejects duplicate bans within same submission', () => {
    const draft = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))
    const result = processDraftInput(draft, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-1', 'civ-3'] }, true)

    expect(isDraftError(result)).toBe(true)
    if (!isDraftError(result)) return
    expect(result.error).toBe('Duplicate civs in ban submission')
  })

  test('rejects if seat already submitted', () => {
    let state = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))
    const result1 = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)
    if (isDraftError(result1)) throw new Error(result1.error)
    state = result1.state

    const result2 = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-4', 'civ-5', 'civ-6'] }, true)

    expect(isDraftError(result2)).toBe(true)
    if (!isDraftError(result2)) return
    expect(result2.error).toBe('Seat 0 has already submitted for this step')
  })

  test('rejects if civ not in available pool', () => {
    const draft = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))
    const result = processDraftInput(
      draft,
      { type: 'BAN', seatIndex: 0, civIds: ['invalid-civ', 'civ-1', 'civ-2'] },
      true,
    )

    expect(isDraftError(result)).toBe(true)
    if (!isDraftError(result)) return
    expect(result.error).toBe('Civ invalid-civ is not available')
  })

  test('rejects wrong ban count', () => {
    const draft = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))
    const result = processDraftInput(draft, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2'] }, true)

    expect(isDraftError(result)).toBe(true)
    if (!isDraftError(result)) return
    expect(result.error).toBe('Expected 3 bans, got 2')
  })
})

// ── PICK Flow (Sequential) ──────────────────────────────────

describe('processDraftInput — PICK (sequential)', () => {
  // Helper to complete ban phase for 2v2
  function completeBanPhase(state: DraftState): DraftState {
    let result = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    result = processDraftInput(result.state, { type: 'BAN', seatIndex: 1, civIds: ['civ-4', 'civ-5', 'civ-6'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    return result.state
  }

  test('accepts pick from active seat', () => {
    let state = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))
    state = completeBanPhase(state)

    // Now at pick step [0] (Team A picks 1)
    expect(state.steps[state.currentStepIndex]!.action).toBe('pick')
    expect(state.steps[state.currentStepIndex]!.seats).toEqual([0])

    const result = processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-10' })

    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    // Pick recorded
    expect(result.state.picks).toContainEqual({ civId: 'civ-10', seatIndex: 0, stepIndex: 1 })
    // Civ removed from pool
    expect(result.state.availableCivIds).not.toContain('civ-10')
    // Step should advance (Team A only picks 1)
    expect(result.state.currentStepIndex).toBe(2)
    expect(result.events).toContainEqual({ type: 'PICK_SUBMITTED', seatIndex: 0, civId: 'civ-10' })
  })

  test('keeps the back-to-back Team 2 picks on one shared step', () => {
    let state = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))
    state = completeBanPhase(state)

    // A1 picks first.
    let result = processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-10' })
    if (isDraftError(result)) throw new Error(result.error)
    state = result.state

    // Team 2 now gets consecutive picks from B1 and B2 on the same timer.
    expect(state.steps[state.currentStepIndex]!.seats).toEqual([1, 3])
    expect(state.steps[state.currentStepIndex]!.count).toBe(1)
    expect(state.steps[state.currentStepIndex]!.timer).toBe(120)
    expect(state.steps[state.currentStepIndex]!.fallbackTimer).toBe(60)

    result = processDraftInput(state, { type: 'PICK', seatIndex: 1, civId: 'civ-20' })
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.state.currentStepIndex).toBe(2)
    expect(result.state.steps[result.state.currentStepIndex]!.seats).toEqual([1, 3])
    expect(result.state.submissions).toEqual({ 1: ['civ-20'] })

    result = processDraftInput(result.state, { type: 'PICK', seatIndex: 3, civId: 'civ-21' })
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.state.currentStepIndex).toBe(3)
    expect(result.state.steps[result.state.currentStepIndex]!.seats).toEqual([2])
    expect(result.state.picks).toContainEqual({ civId: 'civ-20', seatIndex: 1, stepIndex: 2 })
    expect(result.state.picks).toContainEqual({ civId: 'civ-21', seatIndex: 3, stepIndex: 2 })
  })

  test('rejects pick from wrong seat', () => {
    let state = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))
    state = completeBanPhase(state)

    // Current step is for seat 0, try seat 1
    const result = processDraftInput(state, { type: 'PICK', seatIndex: 1, civId: 'civ-10' })

    expect(isDraftError(result)).toBe(true)
    if (!isDraftError(result)) return
    expect(result.error).toBe('Seat 1 is not active in this step')
  })

  test('rejects pick of unavailable civ', () => {
    let state = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))
    state = completeBanPhase(state)

    // civ-1 was banned
    const result = processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-1' })

    expect(isDraftError(result)).toBe(true)
    if (!isDraftError(result)) return
    expect(result.error).toBe('Civ civ-1 is not available')
  })

  test('rejects picking during ban phase', () => {
    const state = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))

    const result = processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-1' })

    expect(isDraftError(result)).toBe(true)
    if (!isDraftError(result)) return
    expect(result.error).toBe('Current step is not a pick phase')
  })

  test('full 2v2 rosters pick one civ per player in balanced order', () => {
    let state = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))

    let result = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    result = processDraftInput(result.state, { type: 'BAN', seatIndex: 1, civIds: ['civ-4', 'civ-5', 'civ-6'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    state = result.state

    expect(state.steps[state.currentStepIndex]!.seats).toEqual([0])

    result = processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-10' })
    if (isDraftError(result)) throw new Error(result.error)
    expect(result.state.steps[result.state.currentStepIndex]!.seats).toEqual([1, 3])

    result = processDraftInput(result.state, { type: 'PICK', seatIndex: 1, civId: 'civ-20' })
    if (isDraftError(result)) throw new Error(result.error)
    expect(result.state.steps[result.state.currentStepIndex]!.seats).toEqual([1, 3])

    result = processDraftInput(result.state, { type: 'PICK', seatIndex: 3, civId: 'civ-21' })
    if (isDraftError(result)) throw new Error(result.error)
    expect(result.state.steps[result.state.currentStepIndex]!.seats).toEqual([2])

    result = processDraftInput(result.state, { type: 'PICK', seatIndex: 2, civId: 'civ-11' })
    if (isDraftError(result)) throw new Error(result.error)

    expect(result.state.status).toBe('complete')
    expect(result.state.picks).toEqual([
      { civId: 'civ-10', seatIndex: 0, stepIndex: 1 },
      { civId: 'civ-20', seatIndex: 1, stepIndex: 2 },
      { civId: 'civ-21', seatIndex: 3, stepIndex: 2 },
      { civId: 'civ-11', seatIndex: 2, stepIndex: 3 },
    ])
  })

  test('full 3v3 rosters group adjacent same-team pick steps', () => {
    const draft = startDraft(createDraft('match-123', default3v3, create3v3PlayerSeats(), createTestCivPool()))
    expect(draft.steps.slice(1).map(step => step.seats)).toEqual([[0], [1, 3], [2, 4], [5]])
  })

  test('full 4v4 rosters group adjacent same-team pick steps', () => {
    const draft = startDraft(createDraft('match-4v4', default4v4, create4v4PlayerSeats(), createTestCivPool()))
    expect(draft.steps.slice(1).map(step => step.seats)).toEqual([[0], [1, 3], [2], [5], [4, 6], [7]])
  })

  test('Red Death picks must come from dealt options', () => {
    let state = startDraft(
      createDraft('match-rd', redDeath2v2, createRdSeats(4), ['rd-a', 'rd-b', 'rd-c', 'rd-d'], { dealOptionsSize: 2 }),
    )
    state = { ...state, dealtCivIds: ['rd-a', 'rd-b'] }

    const invalidPick = processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'rd-c' })
    expect(isDraftError(invalidPick)).toBe(true)
    if (!isDraftError(invalidPick)) return
    expect(invalidPick.error).toBe('Civ rd-c is not in the dealt options')
  })

  test('Red Death duplicate factions keep picked factions available', () => {
    let state = startDraft(
      createDraft('match-rd-dup', redDeath2v2, createRdSeats(4), ['rd-a', 'rd-b', 'rd-c', 'rd-d'], {
        dealOptionsSize: 2,
        duplicateFactions: true,
      }),
    )
    state = { ...state, dealtCivIds: ['rd-a', 'rd-b'] }

    const result = processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'rd-a' })
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.state.availableCivIds).toContain('rd-a')
  })
})

describe('processDraftInput — PICK (simultaneous FFA)', () => {
  function completeFfaBanPhase(state: DraftState, seatCount = 4): DraftState {
    let nextState = state
    for (let seatIndex = 0; seatIndex < seatCount; seatIndex++) {
      const result = processDraftInput(
        nextState,
        {
          type: 'BAN',
          seatIndex,
          civIds: Array.from({ length: 2 }, (_, i) => `civ-${seatIndex * 2 + i + 1}`),
        },
        true,
      )
      if (isDraftError(result)) throw new Error(result.error)
      nextState = result.state
    }
    return nextState
  }

  test('keeps FFA seats on the same step until everyone locks a pick', () => {
    let state = startDraft(
      createDraft('match-ffa-shared-pick', defaultFfaSimultaneous, createFfaSeats(4), createTestCivPool()),
    )
    state = completeFfaBanPhase(state)

    expect(state.currentStepIndex).toBe(1)
    expect(state.steps[state.currentStepIndex]!.seats).toBe('all')

    const result = processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-20' })
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.state.status).toBe('active')
    expect(result.state.currentStepIndex).toBe(1)
    expect(result.state.picks).toContainEqual({ civId: 'civ-20', seatIndex: 0, stepIndex: 1 })
    expect(result.state.submissions[0]).toEqual(['civ-20'])
    expect(result.state.availableCivIds).not.toContain('civ-20')
  })
})

describe('processDraftInput — PICK (blind pick)', () => {
  test('locks unique blind picks once every active seat submits', () => {
    let state = startDraft(
      createDraft('match-blind-unique', default2v2BlindPick, create2v2Seats(), createTestCivPool()),
    )
    state = startDraftBanPhase(state)

    expect(state.steps[state.currentStepIndex]).toEqual({
      action: 'pick',
      seats: 'all',
      count: 1,
      timer: 60,
      blind: true,
      blindPickRound: 0,
      fallbackPickOrder: [0, 1, 3, 2],
    })

    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-10' }))
    expect(state.submissions[0]).toEqual(['civ-10'])
    expect(state.picks).toEqual([])

    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 1, civId: 'civ-20' }))
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 2, civId: 'civ-11' }))
    const result = processDraftInput(state, { type: 'PICK', seatIndex: 3, civId: 'civ-21' })
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.state.status).toBe('complete')
    expect(result.state.picks).toEqual([
      { civId: 'civ-10', seatIndex: 0, stepIndex: 1 },
      { civId: 'civ-20', seatIndex: 1, stepIndex: 1 },
      { civId: 'civ-11', seatIndex: 2, stepIndex: 1 },
      { civId: 'civ-21', seatIndex: 3, stepIndex: 1 },
    ])
    expect(result.state.availableCivIds).not.toContain('civ-10')
    expect(result.state.blindPickReveal).toBeNull()
    expect(result.events).toContainEqual({ type: 'PICK_SUBMITTED', seatIndex: 3, civId: 'civ-21', blind: true })
    expect(result.events).toContainEqual({ type: 'DRAFT_COMPLETE' })
  })

  test('rejects blind picks already submitted by a teammate but still allows opponent conflicts', () => {
    let state = startDraft(
      createDraft('match-blind-team-duplicate', default2v2BlindPick, create2v2Seats(), createTestCivPool()),
    )
    state = startDraftBanPhase(state)
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-10' }))

    const teammateResult = processDraftInput(state, { type: 'PICK', seatIndex: 2, civId: 'civ-10' })
    expect(isDraftError(teammateResult)).toBe(true)
    if (!isDraftError(teammateResult)) return
    expect(teammateResult.error).toBe('Civ civ-10 was already picked in this step')

    const opponentResult = processDraftInput(state, { type: 'PICK', seatIndex: 1, civId: 'civ-10' })
    expect(isDraftError(opponentResult)).toBe(false)
    if (isDraftError(opponentResult)) return
    expect(opponentResult.state.submissions[1]).toEqual(['civ-10'])
  })

  test('reveals duplicate blind picks, removes conflict leaders, and redrafts conflicted seats', () => {
    let state = startDraft(
      createDraft('match-blind-conflict', default2v2BlindPick, create2v2Seats(), createTestCivPool()),
    )
    state = startDraftBanPhase(state)

    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-10' }))
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 1, civId: 'civ-10' }))
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 2, civId: 'civ-11' }))
    const revealResult = processDraftInput(state, { type: 'PICK', seatIndex: 3, civId: 'civ-12' })
    expect(isDraftError(revealResult)).toBe(false)
    if (isDraftError(revealResult)) return

    state = revealResult.state
    expect(state.status).toBe('active')
    expect(state.steps[state.currentStepIndex]).toEqual({
      action: 'pick',
      seats: [0, 1],
      count: 0,
      timer: 5,
      reveal: true,
      blindPickRound: 0,
      fallbackPickOrder: [0, 1, 3, 2],
      redraftTimer: 60,
    })
    expect(state.steps[state.currentStepIndex + 1]).toEqual({
      action: 'pick',
      seats: [0, 1],
      count: 1,
      timer: 60,
      blind: true,
      blindPickRound: 1,
      fallbackPickOrder: [0, 1, 3, 2],
    })
    expect(getPendingSeats(state)).toEqual([])
    expect(state.picks).toEqual([
      { civId: 'civ-11', seatIndex: 2, stepIndex: 1 },
      { civId: 'civ-12', seatIndex: 3, stepIndex: 1 },
    ])
    expect(state.blindPickReveal).toEqual({
      round: 0,
      picks: [
        { civId: 'civ-10', seatIndex: 0, stepIndex: 1 },
        { civId: 'civ-10', seatIndex: 1, stepIndex: 1 },
        { civId: 'civ-11', seatIndex: 2, stepIndex: 1 },
        { civId: 'civ-12', seatIndex: 3, stepIndex: 1 },
      ],
      conflictCivIds: ['civ-10'],
      conflictedSeatIndexes: [0, 1],
      maxRedrafts: 2,
    })
    expect(state.blindPickBans).toEqual([
      { civId: 'civ-10', seatIndex: 0, stepIndex: 1 },
      { civId: 'civ-10', seatIndex: 1, stepIndex: 1 },
    ])
    expect(state.availableCivIds).not.toContain('civ-10')
    expect(revealResult.events).toContainEqual(
      expect.objectContaining({
        type: 'BLIND_PICKS_REVEALED',
        conflictCivIds: ['civ-10'],
        conflictedSeatIndexes: [0, 1],
        round: 0,
      }),
    )

    state = resolveState(processDraftInput(state, { type: 'TIMEOUT' }))
    expect(state.steps[state.currentStepIndex]).toEqual({
      action: 'pick',
      seats: [0, 1],
      count: 1,
      timer: 60,
      blind: true,
      blindPickRound: 1,
      fallbackPickOrder: [0, 1, 3, 2],
    })

    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-13' }))
    const completeResult = processDraftInput(state, { type: 'PICK', seatIndex: 1, civId: 'civ-14' })
    expect(isDraftError(completeResult)).toBe(false)
    if (isDraftError(completeResult)) return

    expect(completeResult.state.status).toBe('complete')
    expect(completeResult.state.picks).toEqual([
      { civId: 'civ-11', seatIndex: 2, stepIndex: 1 },
      { civId: 'civ-12', seatIndex: 3, stepIndex: 1 },
      { civId: 'civ-13', seatIndex: 0, stepIndex: 3 },
      { civId: 'civ-14', seatIndex: 1, stepIndex: 3 },
    ])
  })

  test('after two conflicted redrafts, priority seat keeps the conflict leader', () => {
    let state = startDraft(
      createDraft('match-blind-fallback', default1v1BlindPick, createDuelSeats(), createTestCivPool()),
    )
    state = completeDuelBlindBanPhase(state)

    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-10' }))
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 1, civId: 'civ-10' }))
    state = resolveState(processDraftInput(state, { type: 'TIMEOUT' }))

    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-11' }))
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 1, civId: 'civ-11' }))
    state = resolveState(processDraftInput(state, { type: 'TIMEOUT' }))

    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-12' }))
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 1, civId: 'civ-12' }))
    expect(state.steps[state.currentStepIndex]).toEqual({
      action: 'pick',
      seats: [0, 1],
      count: 0,
      timer: 5,
      reveal: true,
      blindPickRound: 2,
      fallbackPickOrder: [0, 1],
      redraftTimer: 60,
    })
    expect(state.steps[state.currentStepIndex + 1]).toEqual({
      action: 'pick',
      seats: [1],
      count: 1,
      timer: 60,
      blind: true,
      blindPickRound: 3,
      fallbackPickOrder: [0, 1],
    })
    expect(state.picks).toEqual([{ civId: 'civ-12', seatIndex: 0, stepIndex: 5 }])

    state = resolveState(processDraftInput(state, { type: 'TIMEOUT' }))
    expect(state.availableCivIds).not.toContain('civ-10')
    expect(state.availableCivIds).not.toContain('civ-11')
    expect(state.availableCivIds).not.toContain('civ-12')

    const result = processDraftInput(state, { type: 'PICK', seatIndex: 1, civId: 'civ-13' })
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.state.status).toBe('complete')
    expect(result.state.picks).toEqual([
      { civId: 'civ-12', seatIndex: 0, stepIndex: 5 },
      { civId: 'civ-13', seatIndex: 1, stepIndex: 7 },
    ])
  })

  test('resolves by priority early when banning the conflict would leave too few leaders', () => {
    const tinyBlindFormat = {
      id: 'test-tiny-blind',
      name: 'Tiny Blind',
      gameMode: '1v1' as const,
      redDeath: false,
      blindBans: false,
      getSteps: () => [
        {
          action: 'pick' as const,
          seats: 'all' as const,
          count: 1,
          timer: 60,
          blind: true,
          blindPickRound: 0,
          fallbackPickOrder: [0, 1],
        },
      ],
    }
    let state = startDraft(
      createDraft('match-blind-tiny-pool', tinyBlindFormat, createDuelSeats(), ['civ-10', 'civ-11']),
    )

    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-10' }))
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 1, civId: 'civ-10' }))

    expect(state.steps[state.currentStepIndex]).toEqual({
      action: 'pick',
      seats: [0, 1],
      count: 0,
      timer: 5,
      reveal: true,
      blindPickRound: 0,
      fallbackPickOrder: [0, 1],
      redraftTimer: 60,
    })
    expect(state.steps[state.currentStepIndex + 1]).toEqual({
      action: 'pick',
      seats: [1],
      count: 1,
      timer: 60,
      blind: true,
      blindPickRound: 1,
      fallbackPickOrder: [0, 1],
    })
    expect(state.picks).toEqual([{ civId: 'civ-10', seatIndex: 0, stepIndex: 0 }])
    expect(state.blindPickBans).toEqual([])

    state = resolveState(processDraftInput(state, { type: 'TIMEOUT' }))
    const result = processDraftInput(state, { type: 'PICK', seatIndex: 1, civId: 'civ-11' })
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return
    expect(result.state.status).toBe('complete')
  })

  test('allows duplicate blind picks without redrafting when duplicate factions are enabled', () => {
    let state = startDraft(
      createDraft('match-blind-duplicates', default1v1BlindPick, createDuelSeats(), createTestCivPool(), {
        duplicateFactions: true,
      }),
    )
    state = completeDuelBlindBanPhase(state)

    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-10' }))
    const result = processDraftInput(state, { type: 'PICK', seatIndex: 1, civId: 'civ-10' })
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.state.status).toBe('complete')
    expect(result.state.picks).toEqual([
      { civId: 'civ-10', seatIndex: 0, stepIndex: 1 },
      { civId: 'civ-10', seatIndex: 1, stepIndex: 1 },
    ])
    expect(result.state.availableCivIds).toContain('civ-10')
    expect(result.state.blindPickBans).toEqual([])
  })

  test('duplicate factions still reject unavailable blind picks', () => {
    const state = completeDuelBlindBanPhase(
      startDraft(
        createDraft(
          'match-blind-duplicates-availability',
          default1v1BlindPick,
          createDuelSeats(),
          createTestCivPool(),
          { duplicateFactions: true },
        ),
      ),
    )

    const bannedPick = processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-1' })
    expect(isDraftError(bannedPick)).toBe(true)
    if (!isDraftError(bannedPick)) return
    expect(bannedPick.error).toBe('Civ civ-1 is not available')

    const missingPick = processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'missing-civ' })
    expect(isDraftError(missingPick)).toBe(true)
    if (!isDraftError(missingPick)) return
    expect(missingPick.error).toBe('Civ missing-civ is not available')
  })

  test('validates Red Death blind picks against per-seat dealt options', () => {
    let state = startDraft(
      createDraft('match-rd-blind', redDeath2v2BlindPick, createRdSeats(4), ['rd-a', 'rd-b', 'rd-c', 'rd-d'], {
        dealOptionsSize: 1,
      }),
    )
    state = {
      ...state,
      dealtCivIdsBySeat: {
        0: ['rd-a'],
        1: ['rd-b'],
        2: ['rd-c'],
        3: ['rd-d'],
      },
    }

    const invalid = processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'rd-b' })
    expect(isDraftError(invalid)).toBe(true)
    if (!isDraftError(invalid)) return
    expect(invalid.error).toBe('Civ rd-b is not in the dealt options')

    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'rd-a' }))
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 1, civId: 'rd-b' }))
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 2, civId: 'rd-c' }))
    const result = processDraftInput(state, { type: 'PICK', seatIndex: 3, civId: 'rd-d' })
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return
    expect(result.state.status).toBe('complete')
  })
})

describe('processDraftInput — CivBlitz', () => {
  test('locks unique kits once every active seat submits', () => {
    let state = startDraft(createCivBlitzDraft('match-civblitz-unique'))
    expect(state.steps[state.currentStepIndex]).toEqual({
      action: 'pick',
      seats: 'all',
      count: 1,
      timer: 60,
      blind: true,
      blindPickRound: 0,
      civBlitz: true,
      civBlitzCategories: ['civilizationAbility', 'leaderAbility', 'infrastructure', 'unit'],
    })
    expect(state.civBlitz?.optionsBySeat[0]?.unit).toEqual(['uu-1', 'uu-2', 'uu-3', 'uu-4'])

    state = resolveState(
      processDraftInput(state, { type: 'CIV_BLITZ_SUBMIT', seatIndex: 0, kit: createCivBlitzKit(1) }),
    )
    expect(state.submissions[0]).toEqual(['__civblitz__'])
    expect(state.civBlitz?.lockedKits).toEqual({})

    state = resolveState(
      processDraftInput(state, { type: 'CIV_BLITZ_SUBMIT', seatIndex: 1, kit: createCivBlitzKit(2) }),
    )
    state = resolveState(
      processDraftInput(state, { type: 'CIV_BLITZ_SUBMIT', seatIndex: 2, kit: createCivBlitzKit(3) }),
    )
    const result = processDraftInput(state, { type: 'CIV_BLITZ_SUBMIT', seatIndex: 3, kit: createCivBlitzKit(4) })
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.state.status).toBe('complete')
    expect(result.state.picks).toEqual([])
    expect(result.state.civBlitz?.lockedKits[0]).toEqual(createCivBlitzKit(1))
    expect(result.state.civBlitz?.lockedKits[3]).toEqual(createCivBlitzKit(4))
    expect(result.events).toContainEqual({
      type: 'CIV_BLITZ_SUBMITTED',
      seatIndex: 3,
      categories: ['civilizationAbility', 'leaderAbility', 'infrastructure', 'unit'],
      blind: true,
    })
    expect(result.events).toContainEqual({ type: 'DRAFT_COMPLETE' })
  })

  test('redrafts only conflicted component categories', () => {
    let state = startDraft(createCivBlitzDraft('match-civblitz-conflict'))

    state = resolveState(
      processDraftInput(state, { type: 'CIV_BLITZ_SUBMIT', seatIndex: 0, kit: createCivBlitzKit(1) }),
    )
    state = resolveState(
      processDraftInput(state, { type: 'CIV_BLITZ_SUBMIT', seatIndex: 1, kit: createCivBlitzKit(2, { unit: 'uu-1' }) }),
    )
    state = resolveState(
      processDraftInput(state, { type: 'CIV_BLITZ_SUBMIT', seatIndex: 2, kit: createCivBlitzKit(3) }),
    )
    const revealResult = processDraftInput(
      state,
      { type: 'CIV_BLITZ_SUBMIT', seatIndex: 3, kit: createCivBlitzKit(4) },
      { random: () => 0 },
    )
    expect(isDraftError(revealResult)).toBe(false)
    if (isDraftError(revealResult)) return

    state = revealResult.state
    expect(state.status).toBe('active')
    expect(state.steps[state.currentStepIndex]).toEqual({
      action: 'pick',
      seats: [0, 1],
      count: 0,
      timer: 5,
      reveal: true,
      blindPickRound: 0,
      redraftTimer: 60,
      civBlitz: true,
      civBlitzCategoriesBySeat: { 0: ['unit'], 1: ['unit'] },
    })
    expect(state.steps[state.currentStepIndex + 1]).toEqual({
      action: 'pick',
      seats: [0, 1],
      count: 1,
      timer: 60,
      blind: true,
      blindPickRound: 1,
      civBlitz: true,
      civBlitzCategoriesBySeat: { 0: ['unit'], 1: ['unit'] },
    })
    expect(state.civBlitz?.lockedKits[0]).toEqual({
      civilizationAbility: 'ca-1',
      leaderAbility: 'la-1',
      infrastructure: 'ui-1',
    })
    expect(state.civBlitz?.lockedKits[1]).toEqual({
      civilizationAbility: 'ca-2',
      leaderAbility: 'la-2',
      infrastructure: 'ui-2',
    })
    expect(state.civBlitz?.lockedKits[2]).toEqual(createCivBlitzKit(3))
    expect(state.civBlitz?.reveal?.conflictComponentIds).toEqual(['uu-1'])
    expect(state.civBlitz?.conflictBans).toEqual([
      { componentId: 'uu-1', category: 'unit', seatIndex: 0, stepIndex: 0 },
      { componentId: 'uu-1', category: 'unit', seatIndex: 1, stepIndex: 0 },
    ])
    expect(revealResult.events).toContainEqual(
      expect.objectContaining({
        type: 'CIV_BLITZ_REVEALED',
        conflictComponentIds: ['uu-1'],
        conflictedSeatIndexes: [0, 1],
        categoriesBySeat: { 0: ['unit'], 1: ['unit'] },
        round: 0,
      }),
    )
    expect(state.civBlitz?.optionsBySeat[0]?.unit).toEqual(['uu-2', 'uu-5', 'uu-6', 'uu-7'])

    state = resolveState(processDraftInput(state, { type: 'TIMEOUT' }, { random: () => 0 }))
    state = resolveState(processDraftInput(state, { type: 'CIV_BLITZ_SUBMIT', seatIndex: 0, kit: { unit: 'uu-2' } }))
    const result = processDraftInput(state, { type: 'CIV_BLITZ_SUBMIT', seatIndex: 1, kit: { unit: 'uu-5' } })
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return
    expect(result.state.status).toBe('complete')
    expect(result.state.civBlitz?.lockedKits[0]).toEqual(createCivBlitzKit(1, { unit: 'uu-2' }))
    expect(result.state.civBlitz?.lockedKits[1]).toEqual(createCivBlitzKit(2, { unit: 'uu-5' }))
  })

  test('timeout auto-selects missing kits from dealt options', () => {
    let state = startDraft(createCivBlitzDraft('match-civblitz-timeout'))
    state = resolveState(
      processDraftInput(state, { type: 'CIV_BLITZ_SUBMIT', seatIndex: 0, kit: createCivBlitzKit(4) }),
    )

    const result = processDraftInput(state, { type: 'TIMEOUT' }, { random: () => 0 })
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.events).toContainEqual({
      type: 'TIMEOUT_APPLIED',
      seatIndex: 1,
      selections: ['ca-1', 'la-1', 'ui-1', 'uu-1'],
    })
    expect(result.state.status).toBe('active')
    expect(result.state.civBlitz?.lockedKits[0]).toEqual(createCivBlitzKit(4))
    expect(result.state.civBlitz?.reveal?.conflictedSeatIndexes).toEqual([1, 2, 3])
    expect(result.state.steps[result.state.currentStepIndex]).toEqual(
      expect.objectContaining({ reveal: true, timer: 5, civBlitz: true }),
    )
  })

  test('auto-locks remaining conflicts after max redrafts', () => {
    let state = startDraft(createCivBlitzDraft('match-civblitz-max-redrafts'))

    state = resolveState(
      processDraftInput(state, { type: 'CIV_BLITZ_SUBMIT', seatIndex: 0, kit: createCivBlitzKit(1) }),
    )
    state = resolveState(
      processDraftInput(state, { type: 'CIV_BLITZ_SUBMIT', seatIndex: 1, kit: createCivBlitzKit(2, { unit: 'uu-1' }) }),
    )
    state = resolveState(
      processDraftInput(state, { type: 'CIV_BLITZ_SUBMIT', seatIndex: 2, kit: createCivBlitzKit(3) }),
    )
    state = resolveState(
      processDraftInput(
        state,
        { type: 'CIV_BLITZ_SUBMIT', seatIndex: 3, kit: createCivBlitzKit(4) },
        { random: () => 0 },
      ),
    )
    state = resolveState(processDraftInput(state, { type: 'TIMEOUT' }, { random: () => 0 }))

    state = resolveState(processDraftInput(state, { type: 'CIV_BLITZ_SUBMIT', seatIndex: 0, kit: { unit: 'uu-2' } }))
    state = resolveState(
      processDraftInput(state, { type: 'CIV_BLITZ_SUBMIT', seatIndex: 1, kit: { unit: 'uu-2' } }, { random: () => 0 }),
    )
    expect(state.civBlitz?.reveal?.round).toBe(1)
    state = resolveState(processDraftInput(state, { type: 'TIMEOUT' }, { random: () => 0 }))

    state = resolveState(processDraftInput(state, { type: 'CIV_BLITZ_SUBMIT', seatIndex: 0, kit: { unit: 'uu-5' } }))
    state = resolveState(
      processDraftInput(state, { type: 'CIV_BLITZ_SUBMIT', seatIndex: 1, kit: { unit: 'uu-5' } }, { random: () => 0 }),
    )
    expect(state.civBlitz?.lockedKits[0]).toEqual(createCivBlitzKit(1, { unit: 'uu-5' }))
    expect(state.steps[state.currentStepIndex + 1]).toEqual({
      action: 'pick',
      seats: [1],
      count: 1,
      timer: 60,
      blind: true,
      blindPickRound: 3,
      civBlitz: true,
      civBlitzCategoriesBySeat: { 1: ['unit'] },
    })

    state = resolveState(processDraftInput(state, { type: 'TIMEOUT' }, { random: () => 0 }))
    const result = processDraftInput(
      state,
      { type: 'CIV_BLITZ_SUBMIT', seatIndex: 1, kit: { unit: 'uu-6' } },
      { random: () => 0 },
    )
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.state.status).toBe('complete')
    expect(result.state.civBlitz?.lockedKits[0]).toEqual(createCivBlitzKit(1, { unit: 'uu-5' }))
    expect(result.state.civBlitz?.lockedKits[1]).toEqual(createCivBlitzKit(2, { unit: 'uu-6' }))
    expect(result.events).toContainEqual({ type: 'DRAFT_COMPLETE' })
  })
})

// ── Full 2v2 Draft Flow ─────────────────────────────────────

describe('full 2v2 draft flow', () => {
  test('completes entire draft successfully', () => {
    let state = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))

    // Step 0: Blind bans (3 each)
    let result = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    result = processDraftInput(result.state, { type: 'BAN', seatIndex: 1, civIds: ['civ-4', 'civ-5', 'civ-6'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    state = result.state

    // Step 1: Team A picks 1
    result = processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-10' })
    if (isDraftError(result)) throw new Error(result.error)
    state = result.state

    // Step 2-3: Team B picks with B1 then B2
    result = processDraftInput(state, { type: 'PICK', seatIndex: 1, civId: 'civ-20' })
    if (isDraftError(result)) throw new Error(result.error)
    result = processDraftInput(result.state, { type: 'PICK', seatIndex: 3, civId: 'civ-21' })
    if (isDraftError(result)) throw new Error(result.error)
    state = result.state

    // Step 4: A2 closes the draft
    result = processDraftInput(state, { type: 'PICK', seatIndex: 2, civId: 'civ-11' })
    if (isDraftError(result)) throw new Error(result.error)
    state = result.state

    // Draft should be complete
    expect(state.status).toBe('complete')
    expect(state.bans).toHaveLength(6)
    expect(state.picks).toHaveLength(4)
    expect(result.events).toContainEqual({ type: 'DRAFT_COMPLETE' })
  })
})

// ── Full FFA Draft Flow ─────────────────────────────────────

describe('full FFA draft flow', () => {
  test('completes 4-player FFA draft', () => {
    let state = startDraft(
      createDraft('match-ffa', defaultFfa, createFfaSeats(4), createTestCivPool(), { banCount: 2 }),
    )

    // Step 0: Everyone bans 2 (simultaneous/blind)
    for (let i = 0; i < 4; i++) {
      const result = processDraftInput(
        state,
        {
          type: 'BAN',
          seatIndex: i,
          civIds: [`civ-${i * 2 + 1}`, `civ-${i * 2 + 2}`],
        },
        true,
      )
      if (isDraftError(result)) throw new Error(result.error)
      state = result.state
    }

    // Should have 8 bans total
    expect(state.bans).toHaveLength(8)
    expect(state.currentStepIndex).toBe(1)
    expect(state.steps[state.currentStepIndex]!.seats).toEqual([0])

    // Steps 1-4: Seat-order picks
    for (let i = 0; i < 4; i++) {
      const result = processDraftInput(state, {
        type: 'PICK',
        seatIndex: i,
        civId: `civ-${20 + i}`,
      })
      if (isDraftError(result)) throw new Error(result.error)
      state = result.state
    }

    // Draft complete
    expect(state.status).toBe('complete')
    expect(state.picks).toHaveLength(4)
  })
})

// ── TIMEOUT with Random Selection ───────────────────────────

describe('processDraftInput — TIMEOUT', () => {
  test('auto-selects random civs for missing submissions', () => {
    let state = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))

    // Only seat 0 submits
    let result = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    state = result.state

    // Trigger timeout
    result = processDraftInput(state, { type: 'TIMEOUT' }, true)
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    // Should have applied timeout for seat 1
    expect(result.events).toContainEqual(
      expect.objectContaining({
        type: 'TIMEOUT_APPLIED',
        seatIndex: 1,
      }),
    )

    // Bans should be complete (6 total: 3 from seat 0, 3 random for seat 1)
    expect(result.state.bans).toHaveLength(6)
    expect(result.state.currentStepIndex).toBe(1) // Advanced to next step
  })

  test('timeout bans stay unique within a timed-out seat submission', () => {
    let state = startDraft(createDraft('match-timeout-unique-seat', default2v2, create2v2Seats(), createTestCivPool()))

    const submitted = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)
    if (isDraftError(submitted)) throw new Error(submitted.error)
    state = submitted.state

    const timedOut = processDraftInput(state, { type: 'TIMEOUT' }, { blindBans: true, random: () => 0 })
    expect(isDraftError(timedOut)).toBe(false)
    if (isDraftError(timedOut)) return

    const timeoutSelections = timedOut.events
      .filter(
        (event): event is Extract<(typeof timedOut.events)[number], { type: 'TIMEOUT_APPLIED' }> =>
          event.type === 'TIMEOUT_APPLIED',
      )
      .flatMap(event => event.selections)

    expect(timeoutSelections).toHaveLength(3)
    expect(new Set(timeoutSelections).size).toBe(timeoutSelections.length)
    expect(timedOut.state.bans.filter(ban => ban.seatIndex === 1).map(ban => ban.civId)).toEqual(timeoutSelections)
  })

  test('timeout bans stay unique across all timed-out seats in the same step', () => {
    const state = startDraft(
      createDraft('match-timeout-unique-step', defaultFfaSimultaneous, createFfaSeats(4), createTestCivPool()),
    )

    const timedOut = processDraftInput(state, { type: 'TIMEOUT' }, { blindBans: true, random: () => 0 })
    expect(isDraftError(timedOut)).toBe(false)
    if (isDraftError(timedOut)) return

    const timeoutSelections = timedOut.events
      .filter(
        (event): event is Extract<(typeof timedOut.events)[number], { type: 'TIMEOUT_APPLIED' }> =>
          event.type === 'TIMEOUT_APPLIED',
      )
      .flatMap(event => event.selections)

    expect(timeoutSelections).toHaveLength(8)
    expect(new Set(timeoutSelections).size).toBe(timeoutSelections.length)
    expect(new Set(timedOut.state.bans.map(ban => ban.civId)).size).toBe(timedOut.state.bans.length)
  })

  test('timeout on pick phase cancels draft instead of random picking', () => {
    let state = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))

    // Complete ban phase
    let result = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    result = processDraftInput(result.state, { type: 'BAN', seatIndex: 1, civIds: ['civ-4', 'civ-5', 'civ-6'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    state = result.state

    // Now at pick phase for seat 0, trigger timeout without pick
    result = processDraftInput(state, { type: 'TIMEOUT' }, false)
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.events).toContainEqual(
      expect.objectContaining({
        type: 'TIMEOUT_APPLIED',
        seatIndex: 0,
      }),
    )
    expect(result.events).toContainEqual({ type: 'DRAFT_CANCELLED', reason: 'timeout' })
    expect(result.state.status).toBe('cancelled')
    expect(result.state.cancelReason).toBe('timeout')
    expect(result.state.picks.length).toBe(0)
  })

  test('timeout on a partial double pick creates a single-seat fallback phase', () => {
    let state = startDraft(createDraft('match-double-fallback', default2v2, create2v2Seats(), createTestCivPool()))

    let result = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    result = processDraftInput(result.state, { type: 'BAN', seatIndex: 1, civIds: ['civ-4', 'civ-5', 'civ-6'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    state = result.state

    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-10' }, false))
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 1, civId: 'civ-20' }, false))

    result = processDraftInput(state, { type: 'TIMEOUT' }, false)
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.state.status).toBe('active')
    expect(result.state.currentStepIndex).toBe(3)
    expect(result.state.steps[result.state.currentStepIndex]).toEqual({
      action: 'pick',
      seats: [3],
      count: 1,
      timer: 60,
      fallbackForStepIndex: 2,
    })
    expect(result.state.picks).toContainEqual({ civId: 'civ-20', seatIndex: 1, stepIndex: 2 })
    expect(result.events).toEqual([{ type: 'STEP_ADVANCED', stepIndex: 3 }])
  })

  test('fallback double pick phase resolves and continues the draft', () => {
    let state = startDraft(
      createDraft('match-double-fallback-resolve', default2v2, create2v2Seats(), createTestCivPool()),
    )

    let result = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    result = processDraftInput(result.state, { type: 'BAN', seatIndex: 1, civIds: ['civ-4', 'civ-5', 'civ-6'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    state = result.state

    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-10' }, false))
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 1, civId: 'civ-20' }, false))
    state = resolveState(processDraftInput(state, { type: 'TIMEOUT' }, false))

    result = processDraftInput(state, { type: 'PICK', seatIndex: 3, civId: 'civ-21' }, false)
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.state.status).toBe('active')
    expect(result.state.currentStepIndex).toBe(4)
    expect(result.state.steps[result.state.currentStepIndex]!.seats).toEqual([2])
    expect(result.state.picks).toContainEqual({ civId: 'civ-21', seatIndex: 3, stepIndex: 3 })
  })

  test('timeout on a double pick with neither player submitted cancels immediately', () => {
    let state = startDraft(createDraft('match-double-both-timeout', default2v2, create2v2Seats(), createTestCivPool()))

    let result = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    result = processDraftInput(result.state, { type: 'BAN', seatIndex: 1, civIds: ['civ-4', 'civ-5', 'civ-6'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    state = result.state
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-10' }, false))

    result = processDraftInput(state, { type: 'TIMEOUT' }, false)
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.state.status).toBe('cancelled')
    expect(result.state.cancelReason).toBe('timeout')
    expect(result.events).toContainEqual({ type: 'TIMEOUT_APPLIED', seatIndex: 1, selections: [] })
    expect(result.events).toContainEqual({ type: 'TIMEOUT_APPLIED', seatIndex: 3, selections: [] })
  })

  test('timeout on a fallback double pick phase cancels the draft', () => {
    let state = startDraft(
      createDraft('match-double-fallback-timeout', default2v2, create2v2Seats(), createTestCivPool()),
    )

    let result = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    result = processDraftInput(result.state, { type: 'BAN', seatIndex: 1, civIds: ['civ-4', 'civ-5', 'civ-6'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    state = result.state

    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-10' }, false))
    state = resolveState(processDraftInput(state, { type: 'PICK', seatIndex: 1, civId: 'civ-20' }, false))
    state = resolveState(processDraftInput(state, { type: 'TIMEOUT' }, false))

    result = processDraftInput(state, { type: 'TIMEOUT' }, false)
    expect(isDraftError(result)).toBe(false)
    if (isDraftError(result)) return

    expect(result.state.status).toBe('cancelled')
    expect(result.state.cancelReason).toBe('timeout')
    expect(result.events).toContainEqual({ type: 'TIMEOUT_APPLIED', seatIndex: 3, selections: [] })
  })

  test('timeout on duel pick cancels immediately', () => {
    // Create a duel, start it, complete bans, then timeout on first pick
    let state = startDraft(createDraft('match-duel', default1v1, createDuelSeats(), createTestCivPool()))

    // Complete ban phase
    let result = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    result = processDraftInput(result.state, { type: 'BAN', seatIndex: 1, civIds: ['civ-4', 'civ-5', 'civ-6'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    state = result.state

    // Timeout seat 0's pick
    result = processDraftInput(state, { type: 'TIMEOUT' }, false)
    if (isDraftError(result)) throw new Error(result.error)

    expect(result.state.status).toBe('cancelled')
    expect(result.state.cancelReason).toBe('timeout')
    expect(result.state.picks).toHaveLength(0)
  })

  test('timeout on simultaneous FFA pick scrubs even after some seats locked picks', () => {
    let state = startDraft(
      createDraft('match-ffa-timeout', defaultFfaSimultaneous, createFfaSeats(4), createTestCivPool()),
    )

    for (let seatIndex = 0; seatIndex < 4; seatIndex++) {
      const result = processDraftInput(
        state,
        {
          type: 'BAN',
          seatIndex,
          civIds: Array.from({ length: 2 }, (_, i) => `civ-${seatIndex * 2 + i + 1}`),
        },
        true,
      )
      if (isDraftError(result)) throw new Error(result.error)
      state = result.state
    }

    const picked = processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-20' })
    if (isDraftError(picked)) throw new Error(picked.error)

    const timedOut = processDraftInput(picked.state, { type: 'TIMEOUT' }, true)
    expect(isDraftError(timedOut)).toBe(false)
    if (isDraftError(timedOut)) return

    expect(timedOut.state.status).toBe('cancelled')
    expect(timedOut.state.cancelReason).toBe('timeout')
    expect(timedOut.state.picks).toContainEqual({ civId: 'civ-20', seatIndex: 0, stepIndex: 1 })
  })

  test('timeout on Red Death pick selects from dealt options instead of scrubbing', () => {
    let state = startDraft(
      createDraft('match-rd-timeout', redDeath2v2, createRdSeats(4), ['rd-a', 'rd-b', 'rd-c', 'rd-d'], {
        dealOptionsSize: 2,
      }),
    )
    state = { ...state, dealtCivIds: ['rd-a', 'rd-b'] }

    const timedOut = processDraftInput(state, { type: 'TIMEOUT' }, false)
    expect(isDraftError(timedOut)).toBe(false)
    if (isDraftError(timedOut)) return

    expect(timedOut.state.status).toBe('active')
    expect(timedOut.state.currentStepIndex).toBe(1)
    expect(timedOut.state.picks).toHaveLength(1)
    expect(['rd-a', 'rd-b']).toContain(timedOut.state.picks[0]?.civId)
    expect(timedOut.events).toContainEqual(expect.objectContaining({ type: 'TIMEOUT_APPLIED', seatIndex: 0 }))
  })

  test('timeout on duplicate-faction Red Death pick does not consume the faction', () => {
    let state = startDraft(
      createDraft('match-rd-timeout-dup', redDeath2v2, createRdSeats(4), ['rd-a', 'rd-b', 'rd-c', 'rd-d'], {
        dealOptionsSize: 2,
        duplicateFactions: true,
      }),
    )
    state = { ...state, dealtCivIds: ['rd-a', 'rd-b'] }

    const timedOut = processDraftInput(state, { type: 'TIMEOUT' }, false)
    expect(isDraftError(timedOut)).toBe(false)
    if (isDraftError(timedOut)) return

    expect(timedOut.state.picks).toHaveLength(1)
    expect(['rd-a', 'rd-b']).toContain(timedOut.state.picks[0]?.civId)
    expect(timedOut.state.availableCivIds).toContain(timedOut.state.picks[0]!.civId)
  })

  test('timeout on duplicate-faction Red Death pick skips unavailable dealt factions', () => {
    let state = startDraft(
      createDraft('match-rd-timeout-dup-filtered', redDeath2v2, createRdSeats(4), ['rd-a', 'rd-b', 'rd-c', 'rd-d'], {
        dealOptionsSize: 2,
        duplicateFactions: true,
      }),
    )
    state = { ...state, availableCivIds: ['rd-b', 'rd-c', 'rd-d'], dealtCivIds: ['rd-a', 'rd-b'] }

    const timedOut = processDraftInput(state, { type: 'TIMEOUT' }, { blindBans: false, random: () => 0 })
    expect(isDraftError(timedOut)).toBe(false)
    if (isDraftError(timedOut)) return

    expect(timedOut.state.picks).toEqual([{ civId: 'rd-b', seatIndex: 0, stepIndex: 0 }])
    expect(timedOut.state.availableCivIds).toContain('rd-b')
  })
})

// ── Error Cases ─────────────────────────────────────────────

describe('error cases', () => {
  test('cannot start cancelled draft', () => {
    const draft = createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool())
    const cancelled = processDraftInput(draft, { type: 'CANCEL', reason: 'cancel' })
    if (isDraftError(cancelled)) throw new Error(cancelled.error)

    const result = processDraftInput(cancelled.state, { type: 'START' })
    expect(isDraftError(result)).toBe(true)
    if (!isDraftError(result)) return
    expect(result.error).toBe('Draft has been cancelled')
  })

  test('ban when draft not active', () => {
    const draft = createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool())
    const result = processDraftInput(draft, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)

    expect(isDraftError(result)).toBe(true)
    if (!isDraftError(result)) return
    expect(result.error).toBe('Draft is not active')
  })

  test('pick when draft not active', () => {
    const draft = createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool())
    const result = processDraftInput(draft, { type: 'PICK', seatIndex: 0, civId: 'civ-1' })

    expect(isDraftError(result)).toBe(true)
    if (!isDraftError(result)) return
    expect(result.error).toBe('Draft is not active')
  })

  test('timeout when draft not active', () => {
    const draft = createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool())
    const result = processDraftInput(draft, { type: 'TIMEOUT' }, false)

    expect(isDraftError(result)).toBe(true)
    if (!isDraftError(result)) return
    expect(result.error).toBe('Draft is not active')
  })

  test('invalid seat index for ban', () => {
    const state = startDraft(createDraft('match-123', default1v1, createDuelSeats(), createTestCivPool()))
    const result = processDraftInput(state, { type: 'BAN', seatIndex: 99, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)

    expect(isDraftError(result)).toBe(true)
    if (!isDraftError(result)) return
    expect(result.error).toBe('Seat 99 is not active in this step')
  })

  test('picking the same civ twice across consecutive team picks fails', () => {
    let state = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))

    // Complete ban phase
    let result = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    result = processDraftInput(result.state, { type: 'BAN', seatIndex: 1, civIds: ['civ-4', 'civ-5', 'civ-6'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    state = result.state

    // Team A picks 1
    result = processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-10' })
    if (isDraftError(result)) throw new Error(result.error)
    state = result.state

    // B1 picks first civ.
    result = processDraftInput(state, { type: 'PICK', seatIndex: 1, civId: 'civ-20' })
    if (isDraftError(result)) throw new Error(result.error)
    state = result.state

    // B2 tries to pick the same civ on the next step.
    result = processDraftInput(state, { type: 'PICK', seatIndex: 3, civId: 'civ-20' })
    expect(isDraftError(result)).toBe(true)
    if (!isDraftError(result)) return
    expect(result.error).toBe('Civ civ-20 is not available')
  })

  test('picking civ that was banned fails', () => {
    let state = startDraft(createDraft('match-123', default1v1, createDuelSeats(), createTestCivPool()))

    // Complete ban phase (civ-1 gets banned)
    let result = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    result = processDraftInput(result.state, { type: 'BAN', seatIndex: 1, civIds: ['civ-4', 'civ-5', 'civ-6'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    state = result.state

    // Try to pick banned civ
    result = processDraftInput(state, { type: 'PICK', seatIndex: 0, civId: 'civ-1' })
    expect(isDraftError(result)).toBe(true)
    if (!isDraftError(result)) return
    expect(result.error).toBe('Civ civ-1 is not available')
  })

  test('banning during pick phase fails', () => {
    let state = startDraft(createDraft('match-123', default1v1, createDuelSeats(), createTestCivPool()))

    // Complete ban phase
    let result = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    result = processDraftInput(result.state, { type: 'BAN', seatIndex: 1, civIds: ['civ-4', 'civ-5', 'civ-6'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    state = result.state

    // Try to ban during pick phase
    result = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-10', 'civ-11', 'civ-12'] }, true)
    expect(isDraftError(result)).toBe(true)
    if (!isDraftError(result)) return
    expect(result.error).toBe('Current step is not a ban phase')
  })
})

// ── Query Helpers ───────────────────────────────────────────

describe('query helpers', () => {
  test('getCurrentStep returns null for waiting draft', () => {
    const draft = createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool())
    expect(getCurrentStep(draft)).toBeNull()
  })

  test('getCurrentStep returns current step for active draft', () => {
    const state = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))
    const step = getCurrentStep(state)
    expect(step).not.toBeNull()
    expect(step!.action).toBe('ban')
  })

  test('getPendingSeats returns all seats in ban phase', () => {
    const state = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))
    expect(getPendingSeats(state)).toEqual([0, 1])
  })

  test('getPendingSeats returns remaining seats after partial submission', () => {
    let state = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))
    const result = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    state = result.state

    expect(getPendingSeats(state)).toEqual([1])
  })

  test('getPicksForSeat returns picks for specific seat', () => {
    const state = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))

    // Complete ban phase
    let result = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    result = processDraftInput(result.state, { type: 'BAN', seatIndex: 1, civIds: ['civ-4', 'civ-5', 'civ-6'] }, true)
    if (isDraftError(result)) throw new Error(result.error)

    // Team A picks
    result = processDraftInput(result.state, { type: 'PICK', seatIndex: 0, civId: 'civ-10' })
    if (isDraftError(result)) throw new Error(result.error)

    const picks = getPicksForSeat(result.state, 0)
    expect(picks).toHaveLength(1)
    expect(picks[0]!.civId).toBe('civ-10')
  })

  test('getBansForSeat returns bans for specific seat', () => {
    const state = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))

    // Complete ban phase
    let result = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: ['civ-1', 'civ-2', 'civ-3'] }, true)
    if (isDraftError(result)) throw new Error(result.error)
    result = processDraftInput(result.state, { type: 'BAN', seatIndex: 1, civIds: ['civ-4', 'civ-5', 'civ-6'] }, true)
    if (isDraftError(result)) throw new Error(result.error)

    const bans0 = getBansForSeat(result.state, 0)
    expect(bans0).toHaveLength(3)
    expect(bans0.map(b => b.civId).sort()).toEqual(['civ-1', 'civ-2', 'civ-3'])

    const bans1 = getBansForSeat(result.state, 1)
    expect(bans1).toHaveLength(3)
    expect(bans1.map(b => b.civId).sort()).toEqual(['civ-4', 'civ-5', 'civ-6'])
  })

  test('isPlayerTurn correctly identifies active player', () => {
    const state = startDraft(createDraft('match-123', default2v2, create2v2Seats(), createTestCivPool()))

    // In ban phase, only the first seat on each team is active.
    expect(isPlayerTurn(state, 'a1')).toBe(true)
    expect(isPlayerTurn(state, 'b1')).toBe(true)
    expect(isPlayerTurn(state, 'a2')).toBe(false)
    expect(isPlayerTurn(state, 'unknown')).toBe(false)
  })
})
