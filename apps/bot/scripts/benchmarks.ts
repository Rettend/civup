import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { parsePostgameReport, zipGameLogs } from '@civup/analyzer'
import { rebuildBenchmarks } from '../src/services/benchmarks.ts'
import { archiveHash } from '../src/services/game-archive-policy.ts'
import { acceptedPaceMatch, ingestPaceSamples } from '../src/services/pace-samples.ts'
import { archivePaceRows } from './game-analysis-worker.ts'
import { createMaintenanceBindings, createMaintenanceClient } from './maintenance-cloudflare.ts'

interface Source {
  id: string
  attempt: string
  report: string
  zip: string | null
  sha: string
}
export async function backfillBenchmarks(db: D1Database, read: (key: string) => Promise<Uint8Array>, apply = false) {
  let cursor = ''
  const totals = { reports: 0, available: 0, stored: 0, failed: 0 }
  for (;;) {
    const page = await db
      .prepare(`SELECT j.id,a.attempt_id attempt,j.report_key report,u.r2_key zip,a.verified_sha256 sha
      FROM game_analysis_jobs j JOIN game_artifacts a ON a.id=j.artifact_id
      LEFT JOIN autosave_uploads u ON u.id=a.upload_id AND u.status='uploaded'
      WHERE j.id>? AND j.state='completed' AND j.report_key IS NOT NULL AND a.state='verified'
      AND EXISTS(SELECT 1 ${acceptedPaceMatch} AND t.id=a.attempt_id)
      AND NOT EXISTS(SELECT 1 FROM pace_sets s WHERE s.attempt_id=a.attempt_id AND s.complete=1)
      ORDER BY j.id LIMIT 100`)
      .bind(cursor)
      .all<Source>()
    for (const job of page.results) {
      cursor = job.id
      totals.reports++
      try {
        const { paceSamples, pace, ...raw } = JSON.parse(new TextDecoder().decode(await read(job.report)))
        const report = parsePostgameReport(Array.isArray(pace) ? raw : { ...raw, pace })
        if (report.source.sha256 !== job.sha) throw new Error('Report hash mismatch.')
        let rows = Array.isArray(paceSamples) ? paceSamples : Array.isArray(pace) ? pace : []
        if (!rows.length && job.zip) {
          const bytes = await read(job.zip)
          if ((await archiveHash(bytes)) !== job.sha) throw new Error('Recording hash mismatch.')
          rows = archivePaceRows(report, zipGameLogs(bytes)['Player_Stats.csv'] ?? [])
        }
        if (!rows.length) continue
        totals.available++
        if (apply && (await ingestPaceSamples(db, job.attempt, report, rows)) === 'stored') totals.stored++
      } catch (error) {
        totals.failed++
        console.error('Could not backfill report', job.id, error)
      }
    }
    if (page.results.length < 100) return totals
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      target: { type: 'string' },
      remote: { type: 'boolean' },
      apply: { type: 'boolean' },
      yes: { type: 'boolean' },
      backfill: { type: 'boolean' },
    },
  })
  if (!values.target) throw new Error('Choose a configured --target.')
  if (values.remote && values.apply && !values.yes) throw new Error('Remote writes require --apply --yes.')
  const { client, selection } = createMaintenanceClient({ target: values.target }, values.remote ? 'remote' : 'local')
  const { d1, kv } = createMaintenanceBindings(client)
  if (values.backfill) {
    const bucket = selection.r2?.name
    if (!bucket) throw new Error('This target needs a recordings bucket.')
    const require = createRequire(import.meta.url)
    const cli = resolve(
      dirname(require.resolve('wrangler/package.json')),
      require('wrangler/package.json').bin.wrangler,
    )
    const storage = client.storage
    const location =
      storage.location === 'local' ? ['--local', '--persist-to', storage.persistenceDirectory] : ['--remote']
    const totals = await backfillBenchmarks(
      d1,
      async key => {
        const proc = Bun.spawn(['node', cli, 'r2', 'object', 'get', `${bucket}/${key}`, '--pipe', ...location], {
          env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: selection.accountId, WRANGLER_SEND_METRICS: 'false' },
          stdout: 'pipe',
          stderr: 'inherit',
        })
        const data = await new Response(proc.stdout).bytes()
        if ((await proc.exited) !== 0) throw new Error('Could not read the recording.')
        return data
      },
      values.apply,
    )
    process.stdout.write(`${JSON.stringify(totals)}\n`)
    if (totals.failed) process.exitCode = 1
  }
  process.stdout.write(
    `${JSON.stringify({ apply: !!values.apply, ...(await rebuildBenchmarks(d1, kv, values.apply)) })}\n`,
  )
}
