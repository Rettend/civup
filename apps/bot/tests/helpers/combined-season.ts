import type { Database } from '@civup/db'
import { publicRatingCalibrations, seasonRatingConfigurations } from '@civup/db'

/**
 * Puts a season on the rules that give the Discord rank from all modes combined. `sharedModes` also puts those modes on
 * the hybrid rules that moved them after games in any mode.
 */
export async function useCombinedRating(
  db: Database,
  seasonId: string,
  sharedModes: readonly string[] = [],
): Promise<void> {
  const calibration = { version: 'test-combined', scope: 'global', sourceDigest: 'fixture', population: 0, anchors: [] }
  await db.insert(publicRatingCalibrations).values({ ...calibration, calibration, createdAt: 0 })
  await db.insert(seasonRatingConfigurations).values(
    [
      { mode: 'global', ratingPolicy: 'shared-v1' },
      ...sharedModes.map(mode => ({ mode, ratingPolicy: 'hybrid-v1' })),
    ].map(config => ({
      seasonId,
      mode: config.mode,
      formulaVersion: 'test',
      calibrationVersion: calibration.version,
      ratingPolicy: config.ratingPolicy,
    })),
  )
}
