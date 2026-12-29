import type { BenchmarkCohort } from '../pace/types.ts'

export type LeaderGuideMode = NonNullable<BenchmarkCohort['mode']>
export const LEADER_GUIDE_OPENERS = [
  'firstDistrict',
  'districtOrder',
  'pantheon',
  'firstGovernment',
  'firstGovernor',
] as const
export type LeaderGuideOpener = (typeof LEADER_GUIDE_OPENERS)[number]
export const LEADER_GUIDE_TIMINGS = [
  'secondCity',
  'pantheon',
  'firstDistrict',
  'earlyEmpire',
  'firstGovernment',
  'politicalPhilosophy',
  'governmentPlaza',
  'religion',
] as const
export type LeaderGuideTiming = (typeof LEADER_GUIDE_TIMINGS)[number]
export type LeaderGuidePhase = 'early' | 'mid' | 'late'

/** The last turn of games that count as ended early or mid-game. */
export const LEADER_GUIDE_PHASE_ENDS = { early: 70, mid: 90 } as const
/** Rows below these sample sizes are left out of the file. */
export const LEADER_GUIDE_MINIMUMS = { opener: 5, choice: 2, winRate: 5, timing: 5 } as const

export interface LeaderGuideChoice {
  /** Game type keys; a district order has several, and its turn is the last one's. */
  keys: string[]
  n: number
  share: number
  /** Games with a known result behind `winRate`. */
  decided: number
  /** Null when too few of these games have a known result. */
  winRate: number | null
  medianTurn: number | null
}
export interface LeaderGuideEntry {
  /** `LEADER_*`, or `*` for every leader. */
  leader: string
  mode: LeaderGuideMode | null
  games: number
  openers: { id: LeaderGuideOpener; choices: LeaderGuideChoice[] }[]
  /** Win rate by how long the game lasted. */
  phases: { id: LeaderGuidePhase; n: number; winRate: number }[]
  timings: { id: LeaderGuideTiming; n: number; p50: number }[]
}
export interface LeaderGuideData {
  speed: string
  entries: LeaderGuideEntry[]
}
