ALTER TABLE `match_voice_sessions` ADD `lease_owner` text;
--> statement-breakpoint
ALTER TABLE `match_voice_sessions` ADD `snapshot_at` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `match_voice_sessions` ADD `snapshot_count` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `match_voice_grants` ADD `applied` text;
--> statement-breakpoint
ALTER TABLE `match_voice_gateway` ADD `failures` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `match_voice_gateway` ADD `blocked_until` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `match_voice_gateway` ADD `hour_start` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `match_voice_gateway` ADD `hour_count` integer DEFAULT 0 NOT NULL;