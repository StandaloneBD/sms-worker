CREATE TABLE `chunk_round_results` (
	`job_id` text NOT NULL,
	`chunk_index` integer NOT NULL,
	`round` integer NOT NULL,
	`body` text NOT NULL,
	PRIMARY KEY(`job_id`, `chunk_index`, `round`),
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `job_chunk_payloads` (
	`job_id` text NOT NULL,
	`chunk_index` integer NOT NULL,
	`body` text NOT NULL,
	PRIMARY KEY(`job_id`, `chunk_index`),
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
DROP INDEX `job_chunks_status_updated_idx`;--> statement-breakpoint
ALTER TABLE `job_chunks` ADD `next_run_at` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `job_chunks` ADD `lease_until` integer;--> statement-breakpoint
ALTER TABLE `job_chunks` ADD `attempts` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `job_chunks_due_idx` ON `job_chunks` (`next_run_at`) WHERE status = 'pending';--> statement-breakpoint
ALTER TABLE `job_chunks` DROP COLUMN `payload_offset`;--> statement-breakpoint
ALTER TABLE `job_chunks` DROP COLUMN `payload_length`;--> statement-breakpoint
ALTER TABLE `job_chunks` DROP COLUMN `claim_token`;--> statement-breakpoint
ALTER TABLE `job_chunks` DROP COLUMN `requeues`;