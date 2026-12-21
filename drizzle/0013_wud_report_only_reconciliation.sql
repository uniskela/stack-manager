CREATE TABLE `wud_reconciliation_state` (
	`workspace_id` text PRIMARY KEY NOT NULL,
	`source_id` text,
	`rules_revision` text,
	`rules` text,
	`report_key` text,
	`report` text,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `wud_suppressed_stacks` (
	`stack_id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	FOREIGN KEY (`stack_id`) REFERENCES `stacks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
DROP INDEX `wud_stack_binding_workspace_target_uq`;--> statement-breakpoint
ALTER TABLE `wud_stack_bindings` ADD `source_id` text;--> statement-breakpoint
ALTER TABLE `wud_stack_bindings` ADD `revision` text;--> statement-breakpoint
ALTER TABLE `wud_stack_bindings` ADD `source_scope` text;--> statement-breakpoint
ALTER TABLE `wud_stack_bindings` ADD `provenance` text;--> statement-breakpoint
ALTER TABLE `wud_stack_bindings` ADD `confirmed_at` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `wud_stack_binding_source_target_uq` ON `wud_stack_bindings` (`workspace_id`,`source_id`,`watcher`,`project`);--> statement-breakpoint
ALTER TABLE `wud_connections` ADD `source_id` text;--> statement-breakpoint
ALTER TABLE `wud_connections` ADD `source_url` text;--> statement-breakpoint
ALTER TABLE `wud_connections` ADD `snapshot_id` text;
--> statement-breakpoint
UPDATE wud_connections SET source_id = revision, source_url = base_url WHERE source_id IS NULL;
--> statement-breakpoint
UPDATE wud_stack_bindings
SET provenance = 'legacy',
    source_id = (SELECT source_id FROM wud_connections WHERE workspace_id = wud_stack_bindings.workspace_id),
    revision = lower(hex(randomblob(16))),
    source_scope = (
      SELECT json_object('repositoryId', stacks.repository_id,
                         'branch', git_repository_connections.default_branch,
                         'composePath', stacks.compose_path)
      FROM stacks
      JOIN git_repository_connections ON git_repository_connections.id = stacks.repository_id
      WHERE stacks.id = wud_stack_bindings.stack_id
    )
WHERE provenance IS NULL;
--> statement-breakpoint
CREATE TRIGGER wud_binding_legacy_retarget
AFTER UPDATE OF watcher, project ON wud_stack_bindings
WHEN OLD.revision IS NEW.revision AND (OLD.watcher IS NOT NEW.watcher OR OLD.project IS NOT NEW.project)
BEGIN
  UPDATE wud_stack_bindings SET source_id = NULL, revision = NULL, source_scope = NULL, provenance = NULL, confirmed_at = NULL
  WHERE stack_id = NEW.stack_id;
END;
--> statement-breakpoint
CREATE TRIGGER wud_legacy_connection_replacement
AFTER UPDATE OF base_url ON wud_connections
WHEN OLD.source_id IS NEW.source_id AND OLD.base_url IS NOT NEW.base_url
BEGIN
  UPDATE wud_connections SET source_id = NULL, source_url = NULL, snapshot_id = NULL
  WHERE workspace_id = NEW.workspace_id;
END;
