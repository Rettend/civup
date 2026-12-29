-- No player foreign key: a trophy and its audit trail outlive working-data cleanup.
CREATE TABLE player_trophies (
  id TEXT PRIMARY KEY NOT NULL,
  player_id TEXT NOT NULL,
  event TEXT NOT NULL,
  placement INTEGER NOT NULL,
  awarded_at INTEGER NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('moderator','tournament','import')),
  tournament_id TEXT,
  url TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX player_trophies_player_idx ON player_trophies(player_id, awarded_at);
--> statement-breakpoint
-- app_moderator_audit only describes role changes, so trophy changes have their own trail.
CREATE TABLE player_trophy_audit (
  id TEXT PRIMARY KEY NOT NULL,
  trophy_id TEXT NOT NULL,
  player_id TEXT NOT NULL,
  actor_account_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('add','remove')),
  event TEXT NOT NULL,
  placement INTEGER NOT NULL,
  awarded_at INTEGER NOT NULL,
  reason TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX player_trophy_audit_time ON player_trophy_audit(created_at);
