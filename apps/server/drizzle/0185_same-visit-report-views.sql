CREATE TABLE same_visit_report_view (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  case_id TEXT NOT NULL,
  encounter_id TEXT NOT NULL,
  practitioner_id TEXT NOT NULL,
  diagnostic_report_id TEXT NOT NULL,
  diagnostic_report_version TEXT NOT NULL,
  viewed_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, case_id, practitioner_id, diagnostic_report_id, diagnostic_report_version, encounter_id)
) STRICT;
