CREATE TABLE external_report_receipt (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  patient_id TEXT NOT NULL,
  ingestion_channel TEXT NOT NULL CHECK (ingestion_channel IN (
    'diagnostic-report-feed', 'external-evidence-source'
  )),
  source_system TEXT NOT NULL,
  filler_report_no TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  report_status TEXT NOT NULL CHECK (report_status IN (
    'registered', 'partial', 'preliminary', 'modified', 'final',
    'amended', 'corrected', 'appended', 'entered-in-error'
  )),
  diagnostic_report_id TEXT NOT NULL,
  diagnostic_report_version INTEGER NOT NULL CHECK (diagnostic_report_version > 0),
  service_request_id TEXT,
  supersedes_receipt_id TEXT,
  content_sha256 TEXT NOT NULL,
  source_issued_at TEXT,
  received_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, receipt_id),
  UNIQUE (workspace_id, epoch, ingestion_channel, source_system, filler_report_no, source_revision),
  CHECK (supersedes_receipt_id IS NULL OR supersedes_receipt_id != receipt_id),
  FOREIGN KEY (workspace_id, epoch)
    REFERENCES workspace_epoch (workspace_id, epoch) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, epoch, supersedes_receipt_id)
    REFERENCES external_report_receipt (workspace_id, epoch, receipt_id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX external_report_receipt_patient_idx
  ON external_report_receipt (workspace_id, epoch, patient_id, received_at);

CREATE INDEX external_report_receipt_request_idx
  ON external_report_receipt (workspace_id, epoch, service_request_id)
  WHERE service_request_id IS NOT NULL;

CREATE INDEX external_report_receipt_orphan_idx
  ON external_report_receipt (workspace_id, epoch, received_at, patient_id)
  WHERE service_request_id IS NULL AND ingestion_channel = 'diagnostic-report-feed';

CREATE UNIQUE INDEX external_report_receipt_report_version_idx
  ON external_report_receipt (workspace_id, epoch, diagnostic_report_id, diagnostic_report_version);

CREATE UNIQUE INDEX external_report_receipt_supersedes_idx
  ON external_report_receipt (workspace_id, epoch, supersedes_receipt_id)
  WHERE supersedes_receipt_id IS NOT NULL;

CREATE TABLE clinical_finding_link (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  link_id TEXT NOT NULL,
  patient_id TEXT NOT NULL,
  body_site_concept_code TEXT NOT NULL,
  earlier_observation_id TEXT NOT NULL,
  later_observation_id TEXT NOT NULL,
  earlier_source_ref TEXT NOT NULL CHECK (
    earlier_source_ref GLOB 'DiagnosticReport/?*' OR earlier_source_ref GLOB 'DocumentReference/?*'
  ),
  later_source_ref TEXT NOT NULL CHECK (
    later_source_ref GLOB 'DiagnosticReport/?*' OR later_source_ref GLOB 'DocumentReference/?*'
  ),
  decision TEXT NOT NULL CHECK (decision IN ('confirmed-same', 'distinct')),
  status TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'revoked')),
  supersedes_link_id TEXT,
  note TEXT,
  actor_id TEXT NOT NULL,
  practitioner_id TEXT NOT NULL,
  practitioner_role_id TEXT NOT NULL,
  decided_at TEXT NOT NULL,
  revoked_at TEXT,
  revoked_by_actor_id TEXT,
  revoked_by_practitioner_role_id TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, link_id),
  CHECK (earlier_observation_id != later_observation_id),
  CHECK (supersedes_link_id IS NULL OR supersedes_link_id != link_id),
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
  CHECK ((status = 'revoked') = (revoked_by_actor_id IS NOT NULL)),
  CHECK ((status = 'revoked') = (revoked_by_practitioner_role_id IS NOT NULL)),
  FOREIGN KEY (workspace_id, epoch)
    REFERENCES workspace_epoch (workspace_id, epoch) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, epoch, supersedes_link_id)
    REFERENCES clinical_finding_link (workspace_id, epoch, link_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, actor_id)
    REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, practitioner_role_id)
    REFERENCES practitioner_role_binding (workspace_id, practitioner_role_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, revoked_by_actor_id)
    REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, revoked_by_practitioner_role_id)
    REFERENCES practitioner_role_binding (workspace_id, practitioner_role_id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX clinical_finding_link_active_pair_idx
  ON clinical_finding_link (
    workspace_id, epoch,
    min(earlier_observation_id, later_observation_id),
    max(earlier_observation_id, later_observation_id)
  )
  WHERE status = 'active';

CREATE UNIQUE INDEX clinical_finding_link_supersedes_idx
  ON clinical_finding_link (workspace_id, epoch, supersedes_link_id)
  WHERE supersedes_link_id IS NOT NULL;

CREATE INDEX clinical_finding_link_patient_idx
  ON clinical_finding_link (workspace_id, epoch, patient_id, status, body_site_concept_code);
