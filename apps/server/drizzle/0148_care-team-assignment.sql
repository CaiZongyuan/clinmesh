-- identity：照护团队授权投影
CREATE TABLE care_team_assignment (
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
    'manual-transfer', 'escalation-takeover', 'discharge-handoff', 'consult-request', 'external-sync'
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
  FOREIGN KEY (workspace_id, epoch)
    REFERENCES workspace_epoch (workspace_id, epoch) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, practitioner_role_id)
    REFERENCES practitioner_role_binding (workspace_id, practitioner_role_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, transferred_from_practitioner_role_id)
    REFERENCES practitioner_role_binding (workspace_id, practitioner_role_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, assigned_by_actor_id)
    REFERENCES workspace_actor (workspace_id, actor_id) ON DELETE RESTRICT
) STRICT;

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

-- 兜底：若存在待回填病例或住院记录但工作区尚无主体，补齐后台系统主体以满足外键约束。
INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
SELECT w.workspace_id, 'actor-system-background', 'system', 'active', w.created_at
FROM workspace AS w
WHERE NOT EXISTS (
  SELECT 1
  FROM workspace_actor AS wa
  WHERE wa.workspace_id = w.workspace_id
)
AND (
  EXISTS (SELECT 1 FROM outpatient_case AS oc WHERE oc.workspace_id = w.workspace_id)
  OR EXISTS (SELECT 1 FROM inpatient_admission AS ia WHERE ia.workspace_id = w.workspace_id)
)
ON CONFLICT (workspace_id, actor_id) DO NOTHING;

-- 幂等回填存量门诊病例的科室单元池投影（未认领为 active，已认领或已完诊为 ended）。
INSERT INTO care_team_assignment (
  workspace_id,
  epoch,
  assignment_id,
  patient_id,
  subject_kind,
  subject_id,
  team_role,
  organization_id,
  location_id,
  practitioner_role_id,
  status,
  readonly_until,
  source_kind,
  source_reference,
  transferred_from_practitioner_role_id,
  assigned_by_actor_id,
  assigned_at,
  ended_at
)
WITH outpatient_backfill AS (
  SELECT
    oc.workspace_id,
    oc.epoch,
    oc.case_id,
    oc.patient_id,
    oc.registration_id,
    oc.encounter_id,
    oc.department_id,
    oc.status AS case_status,
    oc.arrived_at,
    oc.updated_at,
    reg.intake_source,
    ocr.practitioner_role_id,
    ocr.assigned_at AS responsibility_assigned_at,
    CASE
      WHEN oc.status = 'completed' OR EXISTS (
        SELECT 1
        FROM fhir_resource AS enc
        WHERE enc.workspace_id = oc.workspace_id
          AND enc.epoch = oc.epoch
          AND enc.resource_type = 'Encounter'
          AND enc.resource_id = oc.encounter_id
          AND enc.deleted = 0
          AND json_extract(enc.content_json, '$.status') = 'completed'
      ) THEN 1
      ELSE 0
    END AS is_completed,
    (
      SELECT wa.actor_id
      FROM workspace_actor AS wa
      WHERE wa.workspace_id = oc.workspace_id
      ORDER BY CASE WHEN wa.actor_id = 'actor-system-background' THEN 0 ELSE 1 END, wa.actor_id ASC
      LIMIT 1
    ) AS fallback_actor_id
  FROM outpatient_case AS oc
  LEFT JOIN registration AS reg
    ON reg.workspace_id = oc.workspace_id
   AND reg.epoch = oc.epoch
   AND reg.registration_id = oc.registration_id
  LEFT JOIN outpatient_case_responsibility AS ocr
    ON ocr.workspace_id = oc.workspace_id
   AND ocr.epoch = oc.epoch
   AND ocr.case_id = oc.case_id
)
SELECT
  ob.workspace_id,
  ob.epoch,
  'cta-backfill-op-pool-' || ob.case_id,
  ob.patient_id,
  'outpatient',
  ob.case_id,
  'unit-pool',
  ob.department_id,
  NULL,
  NULL,
  CASE
    WHEN (ob.practitioner_role_id IS NOT NULL AND ob.case_status NOT IN ('awaiting-triage', 'awaiting-doctor'))
      OR ob.is_completed = 1
    THEN 'ended'
    ELSE 'active'
  END,
  NULL,
  CASE
    WHEN ob.intake_source = 'external-sync' THEN 'external-sync'
    WHEN ob.intake_source IN ('direct-intake', 'return-window') THEN 'direct-intake'
    ELSE 'registration'
  END,
  'Registration/' || ob.registration_id,
  NULL,
  ob.fallback_actor_id,
  ob.arrived_at,
  CASE
    WHEN (ob.practitioner_role_id IS NOT NULL AND ob.case_status NOT IN ('awaiting-triage', 'awaiting-doctor'))
      OR ob.is_completed = 1
    THEN coalesce(ob.responsibility_assigned_at, ob.updated_at)
    ELSE NULL
  END
FROM outpatient_backfill AS ob
WHERE ob.fallback_actor_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM care_team_assignment AS existing
    WHERE existing.workspace_id = ob.workspace_id
      AND existing.epoch = ob.epoch
      AND existing.subject_kind = 'outpatient'
      AND existing.subject_id = ob.case_id
      AND existing.team_role = 'unit-pool'
  );

-- 幂等回填存量已认领/已完诊门诊病例的 outpatient-attending 投影。
INSERT INTO care_team_assignment (
  workspace_id,
  epoch,
  assignment_id,
  patient_id,
  subject_kind,
  subject_id,
  team_role,
  organization_id,
  location_id,
  practitioner_role_id,
  status,
  readonly_until,
  source_kind,
  source_reference,
  transferred_from_practitioner_role_id,
  assigned_by_actor_id,
  assigned_at,
  ended_at
)
WITH attending_backfill AS (
  SELECT
    oc.workspace_id,
    oc.epoch,
    oc.case_id,
    oc.patient_id,
    oc.encounter_id,
    oc.department_id,
    oc.status AS case_status,
    oc.updated_at,
    ocr.practitioner_role_id,
    ocr.assigned_at,
    CASE
      WHEN oc.status = 'completed' OR EXISTS (
        SELECT 1
        FROM fhir_resource AS enc
        WHERE enc.workspace_id = oc.workspace_id
          AND enc.epoch = oc.epoch
          AND enc.resource_type = 'Encounter'
          AND enc.resource_id = oc.encounter_id
          AND enc.deleted = 0
          AND json_extract(enc.content_json, '$.status') = 'completed'
      ) THEN 1
      ELSE 0
    END AS is_completed,
    (
      SELECT json_extract(enc.content_json, '$.actualPeriod.end')
      FROM fhir_resource AS enc
      WHERE enc.workspace_id = oc.workspace_id
        AND enc.epoch = oc.epoch
        AND enc.resource_type = 'Encounter'
        AND enc.resource_id = oc.encounter_id
        AND enc.deleted = 0
      LIMIT 1
    ) AS encounter_end_at,
    coalesce(
      (
        SELECT wm.actor_id
        FROM membership_practitioner_role AS mpr
        JOIN workspace_membership AS wm
          ON wm.workspace_id = mpr.workspace_id
         AND wm.membership_id = mpr.membership_id
        JOIN workspace_actor AS wa
          ON wa.workspace_id = wm.workspace_id
         AND wa.actor_id = wm.actor_id
        WHERE mpr.workspace_id = oc.workspace_id
          AND mpr.practitioner_role_id = ocr.practitioner_role_id
        ORDER BY wm.created_at ASC, wm.actor_id ASC
        LIMIT 1
      ),
      (
        SELECT wa.actor_id
        FROM workspace_actor AS wa
        WHERE wa.workspace_id = oc.workspace_id
        ORDER BY CASE WHEN wa.actor_id = 'actor-system-background' THEN 0 ELSE 1 END, wa.actor_id ASC
        LIMIT 1
      )
    ) AS resolved_actor_id
  FROM outpatient_case AS oc
  JOIN outpatient_case_responsibility AS ocr
    ON ocr.workspace_id = oc.workspace_id
   AND ocr.epoch = oc.epoch
   AND ocr.case_id = oc.case_id
  JOIN practitioner_role_binding AS prb
    ON prb.workspace_id = ocr.workspace_id
   AND prb.practitioner_role_id = ocr.practitioner_role_id
)
SELECT
  ab.workspace_id,
  ab.epoch,
  'cta-backfill-op-attending-' || ab.case_id,
  ab.patient_id,
  'outpatient',
  ab.case_id,
  'outpatient-attending',
  ab.department_id,
  NULL,
  ab.practitioner_role_id,
  CASE WHEN ab.is_completed = 1 THEN 'completed' ELSE 'active' END,
  NULL,
  'outpatient-claim',
  'Encounter/' || ab.encounter_id,
  NULL,
  ab.resolved_actor_id,
  ab.assigned_at,
  CASE WHEN ab.is_completed = 1 THEN coalesce(ab.encounter_end_at, ab.updated_at) ELSE NULL END
FROM attending_backfill AS ab
WHERE ab.resolved_actor_id IS NOT NULL
  AND (ab.case_status NOT IN ('awaiting-triage', 'awaiting-doctor') OR ab.is_completed = 1)
  AND NOT EXISTS (
    SELECT 1
    FROM care_team_assignment AS existing
    WHERE existing.workspace_id = ab.workspace_id
      AND existing.epoch = ab.epoch
      AND existing.subject_kind = 'outpatient'
      AND existing.subject_id = ab.case_id
      AND existing.team_role = 'outpatient-attending'
  );

-- 幂等回填存量住院记录当前病区的 active unit-pool 投影（离院后仍保持 active）。
INSERT INTO care_team_assignment (
  workspace_id,
  epoch,
  assignment_id,
  patient_id,
  subject_kind,
  subject_id,
  team_role,
  organization_id,
  location_id,
  practitioner_role_id,
  status,
  readonly_until,
  source_kind,
  source_reference,
  transferred_from_practitioner_role_id,
  assigned_by_actor_id,
  assigned_at,
  ended_at
)
WITH inpatient_backfill AS (
  SELECT
    ia.workspace_id,
    ia.epoch,
    ia.admission_id,
    ia.patient_id,
    ia.organization_id,
    ia.ward_id,
    ia.registered_at,
    (
      SELECT it.transfer_id
      FROM inpatient_transfer AS it
      WHERE it.workspace_id = ia.workspace_id
        AND it.epoch = ia.epoch
        AND it.admission_id = ia.admission_id
        AND it.status = 'completed'
      ORDER BY julianday(it.received_at) DESC, it.transfer_id DESC
      LIMIT 1
    ) AS last_transfer_id,
    (
      SELECT it.received_at
      FROM inpatient_transfer AS it
      WHERE it.workspace_id = ia.workspace_id
        AND it.epoch = ia.epoch
        AND it.admission_id = ia.admission_id
        AND it.status = 'completed'
      ORDER BY julianday(it.received_at) DESC, it.transfer_id DESC
      LIMIT 1
    ) AS last_transfer_at,
    coalesce(
      (
        SELECT wa.actor_id
        FROM inpatient_transfer AS it
        JOIN workspace_actor AS wa
          ON wa.workspace_id = it.workspace_id
         AND wa.actor_id = it.received_by
        WHERE it.workspace_id = ia.workspace_id
          AND it.epoch = ia.epoch
          AND it.admission_id = ia.admission_id
          AND it.status = 'completed'
        ORDER BY julianday(it.received_at) DESC, it.transfer_id DESC
        LIMIT 1
      ),
      (
        SELECT wa.actor_id
        FROM workspace_actor AS wa
        WHERE wa.workspace_id = ia.workspace_id
        ORDER BY CASE WHEN wa.actor_id = 'actor-system-background' THEN 0 ELSE 1 END, wa.actor_id ASC
        LIMIT 1
      )
    ) AS resolved_actor_id
  FROM inpatient_admission AS ia
)
SELECT
  ib.workspace_id,
  ib.epoch,
  'cta-backfill-ip-pool-' || ib.admission_id,
  ib.patient_id,
  'inpatient',
  ib.admission_id,
  'unit-pool',
  ib.organization_id,
  ib.ward_id,
  NULL,
  'active',
  NULL,
  CASE WHEN ib.last_transfer_id IS NOT NULL THEN 'inpatient-transfer' ELSE 'inpatient-admission' END,
  CASE WHEN ib.last_transfer_id IS NOT NULL THEN 'Task/' || ib.last_transfer_id ELSE 'Encounter/' || ib.admission_id END,
  NULL,
  ib.resolved_actor_id,
  coalesce(ib.last_transfer_at, ib.registered_at),
  NULL
FROM inpatient_backfill AS ib
WHERE ib.resolved_actor_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM care_team_assignment AS existing
    WHERE existing.workspace_id = ib.workspace_id
      AND existing.epoch = ib.epoch
      AND existing.subject_kind = 'inpatient'
      AND existing.subject_id = ib.admission_id
      AND existing.team_role = 'unit-pool'
      AND existing.status = 'active'
  );

-- 幂等回填存量已完成住院转科的原病区 72 小时交班只读投影（readonly_until 严格以 UTC Z 落库）。
INSERT INTO care_team_assignment (
  workspace_id,
  epoch,
  assignment_id,
  patient_id,
  subject_kind,
  subject_id,
  team_role,
  organization_id,
  location_id,
  practitioner_role_id,
  status,
  readonly_until,
  source_kind,
  source_reference,
  transferred_from_practitioner_role_id,
  assigned_by_actor_id,
  assigned_at,
  ended_at
)
WITH transfer_backfill AS (
  SELECT
    it.workspace_id,
    it.epoch,
    it.transfer_id,
    it.admission_id,
    ia.patient_id,
    it.source_organization_id,
    it.source_ward_id,
    ia.registered_at,
    it.received_at,
    strftime('%Y-%m-%dT%H:%M:%fZ', it.received_at, '+72 hours') AS readonly_until_utc,
    coalesce(
      (
        SELECT wa.actor_id
        FROM workspace_actor AS wa
        WHERE wa.workspace_id = it.workspace_id
          AND wa.actor_id = it.received_by
        LIMIT 1
      ),
      (
        SELECT wa.actor_id
        FROM workspace_actor AS wa
        WHERE wa.workspace_id = it.workspace_id
        ORDER BY CASE WHEN wa.actor_id = 'actor-system-background' THEN 0 ELSE 1 END, wa.actor_id ASC
        LIMIT 1
      )
    ) AS resolved_actor_id
  FROM inpatient_transfer AS it
  JOIN inpatient_admission AS ia
    ON ia.workspace_id = it.workspace_id
   AND ia.epoch = it.epoch
   AND ia.admission_id = it.admission_id
  WHERE it.status = 'completed'
    AND it.received_at IS NOT NULL
)
SELECT
  tb.workspace_id,
  tb.epoch,
  'cta-backfill-ip-transfer-prev-' || tb.transfer_id,
  tb.patient_id,
  'inpatient',
  tb.admission_id,
  'unit-pool',
  tb.source_organization_id,
  tb.source_ward_id,
  NULL,
  'handed-off-readonly',
  tb.readonly_until_utc,
  'inpatient-admission',
  'Task/' || tb.transfer_id,
  NULL,
  tb.resolved_actor_id,
  tb.registered_at,
  tb.received_at
FROM transfer_backfill AS tb
WHERE tb.resolved_actor_id IS NOT NULL
  AND tb.readonly_until_utc IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM care_team_assignment AS existing
    WHERE existing.workspace_id = tb.workspace_id
      AND existing.epoch = tb.epoch
      AND existing.assignment_id = 'cta-backfill-ip-transfer-prev-' || tb.transfer_id
  );
