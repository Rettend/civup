import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import {
  AFTER_RATING_MIGRATIONS,
  AFTER_RELEASE_2_MIGRATIONS,
  applyMigrationFiles,
  isRelease2Migration,
  migrationFiles,
  RATING_MIGRATIONS,
} from '../helpers/migrations.ts'

function schema(sqlite: Database) {
  return sqlite
    .query(
      "select type, name, tbl_name as tableName, sql from sqlite_master where name not like 'sqlite_%' order by type, name",
    )
    .all()
}

describe('migration order', () => {
  test('every order a server can apply the migrations in gives the same schema', async () => {
    const files = await migrationFiles()
    for (const name of RATING_MIGRATIONS) expect(files).toContain(name)
    const release2 = files.filter(isRelease2Migration)
    const later = files.filter(name => name >= AFTER_RATING_MIGRATIONS)
    const newer = files.filter(name => name >= AFTER_RELEASE_2_MIGRATIONS)
    const orders = [
      files,
      // Servers with the rating migrations and the combined rating that upgrade to 2.0.
      [...files.filter(name => !isRelease2Migration(name) && name < AFTER_RELEASE_2_MIGRATIONS), ...release2, ...newer],
      // Servers that applied the 2.0 migrations before the rating migrations.
      [...files.filter(name => name < '0037'), ...release2, ...RATING_MIGRATIONS, ...later],
    ]
    const schemas = []
    for (const order of orders) {
      const sqlite = new Database(':memory:')
      try {
        await applyMigrationFiles(sqlite, order)
        schemas.push(schema(sqlite))
      } finally {
        sqlite.close()
      }
    }
    expect(schemas[1]).toEqual(schemas[0])
    expect(schemas[2]).toEqual(schemas[0])
  })
})
