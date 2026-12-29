import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export const gameDataDirectory = resolve(import.meta.dirname, '../.local/game-data')
export const gameDataFiles = {
  benchmarks: 'benchmark-data.json',
  leaders: 'leader-stats-civgg.json',
  guide: 'guide-data.json',
  calibration: 'win-calibration.json',
} as const

export function readGameData(key: keyof typeof gameDataFiles, directory = gameDataDirectory) {
  const path = resolve(directory, gameDataFiles[key])
  if (!existsSync(path)) return null
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function assertReleaseGameData(directory = gameDataDirectory) {
  const invalid = Object.entries(gameDataFiles).filter(([key]) => {
    try {
      const data = readGameData(key as keyof typeof gameDataFiles, directory)
      if (!data) return true
      switch (key) {
        case 'leaders':
          return !data.source || !data.pool || !Object.keys(data.leaders).length
        case 'guide':
          return !data.entries?.length
        case 'calibration':
          return !data.trainingGames || !data.calibration?.length
        default:
          return (
            !data.series?.length ||
            !data.references?.length ||
            ['duel', 'duo', 'squad', 'ffa'].some(mode => !data.armyThresholds?.[mode]?.length)
          )
      }
    } catch {
      return true
    }
  })
  if (invalid.length)
    throw new Error(`Missing or invalid release data in ${directory}: ${invalid.map(([, file]) => file).join(', ')}.`)
}
