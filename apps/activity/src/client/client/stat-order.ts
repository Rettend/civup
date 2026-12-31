import type { CivupAnalysisMetric } from '@civup/analyzer/postgame'

/** Every stat on the game page follows this order, most telling first. */
export const STAT_ORDER = [
  'production',
  'food',
  'population',
  'culture',
  'goldIncome',
  'science',
  'cities',
  'faithIncome',
  'militaryStrength',
] as const satisfies readonly CivupAnalysisMetric[]
