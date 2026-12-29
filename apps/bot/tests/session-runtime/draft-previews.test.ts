import type { DraftState } from '@civup/game'
import { describe, expect, test } from 'bun:test'
import { allLeaderIds, CIV_BLITZ_CATEGORIES, getDraftFormat, processDraftInput, isDraftError } from '@civup/game'
import {
  applyDraftPreview,
  censorDraftPreviews,
  resolveTimeoutWithPreviews,
  sanitizeDraftPreviews,
} from '../../src/session-runtime/draft-previews.ts'

describe('draft previews', () => {
  for (const blindPicks of [false, true]) {
    for (const blindBans of [false, true]) {
      test(`players preview picks only outside their own ban selection (blind bans: ${blindBans}, blind picks: ${blindPicks})`, () => {
        const format = getDraftFormat('2v2', { blindBans, blindPicks })
        let state = { ...createTeamBanState(), formatId: format.id, steps: format.getSteps(4, 3) }
        const empty = { bans: {}, picks: {} }
        const leader = allLeaderIds[15]!
        const banned = allLeaderIds[5]!
        const canPick = (seat: number) => !('error' in applyDraftPreview(state, empty, seat, 'pick', [leader]))
        expect([0, 1, 2, 3].map(canPick)).toEqual([false, !blindBans, true, true])
        for (const seat of [2, 3]) {
          const preview = applyDraftPreview(state, empty, seat, 'pick', [leader])
          if ('error' in preview) throw new Error(preview.error)
          expect(censorDraftPreviews(state, preview, seat - 2).picks).toEqual({ [seat]: [leader] })
          expect(censorDraftPreviews(state, preview, 3 - seat)).toEqual(empty)
          expect(censorDraftPreviews(state, preview, -1)).toEqual(empty)
        }
        const teammate = applyDraftPreview(state, empty, 2, 'pick', [banned])
        if ('error' in teammate) throw new Error(teammate.error)
        const ownBans = allLeaderIds.slice(0, blindBans ? 3 : 1)
        const banPreview = applyDraftPreview(state, teammate, 0, 'ban', ownBans)
        if ('error' in banPreview) throw new Error(banPreview.error)
        expect(censorDraftPreviews(state, banPreview, 2)).toEqual({ bans: { 0: ownBans }, picks: { 2: [banned] } })
        const ban = (seatIndex: number, civIds: string[]) => {
          const result = processDraftInput(state, { type: 'BAN', seatIndex, civIds }, blindBans)
          if (isDraftError(result)) throw new Error(result.error)
          state = result.state
        }
        if (blindBans) {
          ban(0, allLeaderIds.slice(0, 3))
          expect([0, 1, 2, 3].map(canPick)).toEqual([true, false, true, true])
        } else {
          const early = applyDraftPreview(state, teammate, 1, 'pick', [leader])
          if ('error' in early) throw new Error(early.error)
          ban(0, allLeaderIds.slice(0, 1))
          expect(censorDraftPreviews(state, early, 3).picks).toEqual({})
          expect([0, 1, 2, 3].map(canPick)).toEqual([true, false, true, true])
          const between = applyDraftPreview(state, teammate, 0, 'pick', [leader])
          expect(between).toMatchObject({ picks: { 0: [leader] } })
          ban(1, allLeaderIds.slice(1, 3))
          expect(censorDraftPreviews(state, between as typeof empty, 2).picks).toEqual({ 2: [banned] })
          expect([0, 1, 2, 3].map(canPick)).toEqual([false, true, true, true])
          ban(0, allLeaderIds.slice(3, 5))
        }
        const captain = applyDraftPreview(state, teammate, 0, 'pick', [leader])
        if ('error' in captain) throw new Error(captain.error)
        expect(censorDraftPreviews(state, captain, 2).picks).toEqual({ 0: [leader], 2: [banned] })
        expect(censorDraftPreviews(state, captain, 3)).toEqual(empty)
        expect(applyDraftPreview(state, captain, 0, 'ban', [leader])).toHaveProperty('error')
        ban(1, allLeaderIds.slice(blindBans ? 3 : 5, 6))
        expect(censorDraftPreviews(state, captain, 2).picks).toEqual({ 0: [leader] })
        expect(censorDraftPreviews(state, captain, 1)).toEqual(empty)
        expect(censorDraftPreviews({ ...state, status: 'complete' }, captain, 2)).toEqual(empty)
      })
    }
  }

  test('drops legacy pick previews kept alongside a player’s own ban previews', () => {
    const state = createTeamBanState()
    const bans = allLeaderIds.slice(0, 3)
    const legacy = { bans: { 0: bans }, picks: { 0: [allLeaderIds[4]!], 2: [allLeaderIds[5]!] } }
    expect(sanitizeDraftPreviews(state, legacy)).toEqual({ bans: { 0: bans }, picks: { 2: [allLeaderIds[5]!] } })
    expect(censorDraftPreviews(state, legacy, 2)).toEqual({ bans: { 0: bans }, picks: { 2: [allLeaderIds[5]!] } })
    expect(censorDraftPreviews(state, legacy, 1)).toEqual({ bans: {}, picks: {} })
  })

  test('ban timeouts use ban previews and do not carry a stale pick preview into picks', () => {
    for (const blindBans of [false, true]) {
      const state = createTeamBanState()
      state.steps = [
        { action: 'ban', seats: [0], count: 1, timer: 60 },
        { action: 'pick', seats: [0], count: 1, timer: 60 },
      ]
      const banned = allLeaderIds[2]!
      const stale = allLeaderIds[3]!
      const previews = sanitizeDraftPreviews(state, { bans: { 0: [banned] }, picks: { 0: [stale] } })
      expect(previews).toEqual({ bans: { 0: [banned] }, picks: {} })
      const result = resolveTimeoutWithPreviews(state, blindBans, previews, () => 0)
      if (isDraftError(result)) throw new Error(result.error)
      expect(result.state.bans.map(ban => ban.civId)).toEqual([banned])
      expect(result.state.currentStepIndex).toBe(1)
      expect(sanitizeDraftPreviews(result.state, previews)).toEqual({ bans: {}, picks: {} })
      expect(applyDraftPreview(result.state, previews, 0, 'pick', [stale])).toEqual({ bans: {}, picks: { 0: [stale] } })
    }
  })

  test('removes only the bans visible to the player when filtering early picks', () => {
    const ownBan = allLeaderIds[1]!
    const state = {
      ...createTeamBanState(),
      submissions: { 0: [ownBan] },
      pendingBlindBans: [{ seatIndex: 0, civId: ownBan, stepIndex: 0 }],
    }
    const previews = { bans: {}, picks: { 2: [ownBan], 3: [ownBan] } }
    expect(censorDraftPreviews(state, previews, 0).picks).toEqual({})
    expect(censorDraftPreviews(state, previews, 1).picks).toEqual({ 3: [ownBan] })
  })

  test('FFA players preview bans before submitting them and only their own picks afterwards', () => {
    for (const blindBans of [true, false]) {
      const format = getDraftFormat('ffa', { blindBans })
      const state = createTeamBanState()
      state.seats = state.seats.map(({ playerId, displayName }) => ({ playerId, displayName }))
      state.steps = format.getSteps(4, 5)
      state.formatId = format.id
      const empty = { bans: {}, picks: {} }
      const leader = allLeaderIds[7]!
      expect(applyDraftPreview(state, empty, 0, 'pick', [leader])).toHaveProperty('error')
      expect(censorDraftPreviews(state, { bans: {}, picks: { 0: [leader] } }, 0)).toEqual(empty)
      const banPreview = applyDraftPreview(state, empty, 0, 'ban', [leader])
      if ('error' in banPreview) throw new Error(banPreview.error)
      expect(censorDraftPreviews(state, banPreview, 0)).toEqual({ bans: { 0: [leader] }, picks: {} })
      expect(censorDraftPreviews(state, banPreview, 1)).toEqual(empty)
      const result = processDraftInput(
        state,
        { type: 'BAN', seatIndex: 0, civIds: allLeaderIds.slice(0, 5) },
        blindBans,
      )
      if (isDraftError(result)) throw new Error(result.error)
      const preview = applyDraftPreview(result.state, empty, 0, 'pick', [allLeaderIds[0]!, leader])
      if ('error' in preview) throw new Error(preview.error)
      expect(censorDraftPreviews(result.state, preview, 0).picks).toEqual({ 0: [leader] })
      expect(censorDraftPreviews(result.state, preview, 1)).toEqual(empty)
      expect(censorDraftPreviews(result.state, preview, -1)).toEqual(empty)
    }
  })

  test('a captain previews only bans while banning, then a pick after submitting', () => {
    const state = createTeamBanState()
    const bans = allLeaderIds.slice(0, 3)
    const picks = [allLeaderIds[4]!]
    const first = applyDraftPreview(state, { bans: {}, picks: {} }, 0, 'ban', bans)
    if ('error' in first) throw new Error(first.error)
    expect(applyDraftPreview(state, first, 0, 'pick', picks)).toHaveProperty('error')
    expect(censorDraftPreviews(state, first, 2)).toEqual({ bans: { 0: bans }, picks: {} })
    expect(censorDraftPreviews(state, first, 1)).toEqual({ bans: {}, picks: {} })
    expect(applyDraftPreview(state, first, 0, 'ban', [])).toEqual({ bans: {}, picks: {} })
    const result = processDraftInput(state, { type: 'BAN', seatIndex: 0, civIds: bans }, true)
    if (isDraftError(result)) throw new Error(result.error)
    const picked = applyDraftPreview(result.state, first, 0, 'pick', picks)
    expect(picked).toEqual({ bans: {}, picks: { 0: picks } })
    expect(censorDraftPreviews(result.state, picked as typeof first, 2).picks).toEqual({ 0: picks })
    expect(censorDraftPreviews(result.state, picked as typeof first, 1)).toEqual({ bans: {}, picks: {} })
  })

  for (const mode of ['1v1', 'ffa', '2v2'] as const) {
    for (const blind of [false, true]) {
      test(`${mode} previews stay private during other turns and end on lock (blind: ${blind})`, () => {
        const format = getDraftFormat(mode, { blindBans: blind, blindPicks: blind })
        const state = createTeamBanState()
        state.formatId = format.id
        if (mode === '1v1') state.seats = state.seats.slice(0, 2)
        if (mode === 'ffa') state.seats = state.seats.map(({ playerId, displayName }) => ({ playerId, displayName }))
        const empty = { bans: {}, picks: {} }
        const id = allLeaderIds[6]!
        const own = { bans: {}, picks: { 0: [id] } }
        for (const action of ['ban', 'pick'] as const) {
          for (const actor of state.seats.keys()) {
            state.steps = [{ action, seats: blind ? 'all' : [actor], count: 1, timer: 60, blind }]
            const preview = applyDraftPreview(state, empty, 0, 'pick', [id])
            if (action === 'ban' && (blind || actor === 0)) {
              expect(preview).toHaveProperty('error')
              expect(censorDraftPreviews(state, own, 0)).toEqual(empty)
              expect(censorDraftPreviews(state, own, 2)).toEqual(empty)
              continue
            }
            expect(preview).toEqual(own)
            expect(censorDraftPreviews(state, own, 0)).toEqual(own)
            expect(censorDraftPreviews(state, own, 1)).toEqual(empty)
            expect(censorDraftPreviews(state, own, 2)).toEqual(mode === '2v2' ? own : empty)
            expect(censorDraftPreviews(state, own, -1)).toEqual(empty)
            expect(applyDraftPreview(state, empty, -1, 'pick', [id])).toHaveProperty('error')
          }
        }
        const locked = blind
          ? { ...state, submissions: { 0: [id] } }
          : { ...state, picks: [{ seatIndex: 0, stepIndex: 0, civId: id }] }
        expect(censorDraftPreviews(locked, own, 0)).toEqual(empty)
        expect(applyDraftPreview(locked, empty, 0, 'pick', [id])).toHaveProperty('error')
        expect(applyDraftPreview({ ...state, status: 'complete' }, empty, 0, 'pick', [id])).toHaveProperty('error')
      })
    }
  }

  test('visible locks prune previews without disclosing a hidden opponent pick', () => {
    const [teammate, opponent, taken, banned, conflict] = allLeaderIds
    const state = createBlindPickState({ 2: [teammate!], 1: [opponent!] })
    state.picks = [{ seatIndex: 3, stepIndex: 0, civId: taken! }]
    state.bans = [{ seatIndex: 0, stepIndex: 0, civId: banned! }]
    state.blindPickBans = [{ seatIndex: 0, stepIndex: 0, civId: conflict! }]
    const result = applyDraftPreview(state, { bans: {}, picks: {} }, 0, 'pick', allLeaderIds.slice(0, 5))
    expect(result).toEqual({ bans: {}, picks: { 0: [opponent] } })
    expect(censorDraftPreviews(state, { bans: {}, picks: { 0: [teammate!] } }, 0).picks).toEqual({})
    expect(
      applyDraftPreview(
        { ...state, duplicateFactions: true },
        { bans: {}, picks: {} },
        0,
        'pick',
        allLeaderIds.slice(0, 5),
      ),
    ).toEqual({ bans: {}, picks: { 0: [teammate, opponent, taken] } })
  })

  test('private faction previews are limited to the active player’s deal', () => {
    const state = createTeamBanState()
    state.formatId = 'red-death-2v2'
    state.steps = [{ action: 'pick', seats: [0], count: 1, timer: 60 }]
    state.dealtCivIds = [allLeaderIds[1]!]
    state.dealtCivIdsBySeat = { 0: [] }
    const empty = { bans: {}, picks: {} }
    expect(applyDraftPreview(state, empty, 0, 'pick', allLeaderIds.slice(0, 3))).toEqual({
      bans: {},
      picks: { 0: state.dealtCivIds },
    })
    expect(applyDraftPreview(state, empty, 2, 'pick', state.dealtCivIds)).toHaveProperty('error')
  })

  test('shows captain ban previews to teammates but not opponents', () => {
    const state = createTeamBanState()
    const teamABans = allLeaderIds.slice(0, 3)
    const teamBBans = allLeaderIds.slice(3, 6)
    const previews = {
      bans: {
        0: teamABans,
        1: teamBBans,
      },
      picks: {},
    }

    expect(censorDraftPreviews(state, previews, 0).bans).toEqual({ 0: teamABans })
    expect(censorDraftPreviews(state, previews, 2).bans).toEqual({ 0: teamABans })
    expect(censorDraftPreviews(state, previews, 1).bans).toEqual({ 1: teamBBans })
    expect(censorDraftPreviews(state, previews, 3).bans).toEqual({ 1: teamBBans })
  })

  test('shows blind pick previews to teammates but not opponents', () => {
    const state = createBlindPickState()
    const ownPick = allLeaderIds[0]!
    const teammatePick = allLeaderIds[1]!
    const opponentPick = allLeaderIds[2]!
    const previews = {
      bans: {},
      picks: {
        0: [ownPick],
        1: [opponentPick],
        2: [teammatePick],
      },
    }

    expect(censorDraftPreviews(state, previews, 0).picks).toEqual({ 0: [ownPick], 2: [teammatePick] })
    expect(censorDraftPreviews(state, previews, 1).picks).toEqual({ 1: [opponentPick] })
  })

  test('accepts blind pick previews but drops them once submitted', () => {
    const previewPick = allLeaderIds[0]!
    const state = createBlindPickState()
    const applied = applyDraftPreview(state, { bans: {}, picks: {} }, 0, 'pick', [previewPick])

    expect('error' in applied).toBe(false)
    if ('error' in applied) return
    expect(applied.picks).toEqual({ 0: [previewPick] })

    const submittedState = createBlindPickState({ 0: [previewPick] })
    expect(censorDraftPreviews(submittedState, applied, 0).picks).toEqual({})
  })

  test('shows CivBlitz component previews to teammates but not opponents', () => {
    const state = createCivBlitzPreviewState()
    const applied = applyDraftPreview(state, { bans: {}, picks: {} }, 0, 'pick', ['uu-1', 'ca-1', 'uu-2'])

    expect('error' in applied).toBe(false)
    if ('error' in applied) return
    expect(applied.picks).toEqual({ 0: ['uu-1', 'ca-1'] })

    const previews = {
      bans: {},
      picks: {
        0: ['uu-1'],
        1: ['ui-1'],
        2: ['la-2'],
      },
    }
    expect(censorDraftPreviews(state, previews, 0).picks).toEqual({ 0: ['uu-1'], 2: ['la-2'] })
    expect(censorDraftPreviews(state, previews, 1).picks).toEqual({ 1: ['ui-1'] })
  })
})

function createTeamBanState(): DraftState {
  return {
    matchId: 'match-ban-preview',
    formatId: 'default-2v2',
    currentStepIndex: 0,
    steps: [{ action: 'ban', seats: [0, 1], count: 3, timer: 120 }],
    seats: [
      { playerId: 'a1', displayName: 'A1', team: 0 },
      { playerId: 'b1', displayName: 'B1', team: 1 },
      { playerId: 'a2', displayName: 'A2', team: 0 },
      { playerId: 'b2', displayName: 'B2', team: 1 },
    ],
    submissions: {},
    bans: [],
    picks: [],
    availableCivIds: allLeaderIds.slice(0, 24),
    status: 'active',
    cancelReason: null,
    pendingBlindBans: [],
  }
}

function createBlindPickState(submissions: DraftState['submissions'] = {}): DraftState {
  return {
    ...createTeamBanState(),
    matchId: 'match-blind-pick-preview',
    formatId: 'default-2v2-blind-pick',
    steps: [
      {
        action: 'pick',
        seats: 'all',
        count: 1,
        timer: 60,
        blind: true,
        blindPickRound: 0,
        fallbackPickOrder: [0, 1, 2, 3],
      },
    ],
    submissions,
  }
}

function createCivBlitzPreviewState(): DraftState {
  const options = {
    civilizationAbility: ['ca-1', 'ca-2'],
    leaderAbility: ['la-1', 'la-2'],
    infrastructure: ['ui-1', 'ui-2'],
    unit: ['uu-1', 'uu-2'],
  }
  return {
    ...createTeamBanState(),
    matchId: 'match-civblitz-preview',
    formatId: 'civblitz-2v2',
    steps: [
      {
        action: 'pick',
        seats: 'all',
        count: 1,
        timer: 60,
        blind: true,
        blindPickRound: 0,
        civBlitz: true,
        civBlitzCategories: [...CIV_BLITZ_CATEGORIES],
      },
    ],
    civBlitz: {
      optionCount: 2,
      excludeBbgExpanded: true,
      componentPools: options,
      optionsBySeat: {
        0: options,
        1: options,
        2: options,
        3: options,
      },
      submissions: {},
      lockedKits: {},
      reveal: null,
      conflictBans: [],
      maxRedrafts: 2,
    },
  }
}
