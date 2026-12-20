CREATE TABLE patient_pack_binding (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  binding_id TEXT NOT NULL CHECK (length(trim(binding_id)) > 0),
  binding_kind TEXT NOT NULL CHECK (binding_kind IN ('enrollment', 'subject')),
  patient_resource_type TEXT NOT NULL DEFAULT 'Patient' CHECK (patient_resource_type = 'Patient'),
  patient_id TEXT NOT NULL CHECK (length(trim(patient_id)) > 0),
  pack_id TEXT NOT NULL CHECK (length(trim(pack_id)) BETWEEN 1 AND 64),
  subject_kind TEXT CHECK (subject_kind IS NULL OR subject_kind IN ('outpatient', 'inpatient', 'patient', 'care-plan', 'diagnostic-closure')),
  subject_id TEXT CHECK (subject_id IS NULL OR length(trim(subject_id)) > 0),
  pack_version TEXT,
  status TEXT NOT NULL CHECK (status IN ('suggested', 'active', 'exited', 'adopted', 'disabled')),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('specialist-visit', 'hospital-enrollment', 'confirmed-diagnosis', 'performed-procedure', 'trigger-suggestion', 'clinician-confirm', 'legacy-subject')),
  evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json) AND json_type(evidence_json) = 'array'),
  decision_choices_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(decision_choices_json) AND json_type(decision_choices_json) = 'object'),
  review_json TEXT CHECK (review_json IS NULL OR (json_valid(review_json) AND json_type(review_json) = 'object')),
  legacy_provenance_json TEXT CHECK (legacy_provenance_json IS NULL OR (json_valid(legacy_provenance_json) AND json_type(legacy_provenance_json) = 'object')),
  revision INTEGER NOT NULL CHECK (revision > 0),
  activated_at TEXT CHECK (activated_at IS NULL OR (julianday(activated_at) IS NOT NULL AND activated_at GLOB '????-??-??T??:??:??.???Z')),
  activated_by_actor_id TEXT,
  exited_at TEXT CHECK (exited_at IS NULL OR (julianday(exited_at) IS NOT NULL AND exited_at GLOB '????-??-??T??:??:??.???Z')),
  exited_by_actor_id TEXT,
  exit_reason TEXT CHECK (exit_reason IS NULL OR length(trim(exit_reason)) BETWEEN 1 AND 1000),
  affected_plans_json TEXT CHECK (affected_plans_json IS NULL OR (json_valid(affected_plans_json) AND json_type(affected_plans_json) = 'array')),
  created_by_actor_id TEXT NOT NULL,
  updated_by_actor_id TEXT NOT NULL,
  created_at TEXT NOT NULL CHECK (julianday(created_at) IS NOT NULL AND created_at GLOB '????-??-??T??:??:??.???Z'),
  updated_at TEXT NOT NULL CHECK (julianday(updated_at) IS NOT NULL AND updated_at GLOB '????-??-??T??:??:??.???Z'),
  PRIMARY KEY (workspace_id, epoch, binding_id),
  CHECK (
    (binding_kind = 'enrollment' AND subject_kind IS NULL AND subject_id IS NULL
      AND pack_version IS NULL AND status IN ('suggested', 'active', 'exited')
      AND decision_choices_json = '{}')
    OR
    (binding_kind = 'subject' AND subject_kind IS NOT NULL AND subject_id IS NOT NULL
      AND pack_version IS NOT NULL AND status IN ('suggested', 'adopted', 'disabled')
      AND activated_at IS NULL AND activated_by_actor_id IS NULL
      AND exited_at IS NULL AND exited_by_actor_id IS NULL AND exit_reason IS NULL AND affected_plans_json IS NULL)
  ),
  CHECK (binding_kind <> 'subject' OR subject_kind <> 'patient' OR subject_id = patient_id),
  CHECK ((activated_at IS NULL) = (activated_by_actor_id IS NULL)),
  CHECK (binding_kind <> 'enrollment' OR (status = 'suggested' AND activated_at IS NULL) OR (status IN ('active', 'exited') AND activated_at IS NOT NULL)),
  CHECK ((status = 'exited') = (exited_at IS NOT NULL)),
  CHECK ((status = 'exited') = (exited_by_actor_id IS NOT NULL)),
  CHECK ((status = 'exited') = (exit_reason IS NOT NULL)),
  CHECK ((status = 'exited') = (affected_plans_json IS NOT NULL)),
  CHECK (created_at <= updated_at),
  CHECK (exited_at IS NULL OR activated_at <= exited_at),
  FOREIGN KEY (workspace_id, epoch) REFERENCES workspace_epoch (workspace_id, epoch) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, epoch, patient_resource_type, patient_id)
    REFERENCES fhir_resource (workspace_id, epoch, resource_type, resource_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, pack_id, pack_version)
    REFERENCES disease_pack_version (workspace_id, pack_id, pack_version) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, created_by_actor_id) REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, updated_by_actor_id) REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, activated_by_actor_id) REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, exited_by_actor_id) REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX patient_pack_binding_enrollment_unique
  ON patient_pack_binding (workspace_id, epoch, patient_id, pack_id) WHERE binding_kind = 'enrollment';
CREATE UNIQUE INDEX patient_pack_binding_subject_unique
  ON patient_pack_binding (workspace_id, epoch, subject_kind, subject_id, pack_id) WHERE binding_kind = 'subject';
CREATE INDEX patient_pack_binding_patient_idx
  ON patient_pack_binding (workspace_id, epoch, patient_id, binding_kind, status, pack_id);
CREATE INDEX patient_pack_binding_review_idx
  ON patient_pack_binding (workspace_id, epoch, updated_at, binding_id) WHERE review_json IS NOT NULL;

CREATE TRIGGER patient_pack_binding_update_guard
BEFORE UPDATE ON patient_pack_binding
BEGIN
  SELECT CASE WHEN NEW.workspace_id <> OLD.workspace_id OR NEW.epoch <> OLD.epoch
    OR NEW.binding_id <> OLD.binding_id OR NEW.binding_kind <> OLD.binding_kind
    OR NEW.patient_id <> OLD.patient_id OR NEW.pack_id <> OLD.pack_id
    OR NEW.subject_kind IS NOT OLD.subject_kind OR NEW.subject_id IS NOT OLD.subject_id
    OR NEW.created_at <> OLD.created_at OR NEW.created_by_actor_id <> OLD.created_by_actor_id
    OR NEW.revision <> OLD.revision + 1
    THEN RAISE(ABORT, 'PACK_BINDING_REV_CONFLICT') END;
END;
