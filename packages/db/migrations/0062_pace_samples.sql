CREATE TABLE pace_start_ranks (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  player_id TEXT NOT NULL,
  tier TEXT,
  PRIMARY KEY(match_id, player_id)
);
--> statement-breakpoint
CREATE TRIGGER pace_start_ranks_capture AFTER UPDATE OF status,draft_data ON matches
WHEN NEW.status='active' AND json_valid(NEW.draft_data) AND json_extract(NEW.draft_data,'$.completedAt') IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO pace_start_ranks(match_id,player_id,tier)
  SELECT NEW.id,p.player_id,CASE WHEN count(d.guild_id)=1 THEN max(
    CASE WHEN json_valid(s.result_json) THEN json_extract(s.result_json,'$.band.tier') END
  ) END
  FROM match_participants p
  LEFT JOIN division_rank_policies d ON d.season_id=NEW.season_id AND d.phase='active'
  LEFT JOIN division_rank_states s ON s.guild_id=d.guild_id AND s.player_id=p.player_id
  WHERE p.match_id=NEW.id GROUP BY p.player_id;
END;
--> statement-breakpoint
CREATE TABLE pace_sets (
  match_id TEXT PRIMARY KEY NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  attempt_id TEXT NOT NULL,
  token TEXT NOT NULL,
  complete INTEGER NOT NULL,
  row_count INTEGER NOT NULL,
  mode TEXT NOT NULL,
  speed TEXT NOT NULL,
  bbg_version TEXT
);
--> statement-breakpoint
CREATE TABLE pace_samples (
  match_id TEXT NOT NULL REFERENCES pace_sets(match_id) ON DELETE CASCADE,
  player_id TEXT NOT NULL,
  leader TEXT NOT NULL,
  rank_band TEXT,
  turn INTEGER NOT NULL,
  metrics TEXT NOT NULL,
  PRIMARY KEY(match_id, player_id, turn)
);
--> statement-breakpoint
CREATE INDEX pace_samples_turn_idx ON pace_samples(turn);
--> statement-breakpoint
CREATE TRIGGER pace_cancel AFTER UPDATE OF status ON matches
WHEN OLD.status='completed' AND NEW.status<>'completed'
BEGIN
  DELETE FROM pace_sets WHERE match_id=NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER pace_restart AFTER UPDATE OF status ON matches
WHEN OLD.status='cancelled' AND NEW.status='drafting'
BEGIN
  DELETE FROM pace_start_ranks WHERE match_id=NEW.id;
END;
