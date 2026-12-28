-- min_compatible_generation: 26
-- Rebinding a scope could redirect hints already accepted under it: revoke it
-- and create another (SQLite 0098 has the same trigger).
CREATE FUNCTION "public"."owner_inbox_alert_scope_immutable"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'owner inbox scope binding is immutable' USING ERRCODE = 'integrity_constraint_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "owner_inbox_alert_scope_immutable"
BEFORE UPDATE OF "workspace_id", "recipient_id", "authority_ref" ON "public"."owner_inbox_alert_scopes"
FOR EACH ROW EXECUTE FUNCTION "public"."owner_inbox_alert_scope_immutable"();
