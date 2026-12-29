import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

test('optional Discord migration preserves directory members, admission uniqueness and foreign keys', async () => {
  const sqlite = new Database(':memory:')
  sqlite.run('PRAGMA foreign_keys = ON')
  const migrations = new URL('../../../../packages/db/migrations/', import.meta.url)
  try {
    sqlite.exec(await Bun.file(new URL('0010_session_directory.sql', migrations)).text())
    sqlite.exec(await Bun.file(new URL('0011_session_directory_live_indexes.sql', migrations)).text())
    sqlite.run(`INSERT INTO session_directory VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
      'guild-session',
      'open',
      '1v1',
      'guild',
      'channel',
      'host',
      'message',
      null,
      null,
      1,
      '{}',
      '{}',
      1,
      1,
      1,
      null,
    ])
    sqlite.run(`INSERT INTO session_directory_members VALUES (?, ?, ?, ?, ?, ?)`, [
      'guild-session',
      'host',
      'participant',
      1,
      null,
      1,
    ])
    sqlite.exec(await Bun.file(new URL('0039_optional_session_discord.sql', migrations)).text())
    expect(sqlite.query('SELECT channel_id, message_id FROM session_directory').get()).toEqual({
      channel_id: 'channel',
      message_id: 'message',
    })
    expect(sqlite.query('SELECT player_id FROM session_directory_members').all()).toEqual([{ player_id: 'host' }])
    sqlite.run(`INSERT INTO session_directory VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
      'standalone',
      'open',
      '1v1',
      null,
      null,
      'guest',
      null,
      null,
      null,
      1,
      '{}',
      '{}',
      1,
      1,
      1,
      null,
    ])
    expect(() =>
      sqlite.run(`INSERT INTO session_directory_members VALUES (?, ?, ?, ?, ?, ?)`, [
        'standalone',
        'host',
        'participant',
        1,
        null,
        1,
      ]),
    ).toThrow('UNIQUE constraint failed')
    expect(sqlite.query('PRAGMA foreign_key_check').all()).toEqual([])
    sqlite.run('DELETE FROM session_directory WHERE session_id = ?', ['guild-session'])
    expect(sqlite.query('SELECT * FROM session_directory_members').all()).toEqual([])
  } finally {
    sqlite.close()
  }
})
