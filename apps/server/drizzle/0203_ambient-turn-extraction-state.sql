CREATE TABLE ambient_fact_turn_state (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  case_id TEXT NOT NULL,
  visit_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  turn_sequence INTEGER NOT NULL CHECK (turn_sequence > 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed', 'needs-reconciliation')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  fact_version INTEGER CHECK (fact_version IS NULL OR fact_version >= 0),
  error_code TEXT,
  error_summary TEXT,
  depends_on_turn_id TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, case_id, turn_id)
) STRICT;
CREATE INDEX ambient_fact_turn_state_case
  ON ambient_fact_turn_state(workspace_id, epoch, case_id, turn_sequence);

CREATE TABLE ambient_case_state (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  case_id TEXT NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  paused_dirty INTEGER NOT NULL DEFAULT 0 CHECK (paused_dirty IN (0, 1)),
  paused_trigger_kinds_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(paused_trigger_kinds_json)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, case_id)
) STRICT;
