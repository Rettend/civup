import type { BenchmarkSample } from '../src/pace/index.ts'
import type { capture } from './capture.ts'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SAVE_PACE_METRICS,
  PACE_METRICS,
  buildBenchmarks,
  detectFindings,
  findingValues,
  inferPaceMode,
  parsePace,
  percentile,
  playerSeries,
} from '../src/pace/index.ts'

type Capture = ReturnType<typeof capture> & { seconds: number; memory: number }
const [archive, output, cache] = process.argv.slice(2)
if (!archive || !output) throw new Error('Provide the games folder and a Markdown output path.')
const entries = (await readdir(archive, { withFileTypes: true })).filter(e => e.isDirectory() || /\.zip$/i.test(e.name))
const scratch = cache ?? (await mkdtemp(join(tmpdir(), 'pace-')))
const samples: BenchmarkSample[] = []
const saveSamples: BenchmarkSample[] = []
const comparison = new Map<string, number[]>()
const seen = new Set<string>()
const games = []

try {
  for (const entry of entries) {
    const path = join(archive, entry.name)
    const file = join(scratch, `${entry.name}.json`)
    let data: Capture
    try {
      if (!cache || !(await Bun.file(file).exists())) {
        let zip = path
        if (entry.isDirectory()) {
          zip = `${file}.zip`
          const packed = Bun.spawnSync(['tar', '-acf', zip, '-C', path, '.'])
          if (!packed.success) throw new Error(packed.stderr.toString())
        }
        const child = Bun.spawnSync([process.execPath, join(import.meta.dir, 'capture.ts'), zip, file])
        if (!child.success) throw new Error(child.stderr.toString() || 'Analysis process stopped')
      }
      data = await Bun.file(file).json()
    } catch (e) {
      data = { logs: [], seconds: 0, memory: 0, error: String(e) }
    }
    const { players = [], stats = [], coverage, speed, id } = data
    const rows = parsePace(stats, players)
    const mode = inferPaceMode(players.map(p => p.team))
    const duplicate = !!id && seen.has(id)
    if (id) seen.add(id)
    const humans = players.filter(p => p.isHuman === true)
    const series = humans.map(p => {
      const own = rows.filter(r => r.slot === p.slot)
      const result = playerSeries(p.saves, p.points, own)
      if (id && !duplicate && !data.error && speed) {
        if (p.leader) {
          for (const { turn, ...values } of p.points) {
            if (!coverage?.turns.includes(turn)) continue
            const metrics = Object.fromEntries(
              SAVE_PACE_METRICS.flatMap(m => (values[m] == null ? [] : [[m, values[m]]])),
            )
            saveSamples.push({
              matchId: id,
              playerId: String(p.slot),
              leader: p.leader,
              mode,
              rankBand: null,
              speed,
              turn,
              metrics,
            })
          }
          for (const { turn, metrics } of own) {
            if (!coverage?.turns.includes(turn)) continue
            samples.push({
              matchId: id,
              playerId: String(p.slot),
              leader: p.leader,
              mode,
              rankBand: null,
              speed,
              turn,
              metrics,
            })
          }
        }
        for (const v of findingValues(result)) {
          const key = JSON.stringify([speed, mode, v.metric, v.turn])
          const values = comparison.get(key) ?? []
          values.push(v.value)
          comparison.set(key, values)
        }
      }
      return result
    })
    const production = [50, 60, 70].map(turn =>
      humans
        .map(p => p.points.find(pt => pt.turn === turn)?.production)
        .filter((v): v is number => v != null)
        .sort((a, b) => a - b),
    )
    games.push({
      name: entry.name,
      duplicate,
      mode,
      speed,
      series,
      production,
      humans: humans.length,
      rows,
      coverage,
      logs: data.logs,
      error: data.error,
      seconds: data.seconds,
      memory: data.memory,
    })
  }
} finally {
  if (!cache) await rm(scratch, { recursive: true, force: true })
}

const benchmarks = buildBenchmarks(samples, 'archive')
await Bun.write('.local/benchmarks/archive.json', JSON.stringify(benchmarks))
await Bun.write('.local/benchmarks/archive-save.json', JSON.stringify(buildBenchmarks(saveSamples, 'archive', 'save')))
const references = []
for (const [key, values] of comparison) {
  const [speed, mode, metric, turn] = JSON.parse(key)
  values.sort((x, y) => x - y)
  references.push({
    cohort: { leader: '*', mode, rankBand: null, speed, source: 'archive' },
    metric,
    turn,
    n: values.length,
    p25: percentile(values, 0.25),
    p50: percentile(values, 0.5),
    p75: percentile(values, 0.75),
  })
}
await Bun.write('.local/benchmarks/archive-references.json', JSON.stringify(references))
const logNames = [...new Set(games.flatMap(g => g.logs))].sort()
const lines = [
  '# Archive coverage',
  '',
  `${games.filter(g => !g.error).length} of ${games.length} inputs produced a timeline. ${seen.size} distinct first-save hashes. ${samples.length} human pace rows; ${benchmarks.length} benchmark series.`,
  '',
  'Turns are save turns. Rows include all majors; benchmarks, timings and findings use humans only. The table counts human seats with each milestone. Repeated ages are counted once per seat. Findings compare with same-speed, same-mode archive medians with at least ten observations, including the game itself. Peak memory and seconds cover save and log extraction in each child process.',
  '',
  `Pace metrics (all): ${PACE_METRICS.join(', ')}. Builder charges are estimates from visible improvements, chops and harvests. Production per citizen uses log values where available, otherwise save city sums.`,
  '',
  ...logNames.map((name, i) => `${i + 1}. ${name}`),
  '',
  '| Game | Turns | Humans | Logs | Pace rows / metrics | Save metrics | Timings | Findings | Errors | s | Peak MiB |',
  '|---|---|---:|---|---|---|---|---:|---|---:|---:|',
]
for (const g of games) {
  const counts = new Map<string, number>()
  const metrics = new Set<string>()
  let findings = 0
  for (const s of g.series) {
    for (const name of new Set(Object.keys(s.timings).map(k => k.replace(/\d+$/, ''))))
      counts.set(name, (counts.get(name) ?? 0) + 1)
    for (const row of s.turns) {
      for (const key of ['mines', 'buildersBuilt', 'builderChargesUsed', 'productionPerCitizen'] as const)
        if (row[key] != null) metrics.add(key)
    }
    findings += detectFindings(s, (metric, turn) => {
      const values = comparison.get(JSON.stringify([g.speed, g.mode, metric, turn]))
      return values && values.length >= 10
        ? {
            reference: percentile(
              values.sort((a, b) => a - b),
              0.5,
            ),
            referenceKind: 'cohort-p50',
          }
        : null
    }).length
  }
  const turns = g.coverage?.turns ?? []
  const logs = [...new Set(g.logs)].sort()
  const note =
    g.error && g.coverage?.turns.length === 0 && !g.coverage.failed.length
      ? 'No saves in archive'
      : (g.error ??
        (g.coverage?.failed.length
          ? `${g.coverage.failed.length} unreadable saves`
          : g.duplicate
            ? 'Duplicate excluded from benchmarks'
            : ''))
  const measured = [...new Set(g.rows.flatMap(r => Object.keys(r.metrics)))]
  lines.push(
    `| ${[
      g.name,
      turns.length ? `${turns[0]}–${turns.at(-1)} (${turns.length})` : '—',
      g.humans || '—',
      logs.map(name => logNames.indexOf(name) + 1).join(', ') || '—',
      `${g.rows.length} / ${measured.length === PACE_METRICS.length ? 'all' : measured.join(', ') || '—'}`,
      [...metrics].join(', '),
      [...counts].map(([n, c]) => `${n}: ${c}`).join(', '),
      findings,
      note.replace(/[|\r\n]/g, ' '),
      g.seconds.toFixed(1),
      Math.round(g.memory),
    ].join(' | ')} |`,
  )
  if (g.error) console.error(g.name, note)
}
lines.push(
  '',
  '## Production without stats logs',
  '',
  'Save city production, median (minimum–maximum) across humans. These values never enter pace benchmarks.',
  '',
  '| Game | T50 | T60 | T70 |',
  '|---|---:|---:|---:|',
)
for (const game of games.filter(g => !g.rows.length && !g.error && !g.duplicate)) {
  lines.push(
    `| ${[
      game.name,
      ...game.production.map(values =>
        values.length
          ? `${percentile(values, 0.5).toFixed(1)} (${values[0]!.toFixed(1)}–${values.at(-1)!.toFixed(1)})`
          : '—',
      ),
    ].join(' | ')} |`,
  )
}
await Bun.write(output, `${lines.join('\n')}\n`)
process.stdout.write(`${lines[2]}\n`)
if (games.some(g => g.error)) process.exitCode = 1
