CREATE TABLE patient_document (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  patient_id TEXT NOT NULL,
  registration_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  object_id TEXT NOT NULL UNIQUE,
  digest TEXT NOT NULL,
  media_type TEXT NOT NULL CHECK(media_type IN ('image/jpeg','application/pdf')),
  size INTEGER NOT NULL CHECK(size > 0),
  uploaded_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  supplements TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(workspace_id,epoch,document_id),
  FOREIGN KEY(workspace_id,epoch,supplements) REFERENCES patient_document(workspace_id,epoch,document_id)
) STRICT;
CREATE INDEX patient_document_subject ON patient_document(workspace_id,epoch,patient_id,registration_id);
CREATE INDEX patient_document_session ON patient_document(session_id);
