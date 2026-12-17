CREATE TABLE previsit_task (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  visit_id TEXT NOT NULL,
  patient_id TEXT NOT NULL,
  visit_date TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  content TEXT NOT NULL CHECK (json_valid(content)),
  receipt TEXT CHECK (receipt IS NULL OR json_valid(receipt)),
  PRIMARY KEY (workspace_id, epoch, visit_id)
) STRICT;
