CREATE TABLE `transcript_ingest` (
	`file_path` text PRIMARY KEY,
	`session_id` text NOT NULL,
	`kind` text NOT NULL,
	`inode` integer NOT NULL,
	`ingested_bytes` integer NOT NULL,
	`line_count` integer NOT NULL,
	`state_json` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_transcript_ingest_session_id` ON `transcript_ingest` (`session_id`);