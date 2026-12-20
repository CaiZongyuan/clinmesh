CREATE TABLE scenario_epoch_state_next (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  scenario_run_id TEXT NOT NULL,
  scenario_id TEXT NOT NULL,
  deterministic_seed INTEGER NOT NULL,
  virtual_time TEXT NOT NULL,
  clock_revision INTEGER NOT NULL DEFAULT 1 CHECK (clock_revision > 0),
  initial_state_hash TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch),
  UNIQUE (workspace_id, epoch, scenario_run_id),
  FOREIGN KEY (workspace_id, epoch)
    REFERENCES workspace_epoch (workspace_id, epoch) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, epoch, scenario_run_id)
    REFERENCES scenario_run (workspace_id, epoch, scenario_run_id) ON DELETE RESTRICT
) STRICT;

INSERT INTO scenario_epoch_state_next (
  workspace_id,
  epoch,
  scenario_run_id,
  scenario_id,
  deterministic_seed,
  virtual_time,
  clock_revision,
  initial_state_hash
)
SELECT
  workspace_id,
  epoch,
  scenario_run_id,
  scenario_id,
  deterministic_seed,
  virtual_time,
  clock_revision,
  initial_state_hash
FROM scenario_epoch_state;

DROP TABLE scenario_epoch_state;
ALTER TABLE scenario_epoch_state_next RENAME TO scenario_epoch_state;
