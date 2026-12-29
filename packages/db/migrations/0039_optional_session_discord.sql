-- Preserve membership rows while replacing the directory's required Discord destinations.
CREATE TABLE `session_directory_members_backup` AS SELECT * FROM `session_directory_members`;
--> statement-breakpoint
DROP TABLE `session_directory_members`;
--> statement-breakpoint
CREATE TABLE `session_directory_new` (
  `session_id` text PRIMARY KEY NOT NULL,
  `phase` text NOT NULL,
  `mode` text NOT NULL,
  `guild_id` text,
  `channel_id` text,
  `host_id` text NOT NULL,
  `message_id` text,
  `match_id` text,
  `steam_lobby_link` text,
  `version` integer NOT NULL,
  `roster_json` text NOT NULL,
  `config_json` text NOT NULL,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL,
  `last_activity_at` integer NOT NULL,
  `closed_at` integer
);
--> statement-breakpoint
INSERT INTO `session_directory_new` SELECT * FROM `session_directory`;
--> statement-breakpoint
DROP TABLE `session_directory`;
--> statement-breakpoint
ALTER TABLE `session_directory_new` RENAME TO `session_directory`;
--> statement-breakpoint
CREATE INDEX `session_directory_phase_updated_at_idx` ON `session_directory` (`phase`, `updated_at`);
CREATE INDEX `session_directory_discovery_idx` ON `session_directory` (`phase`, `created_at`, `session_id`);
CREATE INDEX `session_directory_channel_updated_at_idx` ON `session_directory` (`channel_id`, `updated_at`);
CREATE INDEX `session_directory_channel_phase_updated_at_idx` ON `session_directory` (`channel_id`, `phase`, `updated_at`);
CREATE INDEX `session_directory_mode_updated_at_idx` ON `session_directory` (`mode`, `updated_at`);
CREATE INDEX `session_directory_mode_phase_created_at_idx` ON `session_directory` (`mode`, `phase`, `created_at`);
CREATE INDEX `session_directory_host_id_idx` ON `session_directory` (`host_id`);
CREATE INDEX `session_directory_host_phase_created_at_idx` ON `session_directory` (`host_id`, `phase`, `created_at`);
CREATE INDEX `session_directory_match_id_idx` ON `session_directory` (`match_id`);
--> statement-breakpoint
CREATE TABLE `session_directory_members` (
  `session_id` text NOT NULL REFERENCES `session_directory` (`session_id`) ON DELETE cascade,
  `player_id` text NOT NULL,
  `role` text DEFAULT 'participant' NOT NULL,
  `joined_at` integer NOT NULL,
  `left_at` integer,
  `updated_at` integer NOT NULL,
  PRIMARY KEY (`session_id`, `player_id`)
);
--> statement-breakpoint
INSERT INTO `session_directory_members` SELECT * FROM `session_directory_members_backup`;
--> statement-breakpoint
DROP TABLE `session_directory_members_backup`;
--> statement-breakpoint
CREATE UNIQUE INDEX `session_directory_members_live_player_idx` ON `session_directory_members` (`player_id`) WHERE `left_at` IS NULL;
CREATE INDEX `session_directory_members_session_id_idx` ON `session_directory_members` (`session_id`);
CREATE INDEX `session_directory_members_player_id_idx` ON `session_directory_members` (`player_id`);
