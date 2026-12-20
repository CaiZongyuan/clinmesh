-- identity：内置助手主体回填
INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
SELECT w.workspace_id, 'actor-clinician-assistant', 'agent', 'active', w.created_at
FROM workspace w
WHERE NOT EXISTS (
  SELECT 1 FROM workspace_actor a
  WHERE a.workspace_id = w.workspace_id AND a.actor_id = 'actor-clinician-assistant'
);
