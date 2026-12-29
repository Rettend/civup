import { describe, expect, test } from 'vitest'
import { unavailableDraftCivIds, visibleDraftBans } from '../src/client/components/draft/draftAvailability'
import { createActiveDraftState, TEST_LEADER_IDS } from './ui-fixtures'

describe('draft availability', () => {
  test('marks visible FFA draft-ban submissions unavailable', () => {
    const state = createActiveDraftState({
      formatId: 'default-ffa-visible-bans',
      steps: [{ action: 'ban', seats: 'all', count: 2, timer: 120 }],
      submissions: { 0: [TEST_LEADER_IDS.abrahamLincoln] },
    })

    expect(unavailableDraftCivIds(state).has(TEST_LEADER_IDS.abrahamLincoln)).toBe(true)
    expect(visibleDraftBans(state)).toEqual([{ seatIndex: 0, civId: TEST_LEADER_IDS.abrahamLincoln, stepIndex: 0 }])
  })

  test('keeps blind FFA ban submissions hidden from availability', () => {
    const state = createActiveDraftState({
      formatId: 'default-ffa',
      steps: [{ action: 'ban', seats: 'all', count: 2, timer: 120 }],
      submissions: { 0: [TEST_LEADER_IDS.abrahamLincoln] },
    })

    expect(unavailableDraftCivIds(state).has(TEST_LEADER_IDS.abrahamLincoln)).toBe(false)
    expect(visibleDraftBans(state)).toEqual([])
    state.pendingBlindBans = [{ seatIndex: 0, civId: TEST_LEADER_IDS.abrahamLincoln, stepIndex: 0 }]
    expect(unavailableDraftCivIds(state).has(TEST_LEADER_IDS.abrahamLincoln)).toBe(true)
    expect(visibleDraftBans(state)).toEqual(state.pendingBlindBans)
  })

  test('marks visible teammate blind-pick submissions unavailable', () => {
    const state = createActiveDraftState({
      formatId: '2v2',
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
      submissions: { 2: [TEST_LEADER_IDS.abrahamLincoln] },
    })

    expect(unavailableDraftCivIds(state).has(TEST_LEADER_IDS.abrahamLincoln)).toBe(true)
  })

  test('does not mark censored opponent blind-pick submissions unavailable', () => {
    const state = createActiveDraftState({
      formatId: '2v2',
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
      submissions: { 1: ['__blind__'] },
    })

    expect(unavailableDraftCivIds(state).has(TEST_LEADER_IDS.abrahamLincoln)).toBe(false)
  })
})
