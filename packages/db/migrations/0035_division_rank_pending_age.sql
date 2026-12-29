ALTER TABLE division_rank_states ADD COLUMN pending_since INTEGER;
--> statement-breakpoint
-- Historical queue age is unknown. Start existing pending work at migration time.
UPDATE division_rank_states
SET pending_since = CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER)
WHERE pending = 1;
--> statement-breakpoint
CREATE INDEX division_rank_states_pending_age_idx
ON division_rank_states(guild_id, pending, pending_since, player_id);
--> statement-breakpoint
-- Queue age belongs to the database, not the calculation or retry clock.
CREATE TRIGGER division_rank_pending_age_insert AFTER INSERT ON division_rank_states
WHEN NEW.pending = 1 OR NEW.pending_since IS NOT NULL
BEGIN
  UPDATE division_rank_states
  SET pending_since = CASE WHEN NEW.pending = 1 THEN CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER) ELSE NULL END
  WHERE guild_id = NEW.guild_id AND player_id = NEW.player_id;
END;
--> statement-breakpoint
-- Restrict this to pending writes so the timestamp update does not recurse,
-- even with recursive_triggers enabled. Source invalidation does not change age.
CREATE TRIGGER division_rank_pending_age_update AFTER UPDATE OF pending ON division_rank_states
WHEN NEW.pending_since IS NOT CASE
  WHEN NEW.pending = 1 THEN CASE
    WHEN OLD.pending = 1 THEN COALESCE(OLD.pending_since, CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER))
    ELSE CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER)
  END
  ELSE NULL
END
BEGIN
  UPDATE division_rank_states
  SET pending_since = CASE
    WHEN NEW.pending = 1 THEN CASE
      WHEN OLD.pending = 1 THEN COALESCE(OLD.pending_since, CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER))
      ELSE CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER)
    END
    ELSE NULL
  END
  WHERE guild_id = NEW.guild_id AND player_id = NEW.player_id;
END;
