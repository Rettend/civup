-- The combined rank replaces rp-v3 with shared-v1 for the overall rating and hybrid-v1 for each mode. Red Death
-- keeps rp-v3. engine_state holds the exact rating state as JSON and is only read in code.
ALTER TABLE season_rating_states ADD COLUMN engine_state TEXT CHECK (engine_state IS NULL OR json_valid(engine_state));
--> statement-breakpoint
ALTER TABLE public_rating_seeds ADD COLUMN engine_state TEXT CHECK (engine_state IS NULL OR json_valid(engine_state));
--> statement-breakpoint
DROP TRIGGER season_rating_configurations_immutable_update;
--> statement-breakpoint
CREATE TRIGGER season_rating_configurations_immutable_update BEFORE UPDATE ON season_rating_configurations
WHEN NEW.season_id IS NOT OLD.season_id OR NEW.mode IS NOT OLD.mode
  OR NEW.formula_version IS NOT OLD.formula_version OR NEW.calibration_version IS NOT OLD.calibration_version
  OR OLD.rating_policy IS NOT 'rp-v3' OR NEW.public_rating_offset IS NOT 0
  OR NEW.rating_policy IS NOT CASE
    WHEN OLD.mode = 'global' THEN 'shared-v1'
    WHEN OLD.mode IN ('duel', 'duo', 'squad', 'ffa') THEN 'hybrid-v1'
    ELSE OLD.rating_policy || ' is fixed'
  END
BEGIN SELECT RAISE(ABORT, 'Season rating configuration is immutable'); END;
--> statement-breakpoint
-- The column default from 0039 is still rp-v4, which no season may use, so inserts must name their policy.
CREATE TRIGGER season_rating_configurations_retired_policy_insert BEFORE INSERT ON season_rating_configurations
WHEN NEW.rating_policy IS 'rp-v4'
BEGIN SELECT RAISE(ABORT, 'The rp-v4 rating policy is retired'); END;
--> statement-breakpoint
-- An opening seed may be rewritten once, when it receives its engine state after its scope changed policy.
DROP TRIGGER public_rating_seeds_immutable_update;
--> statement-breakpoint
CREATE TRIGGER public_rating_seeds_immutable_update BEFORE UPDATE ON public_rating_seeds
WHEN NEW.season_id IS NOT OLD.season_id OR NEW.player_id IS NOT OLD.player_id OR NEW.mode IS NOT OLD.mode
  OR NEW.effective_at IS NOT OLD.effective_at OR NEW.last_played_at IS NOT OLD.last_played_at
  OR NEW.source_season_id IS NOT OLD.source_season_id OR NEW.formula_version IS NOT OLD.formula_version
  OR NEW.calibration_version IS NOT OLD.calibration_version OR NEW.closing_tier IS NOT OLD.closing_tier
  OR NEW.guard_reason IS NOT OLD.guard_reason OR NEW.evidence IS NOT OLD.evidence
  OR OLD.engine_state IS NOT NULL OR NEW.engine_state IS NULL
  OR NEW.seed_version NOT IN ('new-player-v3', CASE WHEN OLD.mode = 'global' THEN 'shared-v1-s8' ELSE 'hybrid-v1-s8' END)
  OR NOT EXISTS (
    SELECT 1 FROM season_rating_configurations c
    WHERE c.season_id = OLD.season_id AND c.mode = OLD.mode AND c.rating_policy IN ('shared-v1', 'hybrid-v1')
  )
BEGIN SELECT RAISE(ABORT, 'Opening rating seeds are immutable'); END;
