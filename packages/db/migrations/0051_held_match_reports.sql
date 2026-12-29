CREATE TABLE held_match_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL UNIQUE,
  reporter_id TEXT NOT NULL,
  guild_id TEXT,
  placements TEXT NOT NULL,
  leader_assignments TEXT,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_attempt_at INTEGER,
  last_error TEXT,
  archive_channel_id TEXT,
  archive_id TEXT
);
