CREATE TABLE `app_provider_credentials` (
	`app_id` integer NOT NULL,
	`provider` text NOT NULL,
	`sender_id` text,
	`sender_name` text,
	`username` text,
	`api_key_enc` text,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`app_id`, `provider`)
);
