CREATE TABLE `ticket_archive_receipts` (
	`ticket_id` integer PRIMARY KEY NOT NULL,
	`fingerprint` text NOT NULL,
	`notice_id` text,
	`archive_channel_id` text NOT NULL,
	`files` text NOT NULL,
	FOREIGN KEY (`ticket_id`) REFERENCES `tickets`(`id`) ON UPDATE no action ON DELETE cascade
);
