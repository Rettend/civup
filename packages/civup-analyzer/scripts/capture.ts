import { parseZipEntries } from '@civup/civ6-save-metadata'
import { collectPaceInputs } from '../src/pace/report.ts'

export function capture(bytes: Uint8Array) {
  const logs = parseZipEntries(bytes)
    .map(e => e.name.split('/').at(-1)!)
    .filter(n => /\.(csv|log)$/i.test(n))
  try {
    const { report, seats: players, stats } = collectPaceInputs('game.zip', bytes, { attemptId: 'local' })
    const error = report.coverage.state === 'unavailable' ? 'No readable timeline' : null
    return {
      logs,
      error,
      players,
      stats,
      speed: report.contexts[0]?.gameSpeed,
      coverage: report.coverage,
      id: report.captures[0]?.sha256,
    }
  } catch (e) {
    return { logs, error: String(e) }
  }
}
if (import.meta.main) {
  const start = performance.now()
  const result = capture(await Bun.file(process.argv[2]!).bytes())
  await Bun.write(
    process.argv[3]!,
    JSON.stringify({
      ...result,
      seconds: (performance.now() - start) / 1000,
      memory: process.resourceUsage().maxRSS / 1024,
    }),
  )
}
