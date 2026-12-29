-- Each season scope keeps its own hidden-rating rules and RP level adjustment. New seasons use rp-v4 from the
-- column default; seasons that already exist keep rp-v3 until they are recalculated.
DROP TRIGGER season_rating_configurations_immutable_update;
--> statement-breakpoint
ALTER TABLE season_rating_configurations ADD COLUMN rating_policy TEXT NOT NULL DEFAULT 'rp-v4';
--> statement-breakpoint
ALTER TABLE season_rating_configurations ADD COLUMN public_rating_offset REAL NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE season_rating_configurations SET rating_policy = 'rp-v3';
--> statement-breakpoint
-- A configuration stays fixed except for the one-way switch from rp-v3 to rp-v4 together with its RP offset.
CREATE TRIGGER season_rating_configurations_immutable_update BEFORE UPDATE ON season_rating_configurations
WHEN NEW.season_id IS NOT OLD.season_id OR NEW.mode IS NOT OLD.mode
  OR NEW.formula_version IS NOT OLD.formula_version OR NEW.calibration_version IS NOT OLD.calibration_version
  OR OLD.rating_policy IS NOT 'rp-v3' OR NEW.rating_policy IS NOT 'rp-v4'
BEGIN SELECT RAISE(ABORT, 'Season rating configuration is immutable'); END;
--> statement-breakpoint
-- A recalculation to rp-v4 may move the hidden starting rating, the RP and the seed version of an opening seed,
-- but only after its scope has been switched to rp-v4.
DROP TRIGGER public_rating_seeds_immutable_update;
--> statement-breakpoint
CREATE TRIGGER public_rating_seeds_immutable_update BEFORE UPDATE ON public_rating_seeds
WHEN NEW.season_id IS NOT OLD.season_id OR NEW.player_id IS NOT OLD.player_id OR NEW.mode IS NOT OLD.mode
  OR NEW.hidden_sigma IS NOT OLD.hidden_sigma OR NEW.source_sigma IS NOT OLD.source_sigma
  OR NEW.effective_at IS NOT OLD.effective_at OR NEW.last_played_at IS NOT OLD.last_played_at
  OR NEW.source_season_id IS NOT OLD.source_season_id OR NEW.formula_version IS NOT OLD.formula_version
  OR NEW.calibration_version IS NOT OLD.calibration_version OR NEW.closing_tier IS NOT OLD.closing_tier
  OR NEW.guard_reason IS NOT OLD.guard_reason OR NEW.evidence IS NOT OLD.evidence
  OR NOT EXISTS (
    SELECT 1 FROM season_rating_configurations c
    WHERE c.season_id = OLD.season_id AND c.mode = OLD.mode AND c.rating_policy = 'rp-v4'
  )
BEGIN SELECT RAISE(ABORT, 'Opening rating seeds are immutable'); END;
