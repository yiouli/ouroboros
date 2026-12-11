CREATE TABLE `kept_folders` (
	`folder` text PRIMARY KEY,
	`reason` text NOT NULL,
	`kept_at_ms` integer NOT NULL
);
