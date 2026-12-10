CREATE TABLE duty_roster_entry (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  roster_entry_id TEXT NOT NULL,
  practitioner_role_id TEXT NOT NULL,
  organization_id TEXT NOT NULL,
  duty_kind TEXT NOT NULL CHECK (duty_kind IN ('on-duty', 'backup')),
  starts_at TEXT NOT NULL CHECK (starts_at GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'),
  ends_at TEXT NOT NULL CHECK (ends_at GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'),
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  note TEXT CHECK (note IS NULL OR length(note) BETWEEN 1 AND 500),
  set_by_actor_id TEXT NOT NULL,
  set_at TEXT NOT NULL,
  revoked_by_actor_id TEXT,
  revoked_at TEXT,
  revoke_reason TEXT CHECK (revoke_reason IS NULL OR length(revoke_reason) BETWEEN 1 AND 500),
  PRIMARY KEY (workspace_id, epoch, roster_entry_id),
  CHECK (ends_at > starts_at),
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
  CHECK ((status = 'revoked') = (revoked_by_actor_id IS NOT NULL)),
  CHECK (revoke_reason IS NULL OR status = 'revoked'),
  FOREIGN KEY (workspace_id, epoch)
    REFERENCES workspace_epoch (workspace_id, epoch) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, practitioner_role_id)
    REFERENCES practitioner_role_binding (workspace_id, practitioner_role_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, set_by_actor_id)
    REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, revoked_by_actor_id)
    REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT
) STRICT;

-- 本人当前生效的值班或备班（访问裁决：按执业岗位查时间窗）
CREATE INDEX duty_roster_member_window_idx
  ON duty_roster_entry (workspace_id, epoch, practitioner_role_id, duty_kind, starts_at, ends_at)
  WHERE status = 'active';
-- 科室在某一业务时间的值班或备班（升级目标查找）
CREATE INDEX duty_roster_department_window_idx
  ON duty_roster_entry (workspace_id, epoch, organization_id, duty_kind, starts_at, ends_at)
  WHERE status = 'active';
