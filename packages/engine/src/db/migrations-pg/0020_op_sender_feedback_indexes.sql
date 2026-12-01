CREATE INDEX "idx_direct_dm_unbound_retention" ON "direct_dm_idempotency" USING btree ("created_at","id") WHERE "direct_dm_idempotency"."sender_binding" IS NULL;
--> statement-breakpoint
CREATE INDEX "sender_challenges_workspace" ON "sender_challenges" USING btree ("workspace_id");
--> statement-breakpoint
CREATE INDEX "sender_challenges_unused_expiry" ON "sender_challenges" USING btree ("expires_at","id") WHERE "sender_challenges"."consumed_at" IS NULL;
