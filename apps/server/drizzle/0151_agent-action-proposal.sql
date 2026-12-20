-- identity：授权清单区分直接调用与仅可提议
ALTER TABLE agent_grant_operation ADD COLUMN access_kind TEXT NOT NULL DEFAULT 'invoke' CHECK (access_kind IN ('invoke', 'propose'));

-- kernel：第 ② 档操作提议（主体编号为逻辑引用，不建跨层外键）
CREATE TABLE agent_action_proposal (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  proposal_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  command_operation TEXT NOT NULL,
  input_json TEXT NOT NULL CHECK (json_valid(input_json)),
  expected_versions_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(expected_versions_json)),
  patient_id TEXT,
  subject_kind TEXT CHECK (subject_kind IS NULL OR subject_kind IN ('outpatient', 'inpatient', 'patient', 'care-plan', 'diagnostic-closure')),
  subject_id TEXT,
  proposed_by_actor_id TEXT NOT NULL,
  delegated_practitioner_role_id TEXT NOT NULL,
  agent_grant_id TEXT,
  delegating_actor_id TEXT,
  delegated_session_id TEXT,
  rationale TEXT NOT NULL CHECK (length(rationale) > 0),
  approval_mode TEXT NOT NULL CHECK (approval_mode IN ('per-item', 'batch', 'auto')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'executed', 'rejected', 'failed', 'expired')),
  decided_by_actor_id TEXT,
  decided_by_practitioner_role_id TEXT,
  decided_at TEXT,
  decision_note TEXT,
  execution_actor_id TEXT,
  execution_idempotency_key TEXT NOT NULL,
  receipt_json TEXT CHECK (receipt_json IS NULL OR json_valid(receipt_json)),
  error_json TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, proposal_id),
  UNIQUE (workspace_id, epoch, execution_idempotency_key),
  CHECK ((subject_kind IS NULL) = (subject_id IS NULL)),
  CHECK (subject_kind IS NULL OR patient_id IS NOT NULL),
  CHECK ((decided_by_actor_id IS NULL) = (decided_at IS NULL)),
  CHECK ((decided_by_actor_id IS NULL) = (decided_by_practitioner_role_id IS NULL)),
  CHECK (decided_by_actor_id IS NULL OR decided_by_actor_id != proposed_by_actor_id),
  CHECK (approval_mode != 'auto' OR decided_by_actor_id IS NULL),
  CHECK (status != 'pending' OR (decided_by_actor_id IS NULL AND execution_actor_id IS NULL)),
  CHECK (approval_mode = 'auto' OR status IN ('pending', 'expired') OR decided_by_actor_id IS NOT NULL),
  CHECK (status != 'executed' OR execution_actor_id IS NOT NULL),
  CHECK (status NOT IN ('pending', 'rejected', 'expired') OR execution_actor_id IS NULL),
  CHECK ((agent_grant_id IS NULL) != (delegated_session_id IS NULL)),
  CHECK ((delegating_actor_id IS NULL) = (delegated_session_id IS NULL)),
  CHECK (execution_actor_id IS NULL OR execution_actor_id IS CASE WHEN approval_mode = 'auto' THEN proposed_by_actor_id ELSE decided_by_actor_id END),
  FOREIGN KEY (workspace_id, epoch)
    REFERENCES workspace_epoch (workspace_id, epoch) ON DELETE RESTRICT
) STRICT;

CREATE INDEX agent_action_proposal_pending_idx
  ON agent_action_proposal (workspace_id, epoch, operation_id, created_at)
  WHERE status = 'pending';
CREATE INDEX agent_action_proposal_subject_idx
  ON agent_action_proposal (workspace_id, epoch, subject_kind, subject_id, status);
CREATE INDEX agent_action_proposal_proposer_idx
  ON agent_action_proposal (workspace_id, epoch, proposed_by_actor_id, created_at);
CREATE INDEX agent_action_proposal_auto_pending_idx
  ON agent_action_proposal (workspace_id, epoch, created_at)
  WHERE status = 'pending' AND approval_mode = 'auto';
