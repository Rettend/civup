-- A leader's newest games in one season and mode, for the leader page's pairs, matchups and players.
CREATE INDEX player_match_results_leader_idx
  ON player_match_results(leader_id, season_id, mode, finished_at);
