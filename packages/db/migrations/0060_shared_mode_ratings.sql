-- Each ranked mode can move once to its own shared-v1 rating after the overall scope switches.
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
        WHERE g.season_id = OLD.season_id AND g.mode = 'global' AND g.rating_policy = 'shared-v1'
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
  )
BEGIN SELECT RAISE(ABORT, 'Season rating configuration is immutable'); END;
--> statement-breakpoint
-- An rp-v3 mode seed may already carry the hybrid state needed by the overall rating.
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
  )
BEGIN SELECT RAISE(ABORT, 'Opening rating seeds are immutable'); END;
