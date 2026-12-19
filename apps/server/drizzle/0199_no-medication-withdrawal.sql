ALTER TABLE no_medication_conclusion RENAME TO no_medication_conclusion_legacy;

CREATE TABLE no_medication_conclusion (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  conclusion_id TEXT NOT NULL,
  case_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  authored_by_actor_id TEXT NOT NULL,
  authored_by_practitioner_role_id TEXT NOT NULL,
  authored_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, conclusion_id),
  FOREIGN KEY (workspace_id, epoch, case_id)
    REFERENCES outpatient_case (workspace_id, epoch, case_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, authored_by_actor_id)
    REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, authored_by_practitioner_role_id)
    REFERENCES practitioner_role_binding (
      workspace_id, practitioner_role_id
    ) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX no_medication_conclusion_active_case_idx
  ON no_medication_conclusion (workspace_id, epoch, case_id) WHERE version = 1;

INSERT INTO no_medication_conclusion
SELECT * FROM no_medication_conclusion_legacy;

DROP TABLE no_medication_conclusion_legacy;

CREATE TABLE no_medication_conclusion_withdrawal (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  withdrawal_id TEXT NOT NULL,
  conclusion_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  withdrawn_by_actor_id TEXT NOT NULL,
  withdrawn_by_practitioner_role_id TEXT NOT NULL,
  withdrawn_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, withdrawal_id),
  UNIQUE (workspace_id, epoch, conclusion_id),
  FOREIGN KEY (workspace_id, epoch, conclusion_id)
    REFERENCES no_medication_conclusion (workspace_id, epoch, conclusion_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, withdrawn_by_actor_id)
    REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, withdrawn_by_practitioner_role_id)
    REFERENCES practitioner_role_binding (
      workspace_id, practitioner_role_id
    ) ON DELETE RESTRICT
) STRICT;
