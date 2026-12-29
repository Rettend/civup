import type { PACE_TIMINGS } from './pace-review.ts'
import type { BenchmarkCohort, BenchmarkPoint } from './pace/types.ts'
import type { CivupCompactPostgameReport } from './postgame-compact.ts'
import type { CivupAnalysisMetric, CivupAnalysisEventType } from './postgame-types.ts'

/** One UTF-8 JSON object on stdin, then EOF. Rust checks completion and selects the report. */
type Stored = CivupCompactPostgameReport | { report: CivupCompactPostgameReport }
interface Game {
  game: string
}
interface Page {
  cursor?: number
  limit?: number
}
interface Range {
  from?: number
  to?: number
}
interface Selection {
  players?: number[]
}
type Mode = NonNullable<BenchmarkCohort['mode']>
type Result = { winnerSlots: number[] } | { draw: true }
export const BENCHMARK_METRICS = [
  'cities',
  'population',
  'science',
  'culture',
  'production',
  'food',
  'gold',
  'faith',
  'tilesImproved',
  'militaryStrength',
] as const
export type BenchmarkMetric = (typeof BENCHMARK_METRICS)[number]
export type EventKind = CivupAnalysisEventType | 'trade' | 'wonder' | 'capture'
/** Only Rust supplies ownerSlot and result, from the finished game. Pass JSON.parse(companion_analysis(id)) as report. */
export type QueryRequest =
  | { tool: 'review'; input: Game; report: Stored; ownerSlot?: number | null; result?: Result | null }
  | {
      tool: 'turns'
      input: Game & Page & Selection & { from: number; to: number; metrics: CivupAnalysisMetric[] }
      report: Stored
    }
  | { tool: 'events'; input: Game & Page & Selection & Range & { kinds?: EventKind[] }; report: Stored }
  | {
      tool: 'benchmarks'
      input: Page &
        Range & { mode: Mode; leader?: string; army?: 'all' | 'war' | 'freesim'; metrics: BenchmarkMetric[] }
    }
  | { tool: 'docs'; input: Page & { query: string } }
export type RequestFor<T extends QueryRequest['tool']> = Extract<QueryRequest, { tool: T }>
export interface QueryError {
  error:
    | 'invalid_json'
    | 'invalid_request'
    | 'unknown_tool'
    | 'invalid_report'
    | 'unknown_metric'
    | 'unknown_kind'
    | 'unknown_player'
    | 'invalid_range'
    | 'answer_too_large'
    | 'query_failed'
  message?: string
}

/** next is an offset in the filtered list; repeat the request with input.cursor = next. */
interface PageAnswer {
  next: number | null
}
export interface TurnsAnswer extends PageAnswer {
  turns: number[]
  players: { slot: number; columns: Partial<Record<CivupAnalysisMetric, (number | null)[]>> }[]
}
export interface GameEvent {
  turn: number
  player: number
  kind: CivupAnalysisEventType | 'trade'
  item: string | null
  wonder?: boolean | null
  previousOwner?: number | null
  boosted?: boolean | null
  to?: number
  amount?: number
  duration?: number
}
export interface EventsAnswer extends PageAnswer {
  events: GameEvent[]
}
export interface Comparison {
  leader: string
  mode: Mode | null
  army: 'all' | 'war' | 'freesim'
  source: BenchmarkCohort['source']
  speed: string
  basis: 'save' | 'log'
}
export interface BenchmarksAnswer extends PageAnswer {
  rows: {
    turn: number
    metrics: Partial<
      Record<BenchmarkMetric, (Pick<BenchmarkPoint, 'n' | 'p25' | 'p50' | 'p75'> & { games: Comparison }) | null>
    >
  }[]
}
export interface DocsAnswer extends PageAnswer {
  pages: { topic: string; text: string }[]
}
export interface Gap {
  metric: string
  turn: number
  value: number
  median: number
  difference: number
  n: number
  games: Comparison
  tone: 'good' | 'bad'
}
export interface ReviewAnswer {
  map: string | null
  size: string | null
  speed: string | null
  mode: Mode | null
  firstTurn: number | null
  lastTurn: number | null
  recordedTurns: number
  ownerSlot: number | null
  result: Result | null
  checkpoints: number[]
  players: {
    slot: number
    leader: string | null
    team: number | null
    values: Partial<Record<CivupAnalysisMetric, (number | null)[]>>
    milestones: Record<(typeof PACE_TIMINGS)[number], number | null> | null
  }[]
  firstCaptures: GameEvent[]
  firstWonders: GameEvent[]
  gaps: Gap[] | null
  missing: string[]
  next: null
}
export interface QueryAnswers {
  review: ReviewAnswer
  turns: TurnsAnswer
  events: EventsAnswer
  benchmarks: BenchmarksAnswer
  docs: DocsAnswer
}
export type QueryAnswer = QueryAnswers[keyof QueryAnswers] | QueryError
