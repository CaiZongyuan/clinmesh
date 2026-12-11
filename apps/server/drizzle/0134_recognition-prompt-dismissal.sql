CREATE TABLE clinical_prompt_card_dismissal_v2 (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  subject_kind TEXT NOT NULL CHECK(subject_kind IN ('outpatient', 'inpatient')),
  subject_id TEXT NOT NULL,
  card_id TEXT NOT NULL CHECK(length(trim(card_id)) > 0),
  pack_id TEXT,
  reason_code TEXT NOT NULL CHECK(reason_code IN ('documented-contraindication', 'external-result-verified', 'result-pending-follow-up', 'patient-informed-refusal', 'clinical-judgement', 'emergency-care', 'recognition-ignored')),
  note TEXT NOT NULL CHECK(length(trim(note)) > 0),
  actor_id TEXT NOT NULL,
  dismissed_at TEXT NOT NULL,
  audit_id TEXT NOT NULL,
  PRIMARY KEY(workspace_id, epoch, subject_kind, subject_id, card_id)
) STRICT;

INSERT INTO clinical_prompt_card_dismissal_v2 (workspace_id, epoch, subject_kind, subject_id, card_id, pack_id, reason_code, note, actor_id, dismissed_at, audit_id)
SELECT workspace_id, epoch, subject_kind, subject_id, card_id, pack_id, reason_code, note, actor_id, dismissed_at, audit_id
FROM clinical_prompt_card_dismissal;

DROP TABLE clinical_prompt_card_dismissal;
ALTER TABLE clinical_prompt_card_dismissal_v2 RENAME TO clinical_prompt_card_dismissal;
