-- Mode scopes of a combined-rank season may move from hybrid-v1 back to rp-v3, so each mode's RP comes only from
-- that mode's games. The overall rating stays on shared-v1. Mode seeds then return to their rp-v3 opening values.
-- A mode can only move to hybrid-v1 while the overall scope is still on rp-v3, so the move back is one way.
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
    OR (OLD.rating_policy IS 'hybrid-v1' AND NEW.rating_policy IS 'rp-v3' AND OLD.mode IN ('duel', 'duo', 'squad', 'ffa')
      AND EXISTS (
        SELECT 1 FROM season_rating_configurations g
        WHERE g.season_id = OLD.season_id AND g.mode = 'global' AND g.rating_policy = 'shared-v1'
      ))
  )
BEGIN SELECT RAISE(ABORT, 'Season rating configuration is immutable'); END;
--> statement-breakpoint
-- An opening seed may be rewritten once when its scope moves to the combined rank, and a mode seed once more when
-- its mode moves back to rp-v3. The second rewrite keeps the engine state and the seed's provenance.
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
        WHERE c.season_id = OLD.season_id AND c.mode = OLD.mode AND c.rating_policy IN ('shared-v1', 'hybrid-v1')
      ))
    OR (OLD.mode IN ('duel', 'duo', 'squad', 'ffa') AND OLD.engine_state IS NOT NULL
      AND NEW.engine_state IS OLD.engine_state
      AND OLD.seed_version IN ('new-player-v3', 'hybrid-v1-s8')
      AND NEW.seed_version IN ('new-player-v1', 'opening-compression-v1')
      AND EXISTS (
        SELECT 1 FROM season_rating_configurations c
        WHERE c.season_id = OLD.season_id AND c.mode = OLD.mode AND c.rating_policy = 'rp-v3'
      ))
  )
BEGIN SELECT RAISE(ABORT, 'Opening rating seeds are immutable'); END;