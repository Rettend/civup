-- New explicit contributions only. No legacy upload is made public by this migration.
CREATE TABLE game_attempts (
  id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL,
  -- Keep the canonical ID/audit when unreported-match retention removes its row.
  match_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  previous_attempt_id TEXT REFERENCES game_attempts(id),
  current INTEGER NOT NULL DEFAULT 1,
  session_version INTEGER NOT NULL,
  settings_revision INTEGER NOT NULL,
  roster_hash TEXT NOT NULL,
  settings_hash TEXT NOT NULL,
  mapping_json TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  command_key TEXT NOT NULL,
  command_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(session_id, ordinal),
  UNIQUE(session_id, command_key)
);
CREATE UNIQUE INDEX game_attempts_current_idx ON game_attempts(session_id) WHERE current = 1;
CREATE UNIQUE INDEX game_attempts_current_match_idx ON game_attempts(match_id) WHERE current = 1;
CREATE INDEX game_attempts_match_idx ON game_attempts(match_id, current);
--> statement-breakpoint
-- A manual external contribution is not a competitive match or player identity.
CREATE TABLE external_games (
  id TEXT PRIMARY KEY NOT NULL,
  uploader_player_id TEXT NOT NULL,
  uploader_account_id TEXT,
  command_key TEXT NOT NULL,
  completion_kind TEXT NOT NULL CHECK(completion_kind = 'uploader-attested'),
  completion_attested_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(uploader_player_id, command_key)
);
--> statement-breakpoint
CREATE TABLE game_artifacts (
  id TEXT PRIMARY KEY NOT NULL,
  attempt_id TEXT REFERENCES game_attempts(id),
  external_game_id TEXT REFERENCES external_games(id),
  -- The legacy catalog may delete retained files; preserve source/result provenance.
  upload_id TEXT NOT NULL UNIQUE,
  contributed_by TEXT NOT NULL,
  expected_sha256 TEXT NOT NULL,
  verified_sha256 TEXT,
  byte_length INTEGER NOT NULL,
  source_kind TEXT NOT NULL CHECK(source_kind IN ('autosave-zip', 'postgame-report')),
  capture_version TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'uploading' CHECK(state IN ('uploading', 'queued', 'verified', 'failed')),
  created_at INTEGER NOT NULL,
  CHECK((attempt_id IS NOT NULL AND external_game_id IS NULL) OR (attempt_id IS NULL AND external_game_id IS NOT NULL))
);
CREATE INDEX game_artifacts_attempt_idx ON game_artifacts(attempt_id, state, id);
CREATE INDEX game_artifacts_external_idx ON game_artifacts(external_game_id, state, id);
CREATE INDEX game_artifacts_canonical_source_idx ON game_artifacts(expected_sha256, contributed_by) WHERE attempt_id IS NOT NULL;
CREATE INDEX game_artifacts_verified_source_idx ON game_artifacts(verified_sha256) WHERE attempt_id IS NOT NULL AND verified_sha256 IS NOT NULL;
--> statement-breakpoint
CREATE TABLE game_analysis_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  artifact_id TEXT NOT NULL REFERENCES game_artifacts(id),
  parser_version TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending', 'running', 'completed', 'failed')),
  generation INTEGER NOT NULL DEFAULT 1,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_until INTEGER,
  retry_at INTEGER NOT NULL DEFAULT 0,
  failure_code TEXT,
  report_key TEXT,
  public_key TEXT,
  summary_json TEXT,
  turn_count INTEGER NOT NULL DEFAULT 0,
  completed_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(artifact_id, parser_version)
);
CREATE INDEX game_analysis_jobs_claim_idx ON game_analysis_jobs(state, retry_at, lease_until);
--> statement-breakpoint
-- One source contributes once per attempt/parser, even with multiple recorders.
CREATE TABLE game_analysis_sources (
  attempt_id TEXT REFERENCES game_attempts(id),
  external_game_id TEXT REFERENCES external_games(id),
  sha256 TEXT NOT NULL,
  parser_version TEXT NOT NULL,
  job_id TEXT NOT NULL REFERENCES game_analysis_jobs(id),
  CHECK((attempt_id IS NOT NULL AND external_game_id IS NULL) OR (attempt_id IS NULL AND external_game_id IS NOT NULL))
);
CREATE UNIQUE INDEX game_analysis_sources_canonical_idx ON game_analysis_sources(attempt_id,sha256,parser_version) WHERE attempt_id IS NOT NULL;
CREATE UNIQUE INDEX game_analysis_sources_external_idx ON game_analysis_sources(external_game_id,sha256,parser_version) WHERE external_game_id IS NOT NULL;
--> statement-breakpoint
-- Coupled to upload completion, including multipart recovery: a recorder crash
-- after upload cannot lose analysis work. Unregistered legacy uploads do nothing.
CREATE TRIGGER game_artifact_upload_completed AFTER UPDATE OF status ON autosave_uploads
WHEN NEW.status = 'uploaded' AND OLD.status <> 'uploaded'
BEGIN
  INSERT INTO game_analysis_jobs (id,artifact_id,parser_version,created_at)
    SELECT lower(hex(randomblob(16))),a.id,'postgame-v1',NEW.uploaded_at
    FROM game_artifacts a WHERE a.upload_id=NEW.id
    ON CONFLICT(artifact_id,parser_version) DO NOTHING;
  UPDATE game_artifacts SET state='queued' WHERE upload_id=NEW.id AND state='uploading';
END;
