import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { applyMigrationFiles, migrationFiles, migrationsBefore } from '../helpers/migrations.ts'

function seed(sqlite: Database, policy?: string) {
  sqlite.run("insert into seasons(id, name, starts_at, season_number) values ('s1', 'Test season', 0, 1)")
  sqlite.run("insert into players(id, display_name, created_at) values ('p', 'p', 0)")
  sqlite.run(
    "insert into public_rating_calibrations(version, scope, source_digest, calibration, created_at) values ('c', 'duel', 'd', '{}', 0)",
  )
  sqlite.run(
    `insert into season_rating_configurations(season_id, mode, formula_version, calibration_version${policy ? ', rating_policy' : ''})
    values ('s1', 'duel', 'f', 'c'${policy ? `, '${policy}'` : ''})`,
  )
  sqlite.run(
    `insert into public_rating_seeds(season_id, player_id, mode, rating, hidden_mu, hidden_sigma, source_mu, source_sigma,
      source_hidden_score, effective_at, formula_version, calibration_version, seed_version, evidence)
    values ('s1', 'p', 'duel', 750, 25, 8, 25, 8, 19, 0, 'f', 'c', 'new-player-v1', '{}')`,
  )
}

describe('season rating policy migration', () => {
  test('existing configurations keep rp-v3 and new ones default to rp-v4, in either migration order', async () => {
    for (const [, before] of await migrationsBefore('0039_season_rating_policy.sql')) {
      const sqlite = new Database(':memory:')
      try {
        await applyMigrationFiles(sqlite, before)
        seed(sqlite)
        await applyMigrationFiles(sqlite, ['0039_season_rating_policy.sql'])
        expect(
          sqlite
            .query('select rating_policy as policy, public_rating_offset as offset from season_rating_configurations')
            .all(),
        ).toEqual([{ policy: 'rp-v3', offset: 0 }])
        sqlite.run(
          "insert into season_rating_configurations(season_id, mode, formula_version, calibration_version) values ('s1', 'duo', 'f', 'c')",
        )
        expect(
          sqlite
            .query(
              "select rating_policy as policy, public_rating_offset as offset from season_rating_configurations where mode = 'duo'",
            )
            .get(),
        ).toEqual({ policy: 'rp-v4', offset: 0 })
      } finally {
        sqlite.close()
      }
    }
  })

  test('configurations only switch from rp-v3 to rp-v4 and seeds only change after the switch', async () => {
    const sqlite = new Database(':memory:')
    try {
      await applyMigrationFiles(
        sqlite,
        (await migrationFiles()).filter(name => name < '0052'),
      )
      seed(sqlite, 'rp-v3')
      expect(() => sqlite.run('update public_rating_seeds set rating = 800')).toThrow('immutable')
      expect(() => sqlite.run("update season_rating_configurations set formula_version = 'x'")).toThrow('immutable')
      expect(() => sqlite.run('update season_rating_configurations set public_rating_offset = 5')).toThrow('immutable')
      sqlite.run("update season_rating_configurations set rating_policy = 'rp-v4', public_rating_offset = 5")
      expect(() => sqlite.run("update season_rating_configurations set rating_policy = 'rp-v3'")).toThrow('immutable')
      expect(() => sqlite.run('update season_rating_configurations set public_rating_offset = 6')).toThrow('immutable')
      expect(() => sqlite.run('delete from season_rating_configurations')).toThrow('immutable')

      sqlite.run(
        "update public_rating_seeds set rating = 805, hidden_mu = 17, source_mu = 17, source_hidden_score = 10.75, seed_version = 'new-player-v2'",
      )
      expect(() => sqlite.run('update public_rating_seeds set hidden_sigma = 5')).toThrow('immutable')
      expect(() => sqlite.run('update public_rating_seeds set evidence = \'{"gamesPlayed":1}\'')).toThrow('immutable')
      expect(() => sqlite.run('delete from public_rating_seeds')).toThrow('immutable')
    } finally {
      sqlite.close()
    }
  })
})
