import type { Benchmark } from '../src/pace/types.ts'
import { join } from 'node:path'
import { gameDataDirectory, gameDataFiles } from '../../../config/game-data.ts'
import { ALL_LEADERS } from '../src/pace/benchmarks.ts'

const [input, output = join(gameDataDirectory, gameDataFiles.benchmarks)] = process.argv.slice(2)
if (!input) throw Error('Provide the benchmark directory.')
const series = []
for (const name of ['civgg', 'archive', 'archive-save']) {
  const rows: Benchmark[] = await Bun.file(join(input, `${name}.json`)).json()
  for (const { cohort, metric, points } of rows) {
    const { leader, mode, speed, source, basis, rankBand, army } = cohort
    if (rankBand || cohort.estimate) continue
    const values = points.filter(p => p.n >= 10).map(({ turn, n, p25, p50, p75 }) => [turn, n, p25, p50, p75])
    if (values.length) series.push([{ leader, mode, speed, source, basis, army, rankBand: null }, metric, values])
  }
}
const rows = await Bun.file(join(input, 'archive-references.json')).json()
const references = rows
  .filter((r: { n: number }) => r.n >= 10)
  .map(
    ({
      cohort: { mode, speed },
      metric,
      turn,
      n,
      p25,
      p50,
      p75,
    }: {
      cohort: Benchmark['cohort']
      metric: string
      turn: number | null
      n: number
      p25: number
      p50: number
      p75: number
    }) => ({
      cohort: { mode, speed, source: 'archive', leader: ALL_LEADERS, rankBand: null },
      metric,
      turn,
      n,
      p25,
      p50,
      p75,
    }),
  )
const thresholds = Bun.file(join(input, 'army-thresholds.json'))
const armyThresholds = (await thresholds.exists()) ? await thresholds.json() : { duel: [], duo: [], squad: [], ffa: [] }
await Bun.write(output, `${JSON.stringify({ series, references, armyThresholds })}\n`)
