import type { BenchmarkCohort, PaceMetrics, RankBand } from '@civup/analyzer/pace'
export type {
  Benchmark,
  BenchmarkCohort,
  BenchmarkPoint,
  PaceMetric,
  PaceMetrics,
  RankBand,
} from '@civup/analyzer/pace'
export type BenchmarkMode = NonNullable<BenchmarkCohort['mode']>

export type LivePaceStatus = 'noLogs' | 'restart' | 'waiting' | 'unknownPlayer' | 'ambiguous' | 'unsupported' | 'ready'
/** The local player's own rows from the desktop app. Other players' rows are never sent. */
export interface LivePace {
  status: LivePaceStatus
  leader: string | null
  civilization: string | null
  speed: string | null
  sessionId: string | null
  gameId?: string | null
  updatedAt: number | null
  rows: { turn: number; metrics: PaceMetrics }[]
  /** What the app set with `companion_set_pace_match`, while it fits the linked match and leader. */
  match?: { mode: BenchmarkMode | null; rankBand: RankBand | null; leaderName: string | null } | null
}

/** What a pace card shows about a leader. */
export interface PaceLeader {
  name: string
  portraitUrl?: string
}
