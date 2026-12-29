import type { Database } from '@civup/db'
import { publicRatingCalibrations, seasonRatingConfigurations } from '@civup/db'

export async function usePlacementRating(db: Database, seasonId: string, modes: readonly string[] = []) {
  const calibration = {
    version: 'test-placement',
    scope: 'global',
    sourceDigest: 'fixture',
    population: 0,
    anchors: [],
  }
  await db.insert(publicRatingCalibrations).values({ ...calibration, calibration, createdAt: 0 })
  await db.insert(seasonRatingConfigurations).values(
    ['global', ...modes].map(mode => ({
      seasonId,
      mode,
      formulaVersion: 'test',
      calibrationVersion: calibration.version,
      ratingPolicy: 'placement-v1',
    })),
  )
}
