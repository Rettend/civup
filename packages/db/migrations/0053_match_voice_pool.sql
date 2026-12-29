ALTER TABLE `match_voice_channels` ADD `reused` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `match_voice_channels_held_idx` ON `match_voice_channels` (`channel_id`) WHERE `deleted_at` IS NULL;
--> statement-breakpoint
ALTER TABLE `match_voice_grants` ADD `base` text;
--> statement-breakpoint
CREATE TABLE `match_voice_gateway` (
	`id` integer PRIMARY KEY NOT NULL,
	`holder` text,
	`lease_until` integer DEFAULT 0 NOT NULL,
	`identified_at` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `match_voice_snapshots` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`voice_states` text NOT NULL,
	`taken_at` integer NOT NULL
);
