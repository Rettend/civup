ALTER TABLE `match_voice_grants` ADD `failures` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE TABLE `match_voice_events` (
	`session_id` text PRIMARY KEY NOT NULL,
	`guild_id` text NOT NULL,
	`seq` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `match_voice_events_guild_idx` ON `match_voice_events` (`guild_id`,`updated_at`);
--> statement-breakpoint
INSERT INTO `match_voice_events` (`session_id`, `guild_id`, `seq`, `updated_at`)
  SELECT `session_id`, `guild_id`, `event_seq`, `updated_at` FROM `match_voice_sessions` WHERE `event_seq` > 0;
