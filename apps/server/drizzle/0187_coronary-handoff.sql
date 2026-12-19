CREATE TABLE coronary_handoff (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  scenario_run_id TEXT NOT NULL,
  case_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  participation TEXT NOT NULL CHECK(participation IN ('ai', 'human')),
  mode TEXT NOT NULL CHECK(mode IN ('automatic', 'manual')),
  payment TEXT NOT NULL DEFAULT 'success' CHECK(payment IN ('success','ambiguous','decline')),
  stage TEXT NOT NULL CHECK(stage IN ('registration','triage','doctor','payment','unknown','declined','diagnostics','blocked','finished','ended')),
  PRIMARY KEY(workspace_id, epoch, case_id),
  FOREIGN KEY(workspace_id, epoch) REFERENCES workspace_epoch(workspace_id, epoch)
) STRICT;

WITH principals(actor_id) AS (
  VALUES ('system:simulation-registrar'), ('system:simulation-triage'), ('system:simulation-cashier')
)
INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
SELECT workspace_id, actor_id, 'system', 'active', created_at
FROM workspace CROSS JOIN principals WHERE true
ON CONFLICT (workspace_id, actor_id) DO NOTHING;
