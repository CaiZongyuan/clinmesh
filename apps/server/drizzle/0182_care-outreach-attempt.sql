CREATE TABLE care_outreach_attempt (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  attempt_id TEXT NOT NULL CHECK(length(trim(attempt_id)) > 0),
  patient_id TEXT NOT NULL CHECK(length(trim(patient_id)) > 0),
  patient_type TEXT GENERATED ALWAYS AS ('Patient') STORED,
  work_item_id TEXT,
  closure_id TEXT,
  outreach_kind TEXT NOT NULL CHECK(outreach_kind IN ('message', 'phone-call')),
  channel TEXT NOT NULL CHECK(channel IN (
    'patient-inbox',
    'manual-phone',
    'manual-in-person',
    'manual-other',
    'external-port'
  )),
  trigger_source TEXT NOT NULL CHECK(trigger_source IN (
    'manual-contact',
    'patient-channel-reply',
    'patient-handoff',
    'patient-plan-withdraw',
    'scheduler',
    'external-port'
  )),
  status TEXT NOT NULL CHECK(status IN (
    'generated',
    'queued',
    'sent',
    'delivered',
    'read',
    'replied',
    'unreachable',
    'failed',
    'cancelled'
  )),
  generated_at TEXT NOT NULL CHECK(julianday(generated_at) IS NOT NULL),
  sent_at TEXT CHECK(sent_at IS NULL OR julianday(sent_at) IS NOT NULL),
  delivered_at TEXT CHECK(delivered_at IS NULL OR julianday(delivered_at) IS NOT NULL),
  read_at TEXT CHECK(read_at IS NULL OR julianday(read_at) IS NOT NULL),
  replied_at TEXT CHECK(replied_at IS NULL OR julianday(replied_at) IS NOT NULL),
  cancelled_at TEXT CHECK(cancelled_at IS NULL OR julianday(cancelled_at) IS NOT NULL),
  delivery_basis TEXT,
  delivery_receipt_ref TEXT,
  delivered_by_role_id TEXT,
  recorded_by_role_id TEXT,
  recorded_by_actor_id TEXT NOT NULL CHECK(length(trim(recorded_by_actor_id)) > 0),
  patient_channel_session_id TEXT,
  call_connected INTEGER CHECK(call_connected IS NULL OR call_connected IN (0, 1)),
  call_summary TEXT,
  qa_payload_json TEXT CHECK(qa_payload_json IS NULL OR (json_valid(qa_payload_json) AND json_type(qa_payload_json) = 'object')),
  cancellation_reason TEXT,
  created_at TEXT NOT NULL CHECK(julianday(created_at) IS NOT NULL),
  updated_at TEXT NOT NULL CHECK(julianday(updated_at) IS NOT NULL),
  PRIMARY KEY(workspace_id, epoch, attempt_id),
  FOREIGN KEY(workspace_id, epoch) REFERENCES workspace_epoch(workspace_id, epoch),
  FOREIGN KEY(workspace_id, epoch, patient_type, patient_id) REFERENCES fhir_resource(workspace_id, epoch, resource_type, resource_id),
  FOREIGN KEY(workspace_id, epoch, work_item_id) REFERENCES care_work_item(workspace_id, epoch, work_item_id),
  FOREIGN KEY(workspace_id, epoch, closure_id) REFERENCES diagnostic_closure(workspace_id, epoch, closure_id),
  FOREIGN KEY(workspace_id, delivered_by_role_id) REFERENCES practitioner_role_binding(workspace_id, practitioner_role_id),
  FOREIGN KEY(workspace_id, recorded_by_role_id) REFERENCES practitioner_role_binding(workspace_id, practitioner_role_id),
  CHECK(work_item_id IS NOT NULL OR closure_id IS NOT NULL),
  CHECK(status <> 'delivered' OR delivered_at IS NOT NULL),
  CHECK(status <> 'read' OR read_at IS NOT NULL),
  CHECK(status <> 'replied' OR replied_at IS NOT NULL),
  CHECK(status <> 'cancelled' OR (cancelled_at IS NOT NULL AND length(trim(coalesce(cancellation_reason, ''))) > 0)),
  CHECK(delivered_at IS NULL OR (
    length(trim(coalesce(delivery_basis, ''))) > 0
    AND (delivered_by_role_id IS NOT NULL OR length(trim(coalesce(delivery_receipt_ref, ''))) > 0)
  )),
  CHECK(outreach_kind <> 'phone-call' OR call_connected IS NOT NULL)
) STRICT;

CREATE INDEX care_outreach_attempt_work_item
  ON care_outreach_attempt(workspace_id, epoch, work_item_id, created_at, attempt_id)
  WHERE work_item_id IS NOT NULL;

CREATE INDEX care_outreach_attempt_patient
  ON care_outreach_attempt(workspace_id, epoch, patient_id, created_at, attempt_id);

CREATE INDEX care_outreach_attempt_pending
  ON care_outreach_attempt(workspace_id, epoch, work_item_id, status)
  WHERE status IN ('generated', 'queued', 'sent');
