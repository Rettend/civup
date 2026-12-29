-- Look up each match by id so the trigger reads one row instead of every completed match.
DROP TRIGGER IF EXISTS player_summary_participant_update;
--> statement-breakpoint
CREATE TRIGGER player_summary_participant_update AFTER UPDATE ON match_participants
WHEN EXISTS(SELECT 1 FROM matches WHERE id = OLD.match_id AND status = 'completed')
  OR EXISTS(SELECT 1 FROM matches WHERE id = NEW.match_id AND status = 'completed')
BEGIN
  INSERT INTO player_summary_dirty(match_id)
    SELECT value FROM json_each(json_array(OLD.match_id, NEW.match_id)) WHERE true
    ON CONFLICT(match_id) DO UPDATE SET revision = revision + 1;
END;
