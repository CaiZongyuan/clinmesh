CREATE TABLE inbound_processed_message (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  port_key TEXT NOT NULL CHECK (port_key IN (
    'patient-encounter-feed', 'service-request-feed', 'diagnostic-report-feed',
    'critical-alert-status', 'patient-channel', 'external-clinical-write'
  )),
  source_system TEXT NOT NULL,
  processed_id TEXT NOT NULL,
  source_message_id TEXT,
  source_sequence INTEGER CHECK (source_sequence IS NULL OR source_sequence >= 0),
  event_kind TEXT NOT NULL CHECK (event_kind IN ('data-event', 'status-event', 'control')),
  outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'duplicate', 'ignored-stale', 'dead-lettered', 'skipped')),
  payload_sha256 TEXT NOT NULL,
  canonical_payload_sha256 TEXT NOT NULL,
  processed_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, processed_id),
  CHECK (source_message_id IS NOT NULL OR source_sequence IS NOT NULL),
  FOREIGN KEY (workspace_id, epoch)
    REFERENCES workspace_epoch (workspace_id, epoch) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX inbound_processed_message_seq_idx
  ON inbound_processed_message (workspace_id, epoch, port_key, source_system, source_sequence)
  WHERE source_sequence IS NOT NULL;

CREATE UNIQUE INDEX inbound_processed_message_msg_id_idx
  ON inbound_processed_message (workspace_id, epoch, port_key, source_system, source_message_id)
  WHERE source_message_id IS NOT NULL AND event_kind != 'control';
