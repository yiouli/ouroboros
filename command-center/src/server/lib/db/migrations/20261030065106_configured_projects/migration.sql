CREATE TABLE `configured_projects` (
	`id` text PRIMARY KEY,
	`dir` text NOT NULL UNIQUE,
	`name` text NOT NULL,
	`common_dir` text,
	`main_worktree` text,
	`session_count` integer DEFAULT 0 NOT NULL,
	`last_activity_ms` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE `sessions` ADD `configured_project_id` text;--> statement-breakpoint
ALTER TABLE `sessions` ADD `away_summary` text;--> statement-breakpoint
ALTER TABLE `sessions` ADD `last_entry_kind` text;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_sessions_git_project_id`;--> statement-breakpoint
CREATE INDEX `idx_sessions_configured_project_id` ON `sessions` (`configured_project_id`);--> statement-breakpoint
DROP TABLE `git_projects`;--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `git_project_id`;--> statement-breakpoint
-- Every session is filed again under the new matching; the cache holds only what the transcripts hold.
DELETE FROM `sessions`;
