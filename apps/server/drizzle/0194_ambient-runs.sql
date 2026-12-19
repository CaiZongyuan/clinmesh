CREATE TABLE ambient_trigger_run (
  seq INTEGER PRIMARY KEY,
  scope_key TEXT NOT NULL,
  run_id TEXT NOT NULL UNIQUE,
  run_json TEXT NOT NULL CHECK (json_valid(run_json))
);
CREATE INDEX ambient_trigger_run_case ON ambient_trigger_run(scope_key, seq DESC);
