DROP INDEX IF EXISTS prescription_active_case_idx;

ALTER TABLE prescription
  ADD COLUMN prescription_category TEXT NOT NULL DEFAULT 'western-or-patent'
  CHECK (prescription_category IN ('western-or-patent', 'external', 'herbal-decoction'));

ALTER TABLE prescription
  ADD COLUMN batch_id TEXT CHECK (batch_id IS NULL OR length(trim(batch_id)) > 0);

ALTER TABLE prescription
  ADD COLUMN batch_sequence INTEGER NOT NULL DEFAULT 1
  CHECK (batch_sequence > 0);

ALTER TABLE prescription
  ADD COLUMN batch_total INTEGER NOT NULL DEFAULT 1
  CHECK (batch_total > 0);

UPDATE prescription
SET prescription_category = CASE
    WHEN EXISTS (
      SELECT 1 FROM prescription_item AS pi
      WHERE pi.workspace_id = prescription.workspace_id
        AND pi.epoch = prescription.epoch
        AND pi.prescription_id = prescription.prescription_id
    ) AND NOT EXISTS (
      SELECT 1 FROM prescription_item AS pi
      WHERE pi.workspace_id = prescription.workspace_id
        AND pi.epoch = prescription.epoch
        AND pi.prescription_id = prescription.prescription_id
        AND json_extract(pi.medication_snapshot_json, '$.genericName') IS NULL
    ) THEN 'external'
    ELSE 'western-or-patent'
  END,
  batch_id = COALESCE(batch_id, prescription_id);

CREATE INDEX prescription_case_status_idx
  ON prescription (workspace_id, epoch, case_id, status);
