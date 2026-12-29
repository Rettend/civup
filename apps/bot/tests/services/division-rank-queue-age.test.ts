import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { readdir } from 'node:fs/promises'
import { createDb, divisionRankStates } from '@civup/db'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase } from '../helpers/test-env.ts'

const ageMigration = '0035_division_rank_pending_age.sql'
const migrationDir = new URL('../../../../packages/db/migrations/', import.meta.url)

async function applyMigration(sqlite: Database, file: string) {
  const migration = await Bun.file(new URL(file, migrationDir)).text()
  for (const statement of migration.split('--> statement-breakpoint')) {
    if (statement.trim()) sqlite.exec(statement)
  }
}

function seed(sqlite: Database) {
  sqlite.exec(`
    INSERT INTO players(id, display_name, created_at) VALUES ('a', 'Player A', 0), ('b', 'Player B', 0), ('c', 'Player C', 0);
    INSERT INTO seasons(id, season_number, name, starts_at) VALUES ('season', 1, 'Season 1', 0);
    INSERT INTO division_rank_policies(guild_id, season_id, version, phase, config_json, updated_at)
      VALUES ('guild', 'season', 'synthetic-policy', 'active', '{}', 0),
             ('other-guild', 'season', 'synthetic-policy', 'active', '{}', 0);
  `)
}

function age(sqlite: Database, player = 'a', guild = 'guild') {
  return sqlite
    .query<{ pending_since: number | null }, [string, string]>(
      'SELECT pending_since FROM division_rank_states WHERE guild_id = ? AND player_id = ?',
    )
    .get(guild, player)!.pending_since
}

function sqliteNow(sqlite: Database) {
  return sqlite.query<{ now: number }, []>("SELECT CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER) AS now").get()!
    .now
}

function expectCapturedAt(sqlite: Database, value: number | null, before: number) {
  expect(value).not.toBeNull()
  expect(Number.isInteger(value)).toBe(true)
  expect(value!).toBeGreaterThanOrEqual(before)
  expect(value!).toBeLessThanOrEqual(sqliteNow(sqlite))
  expect(Math.abs(value! - Date.now())).toBeLessThan(1000)
}

test('queue-age migration backfills only pending rows without changing existing business data', async () => {
  const sqlite = new Database(':memory:')
  try {
    sqlite.exec('PRAGMA foreign_keys = ON')
    for (const file of (await readdir(migrationDir)).filter(file => /^\d+_.*\.sql$/.test(file)).sort()) {
      if (file >= ageMigration) break
      await applyMigration(sqlite, file)
    }
    seed(sqlite)
    sqlite.exec(`
      INSERT INTO division_rank_states(guild_id, player_id, pending, projection_pending, source_revision,
        result_json, next_check_at, desired_role_id, applied_role_id, retry_at, last_error)
      VALUES ('guild', 'a', 1, 1, 7, '{"saved":true}', 400, 'new-role', 'old-role', 500, 'Synthetic error'),
             ('guild', 'b', 1, 0, 8, '{}', 600, NULL, 'old-role', 700, NULL),
             ('guild', 'c', 0, 1, 9, '{}', NULL, 'new-role', 'new-role', 0, NULL);
    `)
    const beforeRows = sqlite.query('SELECT * FROM division_rank_states ORDER BY player_id').all()
    const before = sqliteNow(sqlite)
    await applyMigration(sqlite, ageMigration)
    const afterRows = sqlite.query('SELECT * FROM division_rank_states ORDER BY player_id').all()
    expect(afterRows.map(({ pending_since: _, ...row }) => row)).toEqual(beforeRows)
    expectCapturedAt(sqlite, age(sqlite, 'a'), before)
    expect(age(sqlite, 'b')).toBe(age(sqlite, 'a'))
    expect(age(sqlite, 'c')).toBeNull()
  } finally {
    sqlite.close()
  }
})

for (const recursiveTriggers of [false, true]) {
  test(`queue age follows pending transitions and survives retries and upserts (recursive triggers ${recursiveTriggers})`, async () => {
    const { sqlite } = await createTestDatabase()
    try {
      sqlite.exec(`PRAGMA recursive_triggers = ${recursiveTriggers ? 'ON' : 'OFF'}`)
      seed(sqlite)
      const db = createDb(createSqliteD1Database(sqlite))
      const before = sqliteNow(sqlite)
      await db.insert(divisionRankStates).values([
        { guildId: 'guild', playerId: 'a', pending: true },
        { guildId: 'guild', playerId: 'b' },
        { guildId: 'guild', playerId: 'c', pendingSince: 42 },
        { guildId: 'other-guild', playerId: 'a', pending: true },
      ])
      const rows = await db.select().from(divisionRankStates)
      expectCapturedAt(sqlite, rows.find(row => row.guildId === 'guild' && row.playerId === 'a')!.pendingSince, before)
      expect(rows.find(row => row.playerId === 'b')!.pendingSince).toBeNull()
      expect(rows.find(row => row.playerId === 'c')!.pendingSince).toBeNull()
      const otherGuildAge = age(sqlite, 'a', 'other-guild')

      // Age the fixture without waiting for the wall clock to advance.
      sqlite.exec("UPDATE division_rank_states SET pending_since = 123 WHERE guild_id = 'guild' AND player_id = 'a'")
      sqlite.exec(`
        UPDATE division_rank_states SET pending = 1, desired_role_id = 'new-role', retry_at = 900,
          result_json = '{"revision":2}', source_revision = 2, last_error = 'Synthetic retry'
        WHERE guild_id = 'guild' AND player_id = 'a';
        INSERT INTO division_rank_states(guild_id, player_id, pending, desired_role_id)
          VALUES ('guild', 'a', 1, 'newer-role')
          ON CONFLICT(guild_id, player_id) DO UPDATE SET pending = 1, desired_role_id = excluded.desired_role_id;
        UPDATE division_rank_states SET retry_at = 1000, projection_pending = 1
          WHERE guild_id = 'guild' AND player_id = 'a';
      `)
      expect(age(sqlite)).toBe(123)
      expect(age(sqlite, 'a', 'other-guild')).toBe(otherGuildAge)

      // Even an upsert carrying a new timestamp cannot rejuvenate pending work.
      sqlite.exec(`
        INSERT INTO division_rank_states(guild_id, player_id, pending, pending_since)
          VALUES ('guild', 'a', 1, 999)
          ON CONFLICT(guild_id, player_id) DO UPDATE SET pending = 1, pending_since = excluded.pending_since;
      `)
      expect(age(sqlite)).toBe(123)
      sqlite.exec(`
        UPDATE division_rank_states SET pending = 0, applied_role_id = desired_role_id,
          projection_pending = 1, retry_at = 0, last_error = NULL
        WHERE guild_id = 'guild' AND player_id = 'a';
      `)
      expect(age(sqlite)).toBeNull()
      const requeuedAt = sqliteNow(sqlite)
      sqlite.exec("UPDATE division_rank_states SET pending = 1 WHERE guild_id = 'guild' AND player_id = 'a'")
      expectCapturedAt(sqlite, age(sqlite), requeuedAt)
      expect(age(sqlite)).not.toBe(123)
      expect(age(sqlite, 'b')).toBeNull()

      const newlyQueuedAt = sqliteNow(sqlite)
      sqlite.exec(`
        INSERT INTO division_rank_states(guild_id, player_id, pending) VALUES ('guild', 'b', 1)
          ON CONFLICT(guild_id, player_id) DO UPDATE SET pending = 1;
      `)
      expectCapturedAt(sqlite, age(sqlite, 'b'), newlyQueuedAt)
    } finally {
      sqlite.close()
    }
  })
}

test('source-invalidation triggers preserve queued ages and do not queue calculation-only work', async () => {
  const { sqlite } = await createTestDatabase()
  try {
    sqlite.exec('PRAGMA recursive_triggers = ON')
    seed(sqlite)
    sqlite.exec(`
      INSERT INTO division_rank_states(guild_id, player_id, pending, next_check_at)
        VALUES ('guild', 'a', 1, 900), ('guild', 'b', 0, 900);
      UPDATE division_rank_states SET pending_since = 123 WHERE player_id = 'a';
      INSERT INTO matches(id, season_id, game_mode, created_at, status)
        VALUES ('match', 'season', '1v1', 0, 'completed');
    `)
    const assertAge = () => {
      expect(age(sqlite)).toBe(123)
      expect(age(sqlite, 'b')).toBeNull()
      expect(age(sqlite, 'a', 'other-guild')).toBeNull()
      expect(
        sqlite.query("SELECT next_check_at FROM division_rank_states WHERE guild_id='guild' AND player_id='a'").get(),
      ).toEqual({ next_check_at: 0 })
    }
    const mutations = [
      `INSERT INTO player_rating_events(match_id, player_id, mode, game_mode, rating_before_mu,
        rating_before_sigma, rating_after_mu, rating_after_sigma, match_created_at)
        VALUES ('match', 'a', 'global', '1v1', 25, 3, 26, 3, 0)`,
      "UPDATE player_rating_events SET rating_after_mu = 27 WHERE match_id = 'match'",
      "UPDATE matches SET status = 'cancelled' WHERE id = 'match'",
      "INSERT INTO season_match_reports(match_id, season_id, accepted_at) VALUES ('match', 'season', 100)",
      "UPDATE season_match_reports SET accepted_at = 200 WHERE match_id = 'match'",
      "DELETE FROM season_match_reports WHERE match_id = 'match'",
      "DELETE FROM player_rating_events WHERE match_id = 'match'",
    ]
    for (const mutation of mutations) {
      sqlite.exec("UPDATE division_rank_states SET next_check_at = 900 WHERE guild_id = 'guild' AND player_id = 'a'")
      sqlite.exec(mutation)
      assertAge()
    }
    expect(sqlite.query("SELECT revision FROM division_rank_sources WHERE player_id='a'").get()).toEqual({
      revision: mutations.length,
    })
  } finally {
    sqlite.close()
  }
})

test('guarded delivery and failed atomic batches cannot clear or commit an incorrect queue age', async () => {
  const { sqlite } = await createTestDatabase()
  try {
    seed(sqlite)
    const d1 = createSqliteD1Database(sqlite)
    sqlite.exec(`
      INSERT INTO division_rank_states(guild_id, player_id, pending, result_json)
        VALUES ('guild', 'a', 1, '{"revision":2}'), ('guild', 'b', 0, '{}');
      UPDATE division_rank_states SET pending_since = 123 WHERE player_id = 'a';
    `)
    const staleDelivery = await d1
      .prepare(`
      UPDATE division_rank_states SET pending = 0, applied_role_id = 'obsolete-role'
      WHERE guild_id = 'guild' AND player_id = 'a' AND result_json = '{"revision":1}'
    `)
      .bind()
      .run()
    expect(staleDelivery.meta.changes).toBe(0)
    expect(age(sqlite)).toBe(123)
    const beforeRows = sqlite.query('SELECT * FROM division_rank_states ORDER BY player_id').all()
    await expect(
      d1.batch([
        d1.prepare("UPDATE division_rank_states SET pending = 0 WHERE player_id = 'a'").bind(),
        d1.prepare("UPDATE division_rank_states SET pending = 1 WHERE player_id = 'b'").bind(),
        d1.prepare("SELECT json('synthetic invalid JSON')").bind(),
      ]),
    ).rejects.toThrow('malformed JSON')
    expect(sqlite.query('SELECT * FROM division_rank_states ORDER BY player_id').all()).toEqual(beforeRows)
    await d1
      .prepare(`
      UPDATE division_rank_states SET pending = 0, applied_role_id = 'current-role'
      WHERE guild_id = 'guild' AND player_id = 'a' AND result_json = '{"revision":2}'
    `)
      .bind()
      .run()
    // SQLite's direct-row count remains one; total writes also include the age trigger.
    expect(sqlite.query('SELECT changes() AS changed').get()).toEqual({ changed: 1 })
    expect(age(sqlite)).toBeNull()
  } finally {
    sqlite.close()
  }
})

test('pending-age index supports deterministic per-guild oldest selection and summaries', async () => {
  const { sqlite } = await createTestDatabase()
  try {
    seed(sqlite)
    sqlite.exec(`
      INSERT INTO division_rank_states(guild_id, player_id, pending, retry_at)
        VALUES ('guild', 'a', 1, 1000), ('guild', 'b', 1, 0), ('guild', 'c', 1, 0),
               ('other-guild', 'a', 1, 0);
      UPDATE division_rank_states SET pending_since = CASE player_id WHEN 'a' THEN 100 ELSE 200 END;
    `)
    const ordered = `SELECT player_id FROM division_rank_states WHERE guild_id = 'guild' AND pending = 1
      ORDER BY pending_since, player_id`
    expect(sqlite.query(ordered).all()).toEqual([{ player_id: 'a' }, { player_id: 'b' }, { player_id: 'c' }])
    const plan = JSON.stringify(sqlite.query(`EXPLAIN QUERY PLAN ${ordered}`).all())
    expect(plan).toContain('division_rank_states_pending_age_idx')
    expect(plan).not.toContain('TEMP B-TREE')
    expect(
      sqlite
        .query(`
      SELECT player_id FROM division_rank_states WHERE guild_id = 'guild' AND pending = 1 AND retry_at <= 500
      ORDER BY pending_since, player_id LIMIT 1
    `)
        .get(),
    ).toEqual({ player_id: 'b' })
    expect(
      sqlite
        .query(`
      SELECT min(pending_since) AS oldest FROM division_rank_states WHERE guild_id = 'guild' AND pending = 1
    `)
        .get(),
    ).toEqual({ oldest: 100 })
    sqlite.exec("UPDATE division_rank_states SET pending = 0 WHERE guild_id = 'guild'")
    expect(
      sqlite
        .query(`
      SELECT min(pending_since) AS oldest FROM division_rank_states WHERE guild_id = 'guild' AND pending = 1
    `)
        .get(),
    ).toEqual({ oldest: null })
  } finally {
    sqlite.close()
  }
})
