import type { CareTeamSubjectKind } from '@clinmesh/contracts/care-team'
import { z } from 'zod'
import type {
  ClinMeshDatabase,
  PatientSqlColumnRefs,
  RepositoryContext,
  SqlPredicate,
  SubjectSqlColumnRefs,
} from '../../../kernel/index.ts'

const accessAssignmentRowSchema = z.object({
  assignment_id: z.string().min(1),
  patient_id: z.string().min(1),
  subject_kind: z.enum(['outpatient', 'inpatient', 'patient', 'care-plan', 'diagnostic-closure']),
  subject_id: z.string().min(1),
  team_role: z.enum([
    'outpatient-attending',
    'inpatient-attending',
    'followup-nurse',
    'backup-doctor',
    'consultant',
    'unit-pool',
  ]),
  organization_id: z.string().min(1),
  location_id: z.string().min(1).nullable(),
  practitioner_role_id: z.string().min(1).nullable(),
  status: z.enum(['active', 'handed-off-readonly', 'completed', 'ended']),
  readonly_until: z.string().nullable(),
}).strict()

export type AccessAssignmentRow = z.infer<typeof accessAssignmentRowSchema>

type Scope = Pick<RepositoryContext, 'workspaceId' | 'epoch'>

const PERSONAL_TEAM_ROLES_SQL = `'outpatient-attending', 'inpatient-attending', 'followup-nurse', 'backup-doctor'`
const LONGITUDINAL_SUBJECT_KINDS_SQL = `'diagnostic-closure', 'care-plan', 'patient'`
const LONGITUDINAL_NON_PATIENT_SUBJECT_KINDS_SQL = `'diagnostic-closure', 'care-plan'`

/**
 * 访问裁决底层 SQL 仓储（严格限定在 `modules/identity/infra/`，仅引用 `care_team_assignment` 表）。
 * 所有交班只读期谓词统一采用：
 * `status IN ('active', 'completed') OR (status = 'handed-off-readonly' AND readonly_until >= ?)`
 * 以命中 `care_team_member_access_idx`、`care_team_unit_pool_idx`、`care_team_patient_status_idx` 与 `care_team_subject_idx`。
 */
export class AccessJudgmentRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  listPersonalAssignmentsForSubject(
    scope: Scope,
    input: {
      readonly practitionerRoleId: string
      readonly subjectKind: CareTeamSubjectKind
      readonly subjectId: string
      readonly currentBusinessTimeUtc?: string | undefined
    },
  ): AccessAssignmentRow[] {
    if (input.currentBusinessTimeUtc === undefined) {
      return z.array(accessAssignmentRowSchema).parse(
        this.#database.driver.prepare(`
          SELECT
            assignment_id, patient_id, subject_kind, subject_id,
            team_role, organization_id, location_id, practitioner_role_id,
            status, readonly_until
          FROM care_team_assignment
          WHERE workspace_id = ?
            AND epoch = ?
            AND subject_kind = ?
            AND subject_id = ?
            AND practitioner_role_id = ?
            AND team_role IN (${PERSONAL_TEAM_ROLES_SQL})
            AND status IN ('active', 'completed', 'handed-off-readonly')
        `).all(
          scope.workspaceId,
          scope.epoch,
          input.subjectKind,
          input.subjectId,
          input.practitionerRoleId,
        ),
      )
    }
    return z.array(accessAssignmentRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT
          assignment_id, patient_id, subject_kind, subject_id,
          team_role, organization_id, location_id, practitioner_role_id,
          status, readonly_until
        FROM care_team_assignment
        WHERE workspace_id = ?
          AND epoch = ?
          AND subject_kind = ?
          AND subject_id = ?
          AND practitioner_role_id = ?
          AND team_role IN (${PERSONAL_TEAM_ROLES_SQL})
          AND (
            status IN ('active', 'completed')
            OR (status = 'handed-off-readonly' AND readonly_until >= ?)
          )
      `).all(
        scope.workspaceId,
        scope.epoch,
        input.subjectKind,
        input.subjectId,
        input.practitionerRoleId,
        input.currentBusinessTimeUtc,
      ),
    )
  }

  listPersonalAssignmentsForPatient(
    scope: Scope,
    input: {
      readonly practitionerRoleId: string
      readonly patientId: string
      readonly currentBusinessTimeUtc: string
    },
  ): AccessAssignmentRow[] {
    return z.array(accessAssignmentRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT
          assignment_id, patient_id, subject_kind, subject_id,
          team_role, organization_id, location_id, practitioner_role_id,
          status, readonly_until
        FROM care_team_assignment
        WHERE workspace_id = ?
          AND epoch = ?
          AND practitioner_role_id = ?
          AND patient_id = ?
          AND team_role IN (${PERSONAL_TEAM_ROLES_SQL})
          AND (
            status IN ('active', 'completed')
            OR (status = 'handed-off-readonly' AND readonly_until >= ?)
          )
      `).all(
        scope.workspaceId,
        scope.epoch,
        input.practitionerRoleId,
        input.patientId,
        input.currentBusinessTimeUtc,
      ),
    )
  }

  listFollowupPatientAssignmentsForPatient(
    scope: Scope,
    input: {
      readonly practitionerRoleId: string
      readonly patientId: string
      readonly currentBusinessTimeUtc: string
    },
  ): AccessAssignmentRow[] {
    return z.array(accessAssignmentRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT
          assignment_id, patient_id, subject_kind, subject_id,
          team_role, organization_id, location_id, practitioner_role_id,
          status, readonly_until
        FROM care_team_assignment
        WHERE workspace_id = ?
          AND epoch = ?
          AND practitioner_role_id = ?
          AND patient_id = ?
          AND team_role = 'followup-nurse'
          AND subject_kind IN ('patient', 'care-plan', 'diagnostic-closure')
          AND (
            status IN ('active', 'completed')
            OR (status = 'handed-off-readonly' AND readonly_until >= ?)
          )
      `).all(
        scope.workspaceId,
        scope.epoch,
        input.practitionerRoleId,
        input.patientId,
        input.currentBusinessTimeUtc,
      ),
    )
  }

  listOutpatientUnitPoolForSubject(
    scope: Scope,
    input: {
      readonly caseId: string
      readonly organizationId: string
      readonly isHospitalRootOrg: boolean
    },
  ): AccessAssignmentRow[] {
    if (input.isHospitalRootOrg) {
      return z.array(accessAssignmentRowSchema).parse(
        this.#database.driver.prepare(`
          SELECT
            assignment_id, patient_id, subject_kind, subject_id,
            team_role, organization_id, location_id, practitioner_role_id,
            status, readonly_until
          FROM care_team_assignment
          WHERE workspace_id = ?
            AND epoch = ?
            AND subject_kind = 'outpatient'
            AND subject_id = ?
            AND team_role = 'unit-pool'
            AND status = 'active'
        `).all(scope.workspaceId, scope.epoch, input.caseId),
      )
    }
    return z.array(accessAssignmentRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT
          assignment_id, patient_id, subject_kind, subject_id,
          team_role, organization_id, location_id, practitioner_role_id,
          status, readonly_until
        FROM care_team_assignment
        WHERE workspace_id = ?
          AND epoch = ?
          AND subject_kind = 'outpatient'
          AND subject_id = ?
          AND team_role = 'unit-pool'
          AND organization_id = ?
          AND location_id IS NULL
          AND status = 'active'
      `).all(scope.workspaceId, scope.epoch, input.caseId, input.organizationId),
    )
  }

  hasOutpatientUnitPoolForPatient(
    scope: Scope,
    input: {
      readonly patientId: string
      readonly organizationId: string
      readonly isHospitalRootOrg: boolean
    },
  ): boolean {
    if (input.isHospitalRootOrg) {
      return this.#database.driver.prepare(`
        SELECT 1
        FROM care_team_assignment
        WHERE workspace_id = ?
          AND epoch = ?
          AND patient_id = ?
          AND status = 'active'
          AND team_role = 'unit-pool'
          AND subject_kind = 'outpatient'
        LIMIT 1
      `).get(scope.workspaceId, scope.epoch, input.patientId) !== undefined
    }
    return this.#database.driver.prepare(`
      SELECT 1
      FROM care_team_assignment
      WHERE workspace_id = ?
        AND epoch = ?
        AND team_role = 'unit-pool'
        AND organization_id = ?
        AND location_id IS NULL
        AND patient_id = ?
        AND status = 'active'
        AND subject_kind = 'outpatient'
      LIMIT 1
    `).get(scope.workspaceId, scope.epoch, input.organizationId, input.patientId) !== undefined
  }

  listLongitudinalUnitPoolForSubject(
    scope: Scope,
    input: {
      readonly subjectKind: 'diagnostic-closure' | 'care-plan' | 'patient'
      readonly subjectId: string
      readonly organizationId: string
      readonly isHospitalRootOrg: boolean
    },
  ): AccessAssignmentRow[] {
    if (input.isHospitalRootOrg) {
      return z.array(accessAssignmentRowSchema).parse(
        this.#database.driver.prepare(`
          SELECT
            assignment_id, patient_id, subject_kind, subject_id,
            team_role, organization_id, location_id, practitioner_role_id,
            status, readonly_until
          FROM care_team_assignment
          WHERE workspace_id = ?
            AND epoch = ?
            AND subject_kind = ?
            AND subject_id = ?
            AND team_role = 'unit-pool'
            AND status = 'active'
        `).all(scope.workspaceId, scope.epoch, input.subjectKind, input.subjectId),
      )
    }
    return z.array(accessAssignmentRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT
          assignment_id, patient_id, subject_kind, subject_id,
          team_role, organization_id, location_id, practitioner_role_id,
          status, readonly_until
        FROM care_team_assignment
        WHERE workspace_id = ?
          AND epoch = ?
          AND subject_kind = ?
          AND subject_id = ?
          AND team_role = 'unit-pool'
          AND organization_id = ?
          AND status = 'active'
      `).all(scope.workspaceId, scope.epoch, input.subjectKind, input.subjectId, input.organizationId),
    )
  }

  hasLongitudinalUnitPoolForPatient(
    scope: Scope,
    input: {
      readonly patientId: string
      readonly organizationId: string
      readonly isHospitalRootOrg: boolean
    },
  ): boolean {
    if (input.isHospitalRootOrg) {
      return this.#database.driver.prepare(`
        SELECT 1
        FROM care_team_assignment
        WHERE workspace_id = ?
          AND epoch = ?
          AND patient_id = ?
          AND status = 'active'
          AND team_role = 'unit-pool'
          AND subject_kind IN (${LONGITUDINAL_SUBJECT_KINDS_SQL})
        LIMIT 1
      `).get(scope.workspaceId, scope.epoch, input.patientId) !== undefined
    }
    return this.#database.driver.prepare(`
      SELECT 1
      FROM care_team_assignment
      WHERE workspace_id = ?
        AND epoch = ?
        AND patient_id = ?
        AND status = 'active'
        AND team_role = 'unit-pool'
        AND subject_kind IN (${LONGITUDINAL_SUBJECT_KINDS_SQL})
        AND organization_id = ?
      LIMIT 1
    `).get(scope.workspaceId, scope.epoch, input.patientId, input.organizationId) !== undefined
  }

  listInpatientUnitPoolForSubject(
    scope: Scope,
    input: {
      readonly admissionId: string
      readonly organizationId: string
      readonly locationId: string
      readonly currentBusinessTimeUtc: string
    },
  ): AccessAssignmentRow[] {
    return z.array(accessAssignmentRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT
          assignment_id, patient_id, subject_kind, subject_id,
          team_role, organization_id, location_id, practitioner_role_id,
          status, readonly_until
        FROM care_team_assignment
        WHERE workspace_id = ?
          AND epoch = ?
          AND subject_kind = 'inpatient'
          AND subject_id = ?
          AND team_role = 'unit-pool'
          AND organization_id = ?
          AND location_id = ?
          AND (
            status IN ('active', 'completed')
            OR (status = 'handed-off-readonly' AND readonly_until >= ?)
          )
      `).all(
        scope.workspaceId,
        scope.epoch,
        input.admissionId,
        input.organizationId,
        input.locationId,
        input.currentBusinessTimeUtc,
      ),
    )
  }

  listInpatientUnitPoolForPatient(
    scope: Scope,
    input: {
      readonly patientId: string
      readonly organizationId: string
      readonly locationId: string
      readonly currentBusinessTimeUtc: string
    },
  ): AccessAssignmentRow[] {
    return z.array(accessAssignmentRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT
          assignment_id, patient_id, subject_kind, subject_id,
          team_role, organization_id, location_id, practitioner_role_id,
          status, readonly_until
        FROM care_team_assignment
        WHERE workspace_id = ?
          AND epoch = ?
          AND team_role = 'unit-pool'
          AND organization_id = ?
          AND location_id = ?
          AND patient_id = ?
          AND subject_kind = 'inpatient'
          AND (
            status IN ('active', 'completed')
            OR (status = 'handed-off-readonly' AND readonly_until >= ?)
          )
      `).all(
        scope.workspaceId,
        scope.epoch,
        input.organizationId,
        input.locationId,
        input.patientId,
        input.currentBusinessTimeUtc,
      ),
    )
  }

  buildPersonalSubjectPredicate(
    refs: SubjectSqlColumnRefs,
    input: {
      readonly practitionerRoleId: string
      readonly subjectKind?: CareTeamSubjectKind | undefined
      readonly mode: 'read' | 'write'
      readonly currentBusinessTimeUtc: string
    },
  ): SqlPredicate {
    const params: Array<string | number> = [input.practitionerRoleId]
    const subjectKindClause = input.subjectKind !== undefined
      ? (params.push(input.subjectKind), 'AND cta.subject_kind = ?')
      : refs.subjectKindExpr !== undefined
        ? `AND cta.subject_kind = ${refs.subjectKindExpr}`
        : ''
    const patientClause = refs.patientIdExpr === undefined
      ? ''
      : `AND cta.patient_id = ${refs.patientIdExpr}`
    const statusClause = input.mode === 'write'
      ? `AND cta.status = 'active'`
      : (params.push(input.currentBusinessTimeUtc),
        `AND (cta.status IN ('active', 'completed') OR (cta.status = 'handed-off-readonly' AND cta.readonly_until >= ?))`)
    return {
      sql: `EXISTS (
        SELECT 1
        FROM care_team_assignment AS cta
        WHERE cta.workspace_id = ${refs.workspaceIdExpr}
          AND cta.epoch = ${refs.epochExpr}
          AND cta.practitioner_role_id = ?
          ${patientClause}
          ${subjectKindClause}
          AND cta.subject_id = ${refs.subjectIdExpr}
          AND cta.team_role IN (${PERSONAL_TEAM_ROLES_SQL})
          ${statusClause}
      )`,
      params,
    }
  }

  buildFollowupPatientScopedSubjectReadPredicate(
    refs: SubjectSqlColumnRefs,
    input: {
      readonly practitionerRoleId: string
      readonly currentBusinessTimeUtc: string
    },
  ): SqlPredicate {
    if (refs.patientIdExpr === undefined) {
      return { sql: '1 = 0', params: [] }
    }
    return {
      sql: `EXISTS (
        SELECT 1
        FROM care_team_assignment AS cta
        WHERE cta.workspace_id = ${refs.workspaceIdExpr}
          AND cta.epoch = ${refs.epochExpr}
          AND cta.practitioner_role_id = ?
          AND cta.patient_id = ${refs.patientIdExpr}
          AND cta.team_role = 'followup-nurse'
          AND cta.subject_kind IN ('patient', 'care-plan', 'diagnostic-closure')
          AND (
            cta.status IN ('active', 'completed')
            OR (cta.status = 'handed-off-readonly' AND cta.readonly_until >= ?)
          )
      )`,
      params: [input.practitionerRoleId, input.currentBusinessTimeUtc],
    }
  }

  buildPersonalPatientPredicate(
    refs: PatientSqlColumnRefs,
    input: {
      readonly practitionerRoleId: string
      readonly currentBusinessTimeUtc: string
    },
  ): SqlPredicate {
    return {
      sql: `EXISTS (
        SELECT 1
        FROM care_team_assignment AS cta
        WHERE cta.workspace_id = ${refs.workspaceIdExpr}
          AND cta.epoch = ${refs.epochExpr}
          AND cta.practitioner_role_id = ?
          AND cta.patient_id = ${refs.patientIdExpr}
          AND cta.team_role IN (${PERSONAL_TEAM_ROLES_SQL})
          AND (
            cta.status IN ('active', 'completed')
            OR (cta.status = 'handed-off-readonly' AND cta.readonly_until >= ?)
          )
      )`,
      params: [input.practitionerRoleId, input.currentBusinessTimeUtc],
    }
  }

  buildPersonalPatientWritePredicate(
    refs: PatientSqlColumnRefs,
    input: {
      readonly practitionerRoleId: string
    },
  ): SqlPredicate {
    return {
      sql: `EXISTS (
        SELECT 1
        FROM care_team_assignment AS cta
        WHERE cta.workspace_id = ${refs.workspaceIdExpr}
          AND cta.epoch = ${refs.epochExpr}
          AND cta.practitioner_role_id = ?
          AND cta.patient_id = ${refs.patientIdExpr}
          AND cta.status = 'active'
          AND cta.team_role IN (${PERSONAL_TEAM_ROLES_SQL})
          AND (cta.team_role != 'backup-doctor' OR cta.subject_kind = 'patient')
      )`,
      params: [input.practitionerRoleId],
    }
  }

  buildInpatientUnitPoolPatientWritePredicate(
    refs: PatientSqlColumnRefs,
    input: {
      readonly organizationId: string
      readonly locationId: string
    },
  ): SqlPredicate {
    return {
      sql: `EXISTS (
        SELECT 1
        FROM care_team_assignment AS cta
        WHERE cta.workspace_id = ${refs.workspaceIdExpr}
          AND cta.epoch = ${refs.epochExpr}
          AND cta.team_role = 'unit-pool'
          AND cta.organization_id = ?
          AND cta.location_id = ?
          AND cta.patient_id = ${refs.patientIdExpr}
          AND cta.status = 'active'
          AND cta.subject_kind = 'inpatient'
      )`,
      params: [input.organizationId, input.locationId],
    }
  }

  buildOutpatientUnitPoolSubjectPredicate(
    refs: SubjectSqlColumnRefs,
    input: {
      readonly organizationId: string
      readonly isHospitalRootOrg: boolean
    },
  ): SqlPredicate {
    const patientClause = refs.patientIdExpr === undefined
      ? ''
      : `AND cta.patient_id = ${refs.patientIdExpr}`
    if (input.isHospitalRootOrg) {
      return {
        sql: `EXISTS (
          SELECT 1
          FROM care_team_assignment AS cta
          WHERE cta.workspace_id = ${refs.workspaceIdExpr}
            AND cta.epoch = ${refs.epochExpr}
            ${patientClause}
            AND cta.status = 'active'
            AND cta.team_role = 'unit-pool'
            AND cta.subject_kind = 'outpatient'
            AND cta.subject_id = ${refs.subjectIdExpr}
        )`,
        params: [],
      }
    }
    return {
      sql: `EXISTS (
        SELECT 1
        FROM care_team_assignment AS cta
        WHERE cta.workspace_id = ${refs.workspaceIdExpr}
          AND cta.epoch = ${refs.epochExpr}
          AND cta.team_role = 'unit-pool'
          AND cta.organization_id = ?
          AND cta.location_id IS NULL
          ${patientClause}
          AND cta.status = 'active'
          AND cta.subject_kind = 'outpatient'
          AND cta.subject_id = ${refs.subjectIdExpr}
      )`,
      params: [input.organizationId],
    }
  }

  buildOutpatientUnitPoolPatientPredicate(
    refs: PatientSqlColumnRefs,
    input: {
      readonly organizationId: string
      readonly isHospitalRootOrg: boolean
    },
  ): SqlPredicate {
    if (input.isHospitalRootOrg) {
      return {
        sql: `EXISTS (
          SELECT 1
          FROM care_team_assignment AS cta
          WHERE cta.workspace_id = ${refs.workspaceIdExpr}
            AND cta.epoch = ${refs.epochExpr}
            AND cta.patient_id = ${refs.patientIdExpr}
            AND cta.status = 'active'
            AND cta.team_role = 'unit-pool'
            AND cta.subject_kind = 'outpatient'
        )`,
        params: [],
      }
    }
    return {
      sql: `EXISTS (
        SELECT 1
        FROM care_team_assignment AS cta
        WHERE cta.workspace_id = ${refs.workspaceIdExpr}
          AND cta.epoch = ${refs.epochExpr}
          AND cta.team_role = 'unit-pool'
          AND cta.organization_id = ?
          AND cta.location_id IS NULL
          AND cta.patient_id = ${refs.patientIdExpr}
          AND cta.status = 'active'
          AND cta.subject_kind = 'outpatient'
      )`,
      params: [input.organizationId],
    }
  }

  buildLongitudinalUnitPoolSubjectPredicate(
    refs: SubjectSqlColumnRefs,
    input: {
      readonly subjectKind?: 'diagnostic-closure' | 'care-plan' | 'patient' | undefined
      readonly excludePatientSubjectKind?: boolean | undefined
      readonly organizationId: string
      readonly isHospitalRootOrg: boolean
    },
  ): SqlPredicate {
    const patientClause = refs.patientIdExpr === undefined
      ? ''
      : `AND cta.patient_id = ${refs.patientIdExpr}`
    const allowedKindsSql = input.excludePatientSubjectKind === true
      ? LONGITUDINAL_NON_PATIENT_SUBJECT_KINDS_SQL
      : LONGITUDINAL_SUBJECT_KINDS_SQL
    const params: Array<string | number> = []
    const subjectKindClause = input.subjectKind !== undefined
      ? (params.push(input.subjectKind), 'AND cta.subject_kind = ?')
      : refs.subjectKindExpr !== undefined
        ? `AND cta.subject_kind = ${refs.subjectKindExpr} AND cta.subject_kind IN (${allowedKindsSql})`
        : `AND cta.subject_kind IN (${allowedKindsSql})`
    const orgClause = input.isHospitalRootOrg
      ? ''
      : (params.push(input.organizationId), 'AND cta.organization_id = ?')
    return {
      sql: `EXISTS (
        SELECT 1
        FROM care_team_assignment AS cta
        WHERE cta.workspace_id = ${refs.workspaceIdExpr}
          AND cta.epoch = ${refs.epochExpr}
          ${patientClause}
          AND cta.status = 'active'
          AND cta.team_role = 'unit-pool'
          ${subjectKindClause}
          ${orgClause}
          AND cta.subject_id = ${refs.subjectIdExpr}
      )`,
      params,
    }
  }

  buildLongitudinalUnitPoolPatientPredicate(
    refs: PatientSqlColumnRefs,
    input: {
      readonly organizationId: string
      readonly isHospitalRootOrg: boolean
    },
  ): SqlPredicate {
    if (input.isHospitalRootOrg) {
      return {
        sql: `EXISTS (
          SELECT 1
          FROM care_team_assignment AS cta
          WHERE cta.workspace_id = ${refs.workspaceIdExpr}
            AND cta.epoch = ${refs.epochExpr}
            AND cta.patient_id = ${refs.patientIdExpr}
            AND cta.status = 'active'
            AND cta.team_role = 'unit-pool'
            AND cta.subject_kind IN (${LONGITUDINAL_SUBJECT_KINDS_SQL})
        )`,
        params: [],
      }
    }
    return {
      sql: `EXISTS (
        SELECT 1
        FROM care_team_assignment AS cta
        WHERE cta.workspace_id = ${refs.workspaceIdExpr}
          AND cta.epoch = ${refs.epochExpr}
          AND cta.patient_id = ${refs.patientIdExpr}
          AND cta.status = 'active'
          AND cta.team_role = 'unit-pool'
          AND cta.subject_kind IN (${LONGITUDINAL_SUBJECT_KINDS_SQL})
          AND cta.organization_id = ?
      )`,
      params: [input.organizationId],
    }
  }

  buildInpatientUnitPoolSubjectPredicate(
    refs: SubjectSqlColumnRefs,
    input: {
      readonly organizationId: string
      readonly locationId: string
      readonly mode: 'read' | 'write'
      readonly currentBusinessTimeUtc: string
    },
  ): SqlPredicate {
    const patientClause = refs.patientIdExpr === undefined
      ? ''
      : `AND cta.patient_id = ${refs.patientIdExpr}`
    const params: Array<string | number> = [input.organizationId, input.locationId]
    const statusClause = input.mode === 'write'
      ? `AND cta.status = 'active'`
      : (params.push(input.currentBusinessTimeUtc),
        `AND (cta.status IN ('active', 'completed') OR (cta.status = 'handed-off-readonly' AND cta.readonly_until >= ?))`)
    return {
      sql: `EXISTS (
        SELECT 1
        FROM care_team_assignment AS cta
        WHERE cta.workspace_id = ${refs.workspaceIdExpr}
          AND cta.epoch = ${refs.epochExpr}
          AND cta.team_role = 'unit-pool'
          AND cta.organization_id = ?
          AND cta.location_id = ?
          ${patientClause}
          AND cta.subject_kind = 'inpatient'
          AND cta.subject_id = ${refs.subjectIdExpr}
          ${statusClause}
      )`,
      params,
    }
  }

  buildInpatientUnitPoolPatientPredicate(
    refs: PatientSqlColumnRefs,
    input: {
      readonly organizationId: string
      readonly locationId: string
      readonly currentBusinessTimeUtc: string
    },
  ): SqlPredicate {
    return {
      sql: `EXISTS (
        SELECT 1
        FROM care_team_assignment AS cta
        WHERE cta.workspace_id = ${refs.workspaceIdExpr}
          AND cta.epoch = ${refs.epochExpr}
          AND cta.team_role = 'unit-pool'
          AND cta.organization_id = ?
          AND cta.location_id = ?
          AND cta.patient_id = ${refs.patientIdExpr}
          AND cta.subject_kind = 'inpatient'
          AND (
            cta.status IN ('active', 'completed')
            OR (cta.status = 'handed-off-readonly' AND cta.readonly_until >= ?)
          )
      )`,
      params: [input.organizationId, input.locationId, input.currentBusinessTimeUtc],
    }
  }

  buildOutpatientNotCompletedGuard(refs: {
    readonly workspaceIdExpr: string
    readonly epochExpr: string
    readonly caseIdExpr: string
  }): SqlPredicate {
    return {
      sql: `NOT EXISTS (
        SELECT 1
        FROM care_team_assignment AS done_cta
        WHERE done_cta.workspace_id = ${refs.workspaceIdExpr}
          AND done_cta.epoch = ${refs.epochExpr}
          AND done_cta.subject_kind = 'outpatient'
          AND done_cta.subject_id = ${refs.caseIdExpr}
          AND done_cta.status = 'completed'
          AND done_cta.team_role = 'outpatient-attending'
      )`,
      params: [],
    }
  }

  buildOutpatientCompletedGuard(
    refs: {
      readonly workspaceIdExpr: string
      readonly epochExpr: string
      readonly caseIdExpr: string
    },
    options?: {
      readonly completedFrom?: string | undefined
      readonly completedTo?: string | undefined
    },
  ): { readonly predicate: SqlPredicate; readonly completedAtExpr: string } {
    const params: Array<string | number> = []
    const dateClauses: string[] = []
    if (options?.completedFrom !== undefined) {
      dateClauses.push('AND substr(done_cta.ended_at, 1, 10) >= ?')
      params.push(options.completedFrom)
    }
    if (options?.completedTo !== undefined) {
      dateClauses.push('AND substr(done_cta.ended_at, 1, 10) <= ?')
      params.push(options.completedTo)
    }
    return {
      predicate: {
        sql: `EXISTS (
          SELECT 1
          FROM care_team_assignment AS done_cta
          WHERE done_cta.workspace_id = ${refs.workspaceIdExpr}
            AND done_cta.epoch = ${refs.epochExpr}
            AND done_cta.subject_kind = 'outpatient'
            AND done_cta.subject_id = ${refs.caseIdExpr}
            AND done_cta.status = 'completed'
            AND done_cta.team_role = 'outpatient-attending'
            AND done_cta.ended_at IS NOT NULL
            ${dateClauses.join('\n            ')}
        )`,
        params,
      },
      completedAtExpr: `(
        SELECT MAX(done_cta.ended_at)
        FROM care_team_assignment AS done_cta
        WHERE done_cta.workspace_id = ${refs.workspaceIdExpr}
          AND done_cta.epoch = ${refs.epochExpr}
          AND done_cta.subject_kind = 'outpatient'
          AND done_cta.subject_id = ${refs.caseIdExpr}
          AND done_cta.status = 'completed'
          AND done_cta.team_role = 'outpatient-attending'
      )`,
    }
  }
}
