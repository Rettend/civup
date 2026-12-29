import type { PlacementState } from './placement.ts'
import { PLACEMENT_V1_PARAMS } from './placement.ts'

/** One-time Overall conversion from the shared-v1 Season 8 replay to the Placement Season 9 opening. */
export const PLACEMENT_S8_TO_S9_V1_PARAMS = Object.freeze({
  sharedBase: 750,
  overallGainCapRP: 100,
})

/**
 * Overall opening is the lower of the Placement opening and the unrounded shared-v1 closing score plus the cap.
 * Only the mean changes; it is applied once, after the early-debut cap, and never to modes.
 */
export function placementS8ToS9Overall(opening: PlacementState, sharedClosingMean: number): PlacementState {
  if (!Number.isFinite(sharedClosingMean)) throw new Error('The shared closing rating must be finite.')
  const { base, scale } = PLACEMENT_V1_PARAMS
  const { sharedBase, overallGainCapRP } = PLACEMENT_S8_TO_S9_V1_PARAMS
  const ceiling = sharedClosingMean + (sharedBase - base) / scale + overallGainCapRP / scale
  return { ...opening, m: Math.min(opening.m, ceiling) }
}
