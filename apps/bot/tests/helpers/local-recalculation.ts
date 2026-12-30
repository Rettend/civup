import type { CloudflareD1Statement } from '../../../../scripts/cloudflare-client.ts'
import type { AuditSink, BatchResult, RecalculationDatabase } from '../../scripts/season-recalculation-apply.ts'
import type { PlanSource } from '../../scripts/season-recalculation-plan.ts'
import type { Database as SqliteDatabase } from 'bun:sqlite'
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { schema } from '@civup/db'
import { batchingDatabase } from './synthetic-season.ts'

const bindable = (value: unknown) => (typeof value === 'boolean' ? Number(value) : value)

const counter = new WeakMap<SqliteDatabase, ReturnType<SqliteDatabase['query']>>()
function changes(sqlite: SqliteDatabase) {
  let query = counter.get(sqlite)
  if (!query) counter.set(sqlite, (query = sqlite.query('select total_changes() as n')))
  return (query.get() as { n: number }).n
}

/** Runs one statement without keeping it: sqlite.query() remembers every distinct statement for as long as the database is open. */
let ran = 0
function run(sqlite: SqliteDatabase, sql: string, params: readonly unknown[]) {
  if (++ran % 3000 === 0) Bun.gc(true)
  const statement = sqlite.prepare(sql)
  try {
    return statement.all(...(params.map(bindable) as never[])) as Record<string, unknown>[]
  } finally {
    statement.finalize()
  }
}

/** A local SQLite database that takes atomic batches the way D1 does, and reports how many rows each statement changed. */
export function localRecalculationDb(
  sqlite: SqliteDatabase,
  hooks: { beforeBatch?: (statements: CloudflareD1Statement[]) => void } = {},
): RecalculationDatabase {
  return {
    async batch(statements) {
      hooks.beforeBatch?.(statements)
      sqlite.exec('BEGIN')
      try {
        const results: BatchResult[] = []
        for (const statement of statements) {
          const before = changes(sqlite)
          const rows = run(sqlite, statement.sql, statement.params ?? [])
          results.push({ results: rows, meta: { rows_read: 0, rows_written: changes(sqlite) - before } })
        }
        sqlite.exec('COMMIT')
        return results
      } catch (error) {
        sqlite.exec('ROLLBACK')
        throw error
      }
    },
  }
}

export function cloneDatabase(sqlite: SqliteDatabase) {
  const copy = Database.deserialize(sqlite.serialize())
  copy.run('PRAGMA foreign_keys = ON')
  return { sqlite: copy, db: batchingDatabase(drizzle(copy, { schema }) as never as PlanSource['db'], copy) }
}

export function planSource(db: PlanSource['db'], sqlite: SqliteDatabase): PlanSource {
  return { db, query: async (sql, params = []) => run(sqlite, sql, params) }
}

export function memoryAudit(): AuditSink & { files: Map<string, unknown> } {
  const files = new Map<string, unknown>()
  return {
    files,
    async write(name, value) {
      files.set(name, value)
    },
  }
}

export interface TableDigest {
  rows: number
  /** Order-independent: the sum of a hash of every row, so two databases that hold the same rows in a different order match. */
  digest: string
}

/** A digest of every table, with the columns that hold the database clock masked. Rows are read one at a time and not kept. */
export function snapshotTables(sqlite: SqliteDatabase, ignore: Record<string, string[]> = {}) {
  const tables = (
    sqlite
      .query(
        "select name from sqlite_master where type='table' and name not like 'sqlite_%' and name not like '_cf_%' order by name",
      )
      .all() as { name: string }[]
  ).map(row => row.name)
  const masked: Record<string, string[]> = { division_rank_states: ['pending_since'], ...ignore }
  const result: Record<string, TableDigest> = {}
  const modulus = 1n << 128n
  for (const table of tables) {
    let rows = 0
    let sum = 0n
    const statement = sqlite.prepare(`select * from "${table}"`)
    try {
      for (const row of statement.iterate() as Iterable<Record<string, unknown>>) {
        for (const column of masked[table] ?? []) delete row[column]
        sum =
          (sum + BigInt(`0x${createHash('sha256').update(JSON.stringify(row)).digest('hex').slice(0, 32)}`)) % modulus
        rows++
      }
    } finally {
      statement.finalize()
    }
    result[table] = { rows, digest: sum.toString(16) }
  }
  return result
}

export function diffSnapshots(a: Record<string, TableDigest>, b: Record<string, TableDigest>) {
  const differences: string[] = []
  for (const table of Object.keys(a)) {
    if (a[table]!.rows !== b[table]!.rows) differences.push(`${table}: ${a[table]!.rows} rows vs ${b[table]!.rows}`)
    else if (a[table]!.digest !== b[table]!.digest)
      differences.push(`${table}: ${a[table]!.rows} rows, but their contents differ`)
  }
  return differences
}
