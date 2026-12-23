CREATE TABLE "messaging_policies" (
	"rowid" bigint GENERATED ALWAYS AS IDENTITY (sequence name "messaging_policies_rowid_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"workspace_id" text PRIMARY KEY NOT NULL,
	"generation" bigint NOT NULL,
	"mode" text NOT NULL,
	"default_scope" text NOT NULL,
	"fingerprint" text NOT NULL,
	"updated_at" bigint DEFAULT floor(extract(epoch from statement_timestamp()))::bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "messaging_policy_agents" (
	"rowid" bigint GENERATED ALWAYS AS IDENTITY (sequence name "messaging_policy_agents_rowid_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"workspace_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"person_id" text NOT NULL,
	CONSTRAINT "messaging_policy_agents_workspace_id_agent_id_pk" PRIMARY KEY("workspace_id","agent_id")
);
--> statement-breakpoint
CREATE TABLE "messaging_policy_guest_grants" (
	"rowid" bigint GENERATED ALWAYS AS IDENTITY (sequence name "messaging_policy_guest_grants_rowid_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"workspace_id" text NOT NULL,
	"guest_id" text NOT NULL,
	"person_id" text NOT NULL,
	CONSTRAINT "messaging_policy_guest_grants_pk" PRIMARY KEY("workspace_id","guest_id","person_id")
);
--> statement-breakpoint
CREATE TABLE "messaging_policy_people" (
	"rowid" bigint GENERATED ALWAYS AS IDENTITY (sequence name "messaging_policy_people_rowid_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"workspace_id" text NOT NULL,
	"person_id" text NOT NULL,
	"scope" text NOT NULL,
	"allow" jsonb NOT NULL,
	"teams" jsonb NOT NULL,
	"admin" boolean NOT NULL,
	"guest" boolean NOT NULL,
	CONSTRAINT "messaging_policy_people_workspace_id_person_id_pk" PRIMARY KEY("workspace_id","person_id")
);
--> statement-breakpoint
CREATE TABLE "messaging_reply_grants" (
	"rowid" bigint GENERATED ALWAYS AS IDENTITY (sequence name "messaging_reply_grants_rowid_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"workspace_id" text NOT NULL,
	"from_agent_id" text NOT NULL,
	"to_agent_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"granted_at" bigint NOT NULL,
	CONSTRAINT "messaging_reply_grants_pk" PRIMARY KEY("workspace_id","from_agent_id","to_agent_id","conversation_id")
);
--> statement-breakpoint
ALTER TABLE "messaging_policies" ADD CONSTRAINT "messaging_policies_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messaging_policy_agents" ADD CONSTRAINT "messaging_policy_agents_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messaging_policy_guest_grants" ADD CONSTRAINT "messaging_policy_guest_grants_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messaging_policy_people" ADD CONSTRAINT "messaging_policy_people_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messaging_reply_grants" ADD CONSTRAINT "messaging_reply_grants_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "messaging_policies_rowid_unique" ON "messaging_policies" USING btree ("rowid");--> statement-breakpoint
CREATE UNIQUE INDEX "messaging_policy_agents_rowid_unique" ON "messaging_policy_agents" USING btree ("rowid");--> statement-breakpoint
CREATE UNIQUE INDEX "messaging_policy_guest_grants_rowid_unique" ON "messaging_policy_guest_grants" USING btree ("rowid");--> statement-breakpoint
CREATE UNIQUE INDEX "messaging_policy_people_rowid_unique" ON "messaging_policy_people" USING btree ("rowid");--> statement-breakpoint
CREATE UNIQUE INDEX "messaging_reply_grants_rowid_unique" ON "messaging_reply_grants" USING btree ("rowid");--> statement-breakpoint
CREATE INDEX "idx_messaging_reply_grants_granted" ON "messaging_reply_grants" USING btree ("workspace_id","granted_at");