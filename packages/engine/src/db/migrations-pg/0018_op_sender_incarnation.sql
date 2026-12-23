CREATE TABLE "sender_challenges" (
	"rowid" bigint GENERATED ALWAYS AS IDENTITY (sequence name "sender_challenges_rowid_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"fingerprint" text NOT NULL,
	"challenge" text NOT NULL,
	"expires_at" bigint NOT NULL,
	"consumed_at" bigint
);

--> statement-breakpoint
CREATE TABLE "sender_enrollment_operations" (
	"rowid" bigint GENERATED ALWAYS AS IDENTITY (sequence name "sender_enrollment_operations_rowid_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"fingerprint" text NOT NULL,
	"response" jsonb NOT NULL
);

--> statement-breakpoint
CREATE TABLE "sender_incarnations" (
	"rowid" bigint GENERATED ALWAYS AS IDENTITY (sequence name "sender_incarnations_rowid_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"public_key" text NOT NULL,
	"enrollment_ref" text NOT NULL,
	"enrollment_revision" text NOT NULL,
	"logical_runtime_id" text NOT NULL,
	"allowed_translator_id" text,
	"previous_id" text,
	"issued_at" bigint NOT NULL,
	"observed_at" bigint NOT NULL,
	"valid_until" bigint NOT NULL,
	"retired_at" bigint,
	"fence" bigint DEFAULT 0 NOT NULL
);

--> statement-breakpoint
ALTER TABLE "direct_dm_idempotency" ADD COLUMN "sender_binding" jsonb;
--> statement-breakpoint
ALTER TABLE "sender_challenges" ADD CONSTRAINT "sender_challenges_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "sender_enrollment_operations" ADD CONSTRAINT "sender_enrollment_operations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "sender_incarnations" ADD CONSTRAINT "sender_incarnations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "sender_challenges_rowid_unique" ON "sender_challenges" USING btree ("rowid");
--> statement-breakpoint
CREATE INDEX "sender_challenges_expiry" ON "sender_challenges" USING btree ("expires_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "sender_enrollment_operations_rowid_unique" ON "sender_enrollment_operations" USING btree ("rowid");
--> statement-breakpoint
CREATE INDEX "sender_enrollment_operations_actor" ON "sender_enrollment_operations" USING btree ("workspace_id","agent_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "sender_incarnations_rowid_unique" ON "sender_incarnations" USING btree ("rowid");
--> statement-breakpoint
CREATE UNIQUE INDEX "sender_incarnations_key_unique" ON "sender_incarnations" USING btree ("workspace_id","agent_id","public_key");
--> statement-breakpoint
CREATE UNIQUE INDEX "sender_incarnations_active_unique" ON "sender_incarnations" USING btree ("workspace_id","agent_id") WHERE "sender_incarnations"."retired_at" IS NULL;
--> statement-breakpoint
CREATE INDEX "idx_direct_dm_sender_message" ON "direct_dm_idempotency" USING btree ("workspace_id","message_id") WHERE "direct_dm_idempotency"."sender_binding" IS NOT NULL;
