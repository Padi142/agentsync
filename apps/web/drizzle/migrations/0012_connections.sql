CREATE TABLE `connection` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`url` text NOT NULL,
	`status` text NOT NULL,
	`header` text,
	`secret` text NOT NULL,
	`refreshing_until` integer,
	`tools` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `connection_user_name_idx` ON `connection` (`user_id`,`name`);--> statement-breakpoint
CREATE TABLE `connection_key` (
	`connection_id` text NOT NULL,
	`key_id` text NOT NULL,
	PRIMARY KEY(`connection_id`, `key_id`),
	FOREIGN KEY (`connection_id`) REFERENCES `connection`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`key_id`) REFERENCES `agent_key`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `connection_key_key_idx` ON `connection_key` (`key_id`);--> statement-breakpoint
CREATE TABLE `tool_call` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`key_id` text NOT NULL,
	`agent` text NOT NULL,
	`connection_id` text NOT NULL,
	`connection` text NOT NULL,
	`tool` text NOT NULL,
	`args` text NOT NULL,
	`status` text NOT NULL,
	`result` text,
	`note` text,
	`collected` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`expires_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `tool_call_user_idx` ON `tool_call` (`user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `tool_call_key_idx` ON `tool_call` (`key_id`,`expires_at`);--> statement-breakpoint
CREATE INDEX `tool_call_created_idx` ON `tool_call` (`created_at`);