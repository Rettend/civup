-- The unused division quality tables are dropped in a later migration, after no deployed worker reads them.
DROP TRIGGER division_rank_event_insert;
--> statement-breakpoint
CREATE TRIGGER division_rank_event_insert AFTER INSERT ON player_rating_events
WHEN NEW.mode = 'global' AND EXISTS(SELECT 1 FROM division_rank_policies)
BEGIN
  INSERT INTO division_rank_sources(player_id, revision) VALUES(NEW.player_id, 1)
    ON CONFLICT(player_id) DO UPDATE SET revision = revision + 1;
  INSERT INTO division_rank_states(guild_id, player_id, next_check_at)
    SELECT guild_id, NEW.player_id, 0 FROM division_rank_policies WHERE 1
    ON CONFLICT(guild_id, player_id) DO UPDATE SET next_check_at = 0;
END;
--> statement-breakpoint
DROP TRIGGER division_rank_event_update;
--> statement-breakpoint
CREATE TRIGGER division_rank_event_update AFTER UPDATE ON player_rating_events
WHEN (NEW.mode = 'global' OR OLD.mode = 'global') AND EXISTS(SELECT 1 FROM division_rank_policies)
BEGIN
  INSERT INTO division_rank_sources(player_id, revision)
    SELECT OLD.player_id, 1 WHERE OLD.player_id != NEW.player_id
    ON CONFLICT(player_id) DO UPDATE SET revision = revision + 1;
  UPDATE division_rank_states SET next_check_at = 0 WHERE player_id = OLD.player_id;
  INSERT INTO division_rank_sources(player_id, revision) VALUES(NEW.player_id, 1)
    ON CONFLICT(player_id) DO UPDATE SET revision = revision + 1;
  INSERT INTO division_rank_states(guild_id, player_id, next_check_at)
    SELECT guild_id, NEW.player_id, 0 FROM division_rank_policies WHERE 1
    ON CONFLICT(guild_id, player_id) DO UPDATE SET next_check_at = 0;
END;
--> statement-breakpoint
DROP TRIGGER division_rank_event_delete;
--> statement-breakpoint
CREATE TRIGGER division_rank_event_delete AFTER DELETE ON player_rating_events
WHEN OLD.mode = 'global' AND EXISTS(SELECT 1 FROM division_rank_policies)
BEGIN
  INSERT INTO division_rank_sources(player_id, revision) VALUES(OLD.player_id, 1)
    ON CONFLICT(player_id) DO UPDATE SET revision = revision + 1;
  UPDATE division_rank_states SET next_check_at = 0 WHERE player_id = OLD.player_id;
END;
--> statement-breakpoint
DROP TRIGGER division_rank_match_status;
--> statement-breakpoint
CREATE TRIGGER division_rank_match_status AFTER UPDATE OF status ON matches
WHEN NEW.status != OLD.status AND EXISTS(SELECT 1 FROM division_rank_policies)
BEGIN
  INSERT INTO division_rank_sources(player_id, revision)
    SELECT player_id, 1 FROM player_rating_events WHERE match_id = NEW.id AND mode = 'global'
    ON CONFLICT(player_id) DO UPDATE SET revision = revision + 1;
  UPDATE division_rank_states SET next_check_at = 0
    WHERE player_id IN (SELECT player_id FROM player_rating_events WHERE match_id = NEW.id AND mode = 'global');
END;
--> statement-breakpoint
DROP TRIGGER division_rank_report_date_insert;
--> statement-breakpoint
CREATE TRIGGER division_rank_report_date_insert AFTER INSERT ON season_match_reports
WHEN EXISTS(SELECT 1 FROM division_rank_policies)
BEGIN
  INSERT INTO division_rank_sources(player_id, revision)
    SELECT player_id, 1 FROM player_rating_events WHERE match_id = NEW.match_id AND mode = 'global'
    ON CONFLICT(player_id) DO UPDATE SET revision = revision + 1;
  UPDATE division_rank_states SET next_check_at = 0
    WHERE player_id IN (SELECT player_id FROM player_rating_events WHERE match_id = NEW.match_id AND mode = 'global');
END;
--> statement-breakpoint
DROP TRIGGER division_rank_report_date_update;
--> statement-breakpoint
CREATE TRIGGER division_rank_report_date_update AFTER UPDATE OF accepted_at ON season_match_reports
WHEN NEW.accepted_at IS NOT OLD.accepted_at AND EXISTS(SELECT 1 FROM division_rank_policies)
BEGIN
  INSERT INTO division_rank_sources(player_id, revision)
    SELECT player_id, 1 FROM player_rating_events WHERE match_id = NEW.match_id AND mode = 'global'
    ON CONFLICT(player_id) DO UPDATE SET revision = revision + 1;
  UPDATE division_rank_states SET next_check_at = 0
    WHERE player_id IN (SELECT player_id FROM player_rating_events WHERE match_id = NEW.match_id AND mode = 'global');
END;
--> statement-breakpoint
DROP TRIGGER division_rank_report_date_delete;
--> statement-breakpoint
CREATE TRIGGER division_rank_report_date_delete AFTER DELETE ON season_match_reports
WHEN EXISTS(SELECT 1 FROM division_rank_policies)
BEGIN
  INSERT INTO division_rank_sources(player_id, revision)
    SELECT player_id, 1 FROM player_rating_events WHERE match_id = OLD.match_id AND mode = 'global'
    ON CONFLICT(player_id) DO UPDATE SET revision = revision + 1;
  UPDATE division_rank_states SET next_check_at = 0
    WHERE player_id IN (SELECT player_id FROM player_rating_events WHERE match_id = OLD.match_id AND mode = 'global');
END;
--> statement-breakpoint
UPDATE player_ratings SET public_badge = NULL WHERE public_badge IS NOT NULL;
--> statement-breakpoint
UPDATE season_rating_states SET public_badge = NULL WHERE public_badge IS NOT NULL;
