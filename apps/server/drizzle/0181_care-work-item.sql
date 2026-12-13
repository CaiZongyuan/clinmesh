CREATE TABLE care_work_item (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  work_item_id TEXT NOT NULL CHECK(length(trim(work_item_id)) > 0),
  patient_id TEXT NOT NULL CHECK(length(trim(patient_id)) > 0),
  patient_type TEXT GENERATED ALWAYS AS ('Patient') STORED,
  organization_id TEXT NOT NULL CHECK(length(trim(organization_id)) > 0),
  care_plan_id TEXT,
  care_plan_version INTEGER CHECK(care_plan_version IS NULL OR care_plan_version > 0),
  merged_plan_ids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(merged_plan_ids_json) AND json_type(merged_plan_ids_json) = 'array'),
  closure_id TEXT,
  return_changeset_id TEXT,
  return_group_id TEXT,
  timepoint_id TEXT,
  target_decision_key TEXT,
  stable_key TEXT NOT NULL CHECK(length(trim(stable_key)) > 0),
  kind TEXT NOT NULL CHECK(kind IN (
    'symptom-check',
    'medication-adherence',
    'recheck-reminder',
    'education',
    'abnormal-triage',
    'cross-pack-conflict',
    'amendment-recall',
    'in-person-followup',
    'downstream-return',
    'deceased-manual-review'
  )),
  tier TEXT NOT NULL CHECK(tier IN (
    'urgent-red-flag',
    'conflict-and-recall',
    'unreachable-overdue',
    'same-day-manual',
    'routine',
    'scheduled'
  )),
  status TEXT NOT NULL CHECK(status IN (
    'scheduled',
    'pending-contact',
    'dispatched',
    'awaiting-patient',
    'auto-completed',
    'pending-escalation',
    'in-progress',
    'resolved',
    'cancelled-opt-out',
    'superseded-by-revision',
    'cancelled'
  )),
  qa_audit_status TEXT CHECK(qa_audit_status IS NULL OR qa_audit_status IN ('sampled', 'passed', 'corrected')),
  assigned_role_id TEXT,
  claimed_by_role_id TEXT,
  claimed_at TEXT CHECK(claimed_at IS NULL OR julianday(claimed_at) IS NOT NULL),
  due_at TEXT NOT NULL CHECK(julianday(due_at) IS NOT NULL),
  delivered_at TEXT CHECK(delivered_at IS NULL OR julianday(delivered_at) IS NOT NULL),
  delivery_channel TEXT CHECK(delivery_channel IS NULL OR delivery_channel IN ('manual-phone', 'manual-in-person', 'manual-other', 'external-port')),
  delivery_basis TEXT,
  delivery_recorded_by_role_id TEXT,
  reply_deadline_at TEXT CHECK(reply_deadline_at IS NULL OR julianday(reply_deadline_at) IS NOT NULL),
  replied_at TEXT CHECK(replied_at IS NULL OR julianday(replied_at) IS NOT NULL),
  escalation_deadline_at TEXT CHECK(escalation_deadline_at IS NULL OR julianday(escalation_deadline_at) IS NOT NULL),
  escalated_at TEXT CHECK(escalated_at IS NULL OR julianday(escalated_at) IS NOT NULL),
  escalated_to_role_id TEXT,
  escalation_reason TEXT,
  followup_card_json TEXT NOT NULL CHECK(json_valid(followup_card_json) AND json_type(followup_card_json) = 'object'),
  contact_records_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(contact_records_json) AND json_type(contact_records_json) = 'array'),
  reply_payload_json TEXT CHECK(reply_payload_json IS NULL OR (json_valid(reply_payload_json) AND json_type(reply_payload_json) = 'object')),
  triage_result_json TEXT CHECK(triage_result_json IS NULL OR (json_valid(triage_result_json) AND json_type(triage_result_json) = 'object')),
  conflict_evidence_json TEXT CHECK(conflict_evidence_json IS NULL OR (json_valid(conflict_evidence_json) AND json_type(conflict_evidence_json) = 'object')),
  resolution_kind TEXT CHECK(resolution_kind IS NULL OR resolution_kind IN ('manual-resolved', 'in-person-completed', 'phone-verified', 'transferred', 'patient-declined', 'deceased')),
  resolution_note TEXT,
  resolved_by_role_id TEXT,
  resolved_at TEXT CHECK(resolved_at IS NULL OR julianday(resolved_at) IS NOT NULL),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision > 0),
  created_at TEXT NOT NULL CHECK(julianday(created_at) IS NOT NULL),
  updated_at TEXT NOT NULL CHECK(julianday(updated_at) IS NOT NULL),
  PRIMARY KEY(workspace_id, epoch, work_item_id),
  UNIQUE(workspace_id, epoch, stable_key),
  FOREIGN KEY(workspace_id, epoch) REFERENCES workspace_epoch(workspace_id, epoch),
  FOREIGN KEY(workspace_id, epoch, patient_type, patient_id) REFERENCES fhir_resource(workspace_id, epoch, resource_type, resource_id),
  FOREIGN KEY(workspace_id, epoch, care_plan_id) REFERENCES care_plan(workspace_id, epoch, plan_id),
  FOREIGN KEY(workspace_id, epoch, care_plan_id, care_plan_version) REFERENCES care_plan_revision(workspace_id, epoch, plan_id, version),
  FOREIGN KEY(workspace_id, epoch, closure_id) REFERENCES diagnostic_closure(workspace_id, epoch, closure_id),
  FOREIGN KEY(workspace_id, assigned_role_id) REFERENCES practitioner_role_binding(workspace_id, practitioner_role_id),
  FOREIGN KEY(workspace_id, claimed_by_role_id) REFERENCES practitioner_role_binding(workspace_id, practitioner_role_id),
  FOREIGN KEY(workspace_id, delivery_recorded_by_role_id) REFERENCES practitioner_role_binding(workspace_id, practitioner_role_id),
  FOREIGN KEY(workspace_id, escalated_to_role_id) REFERENCES practitioner_role_binding(workspace_id, practitioner_role_id),
  FOREIGN KEY(workspace_id, resolved_by_role_id) REFERENCES practitioner_role_binding(workspace_id, practitioner_role_id),
  CHECK((care_plan_id IS NULL) = (care_plan_version IS NULL)),
  CHECK(kind <> 'in-person-followup' OR status <> 'auto-completed'),
  CHECK(reply_deadline_at IS NULL OR delivered_at IS NOT NULL),
  CHECK(delivered_at IS NULL OR (delivery_channel IS NOT NULL AND length(trim(coalesce(delivery_basis, ''))) > 0)),
  CHECK(status <> 'resolved' OR (resolved_by_role_id IS NOT NULL AND resolved_at IS NOT NULL AND resolution_kind IS NOT NULL AND length(trim(coalesce(resolution_note, ''))) > 0)),
  CHECK(status = 'resolved' OR (resolved_by_role_id IS NULL AND resolved_at IS NULL AND resolution_kind IS NULL AND resolution_note IS NULL)),
  CHECK(kind <> 'cross-pack-conflict' OR length(trim(coalesce(target_decision_key, ''))) > 0)
) STRICT;

CREATE UNIQUE INDEX care_work_item_active_target_conflict
  ON care_work_item(workspace_id, epoch, patient_id, target_decision_key)
  WHERE kind = 'cross-pack-conflict'
    AND target_decision_key IS NOT NULL
    AND status NOT IN ('auto-completed', 'resolved', 'cancelled-opt-out', 'superseded-by-revision', 'cancelled');

CREATE INDEX care_work_item_due_queue
  ON care_work_item(workspace_id, epoch, status, tier, due_at, work_item_id);

CREATE INDEX care_work_item_patient_plan
  ON care_work_item(workspace_id, epoch, patient_id, care_plan_id, due_at);

CREATE INDEX care_work_item_pending_contact
  ON care_work_item(workspace_id, epoch, organization_id, status, due_at)
  WHERE status = 'pending-contact';
