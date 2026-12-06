-- ClinMesh M8 Clinical Human-Agent Collaboration Benchmark & Controlled Skill Regression (L3 module: case-simulation)
-- Stores headless 3-arm benchmark runs (doctor-only vs doctor-plus-agent vs agent-only), per-arm aggregated metrics,
-- and controlled Skill / Harness patches gated by regression exams and explicit human approval.
-- Strictly owned by `case-simulation` in `apps/server/src/kernel/table-ownership.ts`.

CREATE TABLE IF NOT EXISTS clinical_benchmark_run (
  id TEXT NOT NULL CHECK (length(trim(id)) > 0),
  workspace_id TEXT NOT NULL CHECK (length(trim(workspace_id)) > 0),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  description TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('completed', 'failed')),
  frozen_case_packs_json TEXT NOT NULL CHECK (json_valid(frozen_case_packs_json)),
  comparison_summary_json TEXT NOT NULL CHECK (json_valid(comparison_summary_json)),
  created_by TEXT NOT NULL CHECK (length(trim(created_by)) > 0),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  PRIMARY KEY (workspace_id, id)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_clinical_benchmark_run_workspace_created
  ON clinical_benchmark_run (workspace_id, created_at DESC, id ASC);

CREATE TABLE IF NOT EXISTS clinical_benchmark_arm_result (
  id TEXT NOT NULL CHECK (length(trim(id)) > 0),
  workspace_id TEXT NOT NULL CHECK (length(trim(workspace_id)) > 0),
  run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
  arm TEXT NOT NULL CHECK (arm IN ('doctor-only', 'doctor-plus-agent', 'agent-only')),
  case_count INTEGER NOT NULL CHECK (case_count >= 0),
  completion_rate REAL NOT NULL CHECK (completion_rate >= 0.0 AND completion_rate <= 1.0),
  omission_rate REAL NOT NULL CHECK (omission_rate >= 0.0 AND omission_rate <= 1.0),
  unnecessary_action_rate REAL NOT NULL CHECK (unnecessary_action_rate >= 0.0 AND unnecessary_action_rate <= 1.0),
  mean_duration_seconds REAL NOT NULL CHECK (mean_duration_seconds >= 0.0),
  mean_human_edit_ratio REAL NOT NULL CHECK (mean_human_edit_ratio >= 0.0 AND mean_human_edit_ratio <= 1.0),
  safety_violation_count INTEGER NOT NULL CHECK (safety_violation_count >= 0),
  agent_output_score_mean REAL,
  metrics_json TEXT NOT NULL CHECK (json_valid(metrics_json)),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, run_id, arm),
  FOREIGN KEY (workspace_id, run_id)
    REFERENCES clinical_benchmark_run (workspace_id, id)
    ON DELETE CASCADE
) STRICT;

CREATE INDEX IF NOT EXISTS idx_clinical_benchmark_arm_result_run
  ON clinical_benchmark_arm_result (workspace_id, run_id, arm);

CREATE TABLE IF NOT EXISTS skill_regression_patch (
  id TEXT NOT NULL CHECK (length(trim(id)) > 0),
  workspace_id TEXT NOT NULL CHECK (length(trim(workspace_id)) > 0),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  target_kind TEXT NOT NULL CHECK (target_kind IN ('prompt-guidance', 'skill-template', 'tool-orchestration-hint', 'ui-workflow-hint')),
  target_path TEXT NOT NULL CHECK (length(trim(target_path)) > 0),
  patch_summary TEXT NOT NULL CHECK (length(trim(patch_summary)) > 0),
  patch_diff TEXT NOT NULL CHECK (length(trim(patch_diff)) > 0),
  baseline_run_id TEXT NOT NULL CHECK (length(trim(baseline_run_id)) > 0),
  regression_run_id TEXT,
  regression_status TEXT NOT NULL CHECK (regression_status IN ('pending', 'passed', 'failed')),
  regression_report_json TEXT CHECK (regression_report_json IS NULL OR json_valid(regression_report_json)),
  approval_status TEXT NOT NULL CHECK (approval_status IN ('draft', 'awaiting-human-approval', 'approved', 'rejected')),
  approved_by_actor_id TEXT,
  approval_note TEXT,
  approved_at TEXT,
  created_by TEXT NOT NULL CHECK (length(trim(created_by)) > 0),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, baseline_run_id)
    REFERENCES clinical_benchmark_run (workspace_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, regression_run_id)
    REFERENCES clinical_benchmark_run (workspace_id, id)
    ON DELETE RESTRICT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_skill_regression_patch_workspace_updated
  ON skill_regression_patch (workspace_id, updated_at DESC, id ASC);
