import type { Plugin } from 'vite'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { gameDataDirectory, gameDataFiles, readGameData } from '../../config/game-data'
import { draftLeaderType } from '../../packages/civ6-mod/src/leader-types'
import { getLeaders } from '../../packages/game/src/index'
import { leadersByType } from './src/client/client/leader-type-map'

const source = resolve(gameDataDirectory, gameDataFiles.benchmarks)
const replayStats = resolve(import.meta.dirname, '../../config/replay-stats.ts')
const GUIDE = 'virtual:civup/leader-guide'
const BENCHMARKS = 'virtual:civup/benchmarks'
const THRESHOLDS = 'virtual:civup/army-thresholds'
const LEADERS = 'virtual:civup/pace-leaders'

type Row = [{ leader: string; mode: string | null; army?: string }, ...unknown[]]
interface PaceData {
  series: Row[]
  references: unknown[]
  armyThresholds?: Record<string, unknown[]>
}

function splitBenchmarks(data: PaceData | null) {
  const { series, references, armyThresholds } = data ?? { series: [], references: [] }
  const indexes = new Map<string, Map<string, string>>()
  const parts = new Map<string, unknown>([
    ['references', references],
    ['thresholds', armyThresholds ?? { duel: [], duo: [], squad: [], ffa: [] }],
  ])
  for (const row of series) {
    const [{ leader, mode, army }] = row
    const group = army ? `-${army}` : ''
    const name = `${leader === '*' ? 'all' : leader}-${mode ?? 'any'}${group}`
    const index = `${mode ?? 'any'}${group}`
    const keys = indexes.get(index) ?? new Map<string, string>()
    keys.set(leader, name)
    indexes.set(index, keys)
    const rows = (parts.get(name) ?? []) as Row[]
    rows.push(row)
    parts.set(name, rows)
  }
  return { indexes, parts }
}

/** Builds what pace views load out of the data files, so a window reads only the leader and mode it shows. */
export function paceDataPlugin(fixture?: PaceData): Plugin {
  let split: ReturnType<typeof splitBenchmarks> | undefined
  const load = (name: string) => `() => import(${JSON.stringify(`${BENCHMARKS}/${name}`)})`
  return {
    name: 'civup-pace-data',
    resolveId(id) {
      return id === GUIDE || id === THRESHOLDS || id === LEADERS || id === BENCHMARKS || id.startsWith(`${BENCHMARKS}/`)
        ? `\0${id}`
        : null
    },
    watchChange(file) {
      if (resolve(file) === source) split = undefined
    },
    load(id) {
      const watch = (path: string) => {
        if (!fixture && existsSync(path)) this.addWatchFile(path)
      }
      if (resolve(id) === replayStats) {
        watch(resolve(gameDataDirectory, gameDataFiles.leaders))
        watch(resolve(gameDataDirectory, gameDataFiles.calibration))
        const stats = fixture ? null : readGameData('leaders')
        const calibration = fixture ? null : readGameData('calibration')
        return `export const leaderStats = () => (${JSON.stringify(stats)})
                export const winCalibration = () => (${JSON.stringify(calibration)})`
      }
      if (id === `\0${GUIDE}`) {
        watch(resolve(gameDataDirectory, gameDataFiles.guide))
        const guide = fixture ? null : readGameData('guide')
        return `export default ${JSON.stringify(guide ?? { speed: 'GAMESPEED_ONLINE', entries: [] })}`
      }
      if (id === `\0${LEADERS}`) {
        const { byType } = leadersByType(getLeaders, draftLeaderType)
        return `export default ${JSON.stringify(Object.fromEntries(byType))}`
      }
      if (id === `\0${THRESHOLDS}`) {
        watch(source)
        split ??= splitBenchmarks(fixture ?? readGameData('benchmarks'))
        return `export default ${JSON.stringify(split.parts.get('thresholds'))}`
      }
      if (!id.startsWith(`\0${BENCHMARKS}`)) return null
      watch(source)
      split ??= splitBenchmarks(fixture ?? readGameData('benchmarks'))
      if (id === `\0${BENCHMARKS}`) {
        const files = [...split.indexes.keys()].map(index => `${JSON.stringify(index)}: ${load(`lookup-${index}`)}`)
        return `export const benchmarkFiles = {${files.join(',')}}\nexport const referenceFile = ${load('references')}`
      }
      const part = id.slice(`\0${BENCHMARKS}/`.length)
      if (part.startsWith('lookup-')) {
        const names = split.indexes.get(part.slice('lookup-'.length))!
        const files = [...names].map(([key, name]) => `${JSON.stringify(key)}:${load(name)}`)
        return `export default {${files.join(',')}}`
      }
      return `export default ${JSON.stringify(split.parts.get(part))}`
    },
  }
}
