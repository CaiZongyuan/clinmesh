-- 0166 W4-6a
ALTER TABLE laboratory_report_acknowledgement RENAME TO acknowledgement_before_0166;
CREATE TABLE laboratory_report_acknowledgement (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  acknowledgement_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  diagnostic_report_id TEXT NOT NULL,
  acknowledged_by TEXT NOT NULL,
  acknowledged_by_practitioner_role_id TEXT NOT NULL,
  acknowledged_at TEXT NOT NULL,
  request_version INTEGER NOT NULL CHECK (request_version > 0),
  diagnostic_report_version INTEGER NOT NULL CHECK (diagnostic_report_version > 0),
  PRIMARY KEY (workspace_id, epoch, acknowledgement_id),
  UNIQUE (workspace_id, epoch, diagnostic_report_id, diagnostic_report_version),
  FOREIGN KEY (workspace_id, epoch, request_id)
    REFERENCES laboratory_request (workspace_id, epoch, request_id) ON DELETE RESTRICT
) STRICT;
-- 院内旧报告更正创建新 ID，每个 ID 仅有版本 1。
INSERT INTO laboratory_report_acknowledgement SELECT *, 1 FROM acknowledgement_before_0166;
DROP TABLE acknowledgement_before_0166;
CREATE INDEX laboratory_report_acknowledgement_request_idx ON laboratory_report_acknowledgement
  (workspace_id, epoch, request_id, acknowledged_at);

CREATE TABLE diagnostic_closure (
 workspace_id TEXT NOT NULL, epoch TEXT NOT NULL, closure_id TEXT NOT NULL,
 task_id TEXT NOT NULL, patient_id TEXT NOT NULL, origin_encounter_id TEXT,
 organization_id TEXT NOT NULL, owner_role_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('in-flight-encounter','external-order-tracking','abnormal-followup','orphan-unmatched','external-procedure-tracking')),
 status TEXT NOT NULL CHECK(status IN ('awaiting-report','partial-reported','pending-review','communicating-patient','action-scheduled','closed','reopened-by-amendment','cancelled')),
 contact TEXT NOT NULL DEFAULT 'not-required' CHECK(contact IN ('not-required','message-sent','patient-read','patient-confirmed','phone-verified','unreachable-escalated')),
 release_events_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(release_events_json) AND json_type(release_events_json)='array'),
 due_at TEXT, escalation_deadline_at TEXT, resolution TEXT, resolution_note TEXT, resolved_by_role_id TEXT, resolved_at TEXT,
 revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0), created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY(workspace_id,epoch,closure_id), UNIQUE(workspace_id,epoch,task_id),
 FOREIGN KEY(workspace_id,epoch) REFERENCES workspace_epoch(workspace_id,epoch),
 FOREIGN KEY(workspace_id,owner_role_id) REFERENCES practitioner_role_binding(workspace_id,practitioner_role_id),
 FOREIGN KEY(workspace_id,resolved_by_role_id) REFERENCES practitioner_role_binding(workspace_id,practitioner_role_id),
 CHECK(kind!='in-flight-encounter' OR origin_encounter_id IS NOT NULL),
 CHECK((status!='closed' AND resolution IS NULL AND resolved_by_role_id IS NULL AND resolved_at IS NULL AND resolution_note IS NULL)
 OR (status='closed' AND resolution IS NOT NULL AND resolved_by_role_id IS NOT NULL AND resolved_at IS NOT NULL
 AND contact NOT IN ('message-sent','patient-read') AND (
 (resolution='normal-no-contact-needed' AND contact='not-required') OR
 (resolution='patient-informed-confirmed' AND contact='patient-confirmed') OR
 (resolution='phone-verified-informed' AND contact='phone-verified' AND length(trim(coalesce(resolution_note,'')))>0) OR
 (resolution IN ('followup-encounter-completed','transferred-to-specialist-or-inpatient','patient-declined-documented','deceased') AND length(trim(coalesce(resolution_note,'')))>0))))
) STRICT;
CREATE INDEX closure_owner ON diagnostic_closure(workspace_id,epoch,owner_role_id,status,due_at);
CREATE INDEX closure_patient ON diagnostic_closure(workspace_id,epoch,patient_id,status);
CREATE TABLE diagnostic_closure_report_link (
 workspace_id TEXT NOT NULL, epoch TEXT NOT NULL, closure_id TEXT NOT NULL, link_id TEXT NOT NULL,
 service_request_id TEXT, receipt_id TEXT, report_id TEXT, report_version INTEGER, report_status TEXT,
 status TEXT NOT NULL CHECK(status IN ('waiting','reported','cancelled')),
 reviewed_by_role_id TEXT, reviewed_at TEXT,
 events_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(events_json) AND json_type(events_json)='array'),
 PRIMARY KEY(workspace_id,epoch,closure_id,link_id),
 FOREIGN KEY(workspace_id,epoch,closure_id) REFERENCES diagnostic_closure(workspace_id,epoch,closure_id),
 FOREIGN KEY(workspace_id,reviewed_by_role_id) REFERENCES practitioner_role_binding(workspace_id,practitioner_role_id),
 UNIQUE(workspace_id,epoch,closure_id,report_id,report_version), UNIQUE(workspace_id,epoch,closure_id,receipt_id),
 CHECK((status='reported' AND report_id IS NOT NULL AND report_version IS NOT NULL AND report_version>0 AND report_status IS NOT NULL)
 OR (status!='reported' AND service_request_id IS NOT NULL AND report_id IS NULL AND report_version IS NULL AND report_status IS NULL AND receipt_id IS NULL)),
 CHECK((reviewed_at IS NULL AND reviewed_by_role_id IS NULL) OR (status='reported' AND reviewed_at IS NOT NULL AND reviewed_by_role_id IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX closure_pending_request ON diagnostic_closure_report_link(workspace_id,epoch,closure_id,service_request_id) WHERE report_id IS NULL;
CREATE INDEX closure_report ON diagnostic_closure_report_link(workspace_id,epoch,report_id,report_version);
CREATE INDEX closure_request ON diagnostic_closure_report_link(workspace_id,epoch,service_request_id);
