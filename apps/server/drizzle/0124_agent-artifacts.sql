CREATE TABLE IF NOT EXISTS agent_artifacts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  role_code TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  encounter_id TEXT,
  case_id TEXT,
  patient_id TEXT,
  originating_session_id TEXT NOT NULL,
  originating_call_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('html', 'svg', 'markdown', 'code')),
  title TEXT NOT NULL,
  current_version_id TEXT NOT NULL,
  current_revision INTEGER NOT NULL CHECK (current_revision >= 1),
  runtime_version TEXT NOT NULL,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_artifacts_origin_unique
  ON agent_artifacts (workspace_id, epoch, originating_session_id, originating_call_id)
  WHERE originating_call_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_agent_artifacts_scope_updated
  ON agent_artifacts (workspace_id, epoch, role_code, encounter_id, case_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS agent_artifact_versions (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES agent_artifacts(id),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  parent_version_id TEXT,
  restored_from_version_id TEXT,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  language TEXT,
  runtime_version TEXT NOT NULL,
  sources_json TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  content_bytes INTEGER NOT NULL CHECK (content_bytes >= 0),
  actor_id TEXT NOT NULL,
  source_session_id TEXT,
  idempotency_scope TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (artifact_id, revision),
  UNIQUE (idempotency_scope, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_agent_artifact_versions_artifact
  ON agent_artifact_versions (artifact_id, revision DESC);
