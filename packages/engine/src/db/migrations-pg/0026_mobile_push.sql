-- min_compatible_generation: 26
CREATE TABLE "mobile_push_devices" (
	"rowid" bigint GENERATED ALWAYS AS IDENTITY (sequence name "mobile_push_devices_rowid_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"device_token" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"environment" text NOT NULL,
	"apns_topic" text NOT NULL,
	"registration_generation" text NOT NULL,
	"updated_at" bigint DEFAULT floor(extract(epoch from statement_timestamp()))::bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "owner_inbox_alert_credentials" (
	"rowid" bigint GENERATED ALWAYS AS IDENTITY (sequence name "owner_inbox_alert_credentials_rowid_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"token_hash" text PRIMARY KEY NOT NULL,
	"scope_id" text NOT NULL,
	"expires_at" bigint NOT NULL,
	"revoked_at" bigint
);
--> statement-breakpoint
CREATE TABLE "owner_inbox_alert_deliveries" (
	"rowid" bigint GENERATED ALWAYS AS IDENTITY (sequence name "owner_inbox_alert_deliveries_rowid_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"alert_id" text NOT NULL,
	"device_token" text NOT NULL,
	"environment" text NOT NULL,
	"apns_topic" text NOT NULL,
	"device_generation" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"lease_id" text,
	"lease_until" bigint NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"settled_at" bigint,
	CONSTRAINT "owner_inbox_alert_deliveries_pk" PRIMARY KEY("alert_id","device_token")
);
--> statement-breakpoint
CREATE TABLE "owner_inbox_alert_scopes" (
	"rowid" bigint GENERATED ALWAYS AS IDENTITY (sequence name "owner_inbox_alert_scopes_rowid_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"recipient_id" text NOT NULL,
	"authority_ref" text NOT NULL,
	"expires_at" bigint NOT NULL,
	"revoked_at" bigint,
	"created_at" bigint DEFAULT floor(extract(epoch from statement_timestamp()))::bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "owner_inbox_alerts" (
	"rowid" bigint GENERATED ALWAYS AS IDENTITY (sequence name "owner_inbox_alerts_rowid_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"scope_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_id" text NOT NULL,
	"expires_at" bigint NOT NULL,
	"created_at" bigint DEFAULT floor(extract(epoch from statement_timestamp()))::bigint NOT NULL,
	"planned_at" bigint
);
--> statement-breakpoint
ALTER TABLE "mobile_push_devices" ADD CONSTRAINT "mobile_push_devices_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_push_devices" ADD CONSTRAINT "mobile_push_devices_agent_fk" FOREIGN KEY ("workspace_id","agent_id") REFERENCES "public"."agents"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_inbox_alert_credentials" ADD CONSTRAINT "owner_inbox_alert_credentials_scope_id_owner_inbox_alert_scopes_id_fk" FOREIGN KEY ("scope_id") REFERENCES "public"."owner_inbox_alert_scopes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_inbox_alert_deliveries" ADD CONSTRAINT "owner_inbox_alert_deliveries_alert_id_owner_inbox_alerts_id_fk" FOREIGN KEY ("alert_id") REFERENCES "public"."owner_inbox_alerts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_inbox_alert_scopes" ADD CONSTRAINT "owner_inbox_alert_scopes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_inbox_alert_scopes" ADD CONSTRAINT "owner_inbox_alert_scopes_recipient_fk" FOREIGN KEY ("workspace_id","recipient_id") REFERENCES "public"."agents"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_inbox_alerts" ADD CONSTRAINT "owner_inbox_alerts_scope_id_owner_inbox_alert_scopes_id_fk" FOREIGN KEY ("scope_id") REFERENCES "public"."owner_inbox_alert_scopes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "mobile_push_devices_rowid_unique" ON "mobile_push_devices" USING btree ("rowid");--> statement-breakpoint
CREATE INDEX "idx_mobile_push_devices_recipient" ON "mobile_push_devices" USING btree ("workspace_id","agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "owner_inbox_alert_credentials_rowid_unique" ON "owner_inbox_alert_credentials" USING btree ("rowid");--> statement-breakpoint
CREATE INDEX "idx_owner_inbox_alert_credentials_scope" ON "owner_inbox_alert_credentials" USING btree ("scope_id");--> statement-breakpoint
CREATE UNIQUE INDEX "owner_inbox_alert_deliveries_rowid_unique" ON "owner_inbox_alert_deliveries" USING btree ("rowid");--> statement-breakpoint
CREATE UNIQUE INDEX "owner_inbox_alert_scopes_rowid_unique" ON "owner_inbox_alert_scopes" USING btree ("rowid");--> statement-breakpoint
CREATE INDEX "idx_owner_inbox_alert_scopes_recipient" ON "owner_inbox_alert_scopes" USING btree ("workspace_id","recipient_id");--> statement-breakpoint
CREATE UNIQUE INDEX "owner_inbox_alerts_rowid_unique" ON "owner_inbox_alerts" USING btree ("rowid");--> statement-breakpoint
CREATE UNIQUE INDEX "owner_inbox_alerts_scope_key_unique" ON "owner_inbox_alerts" USING btree ("scope_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "idx_owner_inbox_alerts_scope_created" ON "owner_inbox_alerts" USING btree ("scope_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_owner_inbox_alerts_expiry" ON "owner_inbox_alerts" USING btree ("expires_at");