import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { validScoreWeights } from '../packages/civup-analyzer/src/performance-score.ts'
import { validSpawnWeights } from '../packages/civup-analyzer/src/spawn-weights.ts'

export const gameDataDirectory = resolve(import.meta.dirname, '../.local/game-data')
export const gameDataFiles = {
  benchmarks: 'benchmark-data.json',
  guide: 'guide-data.json',
  calibration: 'win-calibration.json',
  scoreWeights: 'score-weights.json',
  spawnWeights: 'spawn-weights.json',
} as const

export const scoreWeightsFile = gameDataFiles.scoreWeights

export function analyzerAssets() {
  return [scoreWeightsFile, gameDataFiles.spawnWeights].flatMap(file => {
    const path = resolve(gameDataDirectory, file)
    return existsSync(path) ? ['--asset', path] : []
  })
}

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
        case 'scoreWeights':
          return !validScoreWeights(data)
        case 'spawnWeights':
          return !validSpawnWeights(data)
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
