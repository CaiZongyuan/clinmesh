-- ClinMesh Agent-native Application Platform (L4 optional module: applications)
-- Workspace-scoped application definitions, version history, compiled sandbox bundles, and non-PHI telemetry.
-- Persists across Epoch resets while runtime analytical queries strictly bind to active Workspace + Epoch + Actor.

CREATE TABLE IF NOT EXISTS app_definition (
  app_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  subtitle TEXT,
  description TEXT NOT NULL DEFAULT '',
  specialty TEXT NOT NULL DEFAULT 'general',
  tags_json TEXT NOT NULL DEFAULT '[]',
  runtime_mode TEXT NOT NULL DEFAULT 'host-native',
  share_scope TEXT NOT NULL DEFAULT 'personal',
  owner_actor_id TEXT NOT NULL,
  allowed_roles_json TEXT NOT NULL DEFAULT '[]',
  forked_from_app_id TEXT,
  published_version_number INTEGER NOT NULL DEFAULT 0,
  latest_version_number INTEGER NOT NULL DEFAULT 1,
  deleted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, slug)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_app_definition_workspace
  ON app_definition (workspace_id, deleted, share_scope, updated_at DESC);

CREATE TABLE IF NOT EXISTS app_version (
  version_id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  version_number INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  change_summary TEXT NOT NULL DEFAULT '',
  manifest_json TEXT NOT NULL,
  source_files_json TEXT NOT NULL DEFAULT '{}',
  compiled_bundle_html TEXT,
  content_hash TEXT NOT NULL,
  authored_by_actor_id TEXT NOT NULL,
  authored_by_kind TEXT NOT NULL DEFAULT 'human',
  created_at TEXT NOT NULL,
  published_at TEXT,
  UNIQUE (app_id, version_number),
  FOREIGN KEY (app_id) REFERENCES app_definition (app_id) ON DELETE CASCADE
) STRICT;

CREATE INDEX IF NOT EXISTS idx_app_version_lookup
  ON app_version (app_id, version_number DESC);

CREATE TABLE IF NOT EXISTS app_telemetry_event (
  event_id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  version_number INTEGER NOT NULL DEFAULT 0,
  event_kind TEXT NOT NULL,
  duration_ms REAL,
  error_code TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_app_telemetry_app
  ON app_telemetry_event (workspace_id, app_id, created_at DESC);
