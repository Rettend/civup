import type { CompletedLeaseRow, CompletedLeaseSource, LeaseRecoveryStatement } from './completed-rating-leases.ts'
import type { Database } from '@civup/db'
import type { SQL } from 'drizzle-orm'
import { sql } from 'drizzle-orm'
import { ratingMutationLeases } from '@civup/db'
import {
  COMPLETED_RATING_LEASE_MIN_AGE_MS,
  completedLeaseRecoveryStatements,
  completedLeaseSourceTables,
  quoteLeaseSourceIdentifier,
  validateCompletedLeaseSource,
} from './completed-rating-leases.ts'

const MAX_MATCHES_PER_PASS = 8
const MAX_ROWS_PER_SOURCE = 128
const MAX_STATEMENT_BYTES = 100_000

export interface CompletedRatingLeaseRecoveryResult {
  examinedMatches: number
  recoveredMatches: number
  recoveredLeases: number
}

/** Bind the shared CLI statements without interpolating their captured values. */
function boundSql(statement: LeaseRecoveryStatement): SQL {
  const fragments = statement.sql.split('?')
  if (fragments.length !== statement.params.length + 1) throw new Error('Invalid lease recovery statement.')
  return sql.join(
    fragments.flatMap((fragment, index) =>
      index < statement.params.length ? [sql.raw(fragment), sql`${statement.params[index]}`] : [sql.raw(fragment)],
    ),
    sql.raw(''),
  )
}

/**
 * Recover only demonstrably completed reports, never simply expired leases.
 * The 15-minute minimum also applies to the last persisted completion activity:
 * it is a conservative settling window, not proof that an arbitrary Worker died.
 * All same-match leases must predate the accepted report and be old. An existing
 * result cannot prove that a later correction/replay finished; those ambiguous
 * operations remain for the explicitly reviewed CLI reconciler. Every captured
 * source and the complete lease set are rechecked in the deletion's atomic batch.
 * A new writer, changed result, or concurrent recovery aborts that deletion.
 */
export async function recoverCompletedRatingMutationLeases(
  db: Database,
  now = Date.now(),
): Promise<CompletedRatingLeaseRecoveryResult> {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid lease recovery time.')
  const result = { examinedMatches: 0, recoveredMatches: 0, recoveredLeases: 0 }
  const cutoff = now - COMPLETED_RATING_LEASE_MIN_AGE_MS
  const candidates = sql`select distinct l.match_id from rating_mutation_leases l
    join matches m on m.id=l.match_id where l.created_at<=${cutoff} and m.status='completed'`
  const [count] = await db.all<{ count: number }>(sql`select count(*) as count from (${candidates})`)
  if (!count?.count) return result
  // Rotate a bounded window each minute. Unrecoverable old work cannot forever
  // monopolize the first page and starve completed peers.
  const offset = (Math.floor(now / 60_000) * MAX_MATCHES_PER_PASS) % count.count
  const matches = await db.all<{ match_id: string }>(
    sql`${candidates} order by l.match_id limit ${MAX_MATCHES_PER_PASS} offset ${offset}`,
  )
  for (const { match_id: matchId } of matches) {
    result.examinedMatches++
    const leases = await db.all<CompletedLeaseRow>(sql`select * from rating_mutation_leases
      where match_id=${matchId} limit ${MAX_ROWS_PER_SOURCE + 1}`)
    if (!leases.length || leases.length > MAX_ROWS_PER_SOURCE) continue
    const data: CompletedLeaseSource = { leases }
    // Cap every source independently; oversized evidence remains for review.
    for (const [name, [table, key]] of Object.entries(completedLeaseSourceTables)) {
      data[name] = await db.all<CompletedLeaseRow>(sql`select * from ${sql.raw(quoteLeaseSourceIdentifier(table))}
        where ${sql.raw(quoteLeaseSourceIdentifier(key))}=${matchId} limit ${MAX_ROWS_PER_SOURCE + 1}`)
    }
    if (Object.values(data).some(rows => rows.length > MAX_ROWS_PER_SOURCE)) continue
    const leaseIds = leases.map(row => String(row.id))
    let statements: LeaseRecoveryStatement[]
    try {
      const matchIds = validateCompletedLeaseSource(data, leaseIds, now)
      const acceptedAt = data.reports![0]!.accepted_at as number
      // Legacy leases have no operation kind or durable completion marker.
      // In particular, do not mistake the previous successful result for proof
      // that a later moderation/correction operation also completed.
      if (leases.some(lease => (lease.created_at as number) > acceptedAt)) continue
      // An old lease whose report/session/statistics just finished is still live
      // work for this purpose. Do not race its final cleanup or a recent retry.
      if (
        Object.values(data).some(rows =>
          rows.some(row =>
            ['completed_at', 'accepted_at', 'updated_at', 'closed_at'].some(
              key => typeof row[key] === 'number' && row[key] > cutoff,
            ),
          ),
        )
      )
        continue
      statements = completedLeaseRecoveryStatements(data, leaseIds, matchIds, true)
      if (
        statements.some(
          statement =>
            new TextEncoder().encode(statement.sql).length +
              new TextEncoder().encode(JSON.stringify(statement.params)).length >
            MAX_STATEMENT_BYTES,
        )
      )
        continue
    } catch {
      // Missing or conflicting evidence is deliberately retained, without
      // preventing other completed matches in this pass from being reviewed.
      continue
    }
    const guards = statements
      .slice(0, -1)
      .map(statement =>
        db.select({ valid: sql<number>`(${boundSql(statement)})` }).from(sql`(select 1) as lease_recovery_guard`),
      )
    try {
      await db.batch([
        guards[0]!,
        ...guards.slice(1),
        db.delete(ratingMutationLeases).where(sql`${ratingMutationLeases.id} in
          (select value from json_each(${JSON.stringify(leaseIds)}))`),
      ])
      result.recoveredMatches++
      result.recoveredLeases += leaseIds.length
    } catch (error) {
      // D1 may reject a changed source or return an uncertain response. Never
      // follow it with an unguarded delete; a later pass can review it again.
      console.error('[rating-mutation] completed operation recovery deferred', { matchId }, error)
    }
  }
  return result
}
