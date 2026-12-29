CREATE INDEX matches_public_history_idx ON matches(status, coalesce(completed_at, created_at), id);
CREATE INDEX matches_public_season_history_idx ON matches(status, season_id, coalesce(completed_at, created_at), id);
