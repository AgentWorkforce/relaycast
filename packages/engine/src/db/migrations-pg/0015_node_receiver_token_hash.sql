ALTER TABLE "nodes" ADD COLUMN "receiver_token_hash" text;--> statement-breakpoint
ALTER TABLE "nodes" ADD CONSTRAINT "nodes_receiver_token_hash_unique" UNIQUE("receiver_token_hash");