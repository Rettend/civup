import type { Database } from '@civup/db'
import type { BatchResponse } from 'drizzle-orm/batch'
import { markRatingMutationUncertain } from '../season/maintenance.ts'

export type DbBatchItem = Parameters<Database['batch']>[0][number]

interface OptionalBatchRunner {
  batch?: (queries: [DbBatchItem, ...DbBatchItem[]]) => Promise<unknown>
}

/** Several reads in one D1 round trip, all from the same snapshot. */
export async function readDbBatch<U extends DbBatchItem, T extends Readonly<[U, ...U[]]>>(
  db: Database,
  queries: T,
): Promise<BatchResponse<T>> {
  if (typeof (db as OptionalBatchRunner).batch === 'function') return await db.batch(queries)
  const results: unknown[] = []
  for (const query of queries) results.push(await query)
  return results as BatchResponse<T>
}

export async function runDbBatch(db: Database, queries: DbBatchItem[]): Promise<void> {
  if (queries.length === 0) return

  const batchRunner = db as OptionalBatchRunner
  if (typeof batchRunner.batch === 'function') {
    try {
      await batchRunner.batch(queries as [DbBatchItem, ...DbBatchItem[]])
    } catch (error) {
      markRatingMutationUncertain()
      throw error
    }
    return
  }

  for (const query of queries) {
    await query
  }
}
