import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import {
  AFTER_RELEASE_2_MIGRATIONS,
  applyMigrationFiles,
  isRelease2Migration,
  migrationFiles,
} from '../helpers/migrations.ts'

function schema(sqlite: Database) {
  return sqlite
    .query(
      "select type, name, tbl_name as tableName, sql from sqlite_master where name not like 'sqlite_%' order by type, name",
    )
    .all()
}

test('a server on the combined rating upgrades to 2.0 with its lobbies, results and rating rules kept', async () => {
  const files = await migrationFiles()
  const fresh = new Database(':memory:')
  const upgraded = new Database(':memory:')
  try {
    await applyMigrationFiles(fresh, files)
    upgraded.exec('PRAGMA foreign_keys = ON')
    await applyMigrationFiles(
      upgraded,
      files.filter(name => !isRelease2Migration(name) && name < AFTER_RELEASE_2_MIGRATIONS),
    )
    upgraded.exec(`
      INSERT INTO players(id, display_name, created_at) VALUES ('p1', 'One', 1), ('p2', 'Two', 1);
      INSERT INTO seasons(id, name, starts_at, season_number) VALUES ('s8', 'Season 8', 1, 8);
      INSERT INTO matches(id, game_mode, status, season_id, created_at, completed_at)
        VALUES ('done', '1v1', 'completed', 's8', 10, 20), ('open', '1v1', 'active', 's8', 30, NULL);
      INSERT INTO match_participants(match_id, player_id, team, placement)
        VALUES ('done', 'p1', 0, 1), ('done', 'p2', 1, 2), ('open', 'p1', 0, NULL), ('open', 'p2', 1, NULL);
      INSERT INTO player_rating_events(match_id, player_id, mode, game_mode, rating_before_mu, rating_before_sigma,
        rating_after_mu, rating_after_sigma, match_created_at)
        VALUES ('done', 'p1', 'duel', '1v1', 25, 8, 27, 7.5, 10), ('done', 'p1', 'global', '1v1', 25, 8, 26, 7.8, 10);
      INSERT INTO session_directory(session_id, phase, mode, guild_id, channel_id, host_id, message_id, version,
        roster_json, config_json, created_at, updated_at, last_activity_at)
        VALUES ('lobby', 'open', '1v1', 'guild', 'channel', 'p1', 'message', 3, '[]', '{}', 1, 2, 3);
      INSERT INTO session_directory_members(session_id, player_id, joined_at, updated_at) VALUES ('lobby', 'p1', 1, 2);
    `)
    await applyMigrationFiles(upgraded, files.filter(isRelease2Migration))
    await applyMigrationFiles(
      upgraded,
      files.filter(name => name >= AFTER_RELEASE_2_MIGRATIONS),
    )

    expect(schema(upgraded)).toEqual(schema(fresh))
    expect(upgraded.query('PRAGMA foreign_key_check').all()).toEqual([])
    expect(upgraded.query('select session_id, channel_id, version from session_directory').all()).toEqual([
      { session_id: 'lobby', channel_id: 'channel', version: 3 },
    ])
    expect(upgraded.query('select session_id, player_id from session_directory_members').all()).toEqual([
      { session_id: 'lobby', player_id: 'p1' },
    ])
    // Existing completed results are queued for their player summaries.
    expect(upgraded.query('select match_id from player_summary_dirty').all()).toEqual([{ match_id: 'done' }])
    expect(upgraded.query('select count(*) as n from player_rating_events').get()).toEqual({ n: 2 })
    // The combined rating's rules still hold after the 2.0 migrations.
    upgraded.exec(
      "INSERT INTO public_rating_calibrations(version, scope, source_digest, calibration, created_at) VALUES ('c', 'duel', 'd', '{}', 0)",
    )
    expect(() =>
      upgraded.exec(
        "INSERT INTO season_rating_configurations(season_id, mode, formula_version, calibration_version) VALUES ('s8', 'duel', 'f', 'c')",
      ),
    ).toThrow('rp-v4 rating policy is retired')
    upgraded.exec(
      "INSERT INTO season_rating_configurations(season_id, mode, formula_version, calibration_version, rating_policy) VALUES ('s8', 'duel', 'f', 'c', 'rp-v3')",
    )
    upgraded.exec("UPDATE season_rating_configurations SET rating_policy = 'hybrid-v1' WHERE mode = 'duel'")
    expect(() => upgraded.exec("UPDATE season_rating_configurations SET rating_policy = 'rp-v3'")).toThrow('immutable')
  } finally {
    fresh.close()
    upgraded.close()
  }
})
