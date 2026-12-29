export const PACE_METRICS = [
  'cities',
  'population',
  'techs',
  'civics',
  'science',
  'culture',
  'production',
  'food',
  'gold',
  'faith',
  'militaryStrength',
  'goldBalance',
  'faithBalance',
  'landUnits',
  'navalUnits',
  'tilesOwned',
  'tilesImproved',
] as const
export type PaceMetric = (typeof PACE_METRICS)[number]
export type PaceMetrics = Partial<Record<PaceMetric, number>>
export interface PaceRow {
  slot: number
  turn: number
  metrics: PaceMetrics
}
export type RankBand = 'squire' | 'gladiator' | 'legion' | 'elite'
export interface BenchmarkCohort {
  army?: 'war' | 'freesim'
  leader: string /* LEADER_* */
  mode: 'duel' | 'duo' | 'squad' | 'ffa' | null
  rankBand: RankBand | null
  speed: string
  source: 'civup' | 'archive' | 'civgg'
  estimate?: 'rank-adjusted'
  /** Save city sums instead of Civ's stats log. Never compared with log values. */
  basis?: 'save'
  /** Covers 2v2 to 6v6 together, whatever `mode` asked for it. */
  pooled?: true
}
export type ShippedCohort = Omit<BenchmarkCohort, 'mode'> & { mode: BenchmarkCohort['mode'] | 'team' }
export interface BenchmarkPoint {
  turn: number
  n: number
  rankN?: number
  modeN?: number
  p25: number
  p50: number
  p75: number
}
export interface Benchmark {
  cohort: BenchmarkCohort
  metric: PaceMetric
  points: BenchmarkPoint[]
}

export interface BenchmarkSample extends Omit<BenchmarkCohort, 'source' | 'estimate'> {
  matchId: string
  playerId: string
  turn: number
  metrics: PaceMetrics
}
export interface Finding {
  id: string
  turn: number | null
  value: number
  reference: number
  referenceKind: 'cohort-p50' | 'strong-p50' | 'own-best'
  severity: 'good' | 'neutral' | 'bad'
  metric?: string
}
