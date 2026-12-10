ALTER TABLE diagnosis_entry ADD COLUMN verification_status TEXT NOT NULL
  CHECK (verification_status IN ('unconfirmed', 'provisional', 'confirmed', 'refuted'));
