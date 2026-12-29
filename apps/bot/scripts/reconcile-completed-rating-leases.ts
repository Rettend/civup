/* eslint-disable no-console */
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { resolveCloudflareTargetName } from '../../../config/cloudflare-targets.ts'
import {
  completedLeaseRecoveryStatements,
  completedLeaseSourceTables,
  quoteLeaseSourceIdentifier as quote,
  validateCompletedLeaseSource,
} from '../src/services/season/completed-rating-leases.ts'
import { createMaintenanceClient } from './maintenance-cloudflare.ts'
import { writeCancellationAudit } from './season-cancellation-source.ts'

export { exactLeaseSourceGuard, validateCompletedLeaseSource } from '../src/services/season/completed-rating-leases.ts'

type Row = Record<string, string | number | null>

export async function main(args = Bun.argv.slice(2)) {
  const [command, ...rest] = args
  const values = new Map<string, string[]>()
  let execute = false
  for (let i = 0; i < rest.length; i++) {
    const key = rest[i]!
    if (key === '--execute' && !execute) {
      execute = true
      continue
    }
    if (
      !['--target', '--lease', '--out', '--plan'].includes(key) ||
      !rest[i + 1] ||
      rest[i + 1]!.startsWith('--') ||
      (key !== '--lease' && values.has(key))
    ) {
      throw new Error(
        'Use preview --target <name> --lease ID [--lease ID ...] --out DIRECTORY, or apply --plan FILE --execute.',
      )
    }
    values.set(key, [...(values.get(key) ?? []), rest[++i]!])
  }
  if (command === 'preview') {
    const targetName = values.get('--target')?.[0]
    if (targetName === undefined) throw new Error('Choose --target <name> explicitly.')
    const target = resolveCloudflareTargetName(targetName)
    const leaseIds = values.get('--lease') ?? []
    const out = values.get('--out')?.[0]
    if (!out || !leaseIds.length) throw new Error('Provide the exact lease IDs and a fresh output directory.')
    const runtime = createMaintenanceClient({ target }, 'remote')
    const leaseSource = await runtime.client.d1Query<Row>(
      'SELECT * FROM rating_mutation_leases WHERE id IN (SELECT value FROM json_each(?))',
      [JSON.stringify(leaseIds)],
    )
    const leases = leaseSource[0]!.results
    const matchIds = [...new Set(leases.map(row => String(row.match_id)))]
    const tables = completedLeaseSourceTables
    const results = await runtime.client.d1Batch<Row>(
      Object.values(tables).map(([table, key]) => ({
        sql: `SELECT * FROM ${quote(table)} WHERE ${quote(key)} IN (SELECT value FROM json_each(?))`,
        params: [JSON.stringify(matchIds)],
      })),
    )
    const data = { leases, ...Object.fromEntries(Object.keys(tables).map((key, i) => [key, results[i]!.results])) }
    validateCompletedLeaseSource(data, leaseIds, Date.now())
    const statements = completedLeaseRecoveryStatements(data, leaseIds, matchIds)
    const content = {
      version: 1,
      target,
      accountId: runtime.selection.accountId,
      databaseId: runtime.selection.d1.id,
      leaseIds,
      matchIds,
      capturedAt: Date.now(),
      data,
      statements,
    }
    const digest = createHash('sha256').update(JSON.stringify(content)).digest('hex')
    await writeCancellationAudit(join(out, 'plan.json'), { ...content, digest })
    console.log(JSON.stringify({ out, leaseIds, matchIds, digest }, null, 2))
    return
  }
  if (command !== 'apply' || !execute || !values.get('--plan')?.[0]) throw new Error('Use apply --plan FILE --execute.')
  const path = values.get('--plan')![0]!
  const { digest, ...plan } = await Bun.file(path).json()
  if (createHash('sha256').update(JSON.stringify(plan)).digest('hex') !== digest || plan.version !== 1)
    throw new Error('The reviewed lease plan changed.')
  const runtime = createMaintenanceClient({ target: resolveCloudflareTargetName(plan.target) }, 'remote')
  if (runtime.selection.accountId !== plan.accountId || runtime.selection.d1.id !== plan.databaseId)
    throw new Error('The selected resources changed.')
  validateCompletedLeaseSource(plan.data, plan.leaseIds, Date.now())
  const attempt = `${path}.${Date.now()}-${randomUUID()}`
  const before = await runtime.client.d1Query(
    'SELECT id FROM rating_mutation_leases WHERE id IN (SELECT value FROM json_each(?))',
    [JSON.stringify(plan.leaseIds)],
  )
  await writeCancellationAudit(`${attempt}.before.json`, before)
  if (before[0]!.results.length === 0) {
    console.log('The reviewed operations are already cleared.')
    return
  }
  await writeCancellationAudit(`${attempt}.apply-started.json`, { digest, at: new Date().toISOString() })
  const result = await runtime.client.d1Batch(plan.statements)
  await writeCancellationAudit(`${attempt}.apply-result.json`, result)
  const remaining = await runtime.client.d1Query(
    'SELECT * FROM rating_mutation_leases WHERE id IN (SELECT value FROM json_each(?))',
    [JSON.stringify(plan.leaseIds)],
  )
  await writeCancellationAudit(`${attempt}.verified.json`, remaining)
  if (remaining[0]?.results.length) throw new Error('Reviewed operations were not all cleared.')
  console.log(`Cleared ${plan.leaseIds.length} reviewed operations; match results and ratings were not edited.`)
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
