CREATE TABLE `match_voice_names` (
	`guild_id` text NOT NULL,
	`category_id` text NOT NULL,
	`number` integer NOT NULL,
	`session_id` text NOT NULL,
	`room` text NOT NULL,
	`reserved_at` integer NOT NULL,
	PRIMARY KEY(`guild_id`, `category_id`, `number`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `match_voice_names_session_idx` ON `match_voice_names` (`session_id`,`room`);
