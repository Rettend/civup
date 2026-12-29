import type { LeaderGuideData, LeaderGuideEntry, LeaderGuideMode } from './types.ts'
import { ALL_LEADERS } from '../pace/benchmarks.ts'

export interface LeaderGuideSelection {
  openers: LeaderGuideEntry | null
  phases: LeaderGuideEntry | null
  timings: LeaderGuideEntry | null
}

/**
 * The narrowest games with data for each block: the leader in the mode, then the leader in any mode. Only timings go
 * on to every leader in the mode, because another leader's openers say nothing about this one.
 */
export function selectLeaderGuide(
  data: LeaderGuideData,
  query: { leader: string | null; mode: LeaderGuideMode | null },
): LeaderGuideSelection {
  const find = (leader: string | null, mode: LeaderGuideMode | null) =>
    data.entries.filter(entry => entry.leader === leader && entry.mode === mode)
  const own = [...find(query.leader, query.mode), ...find(query.leader, null)]
  return {
    openers: own.find(entry => entry.openers.length > 0) ?? null,
    phases: own.find(entry => entry.phases.length > 1) ?? null,
    timings: [...own, ...find(ALL_LEADERS, query.mode)].find(entry => entry.timings.length > 2) ?? null,
  }
}
