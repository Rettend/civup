import { describe, expect, test } from 'bun:test'
import { sameReplayNumber } from '../../src/services/season/replay-number.ts'

describe('replay number comparison', () => {
  test('accepts rounding differences between JavaScript engines', () => {
    // A saved Duel rating and its replay under Bun, 12 units in the last place apart.
    expect(sameReplayNumber(11.025358230028171, 11.025358230028143)).toBe(true)
    expect(sameReplayNumber(1834.25, 1834.25 + 7e-13)).toBe(true)
    expect(sameReplayNumber(null, null)).toBe(true)
  })

  test('rejects any difference a rating rule could cause', () => {
    expect(sameReplayNumber(11.025358230028171, 11.025358231)).toBe(false)
    expect(sameReplayNumber(1834.25, 1834.250001)).toBe(false)
    expect(sameReplayNumber(0, 1e-9)).toBe(false)
    expect(sameReplayNumber(1, null)).toBe(false)
    expect(sameReplayNumber(Number.NaN, Number.NaN)).toBe(false)
  })
})
