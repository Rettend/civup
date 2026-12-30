import type { MatchRating, PublicMatch } from './public-data'
import type { CompactPublicGameAnalysis, PublicGameAnalysis } from '@civup/session/game-archive'
import { CIVUP_REPORT_IMPORT_LIMITS } from '@civup/analyzer/postgame'
import { expandPublicGameAnalysis } from '@civup/session/game-archive'

export interface ChartPoint {
  x: number
  y: number | null
  status: 'observed' | 'partial' | 'inferred' | 'missing'
  href?: string
}
export interface ChartSeries {
  id: string
  label: string
  color?: string
  leaderId?: string | null
  team?: number | null
  points: ChartPoint[]
}

export function ratingKind(ratings: readonly MatchRating[]) {
  const systems = new Set(ratings.map(row => row.system).filter(Boolean))
  return systems.size === 1 && systems.has('rp')
    ? 'rp'
    : systems.size === 1 && systems.has('legacy')
      ? 'legacy'
      : 'mixed'
}

/** Keep every break and milestone; only decimate inside continuous observed stretches. */
export function samplePoints(
  points: readonly ChartPoint[],
  milestones: readonly number[] | ReadonlySet<number> = [],
  target = 320,
): ChartPoint[] {
  if (points.length <= target) return [...points]
  const keep = new Set([0, points.length - 1])
  const milestoneSet: ReadonlySet<number> = Array.isArray(milestones)
    ? new Set(milestones)
    : (milestones as ReadonlySet<number>)
  const stride = Math.max(1, Math.ceil(points.length / target))
  for (let i = 0; i < points.length; i++) {
    const point = points[i]!
    if (
      point.y === null ||
      points[i - 1]?.y === null ||
      points[i + 1]?.y === null ||
      milestoneSet.has(point.x) ||
      i % stride === 0
    )
      keep.add(i)
  }
  return [...keep].sort((a, b) => a - b).map(index => points[index]!)
}

export function chartSegments(points: readonly ChartPoint[]): ChartPoint[][] {
  const result: ChartPoint[][] = []
  let segment: ChartPoint[] = []
  for (const point of points) {
    if (point.y == null || !Number.isFinite(point.y)) {
      if (segment.length) result.push(segment)
      segment = []
    } else {
      segment.push(point)
    }
  }
  if (segment.length) result.push(segment)
  return result
}

/** Expands the compact form the server sends; older analyses arrive in the full form. */
export function boundAnalysis(
  value: PublicGameAnalysis | CompactPublicGameAnalysis,
  match: PublicMatch,
): PublicGameAnalysis | null {
  if (value.status !== 'completed' || value.matchId !== match.id) return null
  const report = expandPublicGameAnalysis(value)
  if (report?.schemaVersion !== 1) return null
  if (!Array.isArray(report.players) || !Array.isArray(report.events) || !Array.isArray(report.coverage?.turns))
    return null
  if (match.gameSettings && report.settingsRevision !== match.gameSettings.revision) return null
  if (
    report.players.length > 12 ||
    report.coverage.turns.length > 1500 ||
    report.events.length > CIVUP_REPORT_IMPORT_LIMITS.events
  )
    return null
  const roster = new Map(match.participants.map(player => [player.playerId, player]))
  const seen = new Set<string>()
  for (const player of report.players) {
    if (
      seen.has(player.playerId) ||
      !roster.has(player.playerId) ||
      roster.get(player.playerId)!.team !== player.team ||
      !Array.isArray(player.turns) ||
      player.turns.length > 1500
    )
      return null
    seen.add(player.playerId)
  }
  if (
    report.coverage.turns.some(
      (turn, index, turns) => !Number.isSafeInteger(turn) || turn < 0 || (index > 0 && turn <= turns[index - 1]!),
    )
  )
    return null
  if (report.events.some(event => !seen.has(event.playerId))) return null
  return report
}
