import {
  listCareTeamAssignmentsQuerySchema,
  listCareTeamAssignmentsResponseSchema,
  transferCareTeamInputSchema,
  transferCareTeamResponseDataSchema,
  type CareTeamAssignment,
  type CareTeamRole,
  type CareTeamSourceKind,
  type CareTeamSubjectKind,
  type ListCareTeamAssignmentsQuery,
  type ListCareTeamAssignmentsResponse,
  type TransferCareTeamInput,
  type TransferCareTeamResponse,
} from '@clinmesh/contracts/care-team'
import { v7 as uuidv7 } from 'uuid'
import {
  resolveActorKind,
  type ActorContext,
  type BusinessClock,
  type ClinMeshDatabase,
  type CommandExecutor,
  type FhirRepository,
} from '../../../kernel/index.ts'
import { IdentityError } from '../domain/accounts.ts'
import {
  CareTeamTransferBlockedError,
  computeCareTeamReadonlyUntilUtc,
  isCareTeamTransferTargetInScope,
  normalizeCareTeamTimestampUtc,
} from '../domain/care-team.ts'
import { CareTeamRepository } from '../infra/care-team-repository.ts'
import type {
  AccessJudgmentPort,
  CareTeamServicePort,
  CareTeamTransferBlocker,
  ClaimOutpatientAttendingInput,
  CloseLongitudinalSubjectInput,
  CloseLongitudinalSubjectResult,
  CompleteOutpatientAttendingInput,
  OutpatientCareTeamResponsibilityPort,
  RecordBackupDoctorTakeoverInput,
  RecordFollowupNurseInput,
  RecordInpatientAdmissionPoolInput,
  RecordInpatientWardTransferInput,
  RecordLongitudinalAttendingInput,
  RecordLongitudinalUnitPoolInput,
  RecordOutpatientUnitPoolInput,
  RestoreLongitudinalAttendingInput,
} from '../ports.ts'

const CARE_TEAM_LIST_ALLOWED_ROLES = new Set<string>([
  'outpatient-doctor',
  'inpatient-doctor',
  'ward-nurse',
  'followup-nurse',
])

function extractOrganizationReferenceId(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const ref = (value as { reference?: unknown }).reference
  if (typeof ref !== 'string') return undefined
  const trimmed = ref.trim()
  if (!trimmed.startsWith('Organization/')) return undefined
  const id = trimmed.slice('Organization/'.length).trim()
  return id.length > 0 ? id : undefined
}

export interface CareTeamServiceOptions {
  readonly database: ClinMeshDatabase
  readonly fhir: FhirRepository
  readonly commands: CommandExecutor
  readonly businessClock?: BusinessClock | undefined
  readonly now?: (() => Date) | undefined
}

/**
 * 照护团队授权投影服务（归属 `identity` 模块）：
 * - 向 `outpatient` / `inpatient` 暴露事务内同步写入端口；
 * - 提供 `care-team.list` 查询与 `care-team.transfer` 门诊病例转交命令；
 * - 暴露低层转交前置阻塞扩展点（`registerTransferBlocker`）供高层模块在 `link` 阶段注入守卫。
 */
export class CareTeamService implements CareTeamServicePort {
  findOutpatientCaseId(scope: Pick<ActorContext, 'workspaceId' | 'epoch'>, assignmentId: string) {
    const assignment = this.#repository.findAssignmentById(scope, assignmentId)
    return assignment?.subjectKind === 'outpatient' ? assignment.subjectId : undefined
  }

  readonly #repository: CareTeamRepository
  readonly #fhir: FhirRepository
  readonly #commands: CommandExecutor
  readonly #businessClock: BusinessClock | undefined
  readonly #now: () => Date
  readonly #transferBlockers = new Set<CareTeamTransferBlocker>()
  #accessJudgment: AccessJudgmentPort | undefined
  #getOutpatientResponsibilitySync: (() => OutpatientCareTeamResponsibilityPort | undefined) | undefined

  constructor(options: CareTeamServiceOptions) {
    this.#repository = new CareTeamRepository(options.database)
    this.#fhir = options.fhir
    this.#commands = options.commands
    this.#businessClock = options.businessClock
    this.#now = options.now ?? (() => new Date())
  }

  attachAccessJudgment(port: AccessJudgmentPort | undefined): void {
    this.#accessJudgment = port
  }

  attachOutpatientResponsibilitySync(
    resolver: (() => OutpatientCareTeamResponsibilityPort | undefined) | undefined,
  ): void {
    this.#getOutpatientResponsibilitySync = resolver
  }

  registerTransferBlocker(blocker: CareTeamTransferBlocker): () => void {
    this.#transferBlockers.add(blocker)
    return () => {
      this.#transferBlockers.delete(blocker)
    }
  }

  recordOutpatientUnitPool(
    context: ActorContext,
    input: RecordOutpatientUnitPoolInput,
  ): CareTeamAssignment {
    const scope = { workspaceId: context.workspaceId, epoch: context.epoch }
    const existing = this.#repository.findActiveUnitPool(scope, {
      subjectKind: 'outpatient',
      subjectId: input.caseId,
      organizationId: input.departmentId,
      locationId: null,
    })
    if (existing !== undefined) {
      return existing
    }
    return this.#repository.insertAssignment({
      workspaceId: context.workspaceId,
      epoch: context.epoch,
      assignmentId: uuidv7(),
      patientId: input.patientId,
      subjectKind: 'outpatient',
      subjectId: input.caseId,
      teamRole: 'unit-pool',
      organizationId: input.departmentId,
      locationId: null,
      practitionerRoleId: null,
      status: 'active',
      readonlyUntil: null,
      sourceKind: input.sourceKind,
      sourceReference: input.sourceReference,
      transferredFromPractitionerRoleId: null,
      assignedByActorId: context.actorId,
      assignedAt: input.assignedAt,
      endedAt: null,
    })
  }

  claimOutpatientAttending(
    context: ActorContext,
    input: ClaimOutpatientAttendingInput,
  ): CareTeamAssignment {
    const scope = { workspaceId: context.workspaceId, epoch: context.epoch }
    this.#repository.endActiveOutpatientUnitPools(scope, {
      caseId: input.caseId,
      endedAt: input.assignedAt,
    })
    const existing = this.#repository.findActiveOutpatientAttending(scope, input.caseId)
    if (existing !== undefined) {
      if (existing.practitionerRoleId === input.practitionerRoleId) {
        return existing
      }
      throw new IdentityError(
        'CARE_TEAM_ASSIGNMENT_CONFLICT',
        '该门诊病例已存在其他生效中的主诊照护团队记录',
      )
    }
    return this.#repository.insertAssignment({
      workspaceId: context.workspaceId,
      epoch: context.epoch,
      assignmentId: uuidv7(),
      patientId: input.patientId,
      subjectKind: 'outpatient',
      subjectId: input.caseId,
      teamRole: 'outpatient-attending',
      organizationId: input.departmentId,
      locationId: null,
      practitionerRoleId: input.practitionerRoleId,
      status: 'active',
      readonlyUntil: null,
      sourceKind: input.sourceKind ?? 'outpatient-claim',
      sourceReference: input.sourceReference,
      transferredFromPractitionerRoleId: null,
      assignedByActorId: context.actorId,
      assignedAt: input.assignedAt,
      endedAt: null,
    })
  }

  completeOutpatientAttending(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    input: CompleteOutpatientAttendingInput,
  ): CareTeamAssignment | undefined {
    return this.#repository.completeActiveOutpatientAttending(
      { workspaceId: context.workspaceId, epoch: context.epoch },
      { caseId: input.caseId, endedAt: input.endedAt },
    )
  }

  recordInpatientAdmissionPool(
    context: ActorContext,
    input: RecordInpatientAdmissionPoolInput,
  ): CareTeamAssignment {
    const scope = { workspaceId: context.workspaceId, epoch: context.epoch }
    const existing = this.#repository.findActiveUnitPool(scope, {
      subjectKind: 'inpatient',
      subjectId: input.admissionId,
      organizationId: input.organizationId,
      locationId: input.wardId,
    })
    if (existing !== undefined) {
      return existing
    }
    return this.#repository.insertAssignment({
      workspaceId: context.workspaceId,
      epoch: context.epoch,
      assignmentId: uuidv7(),
      patientId: input.patientId,
      subjectKind: 'inpatient',
      subjectId: input.admissionId,
      teamRole: 'unit-pool',
      organizationId: input.organizationId,
      locationId: input.wardId,
      practitionerRoleId: null,
      status: 'active',
      readonlyUntil: null,
      sourceKind: 'inpatient-admission',
      sourceReference: input.sourceReference,
      transferredFromPractitionerRoleId: null,
      assignedByActorId: context.actorId,
      assignedAt: input.assignedAt,
      endedAt: null,
    })
  }

  recordInpatientWardTransfer(
    context: ActorContext,
    input: RecordInpatientWardTransferInput,
  ): {
    readonly previousPool: CareTeamAssignment | undefined
    readonly activePool: CareTeamAssignment
  } {
    const scope = { workspaceId: context.workspaceId, epoch: context.epoch }
    const readonlyUntil = computeCareTeamReadonlyUntilUtc(input.transferredAt)
    const previousPool = this.#repository.handoffActiveInpatientWardPool(scope, {
      admissionId: input.admissionId,
      organizationId: input.previousOrganizationId,
      wardId: input.previousWardId,
      endedAt: input.transferredAt,
      readonlyUntil,
    })
    const existingTarget = this.#repository.findActiveUnitPool(scope, {
      subjectKind: 'inpatient',
      subjectId: input.admissionId,
      organizationId: input.targetOrganizationId,
      locationId: input.targetWardId,
    })
    const activePool = existingTarget ?? this.#repository.insertAssignment({
      workspaceId: context.workspaceId,
      epoch: context.epoch,
      assignmentId: uuidv7(),
      patientId: input.patientId,
      subjectKind: 'inpatient',
      subjectId: input.admissionId,
      teamRole: 'unit-pool',
      organizationId: input.targetOrganizationId,
      locationId: input.targetWardId,
      practitionerRoleId: null,
      status: 'active',
      readonlyUntil: null,
      sourceKind: 'inpatient-transfer',
      sourceReference: `Task/${input.transferId}`,
      transferredFromPractitionerRoleId: null,
      assignedByActorId: context.actorId,
      assignedAt: input.transferredAt,
      endedAt: null,
    })
    return { previousPool, activePool }
  }

  recordLongitudinalAttending(
    context: ActorContext,
    input: RecordLongitudinalAttendingInput,
  ): CareTeamAssignment {
    const scope = { workspaceId: context.workspaceId, epoch: context.epoch }
    const existing = this.#repository.findActiveAttendingBySubject(scope, {
      subjectKind: input.subjectKind,
      subjectId: input.subjectId,
    })
    if (existing !== undefined) {
      if (existing.practitionerRoleId !== input.practitionerRoleId) {
        throw new IdentityError(
          'CARE_TEAM_ASSIGNMENT_CONFLICT',
          '该纵向主体已存在其他生效中的主诊照护团队记录',
        )
      }
      if (this.#isSameLongitudinalEvent(existing, input.sourceKind, input.sourceReference)) {
        return existing
      }
    }
    return this.#insertActiveLongitudinalAssignment(context, {
      patientId: input.patientId,
      subjectKind: input.subjectKind,
      subjectId: input.subjectId,
      teamRole: 'outpatient-attending',
      organizationId: input.organizationId,
      practitionerRoleId: input.practitionerRoleId,
      sourceKind: input.sourceKind,
      sourceReference: input.sourceReference,
      replaceExistingAssignmentId: existing?.assignmentId,
    })
  }

  recordFollowupNurse(
    context: ActorContext,
    input: RecordFollowupNurseInput,
  ): CareTeamAssignment {
    const scope = { workspaceId: context.workspaceId, epoch: context.epoch }
    const existing = this.#repository.findActiveMemberAssignment(scope, {
      subjectKind: input.subjectKind,
      subjectId: input.subjectId,
      teamRole: 'followup-nurse',
      practitionerRoleId: input.practitionerRoleId,
    })
    if (existing !== undefined && this.#isSameLongitudinalEvent(existing, input.sourceKind, input.sourceReference)) {
      return existing
    }
    return this.#insertActiveLongitudinalAssignment(context, {
      patientId: input.patientId,
      subjectKind: input.subjectKind,
      subjectId: input.subjectId,
      teamRole: 'followup-nurse',
      organizationId: input.organizationId,
      practitionerRoleId: input.practitionerRoleId,
      sourceKind: input.sourceKind,
      sourceReference: input.sourceReference,
      replaceExistingAssignmentId: existing?.assignmentId,
    })
  }

  recordLongitudinalUnitPool(
    context: ActorContext,
    input: RecordLongitudinalUnitPoolInput,
  ): CareTeamAssignment {
    const scope = { workspaceId: context.workspaceId, epoch: context.epoch }
    const existing = this.#repository.findActiveUnitPool(scope, {
      subjectKind: input.subjectKind,
      subjectId: input.subjectId,
      organizationId: input.organizationId,
      locationId: null,
    })
    if (existing !== undefined && this.#isSameLongitudinalEvent(existing, input.sourceKind, input.sourceReference)) {
      return existing
    }
    return this.#insertActiveLongitudinalAssignment(context, {
      patientId: input.patientId,
      subjectKind: input.subjectKind,
      subjectId: input.subjectId,
      teamRole: 'unit-pool',
      organizationId: input.organizationId,
      practitionerRoleId: null,
      sourceKind: input.sourceKind,
      sourceReference: input.sourceReference,
      replaceExistingAssignmentId: existing?.assignmentId,
    })
  }

  assertPlanRole(actor: ActorContext, roleId: string, code: 'outpatient-doctor' | 'followup-nurse', organizationId: string) {
    const role = this.#repository.findPractitionerRoleForTransfer(actor.workspaceId, roleId)
    if (!role?.active || role.hasSuspendedOnlyMembership || role.roleCode !== code || role.organizationId !== organizationId) {
      throw new IdentityError('ROLE_NOT_ALLOWED', '计划责任岗位不可用')
    }
  }

  activeClosureBackup(actor: ActorContext, closureId: string) {
    return this.#repository.listAssignmentsBySubject(actor, {
      subjectKind: 'diagnostic-closure', subjectId: closureId, status: 'active',
    }).findLast(row => row.teamRole === 'backup-doctor')?.practitionerRoleId ?? undefined
  }

  recordBackupDoctorTakeover(
    context: ActorContext,
    input: RecordBackupDoctorTakeoverInput,
  ): CareTeamAssignment {
    const scope = { workspaceId: context.workspaceId, epoch: context.epoch }
    const existing = this.#repository.findActiveMemberAssignment(scope, {
      subjectKind: input.subjectKind,
      subjectId: input.subjectId,
      teamRole: 'backup-doctor',
      practitionerRoleId: input.practitionerRoleId,
    })
    if (existing !== undefined && this.#isSameLongitudinalEvent(existing, 'escalation-takeover', input.sourceReference)) {
      return existing
    }
    return this.#insertActiveLongitudinalAssignment(context, {
      patientId: input.patientId,
      subjectKind: input.subjectKind,
      subjectId: input.subjectId,
      teamRole: 'backup-doctor',
      organizationId: input.organizationId,
      practitionerRoleId: input.practitionerRoleId,
      sourceKind: 'escalation-takeover',
      sourceReference: input.sourceReference,
      replaceExistingAssignmentId: existing?.assignmentId,
    })
  }

  restoreLongitudinalAttending(
    context: Pick<ActorContext, 'workspaceId' | 'epoch' | 'scenarioRunId'>,
    input: RestoreLongitudinalAttendingInput,
  ): CareTeamAssignment | undefined {
    const scope = { workspaceId: context.workspaceId, epoch: context.epoch }
    const existingActive = this.#repository.findActiveAttendingBySubject(scope, {
      subjectKind: input.subjectKind,
      subjectId: input.subjectId,
    })
    if (existingActive !== undefined) {
      throw new IdentityError(
        'CARE_TEAM_ASSIGNMENT_CONFLICT',
        '该纵向主体已存在生效中的主诊照护团队记录，无法恢复历史主诊',
      )
    }
    const latest = this.#repository.findLatestRestorableAttendingBySubject(scope, {
      subjectKind: input.subjectKind,
      subjectId: input.subjectId,
    })
    if (latest === undefined) {
      return undefined
    }
    return this.#repository.restoreAttendingAssignment(scope, latest.assignmentId)
  }

  closeLongitudinalSubject(
    context: Pick<ActorContext, 'workspaceId' | 'epoch' | 'scenarioRunId'>,
    input: CloseLongitudinalSubjectInput,
  ): CloseLongitudinalSubjectResult {
    const scope = { workspaceId: context.workspaceId, epoch: context.epoch }
    const endedAt = this.#requireLongitudinalBusinessTimeUtc(context)
    return this.#repository.closeActiveLongitudinalAssignments(scope, {
      subjectKind: input.subjectKind,
      subjectId: input.subjectId,
      endedAt,
    })
  }

  listAssignments(
    actor: ActorContext,
    rawQuery: ListCareTeamAssignmentsQuery,
  ): ListCareTeamAssignmentsResponse {
    const auditInput = {
      subjectKind: rawQuery.subjectKind,
      subjectId: rawQuery.subjectId,
      ...(rawQuery.status === undefined ? {} : { status: rawQuery.status }),
    }
    try {
      if (!CARE_TEAM_LIST_ALLOWED_ROLES.has(actor.roleCode)) {
        throw new IdentityError(
          'ROLE_NOT_ALLOWED',
          `岗位 ${actor.roleCode} 无权查询照护团队记录`,
        )
      }
      const query = listCareTeamAssignmentsQuerySchema.parse(rawQuery)
      if (this.#accessJudgment === undefined) {
        throw new IdentityError('ROLE_NOT_ALLOWED', '访问判定服务未就绪，拒绝查询照护团队记录')
      }
      this.#accessJudgment.assertSubjectRead(actor, {
        subjectKind: query.subjectKind,
        subjectId: query.subjectId,
      })
      const assignments = this.#repository.listAssignmentsBySubject(
        { workspaceId: actor.workspaceId, epoch: actor.epoch },
        {
          subjectKind: query.subjectKind,
          subjectId: query.subjectId,
          ...(query.status === undefined ? {} : { status: query.status }),
        },
      )
      const response = listCareTeamAssignmentsResponseSchema.parse({
        subjectKind: query.subjectKind,
        subjectId: query.subjectId,
        assignments,
      })
      this.#commands.auditRead(actor, 'care-team.list', auditInput, 'success')
      return response
    } catch (error) {
      try {
        this.#commands.auditRead(actor, 'care-team.list', auditInput, 'failed')
      } catch {
        // 保留原始业务错误，不因审计写入异常覆盖原始响应。
      }
      throw error
    }
  }

  transferOutpatientAttending(input: {
    readonly actor: ActorContext
    readonly idempotencyKey: string
    readonly transfer: TransferCareTeamInput
  }): TransferCareTeamResponse {
    const parsedTransfer = transferCareTeamInputSchema.parse(input.transfer)
    const { actor } = input
    return this.#commands.execute({
      authorize: () => {
        if (resolveActorKind(actor) !== 'human') {
          throw new IdentityError(
            'OPERATION_IDENTITY_NOT_ALLOWED',
            '门诊病例转交仅允许人类门诊医生直接执行，禁止智能体调用',
          )
        }
        if (actor.roleCode !== 'outpatient-doctor' || actor.practitionerRoleId === undefined) {
          throw new IdentityError(
            'ROLE_NOT_ALLOWED',
            '仅门诊医生岗位可执行门诊病例转交，住院及其他岗位不支持此操作',
          )
        }
      },
      context: actor,
      dataSchema: transferCareTeamResponseDataSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: parsedTransfer,
      operation: 'care-team.transfer',
    }, () => {
      const scope = { workspaceId: actor.workspaceId, epoch: actor.epoch }
      const fromPractitionerRoleId = actor.practitionerRoleId
      if (fromPractitionerRoleId === undefined) {
        throw new IdentityError('ROLE_NOT_ALLOWED', '缺少有效的门诊医生执业岗位')
      }

      const active = this.#repository.findActiveOutpatientAttending(scope, parsedTransfer.subjectId)
      if (active === undefined) {
        const expected = this.#repository.findAssignmentById(scope, parsedTransfer.expectedAssignmentId)
        if (
          expected !== undefined
          && expected.subjectKind === 'outpatient'
          && expected.subjectId === parsedTransfer.subjectId
        ) {
          if (expected.practitionerRoleId !== fromPractitionerRoleId) {
            throw new IdentityError(
              'ROLE_NOT_ALLOWED',
              '仅当前门诊主诊医生本人可转交该病例',
            )
          }
          throw new IdentityError(
            'CARE_TEAM_ASSIGNMENT_CONFLICT',
            '照护团队记录状态已变化，当前不可转交',
          )
        }
        throw new IdentityError(
          'CARE_TEAM_ASSIGNMENT_NOT_FOUND',
          '未找到该门诊病例生效中的主诊照护团队记录',
        )
      }

      if (active.practitionerRoleId !== fromPractitionerRoleId) {
        throw new IdentityError(
          'ROLE_NOT_ALLOWED',
          '仅当前门诊主诊医生本人可转交该病例',
        )
      }

      if (active.assignmentId !== parsedTransfer.expectedAssignmentId) {
        throw new IdentityError(
          'CARE_TEAM_ASSIGNMENT_CONFLICT',
          '照护团队记录已变更，请刷新后重试转交',
        )
      }

      for (const blocker of this.#transferBlockers) {
        const block = blocker({
          workspaceId: actor.workspaceId,
          epoch: actor.epoch,
          patientId: active.patientId,
          subjectKind: 'outpatient',
          subjectId: active.subjectId,
          assignmentId: active.assignmentId,
          fromPractitionerRoleId,
          targetPractitionerRoleId: parsedTransfer.targetPractitionerRoleId,
          actor,
        })
        if (block !== undefined) {
          throw new CareTeamTransferBlockedError(block.code, block.message, block.status ?? 409)
        }
      }

      if (parsedTransfer.targetPractitionerRoleId === fromPractitionerRoleId) {
        throw new IdentityError(
          'CARE_TEAM_TRANSFER_CONFLICT',
          '不能将病例转交给当前主诊医生本人',
        )
      }

      const targetRole = this.#repository.findPractitionerRoleForTransfer(
        actor.workspaceId,
        parsedTransfer.targetPractitionerRoleId,
      )
      const hospitalRootOrganizationIds = this.#resolveHospitalRootOrganizationIds(scope)
      if (
        targetRole === undefined
        || !targetRole.active
        || targetRole.hasSuspendedOnlyMembership
        || targetRole.roleCode !== 'outpatient-doctor'
        || !isCareTeamTransferTargetInScope({
          targetOrganizationId: targetRole.organizationId,
          caseDepartmentOrganizationId: active.organizationId,
          hospitalRootOrganizationIds,
        })
      ) {
        throw new IdentityError(
          'CARE_TEAM_TRANSFER_TARGET_OUT_OF_SCOPE',
          '转交目标不在同一科室单元池或医院本级门诊医生范围内',
        )
      }

      const now = this.#businessTime(actor)
      const readonlyUntil = computeCareTeamReadonlyUntilUtc(now)

      const previousAssignment = this.#repository.handoffActiveOutpatientAttendingOptimistic(scope, {
        caseId: active.subjectId,
        expectedAssignmentId: active.assignmentId,
        fromPractitionerRoleId,
        endedAt: now,
        readonlyUntil,
      })
      if (previousAssignment === undefined) {
        throw new IdentityError(
          'CARE_TEAM_ASSIGNMENT_CONFLICT',
          '照护团队记录状态发生并发变更，请刷新后重试转交',
        )
      }

      const activeAssignment = this.#repository.insertAssignment({
        workspaceId: actor.workspaceId,
        epoch: actor.epoch,
        assignmentId: uuidv7(),
        patientId: active.patientId,
        subjectKind: 'outpatient',
        subjectId: active.subjectId,
        teamRole: 'outpatient-attending',
        organizationId: active.organizationId,
        locationId: active.locationId,
        practitionerRoleId: targetRole.practitionerRoleId,
        status: 'active',
        readonlyUntil: null,
        sourceKind: 'manual-transfer',
        sourceReference: `CareTeamAssignment/${previousAssignment.assignmentId}`,
        transferredFromPractitionerRoleId: fromPractitionerRoleId,
        assignedByActorId: actor.actorId,
        assignedAt: now,
        endedAt: null,
      })

      this.#getOutpatientResponsibilitySync?.()?.syncTransferredResponsibility({
        workspaceId: actor.workspaceId,
        epoch: actor.epoch,
        caseId: active.subjectId,
        fromPractitionerRoleId,
        toPractitionerRoleId: targetRole.practitionerRoleId,
        assignedAt: now,
      })

      return {
        data: {
          previousAssignment,
          activeAssignment,
        },
        effects: [
          {
            kind: 'updated' as const,
            reference: `CareTeamAssignment/${previousAssignment.assignmentId}`,
            versionId: '2',
          },
          {
            kind: 'created' as const,
            reference: `CareTeamAssignment/${activeAssignment.assignmentId}`,
            versionId: '1',
          },
        ],
      }
    })
  }

  #isSameLongitudinalEvent(
    existing: CareTeamAssignment,
    sourceKind: CareTeamSourceKind,
    sourceReference: string | null | undefined,
  ): boolean {
    return existing.sourceKind === sourceKind
      && existing.sourceReference === (sourceReference ?? null)
  }

  #insertActiveLongitudinalAssignment(
    context: ActorContext,
    input: {
      readonly patientId: string
      readonly subjectKind: CareTeamSubjectKind
      readonly subjectId: string
      readonly teamRole: CareTeamRole
      readonly organizationId: string
      readonly practitionerRoleId: string | null
      readonly sourceKind: CareTeamSourceKind
      readonly sourceReference?: string | null | undefined
      readonly replaceExistingAssignmentId?: string | undefined
    },
  ): CareTeamAssignment {
    const scope = { workspaceId: context.workspaceId, epoch: context.epoch }
    const assignedAt = this.#requireLongitudinalBusinessTimeUtc(context)
    if (input.replaceExistingAssignmentId !== undefined) {
      this.#repository.endAssignmentById(scope, {
        assignmentId: input.replaceExistingAssignmentId,
        endedAt: assignedAt,
      })
    }
    return this.#repository.insertAssignment({
      workspaceId: context.workspaceId,
      epoch: context.epoch,
      assignmentId: uuidv7(),
      patientId: input.patientId,
      subjectKind: input.subjectKind,
      subjectId: input.subjectId,
      teamRole: input.teamRole,
      organizationId: input.organizationId,
      locationId: null,
      practitionerRoleId: input.practitionerRoleId,
      status: 'active',
      readonlyUntil: null,
      sourceKind: input.sourceKind,
      sourceReference: input.sourceReference ?? null,
      transferredFromPractitionerRoleId: null,
      assignedByActorId: context.actorId,
      assignedAt,
      endedAt: null,
    })
  }

  #requireLongitudinalBusinessTimeUtc(
    actor: Pick<ActorContext, 'workspaceId' | 'epoch' | 'scenarioRunId'>,
  ): string {
    if (this.#businessClock === undefined) {
      throw new IdentityError(
        'CARE_TEAM_BUSINESS_CLOCK_UNAVAILABLE',
        '纵向照护团队写入必须依赖业务时钟，禁止回退系统时间',
      )
    }
    const clockTime = this.#businessClock.tryNow({
      workspaceId: actor.workspaceId,
      epoch: actor.epoch,
      scenarioRunId: actor.scenarioRunId,
    })
    if (clockTime === undefined) {
      throw new IdentityError(
        'CARE_TEAM_BUSINESS_CLOCK_UNAVAILABLE',
        '当前工作区或场景运行缺少有效的业务时钟时间，无法写入纵向照护团队记录',
      )
    }
    return normalizeCareTeamTimestampUtc(clockTime)
  }

  #businessTime(actor: Pick<ActorContext, 'workspaceId' | 'epoch' | 'scenarioRunId'>): string {
    if (this.#businessClock !== undefined) {
      const clockTime = this.#businessClock.tryNow({
        workspaceId: actor.workspaceId,
        epoch: actor.epoch,
        scenarioRunId: actor.scenarioRunId,
      })
      if (clockTime !== undefined) {
        return clockTime
      }
    }
    return this.#now().toISOString()
  }

  #resolveHospitalRootOrganizationIds(scope: {
    readonly workspaceId: string
    readonly epoch: string
  }): ReadonlySet<string> {
    const roots = new Set<string>()
    for (const resource of this.#fhir.listActiveByType(scope, 'Organization')) {
      const record = resource as Record<string, unknown>
      if (record.active === false) continue
      if (extractOrganizationReferenceId(record.partOf) === undefined) {
        roots.add(resource.id)
      }
    }
    return roots
  }
}
