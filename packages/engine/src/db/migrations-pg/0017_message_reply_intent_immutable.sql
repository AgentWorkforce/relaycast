CREATE FUNCTION "public"."messages_reply_required_immutable"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'reply_required is immutable' USING ERRCODE = 'integrity_constraint_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "messages_reply_required_immutable"
BEFORE UPDATE OF "reply_required" ON "public"."messages"
FOR EACH ROW WHEN (OLD."reply_required" IS DISTINCT FROM NEW."reply_required")
EXECUTE FUNCTION "public"."messages_reply_required_immutable"();
