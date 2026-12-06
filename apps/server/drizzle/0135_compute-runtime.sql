-- ClinMesh Unified Compute Runtime (L4 optional module: compute)
-- Workspace-scoped across Epochs: persistent Compute Job queue, attempts, leases, and trust profile config.

CREATE TABLE IF NOT EXISTS compute_job (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL CHECK (length(trim(workspace_id)) > 0),
  idempotency_key TEXT NOT NULL CHECK (length(trim(idempotency_key)) > 0),
  kind TEXT NOT NULL CHECK (kind IN ('ingestion', 'transformation', 'validation', 'analysis', 'document-parse', 'evaluation')),
  provider_kind TEXT NOT NULL CHECK (provider_kind IN ('trusted-sql', 'local-uv', 'container-isolated')),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  spec_json TEXT NOT NULL CHECK (json_valid(spec_json)),
  status TEXT NOT NULL CHECK (status IN ('draft', 'authorized', 'queued', 'starting', 'running', 'completed', 'failed', 'cancelled')),
  publish_status TEXT NOT NULL CHECK (publish_status IN ('unverified', 'verified', 'published', 'rejected')),
  verification_report_json TEXT CHECK (verification_report_json IS NULL OR json_valid(verification_report_json)),
  published_asset_refs_json TEXT CHECK (published_asset_refs_json IS NULL OR json_valid(published_asset_refs_json)),
  error_code TEXT,
  error_message TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE (workspace_id, idempotency_key)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_compute_job_workspace_created
  ON compute_job (workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_compute_job_status
  ON compute_job (status, updated_at DESC);

CREATE TABLE IF NOT EXISTS compute_job_attempt (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES compute_job(id) ON DELETE CASCADE,
  attempt_number INTEGER NOT NULL CHECK (attempt_number >= 1),
  provider_kind TEXT NOT NULL CHECK (provider_kind IN ('trusted-sql', 'local-uv', 'container-isolated')),
  status TEXT NOT NULL CHECK (status IN ('starting', 'running', 'completed', 'failed', 'cancelled')),
  pid INTEGER,
  exit_code INTEGER,
  work_dir TEXT NOT NULL,
  stdout_path TEXT,
  stderr_path TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  error_message TEXT,
  UNIQUE (job_id, attempt_number)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_compute_job_attempt_job
  ON compute_job_attempt (job_id, attempt_number DESC);

CREATE TABLE IF NOT EXISTS compute_job_lease (
  job_id TEXT PRIMARY KEY REFERENCES compute_job(id) ON DELETE CASCADE,
  lease_owner TEXT NOT NULL CHECK (length(trim(lease_owner)) > 0),
  lease_version INTEGER NOT NULL CHECK (lease_version >= 1),
  leased_until TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_compute_job_lease_until
  ON compute_job_lease (leased_until);

CREATE TABLE IF NOT EXISTS compute_provider_config (
  workspace_id TEXT PRIMARY KEY CHECK (length(trim(workspace_id)) > 0),
  trust_profile TEXT NOT NULL CHECK (trust_profile IN ('local-trusted', 'container-isolated')),
  uv_binary TEXT,
  container_runtime TEXT CHECK (container_runtime IS NULL OR container_runtime IN ('docker', 'podman')),
  updated_by TEXT,
  updated_at TEXT NOT NULL
) STRICT;
