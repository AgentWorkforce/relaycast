-- Evidence is private to a pending delivery. The optional excerpt may be
-- erased once. A missing timestamp must not make the trigger predicate NULL.
ALTER TABLE messages ADD COLUMN private_evidence TEXT;
--> statement-breakpoint
CREATE TRIGGER messages_private_evidence_immutable
BEFORE UPDATE OF private_evidence ON messages
WHEN OLD.private_evidence IS NOT NEW.private_evidence
  AND NOT (
    OLD.private_evidence IS NOT NULL AND NEW.private_evidence IS NOT NULL
    AND json_type(OLD.private_evidence, '$.excerpt') IS 'text'
    AND json_type(OLD.private_evidence, '$.excerpt_redacted_at') IS NULL
    AND json_type(NEW.private_evidence, '$.excerpt_redacted_at') IS 'text'
    AND NEW.private_evidence IS json_set(
      json_set(OLD.private_evidence, '$.excerpt', NULL),
      '$.excerpt_redacted_at', json_extract(NEW.private_evidence, '$.excerpt_redacted_at')
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'private_evidence is immutable');
END;
