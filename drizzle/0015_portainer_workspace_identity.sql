CREATE TABLE `wud_portainer_connections` (
	`workspace_id` text PRIMARY KEY NOT NULL,
	`revision` text NOT NULL,
	`base_url` text NOT NULL,
	`credential_id` text NOT NULL,
	`last_success_at` integer,
	`last_attempt_at` integer,
	`last_error` text,
	`derived_authority` text,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`credential_id`) REFERENCES `provider_credentials`(`id`) ON UPDATE no action ON DELETE restrict
);
