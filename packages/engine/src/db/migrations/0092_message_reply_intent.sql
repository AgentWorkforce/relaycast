-- Unknown/legacy is NULL. Only authenticated sender routes set this immutable fact.
ALTER TABLE messages ADD COLUMN reply_required INTEGER CHECK (reply_required IS NULL OR reply_required IN (0, 1));
CREATE TRIGGER messages_reply_required_immutable
BEFORE UPDATE OF reply_required ON messages
WHEN NEW.reply_required IS NOT OLD.reply_required
BEGIN
  SELECT RAISE(ABORT, 'reply_required is immutable');
END;
