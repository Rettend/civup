import type { MaintenanceRow } from './cutover.ts'
import { maintenanceInsert } from './cutover.ts'

export function peakWriteStatements(peaks: MaintenanceRow[], modes: MaintenanceRow[]): string[] {
  return [
    ...maintenanceInsert(
      'season_peak_ranks',
      peaks,
      'ON CONFLICT(season_id, player_id) DO UPDATE SET tier = excluded.tier, source_mode = excluded.source_mode, achieved_at = excluded.achieved_at WHERE CAST(substr(excluded.tier, 5) AS INTEGER) < CAST(substr(season_peak_ranks.tier, 5) AS INTEGER)',
    ),
    ...maintenanceInsert(
      'season_peak_mode_ranks',
      modes,
      'ON CONFLICT(season_id, player_id, mode) DO UPDATE SET tier = excluded.tier, rating = excluded.rating, achieved_at = excluded.achieved_at WHERE COALESCE(CAST(substr(excluded.tier, 5) AS INTEGER), 9999) < COALESCE(CAST(substr(season_peak_mode_ranks.tier, 5) AS INTEGER), 9999) OR (excluded.tier IS season_peak_mode_ranks.tier AND excluded.rating > season_peak_mode_ranks.rating)',
    ),
  ]
}
