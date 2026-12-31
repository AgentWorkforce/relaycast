CREATE TABLE "hosted_identity_restores" (
	"rowid" bigint GENERATED ALWAYS AS IDENTITY (sequence name "hosted_identity_restores_rowid_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"operation_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"manifest_digest" text NOT NULL,
	"manifest" text NOT NULL,
	"before_images" text NOT NULL,
	"handoff_hash" text NOT NULL,
	"sealed_credentials" text NOT NULL,
	"phase" text NOT NULL,
	"activation_nonce" text,
	"actor" text NOT NULL,
	"created_at" bigint DEFAULT floor(extract(epoch from statement_timestamp()))::bigint NOT NULL,
	CONSTRAINT "hosted_identity_restores_workspace_id_operation_id_pk" PRIMARY KEY("workspace_id","operation_id"),
	CONSTRAINT "hosted_identity_restores_phase_check" CHECK ("hosted_identity_restores"."phase" IN ('prepared', 'active', 'cancelled'))
);
--> statement-breakpoint
ALTER TABLE "hosted_identity_restores" ADD CONSTRAINT "hosted_identity_restores_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "hosted_identity_restores_rowid_unique" ON "hosted_identity_restores" USING btree ("rowid");