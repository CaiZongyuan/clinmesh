-- 0187 回填时未区分工作区模式，移除 live 中误置的仿真系统主体。
DELETE FROM workspace_actor
WHERE kind = 'system'
  AND actor_id IN ('system:simulation-registrar', 'system:simulation-triage', 'system:simulation-cashier')
  AND workspace_id IN (SELECT workspace_id FROM workspace WHERE world_mode = 'live');
