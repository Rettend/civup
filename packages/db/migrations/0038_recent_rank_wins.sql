-- A mode rank needs recent wins against strong players. Each game keeps its team size and the strongest
-- opponent's RP, and each mode state has a proof row with the sums over the player's latest 30 games this season.
ALTER TABLE player_rating_events ADD COLUMN team_size INTEGER;
--> statement-breakpoint
ALTER TABLE player_rating_events ADD COLUMN opponent_rating REAL;
--> statement-breakpoint
CREATE TABLE season_rank_proofs (
  season_id TEXT NOT NULL REFERENCES seasons(id),
  player_id TEXT NOT NULL REFERENCES players(id),
  mode TEXT NOT NULL,
  recent_tier1_wins REAL NOT NULL DEFAULT 0,
  recent_tier2_wins REAL NOT NULL DEFAULT 0,
  recent_tier3_wins REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (season_id, player_id, mode)
);
--> statement-breakpoint
-- Per-game facts for recorded RP games. Only mode events change, so the division rank triggers (global events) stay quiet.
-- A player without a team has no teammates, and every other player in the match is an opponent.
UPDATE player_rating_events SET
  team_size = (
    SELECT CASE WHEN me.team IS NULL THEN 1
      ELSE (SELECT count(*) FROM match_participants q WHERE q.match_id = me.match_id AND q.team = me.team) END
    FROM match_participants me
    WHERE me.match_id = player_rating_events.match_id AND me.player_id = player_rating_events.player_id
  ),
  opponent_rating = (
    SELECT max(o.public_rating_before)
    FROM player_rating_events o
    JOIN match_participants op ON op.match_id = o.match_id AND op.player_id = o.player_id
    JOIN match_participants me ON me.match_id = player_rating_events.match_id AND me.player_id = player_rating_events.player_id
    WHERE o.match_id = player_rating_events.match_id AND o.mode = player_rating_events.mode
      AND o.player_id != player_rating_events.player_id
      AND (me.team IS NULL OR op.team IS NOT me.team)
  )
WHERE public_sequence IS NOT NULL AND mode != 'global';
--> statement-breakpoint
-- Sums over each mode's latest 30 recorded games this season, one row for every mode state. The thresholds are
-- the tier minimums from @civup/rating (tier 1: 1500, tier 2: 1200, tier 3: 900); each win counts 1 / team size.
WITH ranked AS (
  SELECT season_id, player_id, mode, wins_delta, team_size, opponent_rating,
    row_number() OVER (PARTITION BY season_id, player_id, mode ORDER BY public_sequence DESC) AS n
  FROM player_rating_events
  WHERE public_sequence IS NOT NULL AND mode != 'global' AND season_id IS NOT NULL
), sums AS (
  SELECT season_id, player_id, mode,
    sum(CASE WHEN wins_delta > 0 AND opponent_rating >= 1500 THEN 1.0 / coalesce(team_size, 1) ELSE 0 END) AS tier1,
    sum(CASE WHEN wins_delta > 0 AND opponent_rating >= 1200 THEN 1.0 / coalesce(team_size, 1) ELSE 0 END) AS tier2,
    sum(CASE WHEN wins_delta > 0 AND opponent_rating >= 900 THEN 1.0 / coalesce(team_size, 1) ELSE 0 END) AS tier3
  FROM ranked
  WHERE n <= 30
  GROUP BY season_id, player_id, mode
)
INSERT INTO season_rank_proofs (season_id, player_id, mode, recent_tier1_wins, recent_tier2_wins, recent_tier3_wins)
SELECT s.season_id, s.player_id, s.mode,
  coalesce(sums.tier1, 0), coalesce(sums.tier2, 0), coalesce(sums.tier3, 0)
FROM season_rating_states s
LEFT JOIN sums ON sums.season_id = s.season_id AND sums.player_id = s.player_id AND sums.mode = s.mode
WHERE s.mode != 'global';
