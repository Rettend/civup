CREATE TABLE local_game_analysis (
  attempt_id TEXT PRIMARY KEY REFERENCES game_attempts(id),
  player_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  object_key TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL UNIQUE,
  settings_mismatch INTEGER NOT NULL,
  pace_processed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE analysis_confirmations (
  attempt_id TEXT REFERENCES local_game_analysis(attempt_id),
  player_id TEXT NOT NULL,
  mismatch INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(attempt_id,player_id)
);
--> statement-breakpoint
CREATE TABLE game_save_requests (
  id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL REFERENCES game_attempts(id),
  turn INTEGER NOT NULL,
  moderator_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(attempt_id,turn)
);
--> statement-breakpoint
CREATE TABLE game_save_responses (
  request_id TEXT REFERENCES game_save_requests(id),
  player_id TEXT NOT NULL,
  object_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(request_id,player_id)
);