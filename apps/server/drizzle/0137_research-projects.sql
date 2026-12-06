-- ClinMesh Research Studio, Research Bundles & Experimental Model Registry (L4 optional module: research, Phase 2)
-- All tables are workspace-scoped, persist across Epoch resets, and remain strictly isolated
-- from clinical rules, patient operational records, and hidden Case Truth.

CREATE TABLE IF NOT EXISTS research_project (
  id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  study_design TEXT NOT NULL CHECK(study_design IN (
    'cross-sectional-survey',
    'retrospective-cohort',
    'diagnostic-accuracy',
    'prediction-model',
    'meta-analysis',
    'exploratory'
  )),
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN (
    'draft',
    'feasible',
    'in-progress',
    'verified',
    'archived'
  )),
  protocol_json TEXT NOT NULL CHECK(json_valid(protocol_json)),
  feasibility_json TEXT CHECK(feasibility_json IS NULL OR json_valid(feasibility_json)),
  clinical_firewall_notice TEXT NOT NULL DEFAULT 'exploratory-research-only' CHECK(clinical_firewall_notice = 'exploratory-research-only'),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_research_project_workspace_updated
  ON research_project (workspace_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS research_experiment (
  id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  experiment_number INTEGER NOT NULL CHECK(experiment_number >= 1),
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN (
    'draft',
    'running',
    'failed-verification',
    'verified',
    'bundled'
  )),
  dataset_lock_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(dataset_lock_json)),
  analysis_script TEXT NOT NULL DEFAULT '',
  pyproject_toml TEXT NOT NULL DEFAULT '',
  uv_lock TEXT NOT NULL DEFAULT '',
  compute_job_id TEXT,
  outputs_json TEXT CHECK(outputs_json IS NULL OR json_valid(outputs_json)),
  verification_json TEXT CHECK(verification_json IS NULL OR json_valid(verification_json)),
  bundle_asset_id TEXT,
  bundle_version TEXT,
  bundle_blob_key TEXT,
  bundle_sha256 TEXT,
  reproducibility_hash TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, project_id, experiment_number),
  FOREIGN KEY (workspace_id, project_id) REFERENCES research_project (workspace_id, id) ON DELETE CASCADE
) STRICT;

CREATE INDEX IF NOT EXISTS idx_research_experiment_project
  ON research_experiment (workspace_id, project_id, experiment_number DESC);

CREATE INDEX IF NOT EXISTS idx_research_experiment_bundle
  ON research_experiment (bundle_asset_id, bundle_version)
  WHERE bundle_asset_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS research_model_registry (
  id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  experiment_id TEXT NOT NULL,
  model_name TEXT NOT NULL,
  version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'experimental' CHECK(status IN ('experimental', 'candidate', 'archived')),
  manifest_json TEXT NOT NULL CHECK(json_valid(manifest_json)),
  artifact_sha256 TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, model_name, version),
  FOREIGN KEY (workspace_id, project_id) REFERENCES research_project (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, experiment_id) REFERENCES research_experiment (workspace_id, id) ON DELETE CASCADE
) STRICT;

CREATE INDEX IF NOT EXISTS idx_research_model_registry_project
  ON research_model_registry (workspace_id, project_id, updated_at DESC);
