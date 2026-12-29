CREATE TABLE match_change_audit (
  match_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  actor_id TEXT,
  authority TEXT NOT NULL,
  action TEXT NOT NULL,
  reason TEXT NOT NULL,
  accepted_at INTEGER NOT NULL,
  before_json TEXT NOT NULL,
  after_json TEXT NOT NULL,
  applied_at INTEGER,
  effects_applied_at INTEGER,
  PRIMARY KEY (match_id, revision)
);
CREATE INDEX match_change_audit_time ON match_change_audit(accepted_at);
--> statement-breakpoint
CREATE TABLE match_change_notifications (
  player_id TEXT NOT NULL,
  match_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  read_at INTEGER,
  PRIMARY KEY (player_id, match_id, revision)
);
CREATE INDEX match_change_notifications_inbox ON match_change_notifications(player_id, created_at);
--> statement-breakpoint
CREATE TABLE app_moderator_audit (
  id TEXT PRIMARY KEY NOT NULL,
  actor_account_id TEXT NOT NULL,
  target_account_id TEXT NOT NULL,
  old_role TEXT NOT NULL,
  new_role TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
