CREATE TABLE `git_projects` (
	`id` text PRIMARY KEY,
	`common_dir` text NOT NULL UNIQUE,
	`main_worktree` text,
	`name` text NOT NULL,
	`session_count` integer DEFAULT 0 NOT NULL,
	`last_activity_ms` integer NOT NULL,
	`synced_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `sessions` ADD `cwd` text;--> statement-breakpoint
ALTER TABLE `sessions` ADD `git_project_id` text;--> statement-breakpoint
ALTER TABLE `sessions` ADD `has_user_text` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_sessions_git_project_id` ON `sessions` (`git_project_id`);