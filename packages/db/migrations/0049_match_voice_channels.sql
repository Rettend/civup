CREATE TABLE `match_voice_sessions` (
	`session_id` text PRIMARY KEY NOT NULL,
	`guild_id` text NOT NULL,
	`category_id` text NOT NULL,
	`match_id` text,
	`mode` text NOT NULL,
	`name_prefix` text NOT NULL,
	`state` text NOT NULL,
	`players` text NOT NULL,
	`participants` text NOT NULL,
	`epoch` text,
	`epoch_at` integer,
	`placed_epoch` text,
	`pending_moves` text DEFAULT '[]' NOT NULL,
	`poll_until` integer,
	`afk_channel_id` text,
	`message_channel_id` text,
	`message_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`ended_at` integer,
	`audit_done_at` integer,
	`lease_until` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE INDEX `match_voice_sessions_state_idx` ON `match_voice_sessions` (`state`,`updated_at`);
--> statement-breakpoint
CREATE TABLE `match_voice_channels` (
	`session_id` text NOT NULL,
	`room` text NOT NULL,
	`channel_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`deleted_at` integer,
	PRIMARY KEY(`session_id`, `room`)
);
--> statement-breakpoint
CREATE TABLE `match_voice_grants` (
	`session_id` text NOT NULL,
	`player_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`granted_at` integer NOT NULL,
	PRIMARY KEY(`session_id`, `player_id`)
);
--> statement-breakpoint
CREATE TABLE `match_voice_unmutes` (
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`session_id` text NOT NULL,
	`actor_id` text NOT NULL,
	`entry_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `user_id`, `session_id`)
);
--> statement-breakpoint
CREATE INDEX `match_voice_unmutes_next_idx` ON `match_voice_unmutes` (`next_attempt_at`);
