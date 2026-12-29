// Rank graph geometry, ported from the bot's rank graph image (apps/bot/src/services/player/rank-graph.ts):
// the RP scale with padding, tier bands clipped to it and readable game ticks.
import type { PublicRank, PublicRatingHistory } from './profile-data'

export interface RatingScale {
  min: number
  max: number
}

/** Scale around the rating path, with room above and below so band edges near the line stay visible. */
export function ratingScale(history: Pick<PublicRatingHistory, 'points' | 'start' | 'system'>): RatingScale {
  const values = [...(history.start != null ? [history.start] : []), ...history.points.map(point => point.rating)]
    .concat(history.points.flatMap(point => (point.decay ? [point.rating - point.change] : [])))
    .filter(value => Number.isFinite(value))
  if (!values.length) return { min: 800, max: 1200 }
  const minValue = Math.min(...values)
  const maxValue = Math.max(...values)
  const spread = Math.max(80, maxValue - minValue)
  const pad = Math.max(history.system === 'rp' ? 150 : 45, spread * 0.16)
  const min = Math.floor((minValue - pad) / 50) * 50
  const max = Math.ceil((maxValue + pad) / 50) * 50
  return min === max ? { min: min - 100, max: max + 100 } : { min, max }
}

export interface BandSegment extends PublicRank {
  /** Rating range of the band inside the scale. */
  lower: number
  upper: number
}

/** Bands that overlap the scale, highest first, each running from its minimum up to the next band's minimum. */
export function bandSegments(
  bands: readonly (PublicRank & { divisionMinimum: number })[],
  scale: RatingScale,
): BandSegment[] {
  const sorted = [...bands].sort((a, b) => b.divisionMinimum - a.divisionMinimum)
  const segments: BandSegment[] = []
  let upper = scale.max
  for (const [index, band] of sorted.entries()) {
    const lower = index === sorted.length - 1 ? scale.min : band.divisionMinimum
    const top = Math.min(scale.max, upper)
    const bottom = Math.max(scale.min, lower)
    if (top > bottom) segments.push({ ...band, lower: bottom, upper: top })
    upper = Math.min(upper, band.divisionMinimum)
    if (upper <= scale.min) break
  }
  return segments
}

export interface RatingPathPoint {
  /** Games played, with inactivity drops halfway between two games. */
  x: number
  at: number
  rating: number
  /** The match's index in `points`; null for the start and for inactivity drops. */
  index: number | null
}

/** Ratings to plot in order: the start, then for each match any inactivity drop before it and the rating after it. RP from other modes stays inside the line between two games. */
export function ratingPath(history: Pick<PublicRatingHistory, 'points' | 'start'>): RatingPathPoint[] {
  const path: RatingPathPoint[] = []
  const first = history.points[0]
  let previous = history.start
  let previousAt = first?.at ?? 0
  if (previous != null && first) path.push({ x: 0, at: first.at, rating: previous, index: null })
  for (const [index, point] of history.points.entries()) {
    const before = point.rating - point.change
    if (previous != null && point.decay && before !== previous)
      path.push({ x: index + 0.5, at: (previousAt + point.at) / 2, rating: before, index: null })
    path.push({ x: index + 1, at: point.at, rating: point.rating, index })
    previous = point.rating
    previousAt = point.at
  }
  return path
}

/** Game-count ticks that end on the last game and never crowd it. */
export function gameTicks(last: number): number[] {
  if (last <= 5) return Array.from({ length: last + 1 }, (_, index) => index)
  const target = last <= 15 ? 5 : last <= 120 ? 6 : 10
  const steps = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000]
  const step = steps.find(value => last / value <= target) ?? steps.at(-1)!
  const ticks: number[] = []
  for (let value = 0; value < last; value += step) ticks.push(value)
  if (ticks.length > 1 && last - ticks.at(-1)! < step * 0.6) ticks.pop()
  ticks.push(last)
  return ticks
}

/** Round RP gridlines inside the scale. */
export function ratingTicks(scale: RatingScale): number[] {
  const range = scale.max - scale.min
  const step = [50, 100, 200, 250, 500, 1000].find(value => range / value <= 5) ?? 1000
  const ticks: number[] = []
  for (let value = Math.ceil(scale.min / step) * step; value <= scale.max; value += step) ticks.push(value)
  return ticks
}
