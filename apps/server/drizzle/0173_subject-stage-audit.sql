ALTER TABLE disease_pack_stage_audit RENAME TO disease_pack_stage_audit_legacy;

CREATE TABLE disease_pack_stage_audit (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  audit_id TEXT NOT NULL,
  subject_kind TEXT NOT NULL CHECK(subject_kind IN ('outpatient', 'inpatient', 'patient', 'care-plan', 'diagnostic-closure')),
  subject_id TEXT NOT NULL,
  pack_id TEXT NOT NULL CHECK(length(trim(pack_id)) > 0),
  from_stage_id TEXT,
  to_stage_id TEXT NOT NULL CHECK(length(trim(to_stage_id)) > 0),
  recorded_by_actor_id TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id, epoch, audit_id)
) STRICT;

INSERT INTO disease_pack_stage_audit
  SELECT workspace_id, epoch, audit_id, subject_kind, subject_id, pack_id,
    from_stage_id, to_stage_id, recorded_by_actor_id, recorded_at
  FROM disease_pack_stage_audit_legacy;
DROP TABLE disease_pack_stage_audit_legacy;

CREATE INDEX disease_pack_stage_audit_lookup
  ON disease_pack_stage_audit(workspace_id, epoch, subject_kind, subject_id, pack_id, recorded_at DESC);
