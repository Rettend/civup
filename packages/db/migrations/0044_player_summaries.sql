-- One row per participant in a completed match, rebuilt from the dirty queue below.
CREATE TABLE player_match_results (
  match_id TEXT NOT NULL,
  player_id TEXT NOT NULL,
  -- '' when the match has no season
  season_id TEXT NOT NULL DEFAULT '',
  game_mode TEXT NOT NULL,
  -- standard | red-death | civblitz
  variant TEXT NOT NULL,
  -- ranked | normal | '' when the match has no valid settings agreement
  play_type TEXT NOT NULL,
  -- Ladder the game belongs to for display; null for unknown game modes
  mode TEXT,
  -- Ladder whose rating events apply; null for Normal, CivBlitz and malformed settings
  rating_mode TEXT,
  -- Counts toward the RankCard: rating_mode is set and the match is not a tournament match
  rated INTEGER NOT NULL,
  tournament INTEGER NOT NULL,
  -- Counts toward leader records
  ordinary_leader INTEGER NOT NULL,
  finished_at INTEGER NOT NULL,
  leader_id TEXT,
  team INTEGER,
  placement INTEGER,
  won INTEGER NOT NULL,
  rating_before REAL,
  rating_after REAL,
  decay REAL NOT NULL DEFAULT 0,
  -- Mean opponent RP before the match; null when any opponent has none
  enemy_rating REAL,
  analysis_json TEXT,
  PRIMARY KEY (match_id, player_id)
);
--> statement-breakpoint
CREATE INDEX player_match_results_bucket_idx
  ON player_match_results(player_id, season_id, game_mode, variant, play_type, finished_at);
--> statement-breakpoint
CREATE INDEX player_match_results_mode_idx ON player_match_results(player_id, rating_mode, finished_at);
--> statement-breakpoint
-- Summaries per player, season, game mode, variant and play type; season_id '*' merges every season.
CREATE TABLE player_summaries (
  player_id TEXT NOT NULL,
  season_id TEXT NOT NULL,
  game_mode TEXT NOT NULL,
  variant TEXT NOT NULL,
  play_type TEXT NOT NULL,
  games INTEGER NOT NULL,
  wins INTEGER NOT NULL,
  rated_games INTEGER NOT NULL,
  rated_wins INTEGER NOT NULL,
  enemy_rating_sum REAL NOT NULL,
  enemy_rating_games INTEGER NOT NULL,
  peak_rating REAL,
  peak_match_id TEXT,
  peak_at INTEGER,
  last_played_at INTEGER,
  -- Newest 20 results
  recent_json TEXT NOT NULL,
  -- [leaderId, games, wins] for ordinary-leader matches
  leaders_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (player_id, season_id, game_mode, variant, play_type)
);
--> statement-breakpoint
CREATE TABLE player_summary_dirty (
  match_id TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1
);
--> statement-breakpoint
CREATE TRIGGER player_summary_participant_insert AFTER INSERT ON match_participants
WHEN EXISTS(SELECT 1 FROM matches WHERE id = NEW.match_id AND status = 'completed')
BEGIN
  INSERT INTO player_summary_dirty(match_id) VALUES(NEW.match_id)
    ON CONFLICT(match_id) DO UPDATE SET revision = revision + 1;
END;
--> statement-breakpoint
CREATE TRIGGER player_summary_participant_update AFTER UPDATE ON match_participants
WHEN EXISTS(SELECT 1 FROM matches WHERE id IN (OLD.match_id, NEW.match_id) AND status = 'completed')
BEGIN
  INSERT INTO player_summary_dirty(match_id)
    SELECT value FROM json_each(json_array(OLD.match_id, NEW.match_id)) WHERE true
    ON CONFLICT(match_id) DO UPDATE SET revision = revision + 1;
END;
--> statement-breakpoint
CREATE TRIGGER player_summary_participant_delete AFTER DELETE ON match_participants
WHEN EXISTS(SELECT 1 FROM player_match_results WHERE match_id = OLD.match_id)
  OR EXISTS(SELECT 1 FROM matches WHERE id = OLD.match_id AND status = 'completed')
BEGIN
  INSERT INTO player_summary_dirty(match_id) VALUES(OLD.match_id)
    ON CONFLICT(match_id) DO UPDATE SET revision = revision + 1;
END;
--> statement-breakpoint
CREATE TRIGGER player_summary_match_update
AFTER UPDATE OF status, season_id, game_mode, draft_data, created_at, completed_at ON matches
WHEN (NEW.status = 'completed' OR OLD.status = 'completed')
  AND (OLD.status IS NOT NEW.status OR OLD.season_id IS NOT NEW.season_id OR OLD.game_mode IS NOT NEW.game_mode
    OR OLD.draft_data IS NOT NEW.draft_data OR OLD.created_at IS NOT NEW.created_at
    OR OLD.completed_at IS NOT NEW.completed_at)
BEGIN
  INSERT INTO player_summary_dirty(match_id) VALUES(NEW.id)
    ON CONFLICT(match_id) DO UPDATE SET revision = revision + 1;
END;
--> statement-breakpoint
CREATE TRIGGER player_summary_match_delete BEFORE DELETE ON matches
WHEN EXISTS(SELECT 1 FROM player_match_results WHERE match_id = OLD.id)
BEGIN
  INSERT INTO player_summary_dirty(match_id) VALUES(OLD.id)
    ON CONFLICT(match_id) DO UPDATE SET revision = revision + 1;
END;
--> statement-breakpoint
CREATE TRIGGER player_summary_event_insert AFTER INSERT ON player_rating_events
WHEN NEW.mode != 'global' AND EXISTS(SELECT 1 FROM matches WHERE id = NEW.match_id AND status = 'completed')
BEGIN
  INSERT INTO player_summary_dirty(match_id) VALUES(NEW.match_id)
    ON CONFLICT(match_id) DO UPDATE SET revision = revision + 1;
END;
--> statement-breakpoint
CREATE TRIGGER player_summary_event_update AFTER UPDATE ON player_rating_events
WHEN (NEW.mode != 'global' OR OLD.mode != 'global')
  AND EXISTS(SELECT 1 FROM matches WHERE id IN (OLD.match_id, NEW.match_id) AND status = 'completed')
BEGIN
  INSERT INTO player_summary_dirty(match_id)
    SELECT value FROM json_each(json_array(OLD.match_id, NEW.match_id)) WHERE true
    ON CONFLICT(match_id) DO UPDATE SET revision = revision + 1;
END;
--> statement-breakpoint
CREATE TRIGGER player_summary_event_delete AFTER DELETE ON player_rating_events
WHEN OLD.mode != 'global' AND EXISTS(SELECT 1 FROM matches WHERE id = OLD.match_id AND status = 'completed')
BEGIN
  INSERT INTO player_summary_dirty(match_id) VALUES(OLD.match_id)
    ON CONFLICT(match_id) DO UPDATE SET revision = revision + 1;
END;
--> statement-breakpoint
CREATE TRIGGER player_summary_tournament_insert AFTER INSERT ON tournament_matches
BEGIN
  INSERT INTO player_summary_dirty(match_id)
    SELECT id FROM matches WHERE id IN (NEW.match_id, NEW.session_id) AND status = 'completed'
    ON CONFLICT(match_id) DO UPDATE SET revision = revision + 1;
END;
--> statement-breakpoint
CREATE TRIGGER player_summary_tournament_update AFTER UPDATE OF match_id, session_id ON tournament_matches
BEGIN
  INSERT INTO player_summary_dirty(match_id)
    SELECT id FROM matches WHERE id IN (OLD.match_id, OLD.session_id, NEW.match_id, NEW.session_id) AND status = 'completed'
    ON CONFLICT(match_id) DO UPDATE SET revision = revision + 1;
END;
--> statement-breakpoint
CREATE TRIGGER player_summary_tournament_delete AFTER DELETE ON tournament_matches
BEGIN
  INSERT INTO player_summary_dirty(match_id)
    SELECT id FROM matches WHERE id IN (OLD.match_id, OLD.session_id) AND status = 'completed'
    ON CONFLICT(match_id) DO UPDATE SET revision = revision + 1;
END;
--> statement-breakpoint
-- A completed, replaced or reparsed analysis can change which recording a match shows.
CREATE TRIGGER player_summary_analysis_update AFTER UPDATE OF state, turn_count, summary_json ON game_analysis_jobs
WHEN NEW.state = 'completed' OR OLD.state = 'completed'
BEGIN
  INSERT INTO player_summary_dirty(match_id)
    SELECT t.match_id FROM game_artifacts a
    JOIN game_attempts t ON t.id = a.attempt_id
    JOIN matches m ON m.id = t.match_id AND m.status = 'completed'
    WHERE a.id = NEW.artifact_id
    ON CONFLICT(match_id) DO UPDATE SET revision = revision + 1;
END;
--> statement-breakpoint
CREATE TRIGGER player_summary_attempt_update AFTER UPDATE OF current, mapping_json ON game_attempts
WHEN EXISTS(SELECT 1 FROM matches WHERE id = NEW.match_id AND status = 'completed')
BEGIN
  INSERT INTO player_summary_dirty(match_id) VALUES(NEW.match_id)
    ON CONFLICT(match_id) DO UPDATE SET revision = revision + 1;
END;
--> statement-breakpoint
-- Backfill: the maintenance drain builds rows for existing results, over the next few 15-minute ticks.
INSERT INTO player_summary_dirty(match_id) SELECT id FROM matches WHERE status = 'completed';
