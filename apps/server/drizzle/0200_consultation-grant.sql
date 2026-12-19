ALTER TABLE agent_capability_grant ADD COLUMN consultation_encounter_id TEXT;
CREATE INDEX agent_consultation_grant_idx ON agent_capability_grant
  (workspace_id, epoch, consultation_encounter_id, created_by_actor_id, practitioner_role_id)
  WHERE revoked_at IS NULL AND consultation_encounter_id IS NOT NULL;
ALTER TABLE consultation_turn ADD COLUMN assistant_grant_id TEXT;

-- 内置临床助手已由工作区初始化注册，沿用其主体及启停状态。
DROP TRIGGER agent_client_actor_insert;
CREATE TRIGGER agent_client_actor_insert
AFTER INSERT ON agent_client
WHEN NEW.actor_id <> 'actor-clinician-assistant'
BEGIN
  INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
  VALUES (NEW.workspace_id, NEW.actor_id, 'agent', NEW.status, NEW.created_at);
END;
