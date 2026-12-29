import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertReleaseGameData, gameDataFiles, readGameData } from '../config/game-data.ts'

test('release builds require every replay dataset, while local reads allow missing files', () => {
  const directory = mkdtempSync(join(tmpdir(), 'civup-game-data-'))
  try {
    const data = {
      benchmarks: {
        series: [[{ source: 'civgg' }, 'cities', [[1, 10, 1, 1, 1]]]],
        references: [{ metric: 'cities', n: 10 }],
        armyThresholds: Object.fromEntries(['duel', 'duo', 'squad', 'ffa'].map(mode => [mode, [[1, 10, 2, 4]]])),
      },
      leaders: { source: 'test', pool: { n50: 2 }, leaders: { sample: { n50: 2 } } },
      guide: { entries: [{ leader: '*', games: 2 }] },
      calibration: { trainingGames: 2, calibration: [{ minimum: 0.5 }] },
    }
    for (const key of Object.keys(data) as (keyof typeof data)[]) {
      const name = gameDataFiles[key]
      expect(readGameData(key, directory)).toBeNull()
      expect(() => assertReleaseGameData(directory)).toThrow(name)
      writeFileSync(join(directory, name), JSON.stringify(data[key]))
      expect(readGameData(key, directory)).toEqual(data[key])
    }
    assertReleaseGameData(directory)
    for (const invalid of ['{', '{}', '{"series":[]}']) {
      writeFileSync(join(directory, gameDataFiles.benchmarks), invalid)
      expect(() => assertReleaseGameData(directory)).toThrow(gameDataFiles.benchmarks)
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
