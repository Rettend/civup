declare module 'virtual:civup/benchmarks' {
  type Cohort = import('@civup/analyzer/pace/benchmarks').ShippedCohort
  type Metric = import('@civup/analyzer/pace/benchmarks').Benchmark['metric']
  type Series = [Cohort, Metric, [turn: number, n: number, p25: number, p50: number, p75: number][]]
  type LeaderFiles = Record<string, (() => Promise<{ default: Series[] }>) | undefined>
  /** One index for each mode and army group, plus the pooled leader rows under "any". */
  export const benchmarkFiles: Record<string, (() => Promise<{ default: LeaderFiles }>) | undefined>
  export const referenceFile: () => Promise<{ default: import('./client/pace-review').BenchmarkReference[] }>
}

declare module 'virtual:civup/army-thresholds' {
  type Mode = NonNullable<import('@civup/analyzer/pace/benchmarks').BenchmarkCohort['mode']>
  const thresholds: Record<Mode, import('@civup/analyzer/pace/benchmarks').ArmyThreshold[]>
  export default thresholds
}

declare module 'virtual:civup/pace-leaders' {
  const leaders: Record<string, { name: string; portraitUrl?: string } | undefined>
  export default leaders
}

declare module 'virtual:civup/leader-guide' {
  const guide: import('@civup/analyzer/leader-guide').LeaderGuideData
  export default guide
}
