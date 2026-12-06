-- ClinMesh Virtual Patient Engine (L3 module: case-simulation)
-- Stores structured 3-part Virtual Patient Cases (Clinical Backbone + CN Localization Overlay + Interactive & Truth Layer).
-- Strictly owned by `case-simulation` in `apps/server/src/kernel/table-ownership.ts`.
-- `nature` is constrained to ('simulated', 'mixed') so virtual patients can never masquerade as `observed` research data.

CREATE TABLE IF NOT EXISTS virtual_patient_case (
  workspace_id TEXT NOT NULL CHECK (length(trim(workspace_id)) > 0),
  id TEXT NOT NULL CHECK (length(trim(id)) > 0),
  origin TEXT NOT NULL CHECK (origin IN ('authored-synthetic', 'open-dataset', 'deidentified-real')),
  nature TEXT NOT NULL CHECK (nature IN ('simulated', 'mixed')),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  specialty_tags_json TEXT NOT NULL CHECK (json_valid(specialty_tags_json)),
  readiness TEXT NOT NULL CHECK (readiness IN ('draft', 'needs-review', 'ready')),
  coverage_score INTEGER NOT NULL CHECK (coverage_score >= 0 AND coverage_score <= 100),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  version INTEGER NOT NULL CHECK (version >= 1),
  created_by TEXT NOT NULL CHECK (length(trim(created_by)) > 0),
  updated_by TEXT NOT NULL CHECK (length(trim(updated_by)) > 0),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  PRIMARY KEY (workspace_id, id)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_virtual_patient_case_filters
  ON virtual_patient_case (workspace_id, origin, readiness, updated_at);
