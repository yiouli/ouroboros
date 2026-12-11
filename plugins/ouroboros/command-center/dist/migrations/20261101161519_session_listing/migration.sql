ALTER TABLE `sessions` ADD `headless` integer;--> statement-breakpoint
ALTER TABLE `sessions` ADD `interactive` integer;--> statement-breakpoint
ALTER TABLE `sessions` ADD `listed` integer DEFAULT 1 NOT NULL;