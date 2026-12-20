import { DIAGNOSTICS_REQUEST_CANCELLED_HOOK } from '../ports.ts'
import type { FhirResource } from '@clinmesh/contracts/fhir'
import { signedDiagnosticReportStatusSchema, type SignedDiagnosticReportStatus } from '@clinmesh/contracts/his'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type { ActorContext, CommandEffect, CommandTransaction } from '../../../kernel/index.ts'
import type { BillingInvestigationPort } from '../../billing/ports.ts'
import type { ClinicalRequestPolicy, ClinicalRequestStatus } from '../domain/request-policies.ts'
import type { DiagnosticsRepository } from '../infra/diagnostics-repository.ts'
import {
  type ClinicalRequestRow,
  type DiagnosticsContextPort,
  type DiagnosticsReportReviewAuthorizer,
  type ReportAcknowledgement,
} from '../ports.ts'
import {
  assertInpatientRequestScopeFromPort,
  inpatientRequestOwnerFromPort,
  recordInpatientInvestigationChargeFromPorts,
} from './clinical-request-context.ts'
import { createDiagnosticsWorkflowError } from './diagnostics-events.ts'

export interface ClinicalRequestKernelOptions {
  readonly repository: DiagnosticsRepository
  readonly contextPort: DiagnosticsContextPort
  readonly billing: BillingInvestigationPort
}

/**
 * 检验、放射、病理与功能检查共用的生命周期：取消、受理、开始、失败与重试、完成执行、
 * 确认已阅、报告修订和完诊门禁汇总。调用方负责 Command 身份、角色、expected
 * version 与响应 DTO；内核负责状态前置条件、CAS、执行 Task 与后续 outbox。
 */
export function isSignedDiagnosticReportStatus(status: unknown): status is SignedDiagnosticReportStatus {
  return signedDiagnosticReportStatusSchema.safeParse(status).success
}

export class ClinicalRequestKernel {
  readonly #repository: DiagnosticsRepository
  readonly #contextPort: DiagnosticsContextPort
  readonly #billing: BillingInvestigationPort
  readonly #reviewAuthorizers = new Set<DiagnosticsReportReviewAuthorizer>()

  constructor(options: ClinicalRequestKernelOptions) {
    this.#repository = options.repository
    this.#contextPort = options.contextPort
    this.#billing = options.billing
  }

  /** 注册报告复核授权扩展点（默认空操作）；高层模块在 link 阶段注入、shutdown 阶段注销。 */
  registerReportReviewAuthorizer(authorizer: DiagnosticsReportReviewAuthorizer): () => void {
    this.#reviewAuthorizers.add(authorizer)
    return () => {
      this.#reviewAuthorizers.delete(authorizer)
    }
  }

  assertStudyReadable(context: ActorContext, policy: ClinicalRequestPolicy, assertCaseRead: () => void,
    loadRequest: () => ClinicalRequestRow) {
    try {
      assertCaseRead()
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ROLE_NOT_ALLOWED') throw error
      const request = loadRequest()
      if (!this.#hasReviewAuthorization(context, policy, request, request.diagnostic_report_id)) throw error
    }
  }

  #hasReviewAuthorization(context: ActorContext, policy: ClinicalRequestPolicy, request: ClinicalRequestRow,
    diagnosticReportId: string | null) {
    if (!context.practitionerId || !diagnosticReportId) return false
    return [...this.#reviewAuthorizers].some(authorizer => authorizer({
      context, requestKind: policy.kind, requestId: request.request_id, caseId: request.case_id,
      diagnosticReportId, serviceRequestId: request.service_request_id,
    }))
  }

  /**
   * 裁决当前执业岗位是否允许对目标申请的报告执行已阅复核：
   * 1. 调用统一访问裁决端口判断对申请所属门诊病例或住院记录是否具备写权限（住院限 inpatient-doctor 角色）；
   * 2. 未通过时咨询已注册的报告复核授权扩展点；
   * 3. 均不通过时抛出 403 ROLE_NOT_ALLOWED。
   */
  assertCanAcknowledge(
    policy: ClinicalRequestPolicy,
    context: ActorContext,
    request: ClinicalRequestRow,
    diagnosticReportId: string,
  ): void {
    if (context.practitionerId === undefined) {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'ROLE_NOT_ALLOWED',
        `Only an authorized practitioner can acknowledge the ${policy.label} report`,
      )
    }
    const inpatientOwner = inpatientRequestOwnerFromPort(this.#contextPort, context, request.case_id)
    let authorized = false
    if (inpatientOwner !== undefined) {
      if (context.roleCode === 'inpatient-doctor') {
        if (this.#contextPort.canWriteSubject !== undefined) {
          authorized = this.#contextPort.canWriteSubject(context, {
            subjectKind: 'inpatient',
            subjectId: inpatientOwner.admission_id,
            patientId: inpatientOwner.patient_id,
          })
        } else {
          assertInpatientRequestScopeFromPort(this.#contextPort, context, request.case_id, ['inpatient-doctor'])
          authorized = true
        }
      }
    } else if (this.#contextPort.canWriteSubject !== undefined) {
      authorized = this.#contextPort.canWriteSubject(context, {
        subjectKind: 'outpatient',
        subjectId: request.case_id,
      })
    } else {
      authorized = request.authored_by === (context.practitionerId ?? context.actorId)
    }
    if (!authorized) authorized = this.#hasReviewAuthorization(context, policy, request, diagnosticReportId)
    if (!authorized) {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'ROLE_NOT_ALLOWED',
        `Only the practitioner authorized for the ${policy.label} request can acknowledge its report`,
      )
    }
  }

  /**
   * 重放已阅回执前，校验当前执业岗位是否仍具访问/复核权限且目标报告仍是该申请的当前报告；
   * 权限失效返回 403 ROLE_NOT_ALLOWED，报告已被取代返回 409 WORKFLOW_CONFLICT。
   */
  assertCanReplayAcknowledgement(
    policy: ClinicalRequestPolicy,
    context: ActorContext,
    request: ClinicalRequestRow,
    diagnosticReportId: string,
  ): void {
    this.assertCanAcknowledge(policy, context, request, diagnosticReportId)
    if (request.diagnostic_report_id !== diagnosticReportId) {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'WORKFLOW_CONFLICT',
        `Only the current signed ${policy.label} report can be acknowledged`,
      )
    }
  }

  supersededReportId(context: ActorContext, reportId: string) {
    return this.#repository.findReportRevision(context, reportId)?.revision_of_diagnostic_report_id
  }

  currentReportRequest(context: ActorContext, reportId: string) {
    return this.#repository.currentReportRequest(context, reportId)
  }

  isReportAcknowledged(context: ActorContext, reportId: string, version: number) {
    return this.#repository.findReportAcknowledgement(context, reportId, version) !== undefined
  }

  queueRequests(context: ActorContext, caseIds: readonly string[]) {
    return this.#repository.queueRequests(context, caseIds)
  }

  listCaseRequestSummaries(context: ActorContext, caseId: string) {
    const fallbackByKind = {
      laboratory: '检验项目',
      examination: '功能检查',
      imaging: '放射检查',
      pathology: '病理检查',
    } as const
    const nameSchema = z.object({
      nameZh: z.string().min(1).optional(),
      name: z.string().min(1).optional(),
      display: z.string().min(1).optional(),
    }).passthrough()
    return this.#repository.listCaseRequestSummaryRows(context, caseId).map((row) => {
      let title: string | undefined
      for (const raw of [row.serviceSnapshotJson, row.referenceJson]) {
        if (!raw) continue
        try {
          const parsed = nameSchema.safeParse(JSON.parse(raw))
          if (parsed.success) {
            title = parsed.data.nameZh ?? parsed.data.display ?? parsed.data.name
            if (title) break
          }
        } catch {
          // ignore malformed snapshot
        }
      }
      return {
        requestId: row.requestId,
        kind: row.kind,
        title: title ?? fallbackByKind[row.kind],
        status: row.status,
      }
    })
  }

  pendingServiceRequestIds(context: ActorContext, caseId: string) {
    return this.#repository.pendingServiceRequestIds(context, caseId)
  }

  /** 全部未取消申请的状态，与申请类型无关，供完诊门禁汇总。 */
  openRequestStatuses(context: ActorContext, caseId: string): ClinicalRequestStatus[] {
    return this.#repository.listOpenRequestStatuses(context, caseId)
  }

  registerOutpatientRequestContext(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    input: { caseId: string; patientId: string; encounterId: string },
  ): void {
    this.#repository.insertOutpatientRequestContext(context, input)
  }

  firstUnacknowledgedRequestKind(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ) {
    return this.#repository.findFirstUnacknowledgedRequestKind(context, caseId)
  }

  listRequestTimingsByIds(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    requestIds: readonly string[],
  ) {
    return this.#repository.listRequestTimingsByIds(context, requestIds)
  }

  registerInpatientRequestContext(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    input: { admissionId: string; patientId: string },
  ): void {
    this.#repository.insertInpatientRequestContext(context, input)
  }

  hasUnsentInpatientInvestigations(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): boolean {
    return this.#repository.hasUnsentInpatientInvestigations(context, admissionId)
  }

  readInpatientRecordLaboratorySources(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ) {
    return this.#repository.readInpatientRecordLaboratorySources(context, admissionId)
  }

  listSupersededDiagnosticReportIds(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
  ): Set<string> {
    return this.#repository.listSupersededDiagnosticReportIds(context)
  }

  listAngiographyReportIdsByAdmission(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): Map<string, string> {
    return this.#repository.listAngiographyReportIdsByAdmission(context, admissionId)
  }

  /** 相关 FHIR 资源版本变化时，按申请当前状态给出稳定冲突。 */
  relatedVersionConflict(
    policy: ClinicalRequestPolicy,
    current: ClinicalRequestRow,
    expectedRequestVersion: number,
  ): Error {
    return createDiagnosticsWorkflowError(
      this.#contextPort,
      policy.versionConflictCode,
      `The ${policy.label} request is "${current.status}" at version ${current.version}; a related resource version has changed`,
      {
        currentStatus: current.status,
        currentVersion: String(current.version),
        expectedVersion: String(expectedRequestVersion),
        owner: policy.owner,
        resource: `${policy.resourceType}/${current.request_id}`,
      },
    )
  }

  cancel(
    policy: ClinicalRequestPolicy,
    transaction: CommandTransaction,
    context: ActorContext,
    request: ClinicalRequestRow,
    input: { expectedRequestVersion: number; now: string; reasonCode: string },
  ): { serviceRequest: FhirResource; task: FhirResource; version: number; chargeEffects: CommandEffect[] } {
    this.#contextPort.assertInpatientRecordWritable(context, request.case_id)
    if (request.version !== input.expectedRequestVersion) {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        policy.versionConflictCode,
        `The ${policy.label} request is "${request.status}" at version ${request.version}; expected version ${input.expectedRequestVersion}`,
        {
          currentStatus: request.status,
          currentVersion: String(request.version),
          expectedVersion: String(input.expectedRequestVersion),
          owner: policy.owner,
          resource: `${policy.resourceType}/${request.request_id}`,
        },
      )
    }
    if (request.status !== 'issued' && request.status !== 'generation-failed') {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        policy.notCancellableCode,
        `The ${policy.label} request cannot be cancelled from status "${request.status}"`,
        {
          currentStatus: request.status,
          currentVersion: String(request.version),
          owner: policy.owner,
          resource: `${policy.resourceType}/${request.request_id}`,
        },
      )
    }
    const chargeEffects = this.#billing.cancelOutpatientInvestigation(
      transaction,
      context,
      request.request_id,
      input.now,
      input.reasonCode,
    )
    const serviceRequest = transaction.fhir.read(context, 'ServiceRequest', request.service_request_id)
    const task = transaction.fhir.read(context, 'Task', request.execution_task_id)
    const updatedServiceRequest = transaction.fhir.update(context, {
      ...serviceRequest,
      status: 'revoked',
    }, serviceRequest.meta?.versionId ?? '1')
    const updatedTask = transaction.fhir.update(context, {
      ...task,
      status: 'cancelled',
      lastModified: input.now,
      statusReason: {
        concept: {
          coding: [{
            code: input.reasonCode,
            system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/request-status-reason',
          }],
        },
      },
    }, task.meta?.versionId ?? '1')
    const version = request.version + 1
    const changed = this.#repository.markRequestCancelled(context, {
      requestId: request.request_id,
      expectedVersion: request.version,
      nextVersion: version,
      cancelledAt: input.now,
    })
    if (!changed) throw this.#versionChanged(policy)
    transaction.publishHook(DIAGNOSTICS_REQUEST_CANCELLED_HOOK, { context, serviceRequestId: request.service_request_id })
    return { serviceRequest: updatedServiceRequest, task: updatedTask, version, chargeEffects }
  }

  /** 受理执行；已取消申请收到晚到受理事件时无副作用完成。 */
  accept(
    policy: ClinicalRequestPolicy,
    transaction: CommandTransaction,
    context: ActorContext,
    request: ClinicalRequestRow,
    now: string,
  ): { status: 'accepted'; task: FhirResource } | { status: 'cancelled' } {
    this.#contextPort.assertInpatientRecordWritable(context, request.case_id)
    if (request.status === 'cancelled') return { status: 'cancelled' }
    const dispatch = this.#repository.findInpatientDispatchStatus(context, request.request_id, request.case_id)
    if (dispatch.admission_id !== null && dispatch.sent_at === null) {
      throw createDiagnosticsWorkflowError(this.#contextPort, 'WORKFLOW_CONFLICT', '住院检查须由护士校对送检后受理')
    }
    if (request.status !== 'issued') {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'WORKFLOW_CONFLICT',
        `The ${policy.label} request cannot be accepted`,
      )
    }
    this.#billing.assertAndReleaseOutpatientInvestigation(context, request.request_id, now)
    const task = transaction.fhir.read(context, 'Task', request.execution_task_id)
    const updatedTask = transaction.fhir.update(context, {
      ...task,
      status: 'accepted',
      lastModified: now,
    }, task.meta?.versionId ?? '1')
    const changed = this.#repository.markRequestAccepted(context, {
      requestId: request.request_id,
      expectedVersion: request.version,
      acceptedAt: now,
    })
    if (!changed) throw this.#versionChanged(policy)
    transaction.enqueue({
      dedupKey: `${policy.dedupPrefix}:${request.request_id}:start`,
      kind: policy.outbox.start,
      payload: { requestId: request.request_id },
    })
    return { status: 'accepted', task: updatedTask }
  }

  start(
    policy: ClinicalRequestPolicy,
    transaction: CommandTransaction,
    context: ActorContext,
    request: ClinicalRequestRow,
    input: { enqueueReport: boolean; now: string },
  ): FhirResource {
    this.#contextPort.assertInpatientRecordWritable(context, request.case_id)
    if (request.status !== 'accepted') {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'WORKFLOW_CONFLICT',
        `The ${policy.label} request cannot start execution`,
      )
    }
    this.#billing.assertReleasedOutpatientInvestigation(context, request.request_id)
    const task = transaction.fhir.read(context, 'Task', request.execution_task_id)
    const updatedTask = transaction.fhir.update(context, {
      ...task,
      status: 'in-progress',
      lastModified: input.now,
      executionPeriod: {
        ...((typeof task.executionPeriod === 'object' && task.executionPeriod !== null)
          ? task.executionPeriod as Record<string, unknown>
          : {}),
        start: input.now,
      },
    }, task.meta?.versionId ?? '2')
    const changed = this.#repository.markRequestStarted(context, {
      requestId: request.request_id,
      expectedVersion: request.version,
      startedAt: input.now,
    })
    if (!changed) throw this.#versionChanged(policy)
    if (input.enqueueReport) {
      transaction.enqueue({
        dedupKey: `${policy.dedupPrefix}:${request.request_id}:report`,
        kind: policy.outbox.report,
        payload: { requestId: request.request_id },
      })
    }
    return updatedTask
  }

  /** 报告内容由适配器创建；这里完成 ServiceRequest、执行 Task 并把申请推进到 reported。 */
  completeReport(
    policy: ClinicalRequestPolicy,
    transaction: CommandTransaction,
    context: ActorContext,
    request: ClinicalRequestRow,
    input: {
      diagnosticReportId: string
      now: string
      resultSnapshotId: string | null
      serviceRequest: FhirResource
      task: FhirResource
    },
  ): { serviceRequest: FhirResource; task: FhirResource; chargeEffects: CommandEffect[] } {
    this.#contextPort.assertInpatientRecordWritable(context, request.case_id)
    const completedServiceRequest = transaction.fhir.update(context, {
      ...input.serviceRequest,
      status: 'completed',
    }, input.serviceRequest.meta?.versionId ?? '1')
    const completedTask = transaction.fhir.update(context, {
      ...input.task,
      status: 'completed',
      lastModified: input.now,
      executionPeriod: {
        ...((typeof input.task.executionPeriod === 'object' && input.task.executionPeriod !== null)
          ? input.task.executionPeriod as Record<string, unknown>
          : {}),
        end: input.now,
      },
    }, input.task.meta?.versionId ?? '3')
    const changed = this.#repository.markRequestReported(context, {
      requestId: request.request_id,
      expectedVersion: request.version,
      diagnosticReportId: input.diagnosticReportId,
      resultSnapshotId: input.resultSnapshotId,
      reportedAt: input.now,
    })
    if (!changed) throw this.#versionChanged(policy)
    const chargeEffects = recordInpatientInvestigationChargeFromPorts(
      this.#repository,
      this.#contextPort,
      this.#billing,
      transaction,
      context,
      request.request_id,
      input.now,
    )
    return { serviceRequest: completedServiceRequest, task: completedTask, chargeEffects }
  }

  /** 执行失败落为 generation-failed；重复失败事件无副作用完成。 */
  failGeneration(
    policy: ClinicalRequestPolicy,
    transaction: CommandTransaction,
    context: ActorContext,
    request: ClinicalRequestRow,
    input: { error: { code: string; message: string }; now: string },
  ): FhirResource | undefined {
    this.#contextPort.assertInpatientRecordWritable(context, request.case_id)
    if (request.status === 'generation-failed') return undefined
    if (request.status !== 'in-progress') {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'WORKFLOW_CONFLICT',
        `Only an in-progress ${policy.label} request can fail generation`,
      )
    }
    const task = transaction.fhir.read(context, 'Task', request.execution_task_id)
    const failedTask = transaction.fhir.update(context, {
      ...task,
      status: 'failed',
      businessStatus: { text: policy.generationFailedStatusText },
      statusReason: { text: input.error.message },
      lastModified: input.now,
    }, task.meta?.versionId ?? '3')
    const changed = this.#repository.markRequestGenerationFailed(context, {
      requestId: request.request_id,
      expectedVersion: request.version,
      errorCode: input.error.code,
      errorMessage: input.error.message,
    })
    if (!changed) throw this.#versionChanged(policy)
    return failedTask
  }

  /** 门诊原开具医生或住院当前责任医生以当前版本重试失败申请。 */
  assertRetryable(
    policy: ClinicalRequestPolicy,
    context: ActorContext,
    request: ClinicalRequestRow,
    expectedRequestVersion: number,
  ): void {
    if (
      !this.#canManage(context, request)
      || request.status !== 'generation-failed'
      || request.version !== expectedRequestVersion
    ) {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'WORKFLOW_CONFLICT',
        `The ${policy.label} generation cannot be retried`,
      )
    }
  }

  /** 为同一冻结申请开启新的执行尝试窗口。 */
  retryGeneration(
    policy: ClinicalRequestPolicy,
    transaction: CommandTransaction,
    context: ActorContext,
    request: ClinicalRequestRow,
    now: string,
  ): FhirResource {
    this.#contextPort.assertInpatientRecordWritable(context, request.case_id)
    this.#billing.assertReleasedOutpatientInvestigation(context, request.request_id)
    const task = transaction.fhir.read(context, 'Task', request.execution_task_id)
    const retryTask = { ...task }
    Reflect.deleteProperty(retryTask, 'statusReason')
    const retriedTask = transaction.fhir.update(context, {
      ...retryTask,
      status: 'in-progress',
      businessStatus: { text: policy.generationRetryingStatusText },
      lastModified: now,
    }, task.meta?.versionId ?? '4')
    const changed = this.#repository.markRequestRetrying(context, {
      requestId: request.request_id,
      expectedVersion: request.version,
    })
    if (!changed) throw this.#versionChanged(policy)
    transaction.enqueue({
      dedupKey: `${policy.dedupPrefix}:${request.request_id}:report:retry:${request.version + 1}`,
      kind: policy.outbox.report,
      payload: {
        requestId: request.request_id,
        ...(policy.kind === 'laboratory' ? { generationAttempt: request.version + 1 } : {}),
      },
    })
    return retriedTask
  }

  /**
   * 有权执业岗位（访问裁决端口对申请所属门诊病例/住院记录具写权限，或经报告复核授权扩展点放行）
   * 确认当前报告；每个报告版本只保存一条确认事实，任何有权岗位重复确认均返回第一次确认（`created: false`）；
   * 报告内容结构由调用方的 `assertReportContent` 校验。
   */
  acknowledge(
    policy: ClinicalRequestPolicy,
    transaction: CommandTransaction,
    context: ActorContext,
    request: ClinicalRequestRow,
    input: {
      signing?: boolean
      validateExisting?: boolean
      assertReportContent: (report: FhirResource) => void
      diagnosticReportId: string
      expectedRequestVersion: number
      now: string
    },
  ): ReportAcknowledgement {
    this.assertCanAcknowledge(policy, context, request, input.diagnosticReportId)
    if (!input.signing && this.#contextPort.requiresSameVisitReview?.(context, request.case_id)) {
      throw createDiagnosticsWorkflowError(this.#contextPort, 'WORKFLOW_CONFLICT', '本次报告须随医生正式签署复核。')
    }
    const practitionerId = context.practitionerId!
    this.#contextPort.assertInpatientRecordWritable(context, request.case_id)
    if (request.diagnostic_report_id !== input.diagnosticReportId) {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'WORKFLOW_CONFLICT',
        `Only the current signed ${policy.label} report can be acknowledged`,
      )
    }
    const report = transaction.fhir.read(context, 'DiagnosticReport', input.diagnosticReportId)
    const reportVersion = Number(report.meta!.versionId)
    const existing = this.#repository.findReportAcknowledgement(context, input.diagnosticReportId, reportVersion)
    if (existing !== undefined) {
      if (existing.request_id !== request.request_id) {
        throw createDiagnosticsWorkflowError(
          this.#contextPort,
          'WORKFLOW_CONFLICT',
          `The ${policy.label} report acknowledgement is invalid`,
        )
      }
      if (input.validateExisting) input.assertReportContent(report)
      return {
        acknowledgedAt: existing.acknowledged_at,
        acknowledgedBy: existing.acknowledged_by,
        acknowledgementId: existing.acknowledgement_id,
        created: false,
        diagnosticReportId: existing.diagnostic_report_id,
        requestId: existing.request_id,
        requestVersion: existing.request_version,
      }
    }
    if (request.status !== 'reported') {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'WORKFLOW_CONFLICT',
        `Only the current signed ${policy.label} report can be acknowledged`,
      )
    }
    if (request.version !== input.expectedRequestVersion) throw this.#versionChanged(policy)
    if (!isSignedDiagnosticReportStatus(report.status)) {
      throw createDiagnosticsWorkflowError(
        this.#contextPort,
        'WORKFLOW_CONFLICT',
        `Only a signed ${policy.label} report can be acknowledged`,
      )
    }
    input.assertReportContent(report)
    const acknowledgementId = uuidv7()
    const nextVersion = request.version + 1
    this.#repository.insertReportAcknowledgement(context, {
      reportVersion,
      acknowledgementId,
      requestId: request.request_id,
      diagnosticReportId: input.diagnosticReportId,
      acknowledgedBy: practitionerId,
      acknowledgedByPractitionerRoleId: context.practitionerRoleId,
      acknowledgedAt: input.now,
      requestVersion: nextVersion,
    })
    const changed = this.#repository.markRequestAcknowledged(context, {
      requestId: request.request_id,
      expectedVersion: request.version,
      diagnosticReportId: input.diagnosticReportId,
      acknowledgedAt: input.now,
    })
    if (!changed) throw this.#versionChanged(policy)
    return {
      acknowledgedAt: input.now,
      acknowledgedBy: practitionerId,
      acknowledgementId,
      created: true,
      diagnosticReportId: input.diagnosticReportId,
      requestId: request.request_id,
      requestVersion: nextVersion,
    }
  }

  /** 记录报告的线性修订，并让申请指向新报告、回到待确认。 */
  recordReportRevision(
    policy: ClinicalRequestPolicy,
    context: ActorContext,
    request: ClinicalRequestRow,
    input: {
      diagnosticReportId: string
      now: string
      provenanceId: string
      reason: string
      revisionOfDiagnosticReportId: string
    },
  ): void {
    this.#contextPort.assertInpatientRecordWritable(context, request.case_id)
    this.#repository.insertReportRevision(context, {
      revisionId: uuidv7(),
      requestId: request.request_id,
      diagnosticReportId: input.diagnosticReportId,
      revisionOfDiagnosticReportId: input.revisionOfDiagnosticReportId,
      provenanceId: input.provenanceId,
      reason: input.reason,
      correctedBy: context.actorId,
      correctedAt: input.now,
    })
    const changed = this.#repository.markRequestRevisedReport(context, {
      requestId: request.request_id,
      expectedVersion: request.version,
      previousDiagnosticReportId: input.revisionOfDiagnosticReportId,
      newDiagnosticReportId: input.diagnosticReportId,
      reportedAt: input.now,
    })
    if (!changed) throw this.#versionChanged(policy)
  }

  #versionChanged(policy: ClinicalRequestPolicy): Error {
    return createDiagnosticsWorkflowError(
      this.#contextPort,
      policy.versionConflictCode,
      `The ${policy.label} request version has changed`,
    )
  }

  #canManage(context: ActorContext, request: ClinicalRequestRow): boolean {
    const caseId = request.case_id
    if (inpatientRequestOwnerFromPort(this.#contextPort, context, caseId) !== undefined) {
      assertInpatientRequestScopeFromPort(this.#contextPort, context, caseId, ['inpatient-doctor'])
      return true
    }
    return request.authored_by === (context.practitionerId ?? context.actorId)
  }
}
