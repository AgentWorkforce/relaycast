ALTER TABLE nodes ADD COLUMN receiver_token_hash text;
--> statement-breakpoint
CREATE UNIQUE INDEX nodes_receiver_token_hash_unique ON nodes (receiver_token_hash);
