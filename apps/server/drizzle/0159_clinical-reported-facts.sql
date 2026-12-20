CREATE TABLE clinical_reported_fact (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  reported_fact_id TEXT NOT NULL CHECK (length(trim(reported_fact_id)) > 0),
  patient_id TEXT NOT NULL CHECK (length(trim(patient_id)) > 0),
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('outpatient', 'inpatient', 'patient', 'care-plan', 'diagnostic-closure')),
  subject_id TEXT NOT NULL CHECK (length(trim(subject_id)) > 0),
  source_system_id TEXT NOT NULL CHECK (source_system_id IN (
    'clinmesh-previsit-intake', 'clinmesh-ambient-scribe',
    'clinmesh-followup-reply', 'clinmesh-external-manual-entry'
  )),
  category TEXT NOT NULL CHECK (category IN (
    'diagnosis', 'allergy', 'laboratory', 'examination', 'vital-sign',
    'medication', 'procedure', 'bedside-questionnaire'
  )),
  item_code TEXT NOT NULL CHECK (length(trim(item_code)) > 0),
  item_system TEXT NOT NULL CHECK (length(trim(item_system)) > 0),
  item_display TEXT NOT NULL CHECK (length(trim(item_display)) > 0),
  presence TEXT NOT NULL CHECK (presence IN ('present', 'absent', 'not-asked', 'unknown')),
  value_json TEXT NOT NULL CHECK (
    json_valid(value_json) AND json_type(value_json) = 'object'
    AND json_type(value_json, '$.rawText') IS 'text'
    AND json_type(value_json, '$.normalizedValue') IS NOT NULL
  ),
  institution_scope TEXT NOT NULL CHECK (institution_scope IN ('local', 'external')),
  source_reference TEXT NOT NULL CHECK (length(trim(source_reference)) > 0),
  source_version TEXT NOT NULL CHECK (length(trim(source_version)) > 0),
  source_item_key TEXT NOT NULL CHECK (length(trim(source_item_key)) > 0),
  supersedes_reported_fact_id TEXT,
  effective_at TEXT NOT NULL CHECK (julianday(effective_at) IS NOT NULL AND effective_at GLOB '????-??-??T??:??:??.???Z'),
  registered_by_actor_id TEXT NOT NULL,
  registered_at TEXT NOT NULL CHECK (julianday(registered_at) IS NOT NULL AND registered_at GLOB '????-??-??T??:??:??.???Z'),
  PRIMARY KEY (workspace_id, epoch, reported_fact_id),
  UNIQUE (workspace_id, epoch, patient_id, reported_fact_id),
  UNIQUE (workspace_id, epoch, source_system_id, source_reference, source_version, source_item_key),
  CHECK (subject_kind != 'patient' OR subject_id = patient_id),
  CHECK (presence NOT IN ('unknown', 'not-asked') OR json_type(value_json, '$.normalizedValue') IS 'null'),
  CHECK (source_system_id != 'clinmesh-external-manual-entry' OR institution_scope = 'external'),
  CHECK (supersedes_reported_fact_id IS NULL OR supersedes_reported_fact_id != reported_fact_id),
  FOREIGN KEY (workspace_id, epoch)
    REFERENCES workspace_epoch (workspace_id, epoch) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, registered_by_actor_id)
    REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, epoch, patient_id, supersedes_reported_fact_id)
    REFERENCES clinical_reported_fact (workspace_id, epoch, patient_id, reported_fact_id) ON DELETE RESTRICT
) STRICT;
CREATE UNIQUE INDEX clinical_reported_fact_supersedes_idx
  ON clinical_reported_fact (workspace_id, epoch, supersedes_reported_fact_id)
  WHERE supersedes_reported_fact_id IS NOT NULL;
CREATE INDEX clinical_reported_fact_patient_idx
  ON clinical_reported_fact (workspace_id, epoch, patient_id, effective_at, registered_at);
CREATE INDEX clinical_reported_fact_subject_idx
  ON clinical_reported_fact (workspace_id, epoch, subject_kind, subject_id, registered_at);

CREATE TABLE clinical_fact_verification_next (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  verification_id TEXT NOT NULL,
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('outpatient', 'inpatient', 'patient', 'care-plan', 'diagnostic-closure')),
  subject_id TEXT NOT NULL,
  patient_id TEXT NOT NULL,
  fact_id TEXT NOT NULL,
  item_code TEXT NOT NULL,
  source_reference TEXT NOT NULL,
  source_version TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('verified', 'rejected')),
  note TEXT,
  actor_id TEXT NOT NULL,
  practitioner_id TEXT,
  practitioner_role_id TEXT,
  verified_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, verification_id),
  UNIQUE (workspace_id, epoch, subject_kind, subject_id, verification_id)
) STRICT;
INSERT INTO clinical_fact_verification_next SELECT * FROM clinical_fact_verification;
DROP TABLE clinical_fact_verification;
ALTER TABLE clinical_fact_verification_next RENAME TO clinical_fact_verification;
CREATE INDEX clinical_fact_verification_subject_idx
  ON clinical_fact_verification (workspace_id, epoch, subject_kind, subject_id, fact_id, verified_at);
CREATE INDEX clinical_fact_verification_patient_idx
  ON clinical_fact_verification (workspace_id, epoch, patient_id, fact_id, verified_at);
