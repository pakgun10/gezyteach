ALTER TABLE `users` ADD COLUMN `directory_user_id` integer;
--> statement-breakpoint
ALTER TABLE `users` ADD COLUMN `directory_status` text DEFAULT 'aktif' NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `users_directory_user_id_unique_idx` ON `users` (`directory_user_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_nip_unique_idx` ON `users` (`nip`) WHERE `nip` IS NOT NULL AND `nip` != '';
--> statement-breakpoint
ALTER TABLE `classes` ADD COLUMN `directory_class_id` integer;
--> statement-breakpoint
ALTER TABLE `classes` ADD COLUMN `code` text;
--> statement-breakpoint
ALTER TABLE `classes` ADD COLUMN `status` text DEFAULT 'ACTIVE' NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `classes_directory_class_id_unique_idx` ON `classes` (`directory_class_id`);
--> statement-breakpoint
ALTER TABLE `students` ADD COLUMN `directory_student_id` integer;
--> statement-breakpoint
CREATE UNIQUE INDEX `students_directory_student_id_unique_idx` ON `students` (`directory_student_id`);
--> statement-breakpoint
CREATE TABLE `subjects` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`directory_subject_id` integer,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`is_active` integer DEFAULT true NOT NULL,
	`created_at` integer DEFAULT (unixepoch('now') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('now') * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `subjects_directory_subject_id_unique_idx` ON `subjects` (`directory_subject_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `subjects_code_unique_idx` ON `subjects` (`code`);
--> statement-breakpoint
CREATE TABLE `directory_teacher_assignments` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`directory_assignment_id` integer NOT NULL,
	`teacher_user_id` integer NOT NULL REFERENCES `users`(`id`) ON DELETE CASCADE,
	`class_id` integer NOT NULL REFERENCES `classes`(`id`) ON DELETE CASCADE,
	`subject_code` text NOT NULL,
	`subject_name` text,
	`academic_year` text,
	`semester` text,
	`created_at` integer DEFAULT (unixepoch('now') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('now') * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `directory_teacher_assignments_directory_id_unique_idx` ON `directory_teacher_assignments` (`directory_assignment_id`);
--> statement-breakpoint
CREATE TABLE `sync_runs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`triggered_by_user_id` integer REFERENCES `users`(`id`) ON DELETE SET NULL,
	`triggered_by_name` text NOT NULL,
	`mode` text NOT NULL,
	`status` text NOT NULL,
	`counts` text NOT NULL,
	`errors` text NOT NULL,
	`last_event_id` integer,
	`started_at` integer DEFAULT (unixepoch('now') * 1000) NOT NULL,
	`finished_at` integer,
	`created_at` integer DEFAULT (unixepoch('now') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('now') * 1000) NOT NULL
);
