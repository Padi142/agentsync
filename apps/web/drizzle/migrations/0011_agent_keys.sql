CREATE TABLE `agent_key` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`token_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_used_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_key_token_hash_unique` ON `agent_key` (`token_hash`);--> statement-breakpoint
CREATE INDEX `agent_key_user_idx` ON `agent_key` (`user_id`);