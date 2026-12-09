-- identity：照护团队来源取值扩展（表重建；无子表引用、无触发器）
CREATE TABLE care_team_assignment_next (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  patient_id TEXT NOT NULL,
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('outpatient', 'inpatient', 'patient', 'care-plan', 'diagnostic-closure')),
  subject_id TEXT NOT NULL,
  team_role TEXT NOT NULL CHECK (team_role IN (
    'outpatient-attending', 'inpatient-attending', 'followup-nurse', 'backup-doctor', 'consultant', 'unit-pool'
  )),
  organization_id TEXT NOT NULL,
  location_id TEXT,
  practitioner_role_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('active', 'handed-off-readonly', 'completed', 'ended')),
  readonly_until TEXT CHECK (readonly_until IS NULL OR readonly_until GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*Z'),
  source_kind TEXT NOT NULL CHECK (source_kind IN (
    'registration', 'direct-intake', 'outpatient-claim',
    'inpatient-admission', 'inpatient-transfer', 'inpatient-discharge',
    'manual-transfer', 'escalation-takeover', 'discharge-handoff', 'consult-request', 'external-sync',
    'diagnostic-closure-open', 'orphan-claim', 'care-plan-activation', 'followup-claim', 'escalation-pool'
  )),
  source_reference TEXT,
  transferred_from_practitioner_role_id TEXT,
  assigned_by_actor_id TEXT NOT NULL,
  assigned_at TEXT NOT NULL,
  ended_at TEXT,
  PRIMARY KEY (workspace_id, epoch, assignment_id),
  CHECK ((team_role = 'unit-pool') = (practitioner_role_id IS NULL)),
  CHECK (team_role != 'unit-pool' OR subject_kind != 'inpatient' OR location_id IS NOT NULL),
  CHECK ((status = 'active') = (ended_at IS NULL)),
  CHECK ((status = 'handed-off-readonly') = (readonly_until IS NOT NULL)),
  CHECK (status != 'completed' OR team_role IN ('outpatient-attending', 'inpatient-attending')),
  CHECK (source_kind != 'manual-transfer' OR transferred_from_practitioner_role_id IS NOT NULL),
  -- 纵向来源与主体类别、成员角色的对应关系
  CHECK (source_kind != 'diagnostic-closure-open'
    OR (subject_kind = 'diagnostic-closure' AND team_role IN ('outpatient-attending', 'unit-pool'))),
  CHECK (source_kind != 'orphan-claim'
    OR (subject_kind = 'diagnostic-closure' AND team_role = 'outpatient-attending')),
  CHECK (source_kind != 'care-plan-activation'
    OR (subject_kind = 'care-plan' AND team_role IN ('outpatient-attending', 'followup-nurse', 'unit-pool'))),
  CHECK (source_kind != 'followup-claim'
    OR (subject_kind IN ('care-plan', 'diagnostic-closure', 'patient') AND team_role = 'followup-nurse')),
  CHECK (source_kind != 'escalation-pool'
    OR (subject_kind IN ('care-plan', 'diagnostic-closure', 'patient') AND team_role = 'unit-pool' AND location_id IS NULL)),
  CHECK (source_kind != 'escalation-takeover' OR team_role = 'backup-doctor'),
  CHECK (team_role != 'backup-doctor' OR subject_kind IN ('care-plan', 'diagnostic-closure', 'patient')),
  FOREIGN KEY (workspace_id, epoch)
    REFERENCES workspace_epoch (workspace_id, epoch) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, practitioner_role_id)
    REFERENCES practitioner_role_binding (workspace_id, practitioner_role_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, transferred_from_practitioner_role_id)
    REFERENCES practitioner_role_binding (workspace_id, practitioner_role_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, assigned_by_actor_id)
    REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT
) STRICT;

INSERT INTO care_team_assignment_next (
  workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id, team_role,
  organization_id, location_id, practitioner_role_id, status, readonly_until, source_kind,
  source_reference, transferred_from_practitioner_role_id, assigned_by_actor_id, assigned_at, ended_at
)
SELECT
  workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id, team_role,
  organization_id, location_id, practitioner_role_id, status, readonly_until, source_kind,
  source_reference, transferred_from_practitioner_role_id, assigned_by_actor_id, assigned_at, ended_at
FROM care_team_assignment;

DROP TABLE care_team_assignment;
ALTER TABLE care_team_assignment_next RENAME TO care_team_assignment;

CREATE INDEX care_team_member_access_idx
  ON care_team_assignment (workspace_id, epoch, practitioner_role_id, patient_id, status, readonly_until);
CREATE INDEX care_team_unit_pool_idx
  ON care_team_assignment (workspace_id, epoch, organization_id, location_id, patient_id, status, readonly_until)
  WHERE team_role = 'unit-pool';
CREATE INDEX care_team_patient_status_idx
  ON care_team_assignment (workspace_id, epoch, patient_id, status, team_role, subject_kind);
CREATE INDEX care_team_subject_idx
  ON care_team_assignment (workspace_id, epoch, subject_kind, subject_id, status);
CREATE UNIQUE INDEX care_team_single_active_attending_idx
  ON care_team_assignment (workspace_id, epoch, subject_kind, subject_id, team_role)
  WHERE status = 'active' AND team_role IN ('outpatient-attending', 'inpatient-attending');
CREATE UNIQUE INDEX care_team_single_active_pool_idx
  ON care_team_assignment (workspace_id, epoch, subject_kind, subject_id, organization_id, coalesce(location_id, ''))
  WHERE status = 'active' AND team_role = 'unit-pool';
