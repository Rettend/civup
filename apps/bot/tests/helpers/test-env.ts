import type { Database as CivupDatabase } from '@civup/db'
import { Database } from 'bun:sqlite'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { schema } from '@civup/db'
import { applyMigrationFiles, migrationFiles, migrationSql } from './migrations.ts'

/** Puts back migration 0039's rating triggers, so tests of the dormant rp-v4 code can still build rp-v4 seasons. */
export async function restoreRetiredRatingPolicy(sqlite: Database) {
  for (const name of [
    'season_rating_configurations_retired_policy_insert',
    'season_rating_configurations_immutable_update',
    'public_rating_seeds_immutable_update',
  ])
    sqlite.run(`DROP TRIGGER ${name}`)
  const migration = await migrationSql('0039_season_rating_policy.sql')
  for (const statement of migration.split('--> statement-breakpoint'))
    if (statement.includes('CREATE TRIGGER')) sqlite.exec(statement.trim())
}

let migratedDatabase: Promise<Uint8Array> | undefined

/** Each call gets its own copy of one database that was migrated once per test process. */
export async function createTestDatabase(): Promise<{ db: CivupDatabase; sqlite: Database }> {
  const sqlite = Database.deserialize(await (migratedDatabase ??= migrateDatabase()))
  sqlite.run('PRAGMA foreign_keys = ON')
  limitCompoundSelects(sqlite)

  const db = drizzle(sqlite, { schema }) as unknown as CivupDatabase
  return { db, sqlite }
}

/** D1 refuses a compound SELECT with more than five terms, which local SQLite would run. */
function limitCompoundSelects(sqlite: Database) {
  for (const method of ['prepare', 'query'] as const) {
    const original = sqlite[method].bind(sqlite) as (query: string, ...rest: unknown[]) => unknown
    Object.assign(sqlite, {
      [method]: (query: string, ...rest: unknown[]) => {
        assertCompoundTerms(query)
        return original(query, ...rest)
      },
    })
  }
}

function assertCompoundTerms(query: string) {
  // Terms are counted per pair of parentheses, outside strings, quoted names and comments.
  const terms = [1]
  for (const [token] of query.matchAll(/'[^']*'|"[^"]*"|`[^`]*`|--[^\n]*|[()]|\b(?:union|intersect|except)\b/gi)) {
    if (token === '(') terms.push(1)
    else if (token === ')') terms.pop()
    else if (/^[uie]/i.test(token) && ++terms[terms.length - 1]! > 5)
      throw new Error('D1 allows at most five terms in a compound SELECT.')
  }
}

async function migrateDatabase(): Promise<Uint8Array> {
  const sqlite = new Database(':memory:')
  sqlite.run('PRAGMA foreign_keys = ON')
  await applyMigrationFiles(sqlite, await migrationFiles())
  const snapshot = sqlite.serialize()
  sqlite.close()
  return snapshot
}

interface BatchQuery {
  toSQL?: () => { sql: string }
  all: () => unknown
  run: () => unknown
}

/** Runs a batch in one SQLite transaction, as D1 does: reads return their rows and writes run. */
export function runTestBatch(sqlite: Database, queries: unknown[]) {
  return sqlite.transaction(() =>
    (queries as BatchQuery[]).map(query => (query.toSQL?.().sql.startsWith('select') ? query.all() : query.run())),
  )()
}

/** A test database whose `batch` runs in one SQLite transaction, as D1 does. */
export async function createTestDatabaseWithAtomicBatch(): Promise<{ db: CivupDatabase; sqlite: Database }> {
  const { db, sqlite } = await createTestDatabase()
  return {
    sqlite,
    db: new Proxy(db, {
      get(target, property) {
        if (property === 'batch') return async (queries: unknown[]) => runTestBatch(sqlite, queries)
        const value = Reflect.get(target, property)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }),
  }
}

export function createTestKv(): KVNamespace {
  const store = new Map<string, string>()

  const kv = {
    async get(key: string, type?: string) {
      const value = store.get(key)
      if (value == null) return null
      if (type === 'json') {
        try {
          return JSON.parse(value)
        } catch {
          return null
        }
      }
      return value
    },
    async put(key: string, value: string) {
      store.set(key, value)
    },
    async delete(key: string) {
      store.delete(key)
    },
    async list(options?: { prefix?: string }) {
      const prefix = options?.prefix ?? ''
      return {
        keys: [...store.keys()].filter(key => key.startsWith(prefix)).map(name => ({ name })),
        list_complete: true,
        cursor: '',
      }
    },
  }

  return kv as unknown as KVNamespace
}
