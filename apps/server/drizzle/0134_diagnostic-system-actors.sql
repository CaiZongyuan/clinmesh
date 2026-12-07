INSERT OR IGNORE INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
SELECT workspace_id, 'actor-lis-system', 'system', 'active', created_at
FROM workspace;

INSERT OR IGNORE INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
SELECT workspace_id, 'actor-ris-system', 'system', 'active', created_at
FROM workspace;

INSERT OR IGNORE INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
SELECT workspace_id, 'actor-pathology-system', 'system', 'active', created_at
FROM workspace;
