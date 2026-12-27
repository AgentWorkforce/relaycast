ALTER TABLE messages ADD COLUMN workload_sender TEXT;
CREATE TRIGGER messages_workload_sender_immutable
BEFORE UPDATE OF workload_sender ON messages
WHEN NEW.workload_sender IS NOT OLD.workload_sender
BEGIN
  SELECT RAISE(ABORT, 'workload_sender is immutable');
END;
