-- clinical-proposal：每个就诊主体一份未关闭的待签批变更
CREATE TABLE clinical_changeset (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  changeset_id TEXT NOT NULL,
  patient_id TEXT NOT NULL,
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('outpatient', 'inpatient', 'patient', 'care-plan', 'diagnostic-closure')),
  subject_id TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1 CHECK (rev > 0),
  status TEXT NOT NULL CHECK (status IN ('open', 'executing', 'attention-required', 'closed')),
  execution_run_id TEXT,
  execution_started_at TEXT,
  attention_reason TEXT CHECK (attention_reason IS NULL OR attention_reason IN ('group-failed', 'outcome-ambiguous', 'fencing-lost', 'downstream-returned')),
  last_preview_rev INTEGER,
  last_preview_json TEXT CHECK (last_preview_json IS NULL OR json_valid(last_preview_json)),
  last_preview_at TEXT,
  opened_by_actor_id TEXT NOT NULL,
  closed_reason TEXT CHECK (closed_reason IS NULL OR closed_reason IN ('encounter-completed', 'discharged', 'encounter-cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT,
  PRIMARY KEY (workspace_id, epoch, changeset_id),
  CHECK ((status = 'executing') = (execution_run_id IS NOT NULL)),
  CHECK ((status = 'executing') = (execution_started_at IS NOT NULL)),
  CHECK ((status = 'attention-required') = (attention_reason IS NOT NULL)),
  CHECK ((status = 'closed') = (closed_at IS NOT NULL)),
  CHECK ((status = 'closed') = (closed_reason IS NOT NULL)),
  CHECK ((last_preview_json IS NULL) = (last_preview_rev IS NULL)),
  CHECK ((last_preview_json IS NULL) = (last_preview_at IS NULL)),
  FOREIGN KEY (workspace_id, epoch)
    REFERENCES workspace_epoch (workspace_id, epoch) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, opened_by_actor_id)
    REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX clinical_changeset_open_subject_idx
  ON clinical_changeset (workspace_id, epoch, subject_kind, subject_id)
  WHERE status != 'closed';
CREATE INDEX clinical_changeset_patient_idx
  ON clinical_changeset (workspace_id, epoch, patient_id, updated_at);

CREATE TABLE clinical_changeset_group (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  changeset_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  group_kind TEXT NOT NULL CHECK (group_kind IN (
    'clinical-note', 'diagnosis-set', 'investigation-batch', 'prescription-sheet',
    'medication-conclusion', 'inpatient-order', 'inpatient-discharge', 'longitudinal-action'
  )),
  investigation_kind TEXT CHECK (investigation_kind IS NULL OR investigation_kind IN ('laboratory', 'examination', 'imaging', 'pathology')),
  order_action TEXT CHECK (order_action IS NULL OR order_action IN ('issue', 'request-stop', 'investigation-issue')),
  step_no INTEGER NOT NULL CHECK (step_no BETWEEN 0 AND 9),
  created_seq INTEGER NOT NULL CHECK (created_seq > 0),
  payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json)),
  locked_field_paths_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(locked_field_paths_json) AND json_type(locked_field_paths_json) = 'array'),
  agent_draft_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(agent_draft_json) AND json_type(agent_draft_json) = 'array'),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN (
    'draft', 'queued', 'executing', 'committed', 'ambiguous', 'failed', 'skipped', 'discarded'
  )),
  run_id TEXT,
  saga_definition_version TEXT,
  execution_binding TEXT CHECK (execution_binding IS NULL OR execution_binding IN ('internal-command', 'external-write-port', 'structured-directive')),
  catalog_operation_id TEXT,
  command_operation TEXT,
  execution_idempotency_key TEXT,
  frozen_payload_sha256 TEXT CHECK (frozen_payload_sha256 IS NULL OR length(frozen_payload_sha256) = 64),
  approved_by_actor_id TEXT,
  approved_by_practitioner_role_id TEXT,
  approved_at TEXT,
  clinical_override_json TEXT CHECK (clinical_override_json IS NULL OR json_valid(clinical_override_json)),
  attempt_actor_id TEXT,
  attempt_practitioner_role_id TEXT,
  frozen_acting_context_json TEXT CHECK (frozen_acting_context_json IS NULL OR json_valid(frozen_acting_context_json)),
  frozen_expected_versions_json TEXT CHECK (frozen_expected_versions_json IS NULL OR json_valid(frozen_expected_versions_json)),
  lease_version INTEGER NOT NULL DEFAULT 0 CHECK (lease_version >= 0),
  reconciliation_state TEXT CHECK (reconciliation_state IS NULL OR reconciliation_state IN ('frozen', 'confirmed-applied', 'confirmed-not-applied')),
  superseded_by_group_id TEXT,
  receipt_json TEXT CHECK (receipt_json IS NULL OR json_valid(receipt_json)),
  error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
  downstream_status TEXT CHECK (downstream_status IS NULL OR downstream_status IN ('accepted', 'returned', 'cancelled', 'completed')),
  downstream_status_seq INTEGER CHECK (downstream_status_seq IS NULL OR downstream_status_seq >= 0),
  downstream_source TEXT CHECK (downstream_source IS NULL OR downstream_source IN (
    'internal-pharmacist-review', 'internal-ward-nurse-verification', 'internal-pharmacist-dispensing', 'external-system'
  )),
  downstream_reason TEXT,
  downstream_updated_at TEXT,
  return_resolution TEXT CHECK (return_resolution IS NULL OR return_resolution IN ('resubmitted', 'abandoned')),
  return_resolved_by_group_id TEXT,
  return_resolved_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, changeset_id, group_id),
  UNIQUE (workspace_id, epoch, execution_idempotency_key),
  CHECK ((group_kind = 'investigation-batch') = (investigation_kind IS NOT NULL)),
  CHECK ((group_kind = 'inpatient-order') = (order_action IS NOT NULL)),
  CHECK (status != 'draft' OR (
    run_id IS NULL AND saga_definition_version IS NULL AND execution_binding IS NULL
    AND catalog_operation_id IS NULL AND command_operation IS NULL AND execution_idempotency_key IS NULL
    AND frozen_payload_sha256 IS NULL AND approved_by_actor_id IS NULL AND approved_by_practitioner_role_id IS NULL
    AND approved_at IS NULL AND clinical_override_json IS NULL AND attempt_actor_id IS NULL
    AND attempt_practitioner_role_id IS NULL AND frozen_acting_context_json IS NULL
    AND frozen_expected_versions_json IS NULL AND reconciliation_state IS NULL AND receipt_json IS NULL
    AND error_json IS NULL AND lease_version = 0
  )),
  CHECK (superseded_by_group_id IS NULL OR superseded_by_group_id != group_id),
  CHECK (status IN ('draft', 'discarded') OR (
    run_id IS NOT NULL AND saga_definition_version IS NOT NULL AND execution_binding IS NOT NULL
    AND catalog_operation_id IS NOT NULL AND command_operation IS NOT NULL
    AND execution_idempotency_key IS NOT NULL AND frozen_payload_sha256 IS NOT NULL
    AND approved_by_actor_id IS NOT NULL AND approved_by_practitioner_role_id IS NOT NULL AND approved_at IS NOT NULL
  )),
  CHECK (status NOT IN ('executing', 'committed', 'ambiguous', 'failed') OR (
    attempt_actor_id IS NOT NULL AND attempt_practitioner_role_id IS NOT NULL
    AND frozen_acting_context_json IS NOT NULL AND frozen_expected_versions_json IS NOT NULL
  )),
  CHECK ((status = 'skipped') = (superseded_by_group_id IS NOT NULL)),
  CHECK (status != 'ambiguous' OR execution_binding IS 'external-write-port'),
  CHECK (reconciliation_state IS NULL OR execution_binding IS 'external-write-port'),
  CHECK (status != 'ambiguous' OR reconciliation_state IS 'frozen'),
  CHECK (downstream_status IS NULL OR status = 'committed'),
  CHECK ((downstream_status IS NULL) = (downstream_updated_at IS NULL)),
  CHECK ((downstream_status IS NULL) = (downstream_status_seq IS NULL)),
  CHECK ((downstream_status IS NULL) = (downstream_source IS NULL)),
  CHECK (downstream_status IS NOT NULL OR downstream_reason IS NULL),
  CHECK (downstream_status NOT IN ('returned', 'cancelled')
    OR (downstream_reason IS NOT NULL AND length(trim(downstream_reason)) > 0)),
  CHECK (return_resolution IS NULL OR downstream_status IN ('returned', 'cancelled')),
  CHECK ((return_resolution IS NULL) = (return_resolved_at IS NULL)),
  CHECK (return_resolved_by_group_id IS NULL OR return_resolution IS 'resubmitted'),
  CHECK (return_resolution IS NOT 'resubmitted' OR return_resolved_by_group_id IS NOT NULL),
  CHECK (return_resolved_by_group_id IS NULL OR return_resolved_by_group_id != group_id),
  FOREIGN KEY (workspace_id, epoch, changeset_id)
    REFERENCES clinical_changeset (workspace_id, epoch, changeset_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, epoch, changeset_id, return_resolved_by_group_id)
    REFERENCES clinical_changeset_group (workspace_id, epoch, changeset_id, group_id) ON DELETE RESTRICT
    DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (workspace_id, epoch, changeset_id, superseded_by_group_id)
    REFERENCES clinical_changeset_group (workspace_id, epoch, changeset_id, group_id) ON DELETE RESTRICT
    DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (workspace_id, approved_by_actor_id)
    REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, approved_by_practitioner_role_id)
    REFERENCES practitioner_role_binding (workspace_id, practitioner_role_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, attempt_actor_id)
    REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, attempt_practitioner_role_id)
    REFERENCES practitioner_role_binding (workspace_id, practitioner_role_id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX clinical_changeset_group_order_idx
  ON clinical_changeset_group (workspace_id, epoch, changeset_id, step_no, created_seq);
-- 同一位置（处方与无需用药共用）同时只有一个未了结的组；接手时先把旧组置为跳过（自引用外键延迟到提交时检查），再插入新组
CREATE UNIQUE INDEX clinical_changeset_group_open_slot_idx
  ON clinical_changeset_group (
    workspace_id, epoch, changeset_id,
    CASE WHEN group_kind IN ('prescription-sheet', 'medication-conclusion') THEN 'medication' ELSE group_kind END,
    coalesce(investigation_kind, '')
  )
  WHERE status IN ('draft', 'queued', 'executing', 'failed', 'ambiguous') AND group_kind != 'inpatient-order';

CREATE TRIGGER clinical_changeset_group_no_delete
BEFORE DELETE ON clinical_changeset_group
WHEN NOT (OLD.status = 'draft' OR (OLD.status = 'discarded' AND OLD.approved_by_actor_id IS NULL))
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_CHANGESET_GROUP: only never-signed draft or discarded groups may be deleted');
END;

CREATE TRIGGER clinical_changeset_group_draft_reentry
BEFORE UPDATE OF status ON clinical_changeset_group
WHEN NEW.status = 'draft' AND OLD.status != 'draft'
  AND NOT (OLD.status = 'queued' OR (OLD.status = 'failed' AND OLD.execution_binding IS 'internal-command'))
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_CHANGESET_GROUP: only queued or failed internal groups may return to draft');
END;

CREATE TRIGGER clinical_changeset_group_frozen_guard
BEFORE UPDATE ON clinical_changeset_group
WHEN OLD.status != 'draft'
  AND NOT (OLD.status = 'discarded' AND OLD.approved_by_actor_id IS NULL)
  AND NOT (NEW.status = 'draft' AND (OLD.status = 'queued' OR (OLD.status = 'failed' AND OLD.execution_binding IS 'internal-command')))
  AND (
    NEW.changeset_id != OLD.changeset_id
    OR NEW.group_id != OLD.group_id
    OR NEW.group_kind != OLD.group_kind
    OR NEW.investigation_kind IS NOT OLD.investigation_kind
    OR NEW.order_action IS NOT OLD.order_action
    OR NEW.step_no != OLD.step_no
    OR NEW.created_seq != OLD.created_seq
    OR NEW.payload_json != OLD.payload_json
    OR NEW.saga_definition_version IS NOT OLD.saga_definition_version
    OR NEW.execution_binding IS NOT OLD.execution_binding
    OR NEW.catalog_operation_id IS NOT OLD.catalog_operation_id
    OR NEW.command_operation IS NOT OLD.command_operation
    OR NEW.execution_idempotency_key IS NOT OLD.execution_idempotency_key
    OR NEW.frozen_payload_sha256 IS NOT OLD.frozen_payload_sha256
    OR NEW.approved_by_actor_id IS NOT OLD.approved_by_actor_id
    OR NEW.approved_by_practitioner_role_id IS NOT OLD.approved_by_practitioner_role_id
    OR NEW.approved_at IS NOT OLD.approved_at
    OR NEW.clinical_override_json IS NOT OLD.clinical_override_json
    OR (OLD.attempt_actor_id IS NOT NULL AND (
      NEW.attempt_actor_id IS NOT OLD.attempt_actor_id
      OR NEW.attempt_practitioner_role_id IS NOT OLD.attempt_practitioner_role_id
      OR NEW.frozen_acting_context_json IS NOT OLD.frozen_acting_context_json
      OR NEW.frozen_expected_versions_json IS NOT OLD.frozen_expected_versions_json
    ))
  )
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_CHANGESET_GROUP: frozen fields cannot change after signing started');
END;

CREATE TRIGGER clinical_changeset_group_committed_terminal
BEFORE UPDATE OF status ON clinical_changeset_group
WHEN OLD.status IN ('committed', 'skipped', 'discarded') AND NEW.status != OLD.status
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_CHANGESET_GROUP: terminal status cannot change');
END;

CREATE TRIGGER clinical_changeset_group_discard_guard
BEFORE UPDATE OF status ON clinical_changeset_group
WHEN NEW.status = 'discarded' AND OLD.status NOT IN ('draft', 'failed', 'discarded')
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_CHANGESET_GROUP: only draft or failed groups may be discarded');
END;

CREATE TRIGGER clinical_changeset_group_reconciliation_exit
BEFORE UPDATE OF status ON clinical_changeset_group
WHEN OLD.status = 'ambiguous' AND NOT (
  NEW.status = 'ambiguous'
  OR (NEW.status = 'committed' AND NEW.reconciliation_state IS 'confirmed-applied')
  OR (NEW.status = 'failed' AND NEW.reconciliation_state IS 'confirmed-not-applied')
)
BEGIN
  SELECT RAISE(ABORT, 'RECONCILIATION_FROZEN: ambiguous groups leave only through a reconciliation verdict');
END;

CREATE TABLE clinical_directive_receipt (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  directive_id TEXT NOT NULL,
  changeset_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  patient_id TEXT NOT NULL,
  directive_kind TEXT NOT NULL CHECK (directive_kind IN ('investigation-batch', 'prescription-sheet', 'medication-conclusion')),
  authored_by_actor_id TEXT NOT NULL,
  authored_by_practitioner_role_id TEXT NOT NULL,
  structured_summary_json TEXT NOT NULL CHECK (json_valid(structured_summary_json)),
  copy_acknowledged_at TEXT,
  copy_acknowledged_by_actor_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, directive_id),
  UNIQUE (workspace_id, epoch, changeset_id, group_id),
  CHECK ((copy_acknowledged_at IS NULL) = (copy_acknowledged_by_actor_id IS NULL)),
  FOREIGN KEY (workspace_id, epoch, changeset_id, group_id)
    REFERENCES clinical_changeset_group (workspace_id, epoch, changeset_id, group_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, authored_by_actor_id)
    REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, authored_by_practitioner_role_id)
    REFERENCES practitioner_role_binding (workspace_id, practitioner_role_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, copy_acknowledged_by_actor_id)
    REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT
) STRICT;

CREATE TRIGGER clinical_directive_receipt_binding_guard
BEFORE INSERT ON clinical_directive_receipt
WHEN NOT EXISTS (
  SELECT 1 FROM clinical_changeset_group g
  WHERE g.workspace_id = NEW.workspace_id AND g.epoch = NEW.epoch
    AND g.changeset_id = NEW.changeset_id AND g.group_id = NEW.group_id
    AND g.execution_binding = 'structured-directive'
)
BEGIN
  SELECT RAISE(ABORT, 'DIRECTIVE_BINDING_MISMATCH: directive receipts only belong to structured-directive groups');
END;

CREATE INDEX clinical_directive_unacknowledged_idx
  ON clinical_directive_receipt (workspace_id, epoch, authored_by_practitioner_role_id, created_at)
  WHERE copy_acknowledged_at IS NULL;
