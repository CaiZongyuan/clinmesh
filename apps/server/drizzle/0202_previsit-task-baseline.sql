CREATE TABLE previsit_task_utterance (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  visit_id TEXT NOT NULL,
  patient_id TEXT NOT NULL,
  utterance_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn INTEGER NOT NULL CHECK (turn > 0),
  base_revision INTEGER NOT NULL CHECK (base_revision >= 0),
  text TEXT NOT NULL CHECK (length(trim(text)) > 0),
  source TEXT CHECK (source IS NULL OR source IN ('guide')),
  accepted_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'committed', 'unorganized')),
  PRIMARY KEY (workspace_id, epoch, visit_id, utterance_id),
  UNIQUE (workspace_id, epoch, visit_id, session_id, turn),
  FOREIGN KEY (workspace_id, epoch, visit_id) REFERENCES previsit_task(workspace_id, epoch, visit_id)
) STRICT;

CREATE INDEX previsit_task_utterance_status
  ON previsit_task_utterance (workspace_id, epoch, visit_id, status, accepted_at, utterance_id);

CREATE TABLE previsit_task_supplement (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  visit_id TEXT NOT NULL,
  patient_id TEXT NOT NULL,
  supplement_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  author TEXT NOT NULL CHECK (author IN ('patient', 'family')),
  source TEXT NOT NULL CHECK (source IN ('patient-text', 'patient-voice')),
  text TEXT NOT NULL CHECK (length(trim(text)) > 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, visit_id, supplement_id),
  FOREIGN KEY (workspace_id, epoch, visit_id) REFERENCES previsit_task(workspace_id, epoch, visit_id)
) STRICT;

CREATE INDEX previsit_task_supplement_order
  ON previsit_task_supplement (workspace_id, epoch, visit_id, created_at, supplement_id);
