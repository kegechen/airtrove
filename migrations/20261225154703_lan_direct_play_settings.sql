PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_site_settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text,
	`value_encrypted` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	CONSTRAINT "site_settings_key_check" CHECK("__new_site_settings"."key" IN ('site_origin', 'mail_from', 'trakt_app', 'stremio_live_stream_limit', 'downloader_order', 'storage_routing', 'cookie_cloud_config', 'cookie_cloud_sessions', 'pause_limit_minutes', 'lan_direct_play_enabled', 'lan_direct_play_ipv4', 'metadata_busy_until', 'item_sweep_after', 'fulfilment_rules', 'metadata_preferences', 'subtitle_preferences', 'subtitle_translation_key', 'notification_routes', 'cloud_registration', 'cloud_registration_key', 'license_certificate_image', 'hash_cache')),
	CONSTRAINT "site_settings_value_check" CHECK(("__new_site_settings"."value" IS NULL) <> ("__new_site_settings"."value_encrypted" IS NULL))
);
--> statement-breakpoint
INSERT INTO `__new_site_settings`("key", "value", "value_encrypted", "created_at", "updated_at", "deleted_at") SELECT "key", "value", "value_encrypted", "created_at", "updated_at", "deleted_at" FROM `site_settings`;--> statement-breakpoint
DROP TABLE `site_settings`;--> statement-breakpoint
ALTER TABLE `__new_site_settings` RENAME TO `site_settings`;--> statement-breakpoint
PRAGMA foreign_keys=ON;