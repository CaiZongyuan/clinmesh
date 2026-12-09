-- agent-runtime：模型用量按功能标签配额、优先级与并发上限（表重建，登记重建清单）
CREATE TABLE model_usage_control_next (
  scope_id TEXT PRIMARY KEY,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('deployment', 'workspace', 'feature')),
  workspace_id TEXT,
  feature TEXT CHECK (feature IS NULL OR length(feature) BETWEEN 1 AND 64),
  priority TEXT CHECK (priority IN ('interactive', 'background')),
  concurrency_limit INTEGER CHECK (concurrency_limit BETWEEN 1 AND 1024),
  background_share_percent INTEGER CHECK (background_share_percent BETWEEN 0 AND 100),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  request_limit INTEGER CHECK (request_limit >= 0),
  automatic_retries INTEGER NOT NULL DEFAULT 1 CHECK (automatic_retries IN (0, 1)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  requests_started_at TEXT,
  used INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0),
  reserved INTEGER NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  CHECK (
    (scope_kind = 'deployment' AND scope_id = 'deployment'
      AND workspace_id IS NULL AND feature IS NULL AND priority IS NULL
      AND concurrency_limit IS NULL AND background_share_percent IS NOT NULL)
    OR (scope_kind = 'workspace' AND workspace_id IS NOT NULL
      AND scope_id = 'workspace:' || workspace_id
      AND feature IS NULL AND priority IS NULL
      AND concurrency_limit IS NULL AND background_share_percent IS NOT NULL)
    OR (scope_kind = 'feature' AND workspace_id IS NOT NULL AND feature IS NOT NULL
      AND scope_id = 'feature:' || workspace_id || ':' || feature
      AND priority IS NOT NULL AND background_share_percent IS NULL)
  )
) STRICT;

INSERT INTO model_usage_control_next (
  scope_id, scope_kind, workspace_id, feature, priority, concurrency_limit, background_share_percent,
  enabled, request_limit, automatic_retries, version, requests_started_at, used, reserved
)
SELECT
  scope_id,
  CASE WHEN scope_id = 'deployment' THEN 'deployment' ELSE 'workspace' END,
  CASE WHEN scope_id = 'deployment' THEN NULL ELSE substr(scope_id, length('workspace:') + 1) END,
  NULL, NULL, NULL, 50,
  enabled, request_limit, automatic_retries, version, requests_started_at, used, reserved
FROM model_usage_control;

DROP TABLE model_usage_control;
ALTER TABLE model_usage_control_next RENAME TO model_usage_control;
CREATE UNIQUE INDEX model_usage_control_feature_scope
  ON model_usage_control(workspace_id, feature) WHERE scope_kind = 'feature';

CREATE TABLE model_usage_control_rejection_next (
  workspace_id TEXT PRIMARY KEY REFERENCES workspace(workspace_id),
  code TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('workspace', 'deployment', 'feature')),
  feature TEXT CHECK (feature IS NULL OR length(feature) BETWEEN 1 AND 64),
  rejected_at TEXT NOT NULL,
  dimension TEXT CHECK (dimension IN ('requests', 'tokens', 'cny', 'concurrency')),
  remaining REAL CHECK (remaining >= 0),
  required REAL CHECK (required >= 0),
  CHECK (scope <> 'feature' OR feature IS NOT NULL)
) STRICT;

INSERT INTO model_usage_control_rejection_next (
  workspace_id, code, scope, feature, rejected_at, dimension, remaining, required
)
SELECT workspace_id, code, scope, NULL, rejected_at, dimension, remaining, required
FROM model_usage_control_rejection;

DROP TABLE model_usage_control_rejection;
ALTER TABLE model_usage_control_rejection_next RENAME TO model_usage_control_rejection;

CREATE INDEX model_usage_attempt_in_flight_feature
  ON model_usage_attempt(workspace_id, feature) WHERE status = 'in-flight';
