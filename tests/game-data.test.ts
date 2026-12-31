import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertReleaseGameData, gameDataFiles, readGameData } from '../config/game-data.ts'

test('release builds require every replay dataset, while local reads allow missing files', () => {
  const directory = mkdtempSync(join(tmpdir(), 'civup-game-data-'))
  try {
    const columns = (value: unknown) =>
      Object.fromEntries(
        [
          'production',
          'food',
          'science',
          'culture',
          'gold',
          'faith',
          'cities',
          'population',
          'improvedTiles',
          'techs',
          'civics',
          'districts',
          'militaryStrength',
        ].map(key => [key, value]),
      )
    const unit = Array<number>(29).fill(1)
    const data = {
      benchmarks: {
        series: [[{ source: 'civgg' }, 'cities', [[1, 10, 1, 1, 1]]]],
        references: [{ metric: 'cities', n: 10 }],
        armyThresholds: Object.fromEntries(['duel', 'duo', 'squad', 'ffa'].map(mode => [mode, [[1, 10, 2, 4]]])),
      },
      spawnWeights: {
        scale: { capital: [1, 2], cities: [3, 4], total: [5, 6] },
        capital: 2,
        cities: 3,
        points: 9,
        gold: 4,
        faith: 4,
        production: 2,
        secondRing: 1,
        thirdRing: 1,
        housing: 1,
        hill: 1,
        chop: 1,
        strategic: 1,
        luxury: 1,
      },
      scoreWeights: {
        size: Object.fromEntries(
          ['economy', 'expansion', 'timing', 'fighting'].map(part => [part, Array(3).fill(Array(8).fill(0))]),
        ),
        last: 40,
        base: columns([unit, unit]),
        leaders: { sample: { n: 1, off: columns(Array<number>(11).fill(0)) } },
        partSd: { economy: unit, expansion: unit, timing: unit, fighting: unit },
      },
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
    const spawn = join(directory, gameDataFiles.spawnWeights)
    writeFileSync(spawn, JSON.stringify({ ...data.spawnWeights, scale: { ...data.spawnWeights.scale, total: [1, 0] } }))
    expect(() => assertReleaseGameData(directory)).toThrow(gameDataFiles.spawnWeights)
    writeFileSync(spawn, JSON.stringify(data.spawnWeights))
    const weights = join(directory, gameDataFiles.scoreWeights)
    for (const invalid of [
      '{',
      '{}',
      JSON.stringify({ ...data.scoreWeights, leaders: {} }),
      JSON.stringify({ ...data.scoreWeights, size: {} }),
      JSON.stringify({ ...data.scoreWeights, partSd: { ...data.scoreWeights.partSd, timing: [0] } }),
    ]) {
      writeFileSync(weights, invalid)
      expect(() => assertReleaseGameData(directory)).toThrow(gameDataFiles.scoreWeights)
    }
    writeFileSync(weights, JSON.stringify(data.scoreWeights))
    for (const invalid of ['{', '{}', '{"series":[]}']) {
      writeFileSync(join(directory, gameDataFiles.benchmarks), invalid)
      expect(() => assertReleaseGameData(directory)).toThrow(gameDataFiles.benchmarks)
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
