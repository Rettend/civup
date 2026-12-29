// Ratings saved by the Workers runtime and replayed under Bun can differ in the last digits after many games.
const REPLAY_RELATIVE_TOLERANCE = 1e-12

/** Mathematical replay comparison only; database source guards remain exact. */
export function sameReplayNumber(left: number | null | undefined, right: number | null | undefined): boolean {
  return (
    left === right ||
    (typeof left === 'number' &&
      typeof right === 'number' &&
      Number.isFinite(left) &&
      Number.isFinite(right) &&
      Math.abs(left - right) <= REPLAY_RELATIVE_TOLERANCE * Math.max(1, Math.abs(left), Math.abs(right)))
  )
}
