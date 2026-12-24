CREATE TABLE `wud_pilot_batches` (
	`id` text NOT NULL,
	`sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`workspace_id` text NOT NULL,
	`actor_user_id` text NOT NULL,
	`checkout` integer NOT NULL,
	`input_fingerprint` text NOT NULL,
	`evidence_reference` text NOT NULL,
	`source_id` text NOT NULL,
	`pairs` text NOT NULL,
	`expires_at` integer NOT NULL,
	`status` text NOT NULL,
	`applied_revisions` text,
	`removed` integer DEFAULT 0 NOT NULL,
	`preserved` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `wud_pilot_batches_id_unique` ON `wud_pilot_batches` (`id`);--> statement-breakpoint
CREATE INDEX `wud_pilot_workspace_sequence_idx` ON `wud_pilot_batches` (`workspace_id`,`sequence`);