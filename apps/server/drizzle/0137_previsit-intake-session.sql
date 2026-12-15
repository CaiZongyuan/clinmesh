CREATE TABLE previsit_intake_session (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  session_id TEXT NOT NULL,
  patient_id TEXT NOT NULL,
  registration_id TEXT NOT NULL,
  case_id TEXT,
  department_id TEXT NOT NULL,
  visit_date TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'submitted', 'bound', 'expired')),
  respondent TEXT NOT NULL CHECK (respondent IN ('self', 'family')),
  content_json TEXT NOT NULL CHECK (json_valid(content_json) AND json_type(content_json) = 'object'),
  summary TEXT NOT NULL,
  opening_prompt TEXT NOT NULL DEFAULT '',
  red_flags_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(red_flags_json) AND json_type(red_flags_json) = 'array'),
  pending_follow_ups_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(pending_follow_ups_json) AND json_type(pending_follow_ups_json) = 'array'),
  clinical_draft_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(clinical_draft_json) AND json_type(clinical_draft_json) = 'object'),
  attachments_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(attachments_json) AND json_type(attachments_json) = 'array'),
  revision INTEGER NOT NULL CHECK (revision > 0),
  submitted_at TEXT,
  bound_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, session_id),
  FOREIGN KEY (workspace_id, epoch) REFERENCES workspace_epoch (workspace_id, epoch),
  CHECK ((status = 'bound') = (case_id IS NOT NULL)),
  CHECK ((status = 'bound') = (bound_at IS NOT NULL))
) STRICT;

CREATE INDEX previsit_intake_session_registration_idx
  ON previsit_intake_session (workspace_id, epoch, registration_id, patient_id);

CREATE INDEX previsit_intake_session_case_idx
  ON previsit_intake_session (workspace_id, epoch, case_id)
  WHERE status = 'bound';
