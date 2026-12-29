import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { applyMigrationFiles, migrationFiles } from '../helpers/migrations.ts'

const COORDINATOR = '0056_match_voice_coordinator.sql'
const CHECKS = '0057_match_voice_checks.sql'

test('the voice coordinator migration keeps running matches and marks unconfirmed grants as possibly applied', async () => {
  const files = await migrationFiles()
  const sqlite = new Database(':memory:')
  try {
    await applyMigrationFiles(
      sqlite,
      files.filter(name => name < COORDINATOR),
    )
    sqlite.exec(`
      INSERT INTO match_voice_sessions (session_id, guild_id, category_id, mode, name_prefix, state, players,
        participants, created_at, updated_at, lease_until, lease_owner)
        VALUES ('lobby', 'guild', 'category', '2v2', 'War', 'live', '[]', '[]', 1, 2, 99, 'worker');
      INSERT INTO match_voice_channels (session_id, room, channel_id, created_at, reused)
        VALUES ('lobby', 'team:0', 'war-1', 1, 1);
      INSERT INTO match_voice_grants (session_id, player_id, channel_id, granted_at, base, applied)
        VALUES ('lobby', 'confirmed', 'war-1', 5, NULL, '{}'), ('lobby', 'pending', 'war-1', -1, NULL, '{}');
    `)
    await applyMigrationFiles(sqlite, [COORDINATOR])

    expect(sqlite.query('SELECT session_id, state, event_seq FROM match_voice_sessions').all()).toEqual([
      { session_id: 'lobby', state: 'live', event_seq: 0 },
    ])
    expect(
      sqlite
        .query(
          'SELECT player_id, uncertain, revoked_at, recheck_at, rechecks FROM match_voice_grants ORDER BY player_id',
        )
        .all(),
    ).toEqual([
      { player_id: 'confirmed', uncertain: 0, revoked_at: null, recheck_at: null, rechecks: 0 },
      { player_id: 'pending', uncertain: 1, revoked_at: null, recheck_at: null, rechecks: 0 },
    ])
    expect(sqlite.query('SELECT * FROM match_voice_guilds').all()).toEqual([])
  } finally {
    sqlite.close()
  }
})

test('the voice checks migration keeps the event order of existing sessions and starts grants with no failures', async () => {
  const files = await migrationFiles()
  const sqlite = new Database(':memory:')
  try {
    await applyMigrationFiles(
      sqlite,
      files.filter(name => name < CHECKS),
    )
    sqlite.exec(`
      INSERT INTO match_voice_sessions (session_id, guild_id, category_id, mode, name_prefix, state, players,
        participants, created_at, updated_at, event_seq)
        VALUES ('seen', 'guild', 'category', '2v2', 'War', 'live', '[]', '[]', 1, 2, 7),
          ('new', 'guild', 'category', '2v2', 'War', 'live', '[]', '[]', 1, 3, 0);
      INSERT INTO match_voice_grants (session_id, player_id, channel_id, granted_at, base, applied)
        VALUES ('seen', 'player', 'war-1', 5, NULL, '{}');
    `)
    await applyMigrationFiles(sqlite, [CHECKS])

    expect(sqlite.query('SELECT * FROM match_voice_events').all()).toEqual([
      { session_id: 'seen', guild_id: 'guild', seq: 7, updated_at: 2 },
    ])
    expect(sqlite.query('SELECT player_id, failures FROM match_voice_grants').all()).toEqual([
      { player_id: 'player', failures: 0 },
    ])
  } finally {
    sqlite.close()
  }
})
