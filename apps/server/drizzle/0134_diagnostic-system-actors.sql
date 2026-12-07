INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
SELECT workspace_id, 'actor-lis-system', 'system', 'active', created_at
FROM workspace
WHERE workspace_id IS NOT NULL
ON CONFLICT (workspace_id, actor_id) DO NOTHING;

INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
SELECT workspace_id, 'actor-ris-system', 'system', 'active', created_at
FROM workspace
WHERE workspace_id IS NOT NULL
ON CONFLICT (workspace_id, actor_id) DO NOTHING;

INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
SELECT workspace_id, 'actor-pathology-system', 'system', 'active', created_at
FROM workspace
WHERE workspace_id IS NOT NULL
ON CONFLICT (workspace_id, actor_id) DO NOTHING;
