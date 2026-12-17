CREATE FUNCTION "public"."messages_workload_sender_immutable"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'workload_sender is immutable' USING ERRCODE = 'integrity_constraint_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "messages_workload_sender_immutable"
BEFORE UPDATE OF "workload_sender" ON "public"."messages"
FOR EACH ROW WHEN (OLD."workload_sender" IS DISTINCT FROM NEW."workload_sender")
EXECUTE FUNCTION "public"."messages_workload_sender_immutable"();
