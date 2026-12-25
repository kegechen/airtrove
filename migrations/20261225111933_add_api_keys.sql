CREATE TABLE `api_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`prefix` text NOT NULL,
	`secret_hash` text NOT NULL,
	`scope` text DEFAULT 'full' NOT NULL,
	`expires_at` integer,
	`last_used_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "api_keys_scope_check" CHECK("api_keys"."scope" IN ('read', 'full'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `api_keys_secret_live_idx` ON `api_keys` (`secret_hash`) WHERE "api_keys"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX `api_keys_user_created_live_idx` ON `api_keys` (`user_id`,`created_at`) WHERE "api_keys"."deleted_at" IS NULL;