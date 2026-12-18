CREATE TABLE "dm_thread_reads" (
	"rowid" bigint GENERATED ALWAYS AS IDENTITY (sequence name "dm_thread_reads_rowid_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"thread_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"last_read_id" text NOT NULL,
	"updated_at" bigint DEFAULT floor(extract(epoch from statement_timestamp()))::bigint NOT NULL,
	CONSTRAINT "dm_thread_reads_thread_id_agent_id_pk" PRIMARY KEY("thread_id","agent_id")
);
--> statement-breakpoint
ALTER TABLE "dm_thread_reads" ADD CONSTRAINT "dm_thread_reads_thread_id_messages_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dm_thread_reads" ADD CONSTRAINT "dm_thread_reads_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "dm_thread_reads_rowid_unique" ON "dm_thread_reads" USING btree ("rowid");--> statement-breakpoint
CREATE INDEX "idx_dm_thread_reads_agent" ON "dm_thread_reads" USING btree ("agent_id");