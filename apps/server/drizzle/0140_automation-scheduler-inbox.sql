-- M3: Unified durable Automation engine (Schedules, Coordinated Tasks, Actor Inbox, Webhooks)
-- Owned by `automation` (L3)

CREATE TABLE IF NOT EXISTS automation_schedule (
  schedule_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  created_by_actor_id TEXT NOT NULL,
  created_by_role_code TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  category TEXT NOT NULL DEFAULT 'custom',
  cadence_json TEXT NOT NULL,
  action_json TEXT NOT NULL,
  miss_policy TEXT NOT NULL DEFAULT 'catch-up-once',
  until_at TEXT,
  max_runs INTEGER,
  run_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  next_run_at TEXT,
  last_run_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_automation_schedule_due
  ON automation_schedule (status, next_run_at);

CREATE INDEX IF NOT EXISTS idx_automation_schedule_workspace
  ON automation_schedule (workspace_id, created_by_actor_id, status);

CREATE TABLE IF NOT EXISTS automation_schedule_run (
  run_id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  run_index INTEGER NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'running',
  started_at TEXT NOT NULL,
  finished_at TEXT,
  summary TEXT,
  error_message TEXT,
  result_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE (schedule_id, run_index)
);

CREATE INDEX IF NOT EXISTS idx_automation_schedule_run_schedule
  ON automation_schedule_run (schedule_id, started_at DESC);

CREATE TABLE IF NOT EXISTS automation_task (
  task_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  kind TEXT NOT NULL DEFAULT 'generic',
  state TEXT NOT NULL DEFAULT 'ready',
  created_by_actor_id TEXT NOT NULL,
  assigned_actor_id TEXT,
  depends_on_task_ids_json TEXT NOT NULL DEFAULT '[]',
  lease_owner TEXT,
  lease_epoch INTEGER NOT NULL DEFAULT 0,
  lease_expires_at TEXT,
  approval_summary TEXT,
  approval_decision TEXT,
  approval_decided_by TEXT,
  approval_decided_at TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  result_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_automation_task_workspace_state
  ON automation_task (workspace_id, state, updated_at DESC);

CREATE TABLE IF NOT EXISTS automation_inbox_item (
  inbox_item_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'system',
  priority TEXT NOT NULL DEFAULT 'normal',
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'unread',
  snooze_until TEXT,
  target_route TEXT,
  target_entity_type TEXT,
  target_entity_id TEXT,
  related_task_id TEXT,
  dedupe_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_automation_inbox_dedupe
  ON automation_inbox_item (workspace_id, actor_id, dedupe_key)
  WHERE dedupe_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_automation_inbox_actor
  ON automation_inbox_item (workspace_id, actor_id, state, created_at DESC);

CREATE TABLE IF NOT EXISTS automation_webhook_channel (
  channel_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  created_by_actor_id TEXT NOT NULL,
  name TEXT NOT NULL,
  template TEXT NOT NULL DEFAULT 'generic-json',
  endpoint_host TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  subscribed_categories_json TEXT NOT NULL DEFAULT '["research-digest","retraction-alert","approval-request"]',
  last_delivered_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_automation_webhook_workspace
  ON automation_webhook_channel (workspace_id, enabled);

CREATE TABLE IF NOT EXISTS automation_notification_delivery (
  delivery_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  http_status INTEGER,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_automation_delivery_channel
  ON automation_notification_delivery (workspace_id, channel_id, created_at DESC);
