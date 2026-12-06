-- ClinMesh Clinical Data Projections (L3 module: clinical-data)
-- 1. staged_draft_edit_diff: Epoch-scoped structured field-level human edits to Agent Staged Drafts.
-- 2. clinical_export_snapshot: Workspace-scoped immutable Patient Record Snapshot & Collaboration Trajectory index
--    that persists cleanly across Epoch resets.

CREATE TABLE IF NOT EXISTS staged_draft_edit_diff (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
  workspace_id TEXT NOT NULL CHECK (length(trim(workspace_id)) > 0),
  epoch TEXT NOT NULL CHECK (length(trim(epoch)) > 0),
  session_id TEXT,
  encounter_id TEXT,
  patient_id TEXT,
  target_kind TEXT NOT NULL CHECK (length(trim(target_kind)) > 0),
  actor_id TEXT NOT NULL CHECK (length(trim(actor_id)) > 0),
  initiator_id TEXT,
  command_id TEXT,
  field_diffs_json TEXT NOT NULL CHECK (json_valid(field_diffs_json)),
  agent_proposed_json TEXT NOT NULL CHECK (json_valid(agent_proposed_json)),
  human_edited_json TEXT NOT NULL CHECK (json_valid(human_edited_json)),
  final_committed_json TEXT CHECK (final_committed_json IS NULL OR json_valid(final_committed_json)),
  recorded_at TEXT NOT NULL CHECK (length(trim(recorded_at)) > 0)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_staged_draft_edit_diff_scope
  ON staged_draft_edit_diff (workspace_id, epoch, encounter_id, recorded_at);

CREATE TABLE IF NOT EXISTS clinical_export_snapshot (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
  workspace_id TEXT NOT NULL CHECK (length(trim(workspace_id)) > 0),
  export_kind TEXT NOT NULL CHECK (export_kind IN ('patient-record-snapshot', 'collaboration-trajectory')),
  asset_id TEXT NOT NULL CHECK (length(trim(asset_id)) > 0),
  asset_version TEXT NOT NULL CHECK (length(trim(asset_version)) > 0),
  source_epoch TEXT NOT NULL CHECK (length(trim(source_epoch)) > 0),
  patient_id TEXT,
  encounter_id TEXT,
  run_id TEXT,
  linked_record_asset_id TEXT,
  linked_record_version TEXT,
  blob_key TEXT NOT NULL CHECK (length(trim(blob_key)) > 0),
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  summary_json TEXT NOT NULL CHECK (json_valid(summary_json)),
  created_by TEXT NOT NULL CHECK (length(trim(created_by)) > 0),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_clinical_export_snapshot_workspace
  ON clinical_export_snapshot (workspace_id, export_kind, created_at);
