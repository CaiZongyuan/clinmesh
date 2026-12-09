CREATE TABLE inbound_feed_cursor (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  port_key TEXT NOT NULL CHECK (port_key IN (
    'patient-encounter-feed', 'service-request-feed', 'diagnostic-report-feed',
    'critical-alert-status', 'patient-channel', 'external-clinical-write'
  )),
  source_system TEXT NOT NULL,
  subscription_status TEXT NOT NULL CHECK (subscription_status IN ('handshaking', 'active', 'suspended')),
  cursor_token TEXT,
  last_sequence INTEGER CHECK (last_sequence IS NULL OR last_sequence >= 0),
  last_event_at TEXT,
  last_heartbeat_at TEXT,
  gap_from_sequence INTEGER CHECK (gap_from_sequence IS NULL OR gap_from_sequence >= 0),
  gap_to_sequence INTEGER CHECK (gap_to_sequence IS NULL OR gap_to_sequence >= 0),
  backfill_status TEXT NOT NULL CHECK (backfill_status IN ('idle', 'running', 'failed')),
  backfill_started_at TEXT,
  last_error_summary TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, port_key, source_system),
  CHECK ((gap_from_sequence IS NULL) = (gap_to_sequence IS NULL)),
  CHECK (gap_from_sequence IS NULL OR gap_from_sequence <= gap_to_sequence),
  CHECK (backfill_status != 'running' OR backfill_started_at IS NOT NULL),
  FOREIGN KEY (workspace_id, epoch)
    REFERENCES workspace_epoch (workspace_id, epoch) ON DELETE RESTRICT
) STRICT;

CREATE TABLE inbound_dead_letter (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  dead_letter_id TEXT NOT NULL,
  port_key TEXT NOT NULL CHECK (port_key IN (
    'patient-encounter-feed', 'service-request-feed', 'diagnostic-report-feed',
    'critical-alert-status', 'patient-channel', 'external-clinical-write'
  )),
  source_system TEXT NOT NULL,
  source_message_id TEXT,
  source_sequence INTEGER CHECK (source_sequence IS NULL OR source_sequence >= 0),
  failure_kind TEXT NOT NULL CHECK (failure_kind IN (
    'parse-error', 'schema-invalid', 'idempotency-conflict', 'unsupported-status',
    'unmapped-code', 'patient-unmatched', 'signature-invalid', 'handler-error'
  )),
  failure_summary TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  payload_blob_ref TEXT,
  retain_until TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'retrying', 'resolved', 'discarded')),
  attempt_count INTEGER NOT NULL DEFAULT 1 CHECK (attempt_count >= 1),
  first_failed_at TEXT NOT NULL,
  last_failed_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by_actor_id TEXT,
  resolution_note TEXT,
  PRIMARY KEY (workspace_id, epoch, dead_letter_id),
  CHECK ((status IN ('resolved', 'discarded')) = (resolved_at IS NOT NULL)),
  CHECK (resolved_by_actor_id IS NULL OR resolved_at IS NOT NULL),
  CHECK (status != 'discarded' OR resolved_by_actor_id IS NOT NULL),
  FOREIGN KEY (workspace_id, epoch)
    REFERENCES workspace_epoch (workspace_id, epoch) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX inbound_dead_letter_active_dedup_idx
  ON inbound_dead_letter (workspace_id, epoch, port_key, source_system, payload_sha256)
  WHERE status IN ('open', 'retrying');

CREATE INDEX inbound_dead_letter_open_queue_idx
  ON inbound_dead_letter (workspace_id, epoch, first_failed_at, port_key, source_system)
  WHERE status IN ('open', 'retrying');

CREATE INDEX inbound_dead_letter_source_queue_idx
  ON inbound_dead_letter (workspace_id, epoch, port_key, source_system, first_failed_at)
  WHERE status IN ('open', 'retrying');

CREATE INDEX inbound_dead_letter_retention_idx
  ON inbound_dead_letter (retain_until, workspace_id, epoch)
  WHERE payload_blob_ref IS NOT NULL;

CREATE TABLE inbound_status_watermark (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  port_key TEXT NOT NULL CHECK (port_key IN (
    'critical-alert-status', 'external-clinical-write'
  )),
  source_system TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  state_sequence INTEGER NOT NULL CHECK (state_sequence >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, port_key, source_system, entity_id),
  FOREIGN KEY (workspace_id, epoch)
    REFERENCES workspace_epoch (workspace_id, epoch) ON DELETE RESTRICT
) STRICT;

INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
SELECT workspace_id, 'actor-system-background', 'system', 'active', created_at
FROM workspace
WHERE workspace_id IS NOT NULL
ON CONFLICT (workspace_id, actor_id) DO NOTHING;
