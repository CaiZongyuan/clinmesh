ALTER TABLE scenario_epoch_state ADD COLUMN wall_anchor_ms INTEGER;

CREATE TABLE coronary_visit_date (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  selection_hash TEXT NOT NULL,
  case_id TEXT NOT NULL,
  visit_date TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, selection_hash),
  FOREIGN KEY (workspace_id, epoch) REFERENCES workspace_epoch(workspace_id, epoch)
) STRICT;

CREATE TABLE coronary_time_advance (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  outpatient_case_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  occurred_at TEXT NOT NULL,
  minutes INTEGER NOT NULL CHECK (minutes > 0),
  service TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, revision),
  FOREIGN KEY (workspace_id, epoch) REFERENCES workspace_epoch(workspace_id, epoch)
) STRICT;

ALTER TABLE ambient_scribe_segment ADD COLUMN recorded_at TEXT;
