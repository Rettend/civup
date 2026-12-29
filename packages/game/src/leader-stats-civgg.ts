import type { LeaderStatsTable } from './team-composition.ts'
import { leaderStats } from '../../../config/replay-stats.ts'

export const emptyLeaderStats: LeaderStatsTable = {
  source: '',
  games: 0,
  pool: {
    n50: 0,
    n80: 0,
    science50: null,
    science80: null,
    culture50: null,
    culture80: null,
    production50: null,
    production80: null,
    faith50: null,
    faith80: null,
    goldNet50: null,
    goldNet80: null,
    militaryStrength50: null,
    militaryStrength80: null,
  },
  leaders: {},
}

export const civggLeaderStats = (leaderStats() as LeaderStatsTable | null) ?? emptyLeaderStats
