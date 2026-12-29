ALTER TABLE `match_voice_sessions` ADD `event_seq` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `match_voice_grants` ADD `uncertain` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `match_voice_grants` ADD `revoked_at` integer;
--> statement-breakpoint
ALTER TABLE `match_voice_grants` ADD `recheck_at` integer;
--> statement-breakpoint
ALTER TABLE `match_voice_grants` ADD `rechecks` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE `match_voice_grants` SET `uncertain` = 1 WHERE `granted_at` < 0;
--> statement-breakpoint
CREATE TABLE `match_voice_guilds` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`drained_at` integer
);
