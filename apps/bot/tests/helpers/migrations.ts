import type { Database } from 'bun:sqlite'
import { readdir } from 'node:fs/promises'

const migrationDir = new URL('../../../../packages/db/migrations/', import.meta.url)

/** The rating migrations that share numbers with other migrations. Servers can apply them before or after those. */
export const RATING_MIGRATIONS = [
  '0037_simplify_overall_rank.sql',
  '0038_recent_rank_wins.sql',
  '0039_season_rating_policy.sql',
]

/** Migrations from here on came after the rating migrations on every server. */
export const AFTER_RATING_MIGRATIONS = '0051'

/** Migrations from here on are newer than 2.0, so every server applies them after the 2.0 migrations. */
export const AFTER_RELEASE_2_MIGRATIONS = '0053'

/** The 2.0 migrations: numbered from 0037 like the rating migrations, but applied after 0051 on servers that had those. */
export function isRelease2Migration(name: string): boolean {
  return name >= '0037' && name < AFTER_RATING_MIGRATIONS && !RATING_MIGRATIONS.includes(name)
}

export async function migrationFiles(): Promise<string[]> {
  return (await readdir(Bun.fileURLToPath(migrationDir))).filter(file => /^\d+_.*\.sql$/.test(file)).sort()
}

export function migrationSql(file: string): Promise<string> {
  return Bun.file(new URL(file, migrationDir)).text()
}

/** Applies the named migrations in the given order. */
export async function applyMigrationFiles(sqlite: Database, files: readonly string[]): Promise<void> {
  for (const file of files) {
    const migration = await migrationSql(file)
    for (const statement of migration.split('--> statement-breakpoint')) {
      const sql = statement.trim()
      if (sql) sqlite.exec(sql)
    }
  }
}

/**
 * The migrations a server has applied just before `target`, a rating migration, in both orders: with the rating
 * migrations applied before the other migrations from 0037 on, and after all of them.
 */
export async function migrationsBefore(target: string): Promise<Array<[order: string, files: string[]]>> {
  const files = await migrationFiles()
  const earlierRating = RATING_MIGRATIONS.slice(0, RATING_MIGRATIONS.indexOf(target))
  return [
    ['rating migrations first', files.filter(name => name < '0037' || earlierRating.includes(name))],
    [
      'rating migrations last',
      [...files.filter(name => !RATING_MIGRATIONS.includes(name) && name < AFTER_RATING_MIGRATIONS), ...earlierRating],
    ],
  ]
}
