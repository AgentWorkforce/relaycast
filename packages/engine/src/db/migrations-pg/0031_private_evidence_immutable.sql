CREATE FUNCTION "public"."messages_private_evidence_immutable"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD."private_evidence" IS NOT NULL
    AND NEW."private_evidence" IS NOT NULL
    AND jsonb_typeof(OLD."private_evidence" -> 'excerpt') = 'string'
    AND (OLD."private_evidence" -> 'excerpt_redacted_at') IS NULL
    AND jsonb_typeof(NEW."private_evidence" -> 'excerpt_redacted_at') = 'string'
    AND NEW."private_evidence" = OLD."private_evidence"
      || jsonb_build_object('excerpt', NULL, 'excerpt_redacted_at', NEW."private_evidence" -> 'excerpt_redacted_at')
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'private_evidence is immutable' USING ERRCODE = 'integrity_constraint_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "messages_private_evidence_immutable"
BEFORE UPDATE OF "private_evidence" ON "public"."messages"
FOR EACH ROW WHEN (OLD."private_evidence" IS DISTINCT FROM NEW."private_evidence")
EXECUTE FUNCTION "public"."messages_private_evidence_immutable"();
