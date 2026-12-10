import {
  careTeamAssignmentSchema,
  careTeamAssignmentStatusSchema,
  careTeamRoleSchema,
  careTeamSourceKindSchema,
  careTeamSubjectKindSchema,
  type CareTeamAssignment,
  type CareTeamAssignmentStatus,
  type CareTeamRole,
  type CareTeamSourceKind,
  type CareTeamSubjectKind,
} from '@clinmesh/contracts/care-team'
import { roleCodeSchema, type RoleCode } from '@clinmesh/contracts/his'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'

export interface CareTeamScope {
  readonly workspaceId: string
  readonly epoch: string
}

const careTeamAssignmentRowSchema = z.object({
  workspace_id: z.string().min(1),
  epoch: z.string().min(1),
  assignment_id: z.string().min(1),
  patient_id: z.string().min(1),
  subject_kind: careTeamSubjectKindSchema,
  subject_id: z.string().min(1),
  team_role: careTeamRoleSchema,
  organization_id: z.string().min(1),
  location_id: z.string().min(1).nullable(),
  practitioner_role_id: z.string().min(1).nullable(),
  status: careTeamAssignmentStatusSchema,
  readonly_until: z.string().min(1).nullable(),
  source_kind: careTeamSourceKindSchema,
  source_reference: z.string().min(1).nullable(),
  transferred_from_practitioner_role_id: z.string().min(1).nullable(),
  assigned_by_actor_id: z.string().min(1),
  assigned_at: z.string().min(1),
  ended_at: z.string().min(1).nullable(),
}).strict()

type CareTeamAssignmentRow = z.infer<typeof careTeamAssignmentRowSchema>

const transferTargetRoleRowSchema = z.object({
  practitioner_role_id: z.string().min(1),
  practitioner_id: z.string().min(1),
  role_code: roleCodeSchema,
  organization_id: z.string().min(1),
  location_id: z.string().min(1),
  active: z.number().int(),
  membership_count: z.number().int().nonnegative(),
  active_membership_count: z.number().int().nonnegative(),
}).strict()

export interface TransferTargetRoleRecord {
  readonly practitionerRoleId: string
  readonly practitionerId: string
  readonly roleCode: RoleCode
  readonly organizationId: string
  readonly locationId: string
  readonly active: boolean
  readonly hasSuspendedOnlyMembership: boolean
}

function rowToCareTeamAssignment(row: CareTeamAssignmentRow): CareTeamAssignment {
  return careTeamAssignmentSchema.parse({
    assignmentId: row.assignment_id,
    patientId: row.patient_id,
    subjectKind: row.subject_kind,
    subjectId: row.subject_id,
    teamRole: row.team_role,
    organizationId: row.organization_id,
    locationId: row.location_id,
    practitionerRoleId: row.practitioner_role_id,
    status: row.status,
    readonlyUntil: row.readonly_until,
    sourceKind: row.source_kind,
    sourceReference: row.source_reference,
    transferredFromPractitionerRoleId: row.transferred_from_practitioner_role_id,
    assignedByActorId: row.assigned_by_actor_id,
    assignedAt: row.assigned_at,
    endedAt: row.ended_at,
  })
}

export interface InsertCareTeamAssignmentRowInput {
  readonly workspaceId: string
  readonly epoch: string
  readonly assignmentId: string
  readonly patientId: string
  readonly subjectKind: CareTeamSubjectKind
  readonly subjectId: string
  readonly teamRole: CareTeamRole
  readonly organizationId: string
  readonly locationId: string | null
  readonly practitionerRoleId: string | null
  readonly status: CareTeamAssignmentStatus
  readonly readonlyUntil: string | null
  readonly sourceKind: CareTeamSourceKind
  readonly sourceReference: string | null
  readonly transferredFromPractitionerRoleId: string | null
  readonly assignedByActorId: string
  readonly assignedAt: string
  readonly endedAt: string | null
}

/**
 * 照护团队授权投影仓储，仅访问 `identity` 模块自有表：
 * `care_team_assignment`、`practitioner_role_binding`、`membership_practitioner_role`、`workspace_membership`。
 */
export class CareTeamRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  insertAssignment(input: InsertCareTeamAssignmentRowInput): CareTeamAssignment {
    this.#database.driver.prepare(`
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
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.workspaceId,
      input.epoch,
      input.assignmentId,
      input.patientId,
      input.subjectKind,
      input.subjectId,
      input.teamRole,
      input.organizationId,
      input.locationId,
      input.practitionerRoleId,
      input.status,
      input.readonlyUntil,
      input.sourceKind,
      input.sourceReference,
      input.transferredFromPractitionerRoleId,
      input.assignedByActorId,
      input.assignedAt,
      input.endedAt,
    )
    return careTeamAssignmentSchema.parse({
      assignmentId: input.assignmentId,
      patientId: input.patientId,
      subjectKind: input.subjectKind,
      subjectId: input.subjectId,
      teamRole: input.teamRole,
      organizationId: input.organizationId,
      locationId: input.locationId,
      practitionerRoleId: input.practitionerRoleId,
      status: input.status,
      readonlyUntil: input.readonlyUntil,
      sourceKind: input.sourceKind,
      sourceReference: input.sourceReference,
      transferredFromPractitionerRoleId: input.transferredFromPractitionerRoleId,
      assignedByActorId: input.assignedByActorId,
      assignedAt: input.assignedAt,
      endedAt: input.endedAt,
    })
  }

  listAssignmentsBySubject(
    scope: CareTeamScope,
    input: {
      readonly subjectKind: CareTeamSubjectKind
      readonly subjectId: string
      readonly status?: CareTeamAssignmentStatus | undefined
    },
  ): CareTeamAssignment[] {
    const rawRows = input.status === undefined
      ? this.#database.driver.prepare(`
          SELECT *
          FROM care_team_assignment
          WHERE workspace_id = ?
            AND epoch = ?
            AND subject_kind = ?
            AND subject_id = ?
          ORDER BY assigned_at ASC, assignment_id ASC
        `).all(scope.workspaceId, scope.epoch, input.subjectKind, input.subjectId)
      : this.#database.driver.prepare(`
          SELECT *
          FROM care_team_assignment
          WHERE workspace_id = ?
            AND epoch = ?
            AND subject_kind = ?
            AND subject_id = ?
            AND status = ?
          ORDER BY assigned_at ASC, assignment_id ASC
        `).all(scope.workspaceId, scope.epoch, input.subjectKind, input.subjectId, input.status)

    return z.array(careTeamAssignmentRowSchema).parse(rawRows).map(rowToCareTeamAssignment)
  }

  findAssignmentById(
    scope: CareTeamScope,
    assignmentId: string,
  ): CareTeamAssignment | undefined {
    const raw = this.#database.driver.prepare(`
      SELECT *
      FROM care_team_assignment
      WHERE workspace_id = ?
        AND epoch = ?
        AND assignment_id = ?
    `).get(scope.workspaceId, scope.epoch, assignmentId)
    if (raw === undefined) return undefined
    return rowToCareTeamAssignment(careTeamAssignmentRowSchema.parse(raw))
  }

  findActiveUnitPool(
    scope: CareTeamScope,
    input: {
      readonly subjectKind: CareTeamSubjectKind
      readonly subjectId: string
      readonly organizationId: string
      readonly locationId: string | null
    },
  ): CareTeamAssignment | undefined {
    const raw = this.#database.driver.prepare(`
      SELECT *
      FROM care_team_assignment
      WHERE workspace_id = ?
        AND epoch = ?
        AND subject_kind = ?
        AND subject_id = ?
        AND team_role = 'unit-pool'
        AND organization_id = ?
        AND coalesce(location_id, '') = coalesce(?, '')
        AND status = 'active'
      LIMIT 1
    `).get(
      scope.workspaceId,
      scope.epoch,
      input.subjectKind,
      input.subjectId,
      input.organizationId,
      input.locationId,
    )
    if (raw === undefined) return undefined
    return rowToCareTeamAssignment(careTeamAssignmentRowSchema.parse(raw))
  }

  findActiveOutpatientAttending(
    scope: CareTeamScope,
    caseId: string,
  ): CareTeamAssignment | undefined {
    return this.findActiveAttendingBySubject(scope, {
      subjectKind: 'outpatient',
      subjectId: caseId,
    })
  }

  findActiveAttendingBySubject(
    scope: CareTeamScope,
    input: {
      readonly subjectKind: CareTeamSubjectKind
      readonly subjectId: string
    },
  ): CareTeamAssignment | undefined {
    const raw = this.#database.driver.prepare(`
      SELECT *
      FROM care_team_assignment
      WHERE workspace_id = ?
        AND epoch = ?
        AND subject_kind = ?
        AND subject_id = ?
        AND team_role = 'outpatient-attending'
        AND status = 'active'
      LIMIT 1
    `).get(scope.workspaceId, scope.epoch, input.subjectKind, input.subjectId)
    if (raw === undefined) return undefined
    return rowToCareTeamAssignment(careTeamAssignmentRowSchema.parse(raw))
  }

  findActiveMemberAssignment(
    scope: CareTeamScope,
    input: {
      readonly subjectKind: CareTeamSubjectKind
      readonly subjectId: string
      readonly teamRole: Exclude<CareTeamRole, 'unit-pool'>
      readonly practitionerRoleId: string
    },
  ): CareTeamAssignment | undefined {
    const raw = this.#database.driver.prepare(`
      SELECT *
      FROM care_team_assignment
      WHERE workspace_id = ?
        AND epoch = ?
        AND subject_kind = ?
        AND subject_id = ?
        AND team_role = ?
        AND practitioner_role_id = ?
        AND status = 'active'
      LIMIT 1
    `).get(
      scope.workspaceId,
      scope.epoch,
      input.subjectKind,
      input.subjectId,
      input.teamRole,
      input.practitionerRoleId,
    )
    if (raw === undefined) return undefined
    return rowToCareTeamAssignment(careTeamAssignmentRowSchema.parse(raw))
  }

  findLatestRestorableAttendingBySubject(
    scope: CareTeamScope,
    input: {
      readonly subjectKind: 'diagnostic-closure' | 'care-plan'
      readonly subjectId: string
    },
  ): CareTeamAssignment | undefined {
    const raw = this.#database.driver.prepare(`
      SELECT *
      FROM care_team_assignment
      WHERE workspace_id = ?
        AND epoch = ?
        AND subject_kind = ?
        AND subject_id = ?
        AND team_role = 'outpatient-attending'
        AND status IN ('completed', 'ended')
      ORDER BY ended_at DESC, assigned_at DESC, assignment_id DESC
      LIMIT 1
    `).get(scope.workspaceId, scope.epoch, input.subjectKind, input.subjectId)
    if (raw === undefined) return undefined
    return rowToCareTeamAssignment(careTeamAssignmentRowSchema.parse(raw))
  }

  restoreAttendingAssignment(
    scope: CareTeamScope,
    assignmentId: string,
  ): CareTeamAssignment | undefined {
    const result = this.#database.driver.prepare(`
      UPDATE care_team_assignment
      SET status = 'active',
          ended_at = NULL,
          readonly_until = NULL
      WHERE workspace_id = ?
        AND epoch = ?
        AND assignment_id = ?
        AND team_role = 'outpatient-attending'
        AND status IN ('completed', 'ended')
    `).run(scope.workspaceId, scope.epoch, assignmentId)
    if (result.changes !== 1) return undefined
    return this.findAssignmentById(scope, assignmentId)
  }

  endAssignmentById(
    scope: CareTeamScope,
    input: { readonly assignmentId: string; readonly endedAt: string },
  ): CareTeamAssignment | undefined {
    const result = this.#database.driver.prepare(`
      UPDATE care_team_assignment
      SET status = 'ended',
          ended_at = ?
      WHERE workspace_id = ?
        AND epoch = ?
        AND assignment_id = ?
        AND status = 'active'
    `).run(input.endedAt, scope.workspaceId, scope.epoch, input.assignmentId)
    if (result.changes !== 1) return undefined
    return this.findAssignmentById(scope, input.assignmentId)
  }

  closeActiveLongitudinalAssignments(
    scope: CareTeamScope,
    input: {
      readonly subjectKind: 'diagnostic-closure' | 'care-plan'
      readonly subjectId: string
      readonly endedAt: string
    },
  ): {
    readonly completedAttendings: CareTeamAssignment[]
    readonly endedAssignments: CareTeamAssignment[]
  } {
    const activeRows = this.listAssignmentsBySubject(scope, {
      subjectKind: input.subjectKind,
      subjectId: input.subjectId,
      status: 'active',
    })
    if (activeRows.length === 0) {
      return { completedAttendings: [], endedAssignments: [] }
    }

    const completedAttendings: CareTeamAssignment[] = []
    const endedAssignments: CareTeamAssignment[] = []
    const updateStmt = this.#database.driver.prepare(`
      UPDATE care_team_assignment
      SET status = ?,
          ended_at = ?
      WHERE workspace_id = ?
        AND epoch = ?
        AND assignment_id = ?
        AND status = 'active'
    `)

    for (const row of activeRows) {
      const nextStatus: CareTeamAssignmentStatus =
        row.teamRole === 'outpatient-attending' || row.teamRole === 'inpatient-attending'
          ? 'completed'
          : 'ended'
      const result = updateStmt.run(
        nextStatus,
        input.endedAt,
        scope.workspaceId,
        scope.epoch,
        row.assignmentId,
      )
      if (result.changes !== 1) continue
      const updated = this.findAssignmentById(scope, row.assignmentId)
      if (updated === undefined) continue
      if (nextStatus === 'completed') {
        completedAttendings.push(updated)
      } else {
        endedAssignments.push(updated)
      }
    }

    return { completedAttendings, endedAssignments }
  }

  endActiveOutpatientUnitPools(
    scope: CareTeamScope,
    input: { readonly caseId: string; readonly endedAt: string },
  ): number {
    const result = this.#database.driver.prepare(`
      UPDATE care_team_assignment
      SET status = 'ended',
          ended_at = ?
      WHERE workspace_id = ?
        AND epoch = ?
        AND subject_kind = 'outpatient'
        AND subject_id = ?
        AND team_role = 'unit-pool'
        AND status = 'active'
    `).run(input.endedAt, scope.workspaceId, scope.epoch, input.caseId)
    return result.changes
  }

  completeActiveOutpatientAttending(
    scope: CareTeamScope,
    input: { readonly caseId: string; readonly endedAt: string },
  ): CareTeamAssignment | undefined {
    const active = this.findActiveOutpatientAttending(scope, input.caseId)
    if (active === undefined) return undefined
    const result = this.#database.driver.prepare(`
      UPDATE care_team_assignment
      SET status = 'completed',
          ended_at = ?
      WHERE workspace_id = ?
        AND epoch = ?
        AND assignment_id = ?
        AND status = 'active'
    `).run(input.endedAt, scope.workspaceId, scope.epoch, active.assignmentId)
    if (result.changes !== 1) return undefined
    return this.findAssignmentById(scope, active.assignmentId)
  }

  handoffActiveOutpatientAttendingOptimistic(
    scope: CareTeamScope,
    input: {
      readonly caseId: string
      readonly expectedAssignmentId: string
      readonly fromPractitionerRoleId: string
      readonly endedAt: string
      readonly readonlyUntil: string
    },
  ): CareTeamAssignment | undefined {
    const result = this.#database.driver.prepare(`
      UPDATE care_team_assignment
      SET status = 'handed-off-readonly',
          ended_at = ?,
          readonly_until = ?
      WHERE workspace_id = ?
        AND epoch = ?
        AND assignment_id = ?
        AND subject_kind = 'outpatient'
        AND subject_id = ?
        AND team_role = 'outpatient-attending'
        AND practitioner_role_id = ?
        AND status = 'active'
    `).run(
      input.endedAt,
      input.readonlyUntil,
      scope.workspaceId,
      scope.epoch,
      input.expectedAssignmentId,
      input.caseId,
      input.fromPractitionerRoleId,
    )
    if (result.changes !== 1) return undefined
    return this.findAssignmentById(scope, input.expectedAssignmentId)
  }

  handoffActiveInpatientWardPool(
    scope: CareTeamScope,
    input: {
      readonly admissionId: string
      readonly organizationId: string
      readonly wardId: string
      readonly endedAt: string
      readonly readonlyUntil: string
    },
  ): CareTeamAssignment | undefined {
    const existing = this.findActiveUnitPool(scope, {
      subjectKind: 'inpatient',
      subjectId: input.admissionId,
      organizationId: input.organizationId,
      locationId: input.wardId,
    })
    if (existing === undefined) return undefined
    const result = this.#database.driver.prepare(`
      UPDATE care_team_assignment
      SET status = 'handed-off-readonly',
          ended_at = ?,
          readonly_until = ?
      WHERE workspace_id = ?
        AND epoch = ?
        AND assignment_id = ?
        AND status = 'active'
    `).run(
      input.endedAt,
      input.readonlyUntil,
      scope.workspaceId,
      scope.epoch,
      existing.assignmentId,
    )
    if (result.changes !== 1) return undefined
    return this.findAssignmentById(scope, existing.assignmentId)
  }

  findPractitionerRoleForTransfer(
    workspaceId: string,
    practitionerRoleId: string,
  ): TransferTargetRoleRecord | undefined {
    const raw = this.#database.driver.prepare(`
      SELECT
        prb.practitioner_role_id,
        prb.practitioner_id,
        prb.role_code,
        prb.organization_id,
        prb.location_id,
        prb.active,
        (
          SELECT COUNT(*)
          FROM membership_practitioner_role AS mpr
          WHERE mpr.workspace_id = prb.workspace_id
            AND mpr.practitioner_role_id = prb.practitioner_role_id
        ) AS membership_count,
        (
          SELECT COUNT(*)
          FROM membership_practitioner_role AS mpr
          JOIN workspace_membership AS wm
            ON wm.workspace_id = mpr.workspace_id
           AND wm.membership_id = mpr.membership_id
          WHERE mpr.workspace_id = prb.workspace_id
            AND mpr.practitioner_role_id = prb.practitioner_role_id
            AND wm.status = 'active'
        ) AS active_membership_count
      FROM practitioner_role_binding AS prb
      WHERE prb.workspace_id = ?
        AND prb.practitioner_role_id = ?
    `).get(workspaceId, practitionerRoleId)
    if (raw === undefined) return undefined
    const parsed = transferTargetRoleRowSchema.parse(raw)
    return {
      practitionerRoleId: parsed.practitioner_role_id,
      practitionerId: parsed.practitioner_id,
      roleCode: parsed.role_code,
      organizationId: parsed.organization_id,
      locationId: parsed.location_id,
      active: parsed.active === 1,
      hasSuspendedOnlyMembership: parsed.membership_count > 0 && parsed.active_membership_count === 0,
    }
  }
}
