CREATE TABLE patient_channel_consent (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  patient_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','consented','opted-out','death-closed')),
  basis TEXT CHECK(basis IS NULL OR length(trim(basis)) > 0),
  version INTEGER NOT NULL CHECK(version > 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id, epoch, patient_id),
  FOREIGN KEY(workspace_id, epoch) REFERENCES workspace_epoch(workspace_id, epoch),
  CHECK(status <> 'consented' OR basis IS NOT NULL)
) STRICT;

WITH principals(actor_id) AS (
  VALUES ('actor-previsit-intake-system'), ('system:followup'), ('system:patient-channel')
)
INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
SELECT workspace_id, actor_id, 'system', 'active', created_at
FROM workspace CROSS JOIN principals WHERE true
ON CONFLICT (workspace_id, actor_id) DO NOTHING;
