CREATE TABLE `directory_sync_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`auto_enabled` integer DEFAULT true NOT NULL,
	`last_synced_version` integer,
	`central_version` integer,
	`central_changed_at` text,
	`last_checked_at` integer,
	`last_sync_at` integer,
	`last_status` text DEFAULT 'menunggu' NOT NULL,
	`failed_rows` integer DEFAULT 0 NOT NULL,
	`last_message` text,
	`last_trigger` text,
	`initial_manual_sync_at` integer,
	`waiting_reported_version` integer,
	`created_at` integer DEFAULT (unixepoch('now') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('now') * 1000) NOT NULL
);
