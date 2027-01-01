-- min_compatible_generation: 29
CREATE TABLE "trigger_buffer_events" (
	"rowid" bigint GENERATED ALWAYS AS IDENTITY (sequence name "trigger_buffer_events_rowid_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"buffer_id" text NOT NULL,
	"trigger_id" text NOT NULL,
	"message_id" text NOT NULL,
	"payload" jsonb NOT NULL,
	"batch_seq" bigint,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "trigger_buffers" (
	"rowid" bigint GENERATED ALWAYS AS IDENTITY (sequence name "trigger_buffers_rowid_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"trigger_id" text NOT NULL,
	"coalesce_key" text NOT NULL,
	"first_pending_at" bigint,
	"flush_at" bigint,
	"last_fired_at" bigint,
	"flush_seq" bigint DEFAULT 0 NOT NULL,
	"batch_seq" bigint,
	"overflow_count" integer DEFAULT 0 NOT NULL,
	"batch_overflow_count" integer DEFAULT 0 NOT NULL,
	"lease_until" bigint,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "triggers" ADD COLUMN "coalesce" jsonb;--> statement-breakpoint
ALTER TABLE "trigger_buffer_events" ADD CONSTRAINT "trigger_buffer_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trigger_buffer_events" ADD CONSTRAINT "trigger_buffer_events_buffer_id_trigger_buffers_id_fk" FOREIGN KEY ("buffer_id") REFERENCES "public"."trigger_buffers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trigger_buffers" ADD CONSTRAINT "trigger_buffers_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trigger_buffers" ADD CONSTRAINT "trigger_buffers_trigger_id_triggers_id_fk" FOREIGN KEY ("trigger_id") REFERENCES "public"."triggers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "trigger_buffer_events_rowid_unique" ON "trigger_buffer_events" USING btree ("rowid");--> statement-breakpoint
CREATE UNIQUE INDEX "trigger_buffer_events_trigger_message_unique" ON "trigger_buffer_events" USING btree ("trigger_id","message_id");--> statement-breakpoint
CREATE INDEX "idx_trigger_buffer_events_buffer" ON "trigger_buffer_events" USING btree ("buffer_id","created_at","id");--> statement-breakpoint
CREATE INDEX "idx_trigger_buffer_events_workspace" ON "trigger_buffer_events" USING btree ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "trigger_buffers_rowid_unique" ON "trigger_buffers" USING btree ("rowid");--> statement-breakpoint
CREATE UNIQUE INDEX "trigger_buffers_trigger_key_unique" ON "trigger_buffers" USING btree ("trigger_id","coalesce_key");--> statement-breakpoint
CREATE INDEX "idx_trigger_buffers_flush" ON "trigger_buffers" USING btree ("flush_at");--> statement-breakpoint
CREATE INDEX "idx_trigger_buffers_workspace" ON "trigger_buffers" USING btree ("workspace_id");