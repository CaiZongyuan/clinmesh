CREATE TABLE visit_fact_snapshot (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  patient_id TEXT NOT NULL,
  visit_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version > 0),
  snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json) AND json_extract(snapshot_json, '$.version') = version),
  PRIMARY KEY (workspace_id, epoch, patient_id, visit_id, version)
) STRICT;
