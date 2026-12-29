import type { MatchExtras, PlayerSummary } from './profile-data'
import { createContext, useContext } from 'solid-js'

export type { MatchExtras, PlayerSummary } from './profile-data'

export interface StatsData {
  /** The player's hover-card facts, or null until they are known. */
  summary?: (playerId: string) => PlayerSummary | null
  /** Starts loading a player's facts. Names call it when the pointer or focus arrives; repeats are cheap. */
  requestSummary?: (playerId: string) => void
  matchExtras?: (matchId: string) => MatchExtras | null
}

export const StatsDataContext = createContext<StatsData>({})
export const useStatsData = () => useContext(StatsDataContext)
