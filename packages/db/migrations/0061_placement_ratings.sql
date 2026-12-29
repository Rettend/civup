-- Restore a carried role if the player's only result is cancelled.
CREATE TABLE season_opening_divisions (
  season_id TEXT NOT NULL REFERENCES seasons(id),
  guild_id TEXT NOT NULL,
  player_id TEXT NOT NULL REFERENCES players(id),
  result_json TEXT NOT NULL,
  desired_role_id TEXT NOT NULL,
  PRIMARY KEY (season_id, guild_id, player_id)
);
--> statement-breakpoint
INSERT INTO season_opening_divisions (season_id, guild_id, player_id, result_json, desired_role_id)
SELECT p.season_id, d.guild_id, d.player_id, d.result_json, d.desired_role_id
FROM division_rank_states d JOIN division_rank_policies p ON p.guild_id=d.guild_id
JOIN seasons s ON s.id=p.season_id AND s.active=1
WHERE p.phase='active' AND d.result_json IS NOT NULL AND d.desired_role_id IS NOT NULL;
--> statement-breakpoint
-- Switch the active overall rating first, then the four ranked modes.
DROP TRIGGER season_rating_configurations_immutable_update;
--> statement-breakpoint
CREATE TRIGGER season_rating_configurations_immutable_update BEFORE UPDATE ON season_rating_configurations
WHEN NEW.season_id IS NOT OLD.season_id OR NEW.mode IS NOT OLD.mode
  OR NEW.formula_version IS NOT OLD.formula_version OR NEW.calibration_version IS NOT OLD.calibration_version
  OR NEW.public_rating_offset IS NOT 0
  OR NOT (
    (OLD.rating_policy IS 'rp-v3' AND OLD.mode = 'global' AND NEW.rating_policy IS 'shared-v1')
    OR (OLD.rating_policy IS 'rp-v3' AND NEW.rating_policy IS 'hybrid-v1' AND OLD.mode IN ('duel', 'duo', 'squad', 'ffa')
      AND NOT EXISTS (
        SELECT 1 FROM season_rating_configurations g
        WHERE g.season_id = OLD.season_id AND g.mode = 'global' AND g.rating_policy IN ('shared-v1', 'placement-v1')
      ))
    OR (OLD.rating_policy IS 'rp-v3' AND NEW.rating_policy IS 'shared-v1' AND OLD.mode IN ('duel', 'duo', 'squad', 'ffa')
      AND EXISTS (
        SELECT 1 FROM season_rating_configurations g JOIN seasons s ON s.id = g.season_id
        WHERE g.season_id = OLD.season_id AND g.mode = 'global' AND g.rating_policy = 'shared-v1' AND s.active = 1
      ))
    OR (OLD.rating_policy IS 'hybrid-v1' AND NEW.rating_policy IS 'rp-v3' AND OLD.mode IN ('duel', 'duo', 'squad', 'ffa')
      AND EXISTS (
        SELECT 1 FROM season_rating_configurations g
        WHERE g.season_id = OLD.season_id AND g.mode = 'global' AND g.rating_policy = 'shared-v1'
      ))
    OR (NEW.rating_policy IS 'placement-v1'
      AND EXISTS (SELECT 1 FROM seasons WHERE id = OLD.season_id AND active = 1)
      AND (
        (OLD.mode = 'global' AND OLD.rating_policy IS 'shared-v1'
          AND (SELECT count(*) FROM season_rating_configurations c
            WHERE c.season_id = OLD.season_id AND c.mode IN ('duel', 'duo', 'squad', 'ffa', 'red-death')
              AND c.rating_policy = 'rp-v3') = 5)
        OR (OLD.mode IN ('duel', 'duo', 'squad', 'ffa') AND OLD.rating_policy IS 'rp-v3'
          AND EXISTS (
            SELECT 1 FROM season_rating_configurations g
            WHERE g.season_id = OLD.season_id AND g.mode = 'global' AND g.rating_policy = 'placement-v1'
          ))
      ))
  )
BEGIN SELECT RAISE(ABORT, 'Season rating configuration is immutable'); END;
--> statement-breakpoint
-- Placement replaces the engine state once, preserving the original source and evidence.
DROP TRIGGER public_rating_seeds_immutable_update;
--> statement-breakpoint
CREATE TRIGGER public_rating_seeds_immutable_update BEFORE UPDATE ON public_rating_seeds
WHEN NEW.season_id IS NOT OLD.season_id OR NEW.player_id IS NOT OLD.player_id OR NEW.mode IS NOT OLD.mode
  OR NEW.effective_at IS NOT OLD.effective_at OR NEW.last_played_at IS NOT OLD.last_played_at
  OR NEW.source_season_id IS NOT OLD.source_season_id OR NEW.formula_version IS NOT OLD.formula_version
  OR NEW.calibration_version IS NOT OLD.calibration_version OR NEW.closing_tier IS NOT OLD.closing_tier
  OR NEW.guard_reason IS NOT OLD.guard_reason OR NEW.evidence IS NOT OLD.evidence
  OR NOT (
    (OLD.engine_state IS NULL AND NEW.engine_state IS NOT NULL
      AND NEW.seed_version IN ('new-player-v3', CASE WHEN OLD.mode = 'global' THEN 'shared-v1-s8' ELSE 'hybrid-v1-s8' END)
      AND EXISTS (
        SELECT 1 FROM season_rating_configurations c
        WHERE c.season_id = OLD.season_id AND c.mode = OLD.mode AND c.rating_policy = CASE WHEN OLD.mode = 'global' THEN 'shared-v1' ELSE 'hybrid-v1' END
      ))
    OR (OLD.mode IN ('duel', 'duo', 'squad', 'ffa') AND NEW.engine_state IS NOT NULL
      AND OLD.seed_version IN ('new-player-v1', 'opening-compression-v1')
      AND NEW.seed_version IN ('new-player-v3', 'shared-v1-s8')
      AND NEW.source_mu IS OLD.source_mu AND NEW.source_sigma IS OLD.source_sigma
      AND NEW.source_hidden_score IS OLD.source_hidden_score
      AND EXISTS (
        SELECT 1 FROM season_rating_configurations c JOIN seasons s ON s.id = c.season_id
        WHERE c.season_id = OLD.season_id AND c.mode = OLD.mode AND c.rating_policy = 'shared-v1' AND s.active = 1
      ))
    OR (OLD.mode IN ('duel', 'duo', 'squad', 'ffa') AND OLD.engine_state IS NOT NULL
      AND NEW.engine_state IS OLD.engine_state
      AND OLD.seed_version IN ('new-player-v3', 'hybrid-v1-s8')
      AND NEW.seed_version IN ('new-player-v1', 'opening-compression-v1')
      AND EXISTS (
        SELECT 1 FROM season_rating_configurations c
        WHERE c.season_id = OLD.season_id AND c.mode = OLD.mode AND c.rating_policy = 'rp-v3'
      ))
    OR (OLD.mode IN ('duel', 'duo', 'squad', 'ffa') AND OLD.engine_state IS NULL AND NEW.engine_state IS NOT NULL
      AND NEW.seed_version IS OLD.seed_version AND NEW.rating IS OLD.rating
      AND NEW.hidden_mu IS OLD.hidden_mu AND NEW.hidden_sigma IS OLD.hidden_sigma
      AND EXISTS (
        SELECT 1 FROM season_rating_configurations c
        WHERE c.season_id = OLD.season_id AND c.mode = OLD.mode AND c.rating_policy = 'rp-v3'
      )
      AND EXISTS (
        SELECT 1 FROM season_rating_configurations g
        WHERE g.season_id = OLD.season_id AND g.mode = 'global' AND g.rating_policy = 'shared-v1'
      ))
    OR (OLD.engine_state IS NOT NULL AND NEW.engine_state IS NOT NULL
      AND ((OLD.mode = 'global' AND OLD.seed_version IN ('shared-v1-s8', 'new-player-v3'))
        OR (OLD.mode IN ('duel', 'duo', 'squad', 'ffa') AND OLD.seed_version IN ('opening-compression-v1', 'new-player-v1')))
      AND NEW.seed_version IN ('placement-v1-s8', 'new-player-v4')
      AND NEW.source_mu IS OLD.source_mu AND NEW.source_sigma IS OLD.source_sigma
      AND NEW.source_hidden_score IS OLD.source_hidden_score
      AND EXISTS (
        SELECT 1 FROM season_rating_configurations c JOIN seasons s ON s.id = c.season_id
        WHERE c.season_id = OLD.season_id AND c.mode = OLD.mode AND c.rating_policy = 'placement-v1' AND s.active = 1
      ))
  )
BEGIN SELECT RAISE(ABORT, 'Opening rating seeds are immutable'); END;
