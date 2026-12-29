import { expect, test } from 'bun:test'
import {
  combinedRP,
  placementOpening,
  placementPrior,
  placementRP,
  placementS8ToS9Overall,
  placementWinChances,
  updatePlacement,
  PLACEMENT_S8_TO_S9_V1_PARAMS,
} from '../src/index.ts'

const newcomer = Object.freeze(placementPrior())
const veteran = Object.freeze({ m: 1, v: 0.3, k: 10, last: 0, e: 9 })

test('debut credit stops at the opening and only excess unqualified credit is removed', () => {
  expect(placementRP(newcomer)).toBe(750)
  expect(placementPrior(100)).toEqual(newcomer)
  expect(placementRP(placementPrior(-200))).toBe(1275)
  expect(placementRP(placementPrior(-90))).toBe(1013)
  expect(placementRP({ m: -10 })).toBe(0)
  const state = { m: 0, v: 1.125, k: 7, e: 3.5, last: -1 }
  expect(placementOpening(state, -180)).toEqual({ ...state, m: -(1.25 - 100 / 210) })
  expect(placementOpening(state, -10)).toEqual(state)
  const qualified = { ...state, e: 4 }
  expect(placementOpening(qualified, -180)).toEqual(qualified)
})

test('the Season 8 to 9 Overall conversion caps the gain over the unrounded shared closing score at 100 RP', () => {
  expect(PLACEMENT_S8_TO_S9_V1_PARAMS).toEqual({ sharedBase: 750, overallGainCapRP: 100 })
  const opening = { m: 0, v: 0.4, k: 30, e: 27.5, last: -12 }
  // This closing score gives a different result for every other grouping of the same terms.
  const shared = 0.026078234704112413
  const ceiling = shared + (750 - 1275) / 210 + 100 / 210
  expect(ceiling).not.toBe((750 + 210 * shared + 100 - 1275) / 210)
  expect(ceiling).not.toBe(shared + ((750 - 1275) / 210 + 100 / 210))
  const capped = placementS8ToS9Overall(opening, shared)
  expect(capped).toEqual({ ...opening, m: ceiling })
  // A fractional shared score is not rounded before the cap: 755.48 RP closes at 855.48, shown as 855.
  expect(combinedRP({ m: shared })).toBe(755)
  expect(placementRP(capped)).toBe(855)
  expect(1275 + 210 * capped.m).toBeCloseTo(750 + 210 * shared + 100, 9)
  // At or under the ceiling the opening is kept.
  expect(placementS8ToS9Overall({ ...opening, m: ceiling }, shared)).toEqual({ ...opening, m: ceiling })
  const below = { ...opening, m: ceiling - 1e-12 }
  expect(placementS8ToS9Overall(below, shared)).toEqual(below)
  expect(() => placementS8ToS9Overall(opening, Number.NaN)).toThrow()
})

test('an early debut takes the lower of its own cap and the Overall cap, never both', () => {
  const state = { m: 0, v: 1.125, k: 7, e: 3.5, last: -1 }
  const early = placementOpening(state, -180)
  expect(placementRP(early)).toBe(1113)
  // Shared ceiling above the early-debut opening: only the early-debut cap applies.
  expect(placementS8ToS9Overall(early, 1.5)).toEqual(early)
  // Shared ceiling below it: only the Overall cap applies, not the early-debut cap on top.
  const capped = placementS8ToS9Overall(early, 0)
  expect(capped).toEqual({ ...early, m: 0 + (750 - 1275) / 210 + 100 / 210 })
  expect(placementRP(capped)).toBe(850)
  // Applying it again changes nothing.
  expect(placementS8ToS9Overall(capped, 0)).toEqual(capped)
})

test('equal opponents move symmetrically and imports halve evidence and both changes', () => {
  const sides = [[newcomer], [newcomer]]
  const full = updatePlacement(sides, 1, false).flat()
  expect(full).toEqual([
    { m: -1.8237045028558518, v: 1.7926244005425493, k: 1, e: 1, last: 1 },
    { m: -3.176295497144148, v: 1.7926244005425493, k: 1, e: 1, last: 1 },
  ])
  const half = updatePlacement(sides, 1, true).flat()
  for (const [i, state] of half.entries()) {
    expect(state.e).toBe(0.5)
    expect(state.k).toBe(1)
    expect(state.m).toBeCloseTo((newcomer.m + full[i]!.m) / 2, 14)
    expect(state.v).toBeCloseTo((newcomer.v + full[i]!.v) / 2, 14)
  }
  const three = updatePlacement([...sides, [newcomer]], 1, false).flat()
  expect(three).toEqual([full[0], { ...full[0], m: newcomer.m }, full[1]])
})

test('mixed forecasts use saved uncertainty and adjust only the forecast', () => {
  const mixed = [[newcomer], [veteran]]
  const slope = 1 / Math.sqrt(1 + (Math.PI / 8) * (2.25 + 0.3))
  const chance = 1 / (1 + Math.exp(2.375 * slope))
  expect(placementWinChances(mixed, 45)[0]).toBe(chance)
  expect(placementWinChances(mixed, 0)[0]).toBe(chance)
  const other = [[newcomer], [{ ...veteran, k: 9 }]]
  expect(placementWinChances(other, 45)[0]).not.toBe(placementWinChances(other, 0)[0])
  expect(updatePlacement(mixed, 45, false)[0]).toEqual(updatePlacement(other, 45, false)[0])
  expect(placementWinChances([...mixed, [newcomer]], 45)).toEqual([
    0.1928385159836068, 0.6143229680327865, 0.1928385159836068,
  ])
})

test('invalid reports cannot produce partial updates or forecasts', () => {
  for (const sides of [[], [[newcomer]], [[], []], [[newcomer], [veteran, newcomer]]]) {
    expect(() => updatePlacement(sides, 0, false)).toThrow()
    expect(() => placementWinChances(sides, 0)).toThrow()
  }
})
