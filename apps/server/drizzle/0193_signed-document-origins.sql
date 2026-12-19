ALTER TABLE signed_clinical_document ADD COLUMN origin_snapshot_json TEXT
  CHECK (origin_snapshot_json IS NULL OR json_valid(origin_snapshot_json));

CREATE TRIGGER immutable_signed_document_origins
BEFORE UPDATE OF origin_snapshot_json ON signed_clinical_document
WHEN NEW.origin_snapshot_json IS NOT OLD.origin_snapshot_json
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_SIGNED_DOCUMENT_ORIGINS');
END;
