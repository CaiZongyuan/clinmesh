CREATE TABLE outpatient_advice_run (
  seq INTEGER PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  case_id TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  run_json TEXT NOT NULL CHECK (json_valid(run_json))
) STRICT;
CREATE INDEX outpatient_advice_run_case ON outpatient_advice_run(workspace_id, epoch, case_id, seq DESC);
