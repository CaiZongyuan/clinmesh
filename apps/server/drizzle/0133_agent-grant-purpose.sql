ALTER TABLE agent_capability_grant
  ADD COLUMN purpose TEXT NOT NULL DEFAULT 'assist'
  CHECK (purpose IN ('assist', 'evaluation'));

ALTER TABLE command_receipt
  ADD COLUMN agent_grant_id TEXT;

ALTER TABLE audit_log
  ADD COLUMN agent_grant_id TEXT;
