ALTER TABLE command_receipt ADD COLUMN delegating_actor_id TEXT;
ALTER TABLE command_receipt ADD COLUMN delegated_session_id TEXT;
ALTER TABLE audit_log ADD COLUMN delegating_actor_id TEXT;
ALTER TABLE audit_log ADD COLUMN delegated_session_id TEXT;
