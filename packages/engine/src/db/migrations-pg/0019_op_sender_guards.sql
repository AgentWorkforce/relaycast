-- Follows sender tables 0018, after settlement and reply-intent migrations 0015–0017.
CREATE FUNCTION "public"."sender_epoch_immutable"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
 IF ROW(OLD.id,OLD.workspace_id,OLD.agent_id,OLD.public_key,OLD.enrollment_ref,OLD.logical_runtime_id,OLD.allowed_translator_id,OLD.previous_id,OLD.issued_at)
 IS DISTINCT FROM ROW(NEW.id,NEW.workspace_id,NEW.agent_id,NEW.public_key,NEW.enrollment_ref,NEW.logical_runtime_id,NEW.allowed_translator_id,NEW.previous_id,NEW.issued_at)
 OR (OLD.retired_at IS NOT NULL AND OLD.retired_at IS DISTINCT FROM NEW.retired_at) THEN
  RAISE EXCEPTION 'sender incarnation identity is immutable' USING ERRCODE = 'integrity_constraint_violation';
 END IF;
 RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "sender_epoch_immutable" BEFORE UPDATE ON "public"."sender_incarnations"
FOR EACH ROW EXECUTE FUNCTION "public"."sender_epoch_immutable"();
--> statement-breakpoint
CREATE FUNCTION "public"."sender_binding_immutable"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
 IF OLD.sender_binding IS NOT NULL AND ROW(OLD.id,OLD.workspace_id,OLD.message_id,OLD.fingerprint,OLD.sender_binding)
 IS DISTINCT FROM ROW(NEW.id,NEW.workspace_id,NEW.message_id,NEW.fingerprint,NEW.sender_binding) THEN
  RAISE EXCEPTION 'accepted sender binding is immutable' USING ERRCODE = 'integrity_constraint_violation';
 END IF;
 RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "sender_binding_immutable" BEFORE UPDATE ON "public"."direct_dm_idempotency"
FOR EACH ROW EXECUTE FUNCTION "public"."sender_binding_immutable"();
--> statement-breakpoint
CREATE FUNCTION "public"."agents_retire_sender_epoch"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
 UPDATE "public"."sender_incarnations" SET retired_at = GREATEST(floor(extract(epoch FROM statement_timestamp())), issued_at), fence = fence + 1
 WHERE workspace_id = NEW.workspace_id AND agent_id = NEW.id AND retired_at IS NULL;
 RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "agents_retire_sender_epoch" AFTER UPDATE OF status,location_node_id,provider_name ON "public"."agents"
FOR EACH ROW WHEN (NEW.status = 'released' OR OLD.location_node_id IS DISTINCT FROM NEW.location_node_id OR OLD.provider_name IS DISTINCT FROM NEW.provider_name)
EXECUTE FUNCTION "public"."agents_retire_sender_epoch"();

--> statement-breakpoint
CREATE FUNCTION "public"."agents_delete_retire_sender_epoch"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
 UPDATE "public"."sender_incarnations" SET retired_at = GREATEST(floor(extract(epoch FROM statement_timestamp())), issued_at), fence = fence + 1
 WHERE workspace_id = OLD.workspace_id AND agent_id = OLD.id AND retired_at IS NULL;
 RETURN OLD;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "agents_delete_retire_sender_epoch" AFTER DELETE ON "public"."agents"
FOR EACH ROW EXECUTE FUNCTION "public"."agents_delete_retire_sender_epoch"();
--> statement-breakpoint
CREATE FUNCTION "public"."messages_scrub_sender_receipt"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
 UPDATE "public"."direct_dm_idempotency" SET response = '{}'::jsonb
 WHERE workspace_id = OLD.workspace_id AND message_id = OLD.id AND sender_binding IS NOT NULL;
 RETURN OLD;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "messages_scrub_sender_receipt" AFTER DELETE ON "public"."messages"
FOR EACH ROW EXECUTE FUNCTION "public"."messages_scrub_sender_receipt"();
