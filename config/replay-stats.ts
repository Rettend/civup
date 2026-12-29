// Bun embeds these optional JSON files when compiling the analyzer. Vite supplies the same exports to the client.
declare function require(path: string): unknown

export function leaderStats() {
  try {
    return require('../.local/game-data/leader-stats-civgg.json')
  } catch {
    return null
  }
}

export function winCalibration() {
  try {
    return require('../.local/game-data/win-calibration.json')
  } catch {
    return null
  }
}
