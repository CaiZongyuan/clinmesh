import type { LaboratoryReport, ImagingReport, PathologyReport, ExaminationReport } from '@clinmesh/contracts/his'
import type { ClinicalOverrideInput, ClinicalQualityReceipt } from '@clinmesh/contracts/clinical-quality'
import type { FhirResource } from '@clinmesh/contracts/fhir'
import type {
  acknowledgeExaminationReportResponseSchema,
  acknowledgeImagingReportResponseSchema,
  acknowledgeLaboratoryReportResponseSchema,
  acknowledgePathologyReportResponseSchema,
  ApiConflict,
  caseExaminationServiceCatalogSchema,
  caseImagingServiceCatalogSchema,
  caseLaboratoryCatalogSearchSchema,
  casePathologyServiceCatalogSchema,
  ClinicalCatalog,
  completedCaseLaboratoryRequestSchema,
  correctExaminationReportResponseSchema,
  correctImagingReportResponseSchema,
  correctLaboratoryReportResponseSchema,
  correctPathologyReportResponseSchema,
  doctorCaseDetailSchema,
  examinationRequestActionResponseSchema,
  examinationRequestDraftResponseSchema,
  examinationRequestStateSchema,
  imagingRequestActionResponseSchema,
  imagingRequestDraftResponseSchema,
  imagingRequestStateSchema,
  InvestigationGenerationCapability,
  issueExaminationRequestResponseSchema,
  issueImagingRequestResponseSchema,
  issueLaboratoryRequestResponseSchema,
  issuePathologyRequestResponseSchema,
  laboratoryOrderResponseSchema,
  laboratoryRequestActionResponseSchema,
  laboratoryRequestDraftResponseSchema,
  laboratoryRequestStateSchema,
  LaboratoryRequestCatalogItemId,
  pathologyRequestActionResponseSchema,
  pathologyRequestDraftResponseSchema,
  pathologyRequestStateSchema,
} from '@clinmesh/contracts/his'
import type {
  administratorImagingAssetSchema,
  ImagingExamCode,
  ImagingStudyView,
} from '@clinmesh/contracts/imaging'
import type {
  inpatientAngiographyReportSchema,
  inpatientAngiographyReportsSchema,
} from '@clinmesh/contracts/inpatient-angiography'
import type {
  inpatientInvestigationCatalogSchema,
  inpatientInvestigationResponseSchema,
  inpatientInvestigationsSchema,
} from '@clinmesh/contracts/inpatient-investigations'
import type {
  administratorPathologyAssetSchema,
  PathologyExamCode,
  PathologySourceProcedure,
} from '@clinmesh/contracts/pathology'
import type { referenceConceptSnapshotSchema } from '@clinmesh/contracts/reference-data'
import type { InvestigationResultContent } from '@clinmesh/contracts/scenario'
import { z } from 'zod'
import {
  createInTransactionHookToken,
  createPortToken,
  type ActorContext,
  type CommandEffect,
  type CommandResponse,
  type CommandTransaction,
  type ExpectedVersionConflictError,
  type OutboxHandlerInput,
  type OutboxHandlerResult,
  type RepositoryContext,
} from '../../kernel/index.ts'
import type { ImagingAssetLibrary } from '../../infrastructure/imaging-assets/imaging-asset-library.ts'
import type { PathologyAssetLibrary } from '../../infrastructure/imaging-assets/pathology-asset-library.ts'
import type { AdminTaskScope } from '../identity/ports.ts'
import type {
  ClinicalRequestKind,
  ClinicalRequestPolicy,
  ClinicalRequestStatus,
  DiagnosticsWorkflowErrorCode,
} from './domain/request-policies.ts'

export type {
  ClinicalRequestKind,
  ClinicalRequestPolicy,
  ClinicalRequestStatus,
  DiagnosticsWorkflowErrorCode,
}

export type DiagnosticsErrorStatus = 400 | 403 | 404 | 409 | 503

export class DiagnosticsError extends Error {
  readonly code: string
  readonly conflict: ApiConflict | undefined
  readonly reason: string | undefined
  readonly status: DiagnosticsErrorStatus

  constructor(
    code: string,
    message: string,
    status?: DiagnosticsErrorStatus,
    conflict?: ApiConflict,
    reason?: string,
  ) {
    super(message)
    this.name = 'DiagnosticsError'
    this.code = code
    this.conflict = conflict
    this.reason = reason
    this.status = status ?? (code === 'ROLE_NOT_ALLOWED' ? 403 : 409)
  }
}

export type ImagingStudyReadErrorCode = 'IMAGING_STUDY_NOT_FOUND' | 'IMAGING_STUDY_UNAVAILABLE' | 'ROLE_NOT_ALLOWED'

export class ImagingStudyReadError extends Error {
  readonly code: ImagingStudyReadErrorCode
  readonly status: 403 | 404 | 409

  constructor(code: ImagingStudyReadErrorCode, message: string) {
    super(message)
    this.name = 'ImagingStudyReadError'
    this.code = code
    this.status = code === 'ROLE_NOT_ALLOWED' ? 403 : code === 'IMAGING_STUDY_NOT_FOUND' ? 404 : 409
  }
}

// ── Clinical Request Schemas ────────────────────────────────────────────────

export const clinicalRequestKindSchema = z.enum(['laboratory', 'imaging', 'pathology', 'examination'])
export const clinicalRequestStatusSchema = z.enum([
  'issued',
  'accepted',
  'in-progress',
  'generation-failed',
  'reported',
  'acknowledged',
  'cancelled',
])

// ── In-Transaction Hooks ────────────────────────────────────────────────────

export const DIAGNOSTICS_REQUEST_CANCELLED_HOOK = createInTransactionHookToken<{
  context: ActorContext
  serviceRequestId: string
}>('diagnostics.request.cancelled', { publisherModuleId: 'diagnostics', description: '院内检查退单' })

export const DIAGNOSTICS_REPORT_VIEWED_HOOK = createInTransactionHookToken<{
  recordAudit: (record: () => void) => void
  context: ActorContext
  caseId: string
}>('diagnostics.report.viewed', { publisherModuleId: 'diagnostics', description: '责任医生首次主动查看报告全文' })

export interface DiagnosticsReportPublishedHookPayload {
  readonly kind: ClinicalRequestKind
  readonly context: ActorContext
  readonly caseId: string
  readonly reportReference: string
  readonly reportName?: string
}

export const DIAGNOSTICS_REPORT_PUBLISHED_HOOK = createInTransactionHookToken<DiagnosticsReportPublishedHookPayload>(
  'diagnostics.report.published',
  {
    publisherModuleId: 'diagnostics',
    description: '医技检查/检验/放射/病理报告在命令事务内发布完成时同步触发的同事务钩子',
  },
)

export interface DiagnosticsReportCorrectedHookPayload {
  readonly recordClosureEffect?: (effect: CommandEffect) => void
  readonly kind: ClinicalRequestKind
  readonly requestId: string
  readonly caseId: string
  readonly context: ActorContext
  readonly previousReportReference: string
  readonly reportReference: string
  readonly status: 'corrected'
}

export const DIAGNOSTICS_REPORT_CORRECTED_HOOK = createInTransactionHookToken<DiagnosticsReportCorrectedHookPayload>(
  'diagnostics.report.corrected',
  {
    publisherModuleId: 'diagnostics',
    description: '医技检查/检验/放射/病理报告在命令事务内更正签发时同步触发的同事务钩子',
  },
)

export interface DiagnosticsReportReviewAuthorizationInput {
  readonly context: ActorContext
  readonly requestKind: ClinicalRequestKind
  readonly requestId: string
  readonly caseId: string
  readonly diagnosticReportId: string
  readonly serviceRequestId: string
}

/**
 * 报告复核授权扩展点（由 diagnostics 定义，高层模块在 link 阶段注入，默认空操作）：
 * 返回 true 时对某申请额外放行复核已阅（如闭环责任人与接手的备班医生）。
 */
export type DiagnosticsReportReviewAuthorizer = (
  input: DiagnosticsReportReviewAuthorizationInput,
) => boolean

// ── Shared Kernel / Result / Study Reader Contracts ─────────────────────────

/** 生命周期只依赖的申请行字段；各类申请适配器读取的行都满足该形状。 */
export interface ClinicalRequestRow {
  readonly authored_by: string
  readonly case_id: string
  readonly diagnostic_report_id: string | null
  readonly execution_task_id: string
  readonly request_id: string
  readonly service_request_id: string
  readonly status: ClinicalRequestStatus
  readonly version: number
}

export const reportAcknowledgementRowSchema = z.object({
  acknowledgement_id: z.string().min(1),
  acknowledged_at: z.iso.datetime({ offset: true }),
  acknowledged_by: z.string().min(1),
  diagnostic_report_id: z.string().min(1),
  request_id: z.string().min(1),
  request_version: z.number().int().positive(),
}).strict()

export interface ReportAcknowledgement {
  acknowledgedAt: string
  acknowledgedBy: string
  acknowledgementId: string
  created: boolean
  diagnosticReportId: string
  requestId: string
  requestVersion: number
}

export interface ExaminationResult {
  snapshotId?: string | undefined
  content: InvestigationResultContent
}

export interface ImagingResult {
  assetId: string
  assetOutput: unknown
  findings: string
  impression: string
  reportContentSha256: string
  reportRevision: number
  technique: string
}

export interface PathologyResult {
  assetId: string
  assetOutput: unknown
  diagnosis: string
  immunohistochemistry: string
  microscopy: string
  note: string
  reportContentSha256: string
  reportRevision: number
  slideCount: number
}

export interface ImagingStudyAccess {
  assetId: string
  assetOutput: unknown
  examCode: ImagingExamCode
}

export interface PathologyStudyAccess {
  assetId: string
  assetOutput: unknown
  examCode: PathologyExamCode
  slideLabel: string
}

export interface SlideTilePosition {
  column: number
  level: number
  row: number
  seriesIndex: number
}

// ── Narrow Context Ports (bridged by legacy adapter until M3.5/M3.6/M4) ─────

export interface DiagnosticsInpatientAdmissionOwner {
  readonly admission_id: string
  readonly patient_id: string
  readonly organization_id: string
  readonly ward_id: string
  readonly status: string
  readonly financial_status: string
  readonly source_case_id: string | null
}

export interface SimulationReportClock {
  complete(actor: ActorContext, caseId: string, service: string, minutes: number): string | undefined
  history(actor: ActorContext, caseId: string): Array<{ occurredAt: string; minutes: number; title: string }>
}

export interface DiagnosticsContextPort {
  reportClock?: SimulationReportClock | undefined
  virtualTime(context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>): string
  listActiveWorkspaceEpochs(): Array<{ readonly workspaceId: string; readonly epoch: string }>
  readInpatientAdmissionOwner(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): DiagnosticsInpatientAdmissionOwner | undefined
  assertInpatientRecordWritable(context: ActorContext, caseId: string): void
  assertInpatientSubjectAccess?(
    context: ActorContext,
    admissionId: string,
    mode: 'read' | 'write',
  ): void
  assertAdminTaskAllowed?(context: ActorContext, task: AdminTaskScope): void
  canWriteSubject?(
    context: ActorContext,
    input: {
      readonly subjectKind: 'outpatient' | 'inpatient'
      readonly subjectId: string
      readonly patientId?: string | undefined
    },
  ): boolean
  requiresSameVisitReview?(context: ActorContext, caseId: string): boolean
  assertOutpatientOrderPrerequisites(context: ActorContext, caseId: string): void
  hasMaterializedSyntheticCase(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): boolean
  readScenarioHiddenFact(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    factCode: string,
  ): string | undefined
  readSyntheticCaseTruthForSimulator(
    workspaceId: string,
    sourceCaseId: string,
  ): { readonly hiddenResources?: ReadonlyArray<{ readonly resource: unknown }> } | undefined
  createWorkflowError?: (
    code: DiagnosticsWorkflowErrorCode,
    message: string,
    conflict?: ApiConflict,
  ) => Error
  createInpatientError?: (
    code: string,
    message: string,
    status?: DiagnosticsErrorStatus,
  ) => Error
}

export interface DiagnosticsCatalogRow {
  code: string
  config_json?: string | undefined
  item_id: string
  name_en: string
  name_zh: string
  price_fen: number
  version: number
}

export interface DiagnosticsOutpatientCaseRow {
  account_id: string
  case_id: string
  doctor_task_id: string | null
  encounter_id: string
  patient_id: string
  status: string
}

export interface DiagnosticsLegacyLisCaseRow {
  case_id: string
  diagnostic_report_id: string | null
  encounter_id: string
  patient_id: string
  service_request_id: string | null
  status: string
}

export interface DiagnosticsLegacyCompletedLabRefs {
  diagnostic_report_id: string | null
  laboratory_task_id: string | null
  service_request_id: string | null
}

export interface DiagnosticsOutpatientHostPort {
  requiresSameVisitReview?(context: ActorContext, caseId: string): boolean
  assertRole(context: ActorContext, roles: readonly string[]): void
  assertCaseResponsibility(context: ActorContext, caseId: string): void
  assertCaseReadable?(context: ActorContext, caseId: string): void
  assertExpectedVersions(expectedVersions: Record<string, string>, references: string[]): void
  assertDoctorCaseAccessible?(context: ActorContext, caseId: string): void
  requireDoctorCase(context: ActorContext, caseId: string): void
  caseByEncounter(context: ActorContext, encounterId: string): DiagnosticsOutpatientCaseRow
  hasConsultation(context: ActorContext, caseId: string): boolean
  patientAllergyCodes(context: ActorContext, patientId: string): ReadonlySet<string>
  catalogItem(context: ActorContext, itemId: string, kind: 'laboratory'): DiagnosticsCatalogRow
  expectedVersionWorkflowError(
    error: ExpectedVersionConflictError,
    details: {
      code: DiagnosticsWorkflowErrorCode
      currentStatus: NonNullable<ApiConflict['currentStatus']>
      message: string
      owner: ApiConflict['owner']
      resource: string
    },
  ): Error
  readFirstVisitDraftVersion(context: ActorContext, caseId: string): number | undefined
  markOutpatientCaseAwaitingLabPayment(
    context: ActorContext,
    input: {
      readonly caseId: string
      readonly doctorTaskId: string
      readonly encounterId: string
      readonly now: string
      readonly serviceRequestId: string
    },
  ): {
    readonly completedTask: FhirResource
    readonly updatedEncounter: FhirResource
  }
  markOutpatientCaseAwaitingLis?(
    context: ActorContext,
    input: {
      readonly caseId: string
      readonly doctorTaskId: string
      readonly encounterId: string
      readonly now: string
      readonly serviceRequestId: string
    },
  ): {
    readonly completedTask: FhirResource
    readonly updatedEncounter: FhirResource
  }
  findOutpatientCaseResponsibleRoleId?(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): string | undefined
  readOutpatientCaseForLegacyLis(context: ActorContext, caseId: string): DiagnosticsLegacyLisCaseRow | undefined
  markOutpatientCaseAwaitingRevisit(
    context: ActorContext,
    input: {
      readonly caseId: string
      readonly diagnosticReportId: string
      readonly encounterId: string
      readonly now: string
      readonly patientId: string
      readonly revisitTaskId: string
    },
  ): {
    readonly revisitTask: FhirResource
    readonly updatedEncounter: FhirResource
  }
  readLegacyCompletedCaseLaboratoryRefs(
    context: ActorContext,
    caseId: string,
  ): DiagnosticsLegacyCompletedLabRefs | undefined
  hasReferenceLaboratoryItem(context: ActorContext, catalogItemId: string): boolean
  generationCapabilityForCase?: (
    workspaceId: string,
    epoch: string,
    outpatientCaseId: string,
    concept: z.infer<typeof referenceConceptSnapshotSchema>,
  ) => InvestigationGenerationCapability
}

export interface DiagnosticsInpatientAdmissionBinding {
  readonly id: string
  readonly patientId: string
  readonly organizationId: string
  readonly wardId: string
  readonly status: string
  readonly financialStatus: string
}

export interface DiagnosticsInpatientHostPort {
  assertRole(context: ActorContext, roles: readonly string[]): void
  assertReadRole(context: ActorContext, roles: readonly string[]): void
  assertNotArchived(context: ActorContext, admissionId: string): void
  assertAdmitted(context: ActorContext, admissionId: string): void
  admissionBinding(context: ActorContext, admissionId: string): DiagnosticsInpatientAdmissionBinding
  readAdmissionBinding(context: ActorContext, admissionId: string): DiagnosticsInpatientAdmissionBinding
  assertSurgeryExecution(context: ActorContext, admissionId: string, surgeryExecutionId: string): void
  preparePendingPciSelection(context: ActorContext, admissionId: string): void
  inTransaction(): boolean
}

export interface DiagnosticsExternalResolversPort {
  imagingReadyExamCodes(): Promise<ReadonlySet<ImagingExamCode>>
  imagingStudyAvailable(workspaceId: string, epoch: string, requestId: string): Promise<boolean>
  imagingResolveCorrection(
    workspaceId: string,
    epoch: string,
    requestId: string,
    reportRevision: number,
  ): Promise<{ result: ImagingResult } | { error: unknown }>
  pathologyOffering(
    context: ActorContext,
    target: { outpatientCaseId: string } | { encounterId: string },
  ): Promise<{
    readyExamCodes: ReadonlySet<PathologyExamCode>
    sourceProcedures: ReadonlyMap<PathologyExamCode, PathologySourceProcedure[]>
  }>
  pathologyStudyAvailable(workspaceId: string, epoch: string, requestId: string): Promise<boolean>
  pathologyResolveCorrection(
    workspaceId: string,
    epoch: string,
    requestId: string,
    reportRevision: number,
  ): Promise<{ result: PathologyResult } | { error: unknown }>
}

// ── Legacy Draft Ownership Guard Extension Point ───────────────────────────

export interface DiagnosticsLegacyDraftOwnershipGuard {
  assertLegacyDraftWritable(input: {
    readonly context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>
    readonly caseId: string
    readonly groupKind: 'investigation-batch'
    readonly investigationKind: ClinicalRequestKind
    readonly operationId: string
  }): void
}

export type DiagnosticsUncommittedInvestigationDraft =
  | {
      readonly kind: 'laboratory'
      readonly catalogItemId: string
      readonly indicationCode: string
    }
  | {
      readonly kind: 'examination' | 'imaging'
      readonly serviceId: string
      readonly indication: string
    }
  | {
      readonly kind: 'pathology'
      readonly serviceId: string
      readonly purpose: string
      readonly sourceProcedureReference: string
    }

// ── Public DiagnosticsPort ──────────────────────────────────────────────────

export interface DiagnosticsPort {
  attachReportClock?(clock: SimulationReportClock | undefined): void
  timeAdvances?(context: ActorContext, caseId: string): ReturnType<SimulationReportClock['history']>
  pendingSameVisitReview(context: ActorContext, caseId: string): import('@clinmesh/contracts/clinical-proposal').PendingReportReview[] | undefined
  prepareSameVisitReview(context: ActorContext, caseId: string, reports: import('@clinmesh/contracts/clinical-proposal').PendingReportReview[]):
    Promise<(key: string) => readonly CommandEffect[]>
  sameVisitReportViews(context: ActorContext, caseId: string): Array<{ reportId: string; version: string }>
  viewReport(context: ActorContext, encounterId: string, input: { reportId: string; version: string }, idempotencyKey: string):
    CommandResponse<{ reportId: string; version: string }>
  setLegacyDraftOwnershipGuard?(guard: DiagnosticsLegacyDraftOwnershipGuard | undefined): void
  registerReportReviewAuthorizer?(authorizer: DiagnosticsReportReviewAuthorizer): () => void
  readUncommittedInvestigationDraft?(
    context: ActorContext,
    caseId: string,
    kind: ClinicalRequestKind,
  ): DiagnosticsUncommittedInvestigationDraft | undefined
  // Asset readiness & baseline service seeding helpers
  imagingReadyExamCodes?(): Promise<ReadonlySet<ImagingExamCode>>
  ensureBaselineServices?(): void

  // Shared clinical request kernel helpers
  supersededReportId(context: ActorContext, reportId: string): string | undefined
  readReviewReport(context: ActorContext, reportId: string, version: number):
    LaboratoryReport | ImagingReport | PathologyReport | ExaminationReport | undefined
  prepareReportAcknowledgement(context: ActorContext, reportId: string, version: number):
    Promise<((transaction: CommandTransaction) => CommandEffect[]) | undefined>
  isReportAcknowledged(context: ActorContext, reportId: string, version: number): boolean
  pendingServiceRequestIds(context: ActorContext, caseId: string): string[]
  queueRequests(context: ActorContext, caseIds: readonly string[]): {
    caseId: string
    requestId: string
    status: ClinicalRequestStatus
  }[]
  listCaseRequestSummaries?(context: ActorContext, caseId: string): {
    readonly requestId: string
    readonly kind: ClinicalRequestKind
    readonly title: string
    readonly status: ClinicalRequestStatus
  }[]
  openRequestStatuses(context: ActorContext, caseId: string): ClinicalRequestStatus[]
  assertDoctorCaseAccessible(context: ActorContext, caseId: string): void
  registerOutpatientRequestContext(
    context: RepositoryContext,
    input: { caseId: string; patientId: string; encounterId: string },
  ): void
  firstUnacknowledgedRequestKind(
    context: RepositoryContext,
    caseId: string,
  ): ClinicalRequestKind | undefined
  pendingInvestigationDraftTarget(
    context: ActorContext,
    caseId: string,
  ): ClinicalRequestKind | undefined
  listRequestTimingsByIds(
    context: RepositoryContext,
    requestIds: readonly string[],
  ): Map<string, { readonly authoredAt: string; readonly cancelledAt: string | null }>

  // Outpatient laboratory
  outpatientLaboratoryCatalogItems(
    context: ActorContext,
    rows: Array<DiagnosticsCatalogRow & { config_json: string }>,
  ): ClinicalCatalog['laboratory']
  laboratoryState(
    context: ActorContext,
    caseId: string,
  ): z.infer<typeof laboratoryRequestStateSchema> | undefined
  lisOrderSummary(
    context: ActorContext,
    diagnosticReportId: string,
  ): NonNullable<z.infer<typeof doctorCaseDetailSchema>['report']>
  completedCaseLaboratoryRequests(
    context: ActorContext,
    caseId: string,
  ): Array<z.infer<typeof completedCaseLaboratoryRequestSchema>>
  applySaveLaboratoryRequestDraft(
    transaction: CommandTransaction,
    input: {
      bypassChangesetOwnershipGuard?: boolean | undefined
      catalogItemId: LaboratoryRequestCatalogItemId
      context: ActorContext
      encounterId: string
      expectedDraftVersion: number
      expectedVersions: Record<string, string>
      idempotencyKey: string
      indicationCode: string
    },
  ): { data: z.infer<typeof laboratoryRequestDraftResponseSchema.shape.data>; effects: CommandEffect[] }
  applyDeleteLaboratoryRequestDraft(
    transaction: CommandTransaction,
    input: {
      bypassChangesetOwnershipGuard?: boolean | undefined
      context: ActorContext
      encounterId: string
      expectedDraftVersion: number
      expectedVersions: Record<string, string>
      idempotencyKey: string
    },
  ): { data: z.infer<typeof laboratoryRequestDraftResponseSchema.shape.data>; effects: CommandEffect[] }
  applyIssueLaboratoryRequest(
    transaction: CommandTransaction,
    input: {
      clinicalOverride?: ClinicalOverrideInput | undefined
      context: ActorContext
      encounterId: string
      expectedDraftVersion: number
      expectedVersions: Record<string, string>
      idempotencyKey: string
      supportingInfo?: Array<{ reference: { reference: string } }>
    },
  ): {
    clinicalQuality?: ClinicalQualityReceipt | undefined
    data: z.infer<typeof issueLaboratoryRequestResponseSchema.shape.data>
    effects: CommandEffect[]
  }
  caseLaboratoryCatalog(
    context: ActorContext,
    caseId: string,
    input: { page: number; pageSize: number; query?: string },
  ): z.infer<typeof caseLaboratoryCatalogSearchSchema>
  saveLaboratoryRequestDraft(input: {
    bypassChangesetOwnershipGuard?: boolean | undefined
    catalogItemId: LaboratoryRequestCatalogItemId
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    indicationCode: string
  }): CommandResponse<z.infer<typeof laboratoryRequestDraftResponseSchema.shape.data>>
  deleteLaboratoryRequestDraft(input: {
    bypassChangesetOwnershipGuard?: boolean | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof laboratoryRequestDraftResponseSchema.shape.data>>
  issueLaboratoryRequest(input: {
    clinicalOverride?: ClinicalOverrideInput | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof issueLaboratoryRequestResponseSchema.shape.data>>
  cancelLaboratoryRequest(input: {
    context: ActorContext
    expectedRequestVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    reasonCode: 'no-longer-needed'
    requestId: string
  }): CommandResponse<z.infer<typeof laboratoryRequestActionResponseSchema.shape.data>>
  retryLaboratoryResultGeneration(input: {
    context: ActorContext
    expectedRequestVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    requestId: string
  }): CommandResponse<z.infer<typeof laboratoryRequestActionResponseSchema.shape.data>>
  acknowledgeLaboratoryReport(input: {
    context: ActorContext
    diagnosticReportId: string
    expectedRequestVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    requestId: string
  }): CommandResponse<z.infer<typeof acknowledgeLaboratoryReportResponseSchema.shape.data>>
  correctLaboratoryReport(input: {
    conclusion: string
    context: ActorContext
    diagnosticReportId: string
    expectedRequestVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    reason: string
    requestId: string
    results: Array<{ code: string; value: number }>
  }): CommandResponse<z.infer<typeof correctLaboratoryReportResponseSchema.shape.data>>
  issueLaboratoryOrder(input: {
    catalogItemId: string
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    indicationCode: string
  }): CommandResponse<z.infer<typeof laboratoryOrderResponseSchema.shape.data>>

  // Functional examination
  examinationServiceCatalog(context: ActorContext): z.infer<typeof caseExaminationServiceCatalogSchema>
  examinationState(context: ActorContext, caseId: string): z.infer<typeof examinationRequestStateSchema>
  saveExaminationDraft(input: {
    bypassChangesetOwnershipGuard?: boolean | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    indication: string
    serviceId: string
  }): CommandResponse<z.infer<typeof examinationRequestDraftResponseSchema.shape.data>>
  deleteExaminationDraft(input: {
    bypassChangesetOwnershipGuard?: boolean | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof examinationRequestDraftResponseSchema.shape.data>>
  issueExaminationRequest(input: {
    clinicalOverride?: ClinicalOverrideInput | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof issueExaminationRequestResponseSchema.shape.data>>
  cancelExaminationRequest(input: {
    context: ActorContext
    expectedRequestVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    reasonCode: 'no-longer-needed'
    requestId: string
  }): CommandResponse<z.infer<typeof examinationRequestActionResponseSchema.shape.data>>
  retryExaminationRequest(input: {
    context: ActorContext
    expectedRequestVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    requestId: string
  }): CommandResponse<z.infer<typeof examinationRequestActionResponseSchema.shape.data>>
  acknowledgeExaminationReport(input: {
    context: ActorContext
    diagnosticReportId: string
    expectedRequestVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    requestId: string
  }): CommandResponse<z.infer<typeof acknowledgeExaminationReportResponseSchema.shape.data>>
  correctExaminationReport(input: {
    conclusion: string
    context: ActorContext
    diagnosticReportId: string
    expectedRequestVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    reason: string
    requestId: string
    results: InvestigationResultContent['results']
  }): CommandResponse<z.infer<typeof correctExaminationReportResponseSchema.shape.data>>

  // Imaging requests & study reader
  imagingServiceCatalog(context: ActorContext): Promise<z.infer<typeof caseImagingServiceCatalogSchema>>
  imagingServiceCatalogWithReadyCodes(
    context: ActorContext,
    readyExamCodes: ReadonlySet<ImagingExamCode>,
  ): z.infer<typeof caseImagingServiceCatalogSchema>
  imagingState(context: ActorContext, caseId: string): z.infer<typeof imagingRequestStateSchema>
  applySaveImagingDraft(
    transaction: CommandTransaction,
    input: {
      bypassChangesetOwnershipGuard?: boolean | undefined
      context: ActorContext
      encounterId: string
      expectedDraftVersion: number
      expectedVersions: Record<string, string>
      idempotencyKey: string
      indication: string
      serviceId: string
    },
  ): { data: z.infer<typeof imagingRequestDraftResponseSchema.shape.data>; effects: CommandEffect[] }
  applyDeleteImagingDraft(
    transaction: CommandTransaction,
    input: {
      bypassChangesetOwnershipGuard?: boolean | undefined
      context: ActorContext
      encounterId: string
      expectedDraftVersion: number
      expectedVersions: Record<string, string>
      idempotencyKey: string
    },
  ): { data: z.infer<typeof imagingRequestDraftResponseSchema.shape.data>; effects: CommandEffect[] }
  applyIssueImagingRequest(
    transaction: CommandTransaction,
    input: {
      clinicalOverride?: ClinicalOverrideInput | undefined
      context: ActorContext
      encounterId: string
      expectedDraftVersion: number
      expectedVersions: Record<string, string>
      idempotencyKey: string
      readyExamCodes: ReadonlySet<ImagingExamCode>
      supportingInfo?: Array<{ reference: { reference: string } }>
    },
  ): {
    clinicalQuality?: ClinicalQualityReceipt | undefined
    data: z.infer<typeof issueImagingRequestResponseSchema.shape.data>
    effects: CommandEffect[]
  }
  saveImagingDraft(input: {
    bypassChangesetOwnershipGuard?: boolean | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    indication: string
    serviceId: string
  }): CommandResponse<z.infer<typeof imagingRequestDraftResponseSchema.shape.data>>
  deleteImagingDraft(input: {
    bypassChangesetOwnershipGuard?: boolean | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof imagingRequestDraftResponseSchema.shape.data>>
  issueImagingRequest(input: {
    clinicalOverride?: ClinicalOverrideInput | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): Promise<CommandResponse<z.infer<typeof issueImagingRequestResponseSchema.shape.data>>>
  cancelImagingRequest(input: {
    context: ActorContext
    expectedRequestVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    reasonCode: 'no-longer-needed'
    requestId: string
  }): CommandResponse<z.infer<typeof imagingRequestActionResponseSchema.shape.data>>
  retryImagingRequest(input: {
    context: ActorContext
    expectedRequestVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    requestId: string
  }): CommandResponse<z.infer<typeof imagingRequestActionResponseSchema.shape.data>>
  acknowledgeImagingReport(input: {
    context: ActorContext
    diagnosticReportId: string
    expectedRequestVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    requestId: string
  }): Promise<CommandResponse<z.infer<typeof acknowledgeImagingReportResponseSchema.shape.data>>>
  correctImagingReport(input: {
    context: ActorContext
    diagnosticReportId: string
    expectedRequestVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    reason: string
    reportRevision: number
    requestId: string
  }): Promise<CommandResponse<z.infer<typeof correctImagingReportResponseSchema.shape.data>>>
  describeStudy(context: ActorContext, studyId: string): Promise<ImagingStudyView>
  readStudyBlock(
    context: ActorContext,
    studyId: string,
    position: { blockIndex: number; frameIndex: number; seriesIndex: number },
  ): Promise<Uint8Array>
  describeImagingAsset(
    context: ActorContext,
    assetId: string,
  ): Promise<z.infer<typeof administratorImagingAssetSchema>>
  readImagingAssetBlock(
    context: ActorContext,
    assetId: string,
    position: { blockIndex: number; frameIndex: number; seriesIndex: number },
  ): Promise<Uint8Array>

  // Pathology requests & slide reader
  pathologyServiceCatalog(
    context: ActorContext,
    outpatientCaseId: string,
  ): Promise<z.infer<typeof casePathologyServiceCatalogSchema>>
  pathologyServiceCatalogWithOffering(
    context: ActorContext,
    readyExamCodes: ReadonlySet<PathologyExamCode>,
    sourceProcedures: ReadonlyMap<PathologyExamCode, PathologySourceProcedure[]>,
  ): z.infer<typeof casePathologyServiceCatalogSchema>
  pathologyState(context: ActorContext, caseId: string): z.infer<typeof pathologyRequestStateSchema>
  applySavePathologyDraft(
    transaction: CommandTransaction,
    input: {
      bypassChangesetOwnershipGuard?: boolean | undefined
      context: ActorContext
      encounterId: string
      expectedDraftVersion: number
      expectedVersions: Record<string, string>
      idempotencyKey: string
      purpose: string
      serviceId: string
      sourceProcedureReference: string
      sourceProcedures: ReadonlyMap<PathologyExamCode, PathologySourceProcedure[]>
    },
  ): { data: z.infer<typeof pathologyRequestDraftResponseSchema.shape.data>; effects: CommandEffect[] }
  applyDeletePathologyDraft(
    transaction: CommandTransaction,
    input: {
      bypassChangesetOwnershipGuard?: boolean | undefined
      context: ActorContext
      encounterId: string
      expectedDraftVersion: number
      expectedVersions: Record<string, string>
      idempotencyKey: string
    },
  ): { data: z.infer<typeof pathologyRequestDraftResponseSchema.shape.data>; effects: CommandEffect[] }
  applyIssuePathologyRequest(
    transaction: CommandTransaction,
    input: {
      clinicalOverride?: ClinicalOverrideInput | undefined
      context: ActorContext
      encounterId: string
      expectedDraftVersion: number
      expectedVersions: Record<string, string>
      idempotencyKey: string
      readyExamCodes: ReadonlySet<PathologyExamCode>
      sourceProcedures: ReadonlyMap<PathologyExamCode, PathologySourceProcedure[]>
    },
  ): {
    clinicalQuality?: ClinicalQualityReceipt | undefined
    data: z.infer<typeof issuePathologyRequestResponseSchema.shape.data>
    effects: CommandEffect[]
  }
  savePathologyDraft(input: {
    bypassChangesetOwnershipGuard?: boolean | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    purpose: string
    serviceId: string
    sourceProcedureReference: string
  }): Promise<CommandResponse<z.infer<typeof pathologyRequestDraftResponseSchema.shape.data>>>
  deletePathologyDraft(input: {
    bypassChangesetOwnershipGuard?: boolean | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof pathologyRequestDraftResponseSchema.shape.data>>
  issuePathologyRequest(input: {
    clinicalOverride?: ClinicalOverrideInput | undefined
    context: ActorContext
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): Promise<CommandResponse<z.infer<typeof issuePathologyRequestResponseSchema.shape.data>>>
  cancelPathologyRequest(input: {
    context: ActorContext
    expectedRequestVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    reasonCode: 'no-longer-needed'
    requestId: string
  }): CommandResponse<z.infer<typeof pathologyRequestActionResponseSchema.shape.data>>
  retryPathologyRequest(input: {
    context: ActorContext
    expectedRequestVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    requestId: string
  }): CommandResponse<z.infer<typeof pathologyRequestActionResponseSchema.shape.data>>
  acknowledgePathologyReport(input: {
    context: ActorContext
    diagnosticReportId: string
    expectedRequestVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    requestId: string
  }): Promise<CommandResponse<z.infer<typeof acknowledgePathologyReportResponseSchema.shape.data>>>
  correctPathologyReport(input: {
    context: ActorContext
    diagnosticReportId: string
    expectedRequestVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
    reason: string
    reportRevision: number
    requestId: string
  }): Promise<CommandResponse<z.infer<typeof correctPathologyReportResponseSchema.shape.data>>>
  readStudyTile(
    context: ActorContext,
    studyId: string,
    position: SlideTilePosition,
  ): Promise<Uint8Array>
  describePathologyAsset(
    context: ActorContext,
    assetId: string,
  ): Promise<z.infer<typeof administratorPathologyAssetSchema>>
  readPathologyAssetTile(
    context: ActorContext,
    assetId: string,
    position: SlideTilePosition,
  ): Promise<Uint8Array>

  // Inpatient investigations & coronary angiography
  inpatientInvestigationCatalog(context: ActorContext): Promise<z.infer<typeof inpatientInvestigationCatalogSchema>>
  inpatientInvestigationCatalogSync(context: ActorContext): z.infer<typeof inpatientInvestigationCatalogSchema>
  readInpatientInvestigations(context: ActorContext, admissionId: string): z.infer<typeof inpatientInvestigationsSchema>
  readInpatientInvestigationSnapshot(context: ActorContext, admissionId: string): z.infer<typeof inpatientInvestigationsSchema>
  issueInpatientInvestigation(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): Promise<CommandResponse<z.infer<typeof inpatientInvestigationsSchema>>>
  actionInpatientInvestigation(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
    action: 'send' | 'cancel' | 'retry',
  ): CommandResponse<z.infer<typeof inpatientInvestigationResponseSchema.shape.data>>
  acknowledgeInpatientInvestigation(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): Promise<CommandResponse<z.infer<typeof inpatientInvestigationsSchema>>>
  listInpatientAngiographyReports(
    context: ActorContext,
    admissionId: string,
  ): z.infer<typeof inpatientAngiographyReportsSchema>
  processInpatientAngiographyEvent(
    event: OutboxHandlerInput,
    context: ActorContext,
  ): Promise<OutboxHandlerResult>
  readInpatientAngiographyReports(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): Array<z.infer<typeof inpatientAngiographyReportSchema>>
  registerInpatientRequestContext(
    context: RepositoryContext,
    input: { admissionId: string; patientId: string },
  ): void
  hasUnsentInpatientInvestigations(context: RepositoryContext, admissionId: string): boolean
  assertNoPendingInpatientInvestigations(context: ActorContext, admissionId: string): void
  readInpatientRecordLaboratorySources(
    context: RepositoryContext,
    admissionId: string,
  ): {
    requests: Array<Record<string, string | number | null>>
    revisions: Array<Record<string, string | number | null>>
    acknowledgements: Array<Record<string, string | number | null>>
  }
  scheduleInpatientAngiography(
    context: ActorContext,
    admissionId: string,
    procedureId: string,
    transaction: CommandTransaction,
  ): void
  listSupersededDiagnosticReportIds(context: RepositoryContext): Set<string>
  listAngiographyReportIdsByAdmission(context: RepositoryContext, admissionId: string): Map<string, string>

  // Simulator / outbox execution hooks
  acceptLaboratoryRequest(input: { context: ActorContext; eventId: string; requestId: string }): unknown
  startLaboratoryRequest(input: { context: ActorContext; eventId: string; requestId: string }): unknown
  reportLaboratoryRequest(input: {
    context: ActorContext
    eventId: string
    requestId: string
    resultSnapshot?: {
      content: InvestigationResultContent
      inputHash: string
      provenance?: {
        datasetReleaseId: string
        generationPolicyVersion: string
        referenceReleaseId: string
      }
      snapshotId: string
      source: 'adult-reference-baseline' | 'investigation-agent' | 'mixed' | 'synthea-exact' | 'case-truth-exact'
    }
  }): unknown
  failLaboratoryResultGeneration(input: {
    context: ActorContext
    error: { code: string; message: string }
    eventId: string
    requestId: string
  }): unknown
  processLisOrder(input: {
    context: ActorContext
    eventId: string
    payload: {
      caseId: string
      encounterId: string
      patientId: string
      serviceRequestId: string
    }
  }): unknown
  acceptExaminationRequest(input: { context: ActorContext; eventId: string; requestId: string }): unknown
  startExaminationRequest(input: { context: ActorContext; eventId: string; requestId: string }): unknown
  reportExaminationRequest(input: {
    context: ActorContext
    eventId: string
    requestId: string
    result: ExaminationResult
  }): unknown
  failExaminationRequest(input: {
    context: ActorContext
    error: { code: string; message: string }
    eventId: string
    requestId: string
  }): unknown
  acceptImagingRequest(input: { context: ActorContext; eventId: string; requestId: string }): unknown
  startImagingRequest(input: { context: ActorContext; eventId: string; requestId: string }): unknown
  reportImagingRequest(input: {
    context: ActorContext
    eventId: string
    requestId: string
    result: ImagingResult
  }): unknown
  failImagingRequest(input: {
    context: ActorContext
    error: { code: string; message: string }
    eventId: string
    requestId: string
  }): unknown
  acceptPathologyRequest(input: { context: ActorContext; eventId: string; requestId: string }): unknown
  startPathologyRequest(input: { context: ActorContext; eventId: string; requestId: string }): unknown
  reportPathologyRequest(input: {
    context: ActorContext
    eventId: string
    requestId: string
    result: PathologyResult
  }): unknown
  failPathologyRequest(input: {
    context: ActorContext
    error: { code: string; message: string }
    eventId: string
    requestId: string
  }): unknown
}

export const DIAGNOSTICS_PORT = createPortToken<DiagnosticsPort>('diagnostics.service', {
  owner: 'diagnostics',
  description: 'Shared ClinicalRequestKernel, laboratory, functional examination, imaging, pathology, inpatient investigations, and coronary angiography',
})

// ── Consumer-Defined Peer & Reverse Ports ───────────────────────────────────

export interface DiagnosticsOutpatientPeerPort extends DiagnosticsOutpatientHostPort {
  assertOutpatientOrderPrerequisites(context: ActorContext, caseId: string): void
}

export interface DiagnosticsInpatientPeerPort extends DiagnosticsInpatientHostPort {
  readInpatientAdmissionOwner(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): DiagnosticsInpatientAdmissionOwner | undefined
  assertInpatientRecordWritable(context: ActorContext, caseId: string): void
}

export interface LaboratorySimulationResultSnapshot {
  readonly content: InvestigationResultContent
  readonly inputHash: string
  readonly provenance?: {
    readonly datasetReleaseId: string
    readonly generationPolicyVersion: string
    readonly referenceReleaseId: string
  }
  readonly snapshotId: string
  readonly source: 'adult-reference-baseline' | 'investigation-agent' | 'mixed' | 'synthea-exact' | 'case-truth-exact'
}

export type DiagnosticLaboratorySimulationOutcome =
  | { readonly kind: 'resolved'; readonly resultSnapshot?: LaboratorySimulationResultSnapshot }
  | { readonly kind: 'deferred'; readonly result: OutboxHandlerResult; readonly markAmbiguousFailed?: boolean }
  | { readonly kind: 'retryable' }
  | { readonly kind: 'failed'; readonly error: { readonly code: string; readonly message: string } }

export type DiagnosticExaminationSimulationOutcome =
  | { readonly kind: 'resolved'; readonly result: ExaminationResult }
  | { readonly kind: 'retryable' }
  | { readonly kind: 'failed'; readonly error: { readonly code: string; readonly message: string } }

export type DiagnosticImagingSimulationOutcome =
  | { readonly kind: 'resolved'; readonly result: ImagingResult }
  | { readonly kind: 'retryable' }
  | { readonly kind: 'failed'; readonly error: { readonly code: string; readonly message: string } }

export type DiagnosticPathologySimulationOutcome =
  | { readonly kind: 'resolved'; readonly result: PathologyResult }
  | { readonly kind: 'retryable' }
  | { readonly kind: 'failed'; readonly error: { readonly code: string; readonly message: string } }

/**
 * Consumer-defined sandbox simulation resolver port owned by `diagnostics` and
 * provided by `case-simulation` in `sandbox` mode only (never imported statically
 * from `case-simulation`).
 */
export interface DiagnosticSimulationResolverPort {
  imagingStudyAvailable(workspaceId: string, epoch: string, requestId: string): Promise<boolean>
  imagingResolveCorrection(
    workspaceId: string,
    epoch: string,
    requestId: string,
    reportRevision: number,
  ): Promise<{ result: ImagingResult } | { error: unknown }>
  pathologyOffering(
    context: ActorContext,
    target: { outpatientCaseId: string } | { encounterId: string },
  ): Promise<{
    readyExamCodes: ReadonlySet<PathologyExamCode>
    sourceProcedures: ReadonlyMap<PathologyExamCode, PathologySourceProcedure[]>
  }>
  pathologyStudyAvailable(workspaceId: string, epoch: string, requestId: string): Promise<boolean>
  pathologyResolveCorrection(
    workspaceId: string,
    epoch: string,
    requestId: string,
    reportRevision: number,
  ): Promise<{ result: PathologyResult } | { error: unknown }>
  hasMaterializedSyntheticCase(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    caseId: string,
  ): boolean
  readScenarioHiddenFact(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    factCode: string,
  ): string | undefined
  readSyntheticCaseTruthForSimulator(
    workspaceId: string,
    sourceCaseId: string,
  ): { readonly hiddenResources?: ReadonlyArray<{ readonly resource: unknown }> } | undefined
  generationCapabilityForCase?: (
    workspaceId: string,
    epoch: string,
    outpatientCaseId: string,
    concept: z.infer<typeof referenceConceptSnapshotSchema>,
  ) => InvestigationGenerationCapability
  resolveLaboratoryRequest?(input: {
    readonly event: OutboxHandlerInput
    readonly generationAttempt?: number
    readonly isCurrent: () => boolean
    readonly requestId: string
    readonly signal: AbortSignal
  }): Promise<DiagnosticLaboratorySimulationOutcome>
  resolveExaminationRequest?(input: {
    readonly attempt: number
    readonly epoch: string
    readonly requestId: string
    readonly workspaceId: string
  }): DiagnosticExaminationSimulationOutcome
  resolveImagingRequest?(input: {
    readonly attempt: number
    readonly epoch: string
    readonly requestId: string
    readonly workspaceId: string
  }): Promise<DiagnosticImagingSimulationOutcome>
  resolvePathologyRequest?(input: {
    readonly attempt: number
    readonly epoch: string
    readonly requestId: string
    readonly workspaceId: string
  }): Promise<DiagnosticPathologySimulationOutcome>
}

export interface DiagnosticsScopeLookupPort {
  findRequestScopeByServiceRequestId(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    serviceRequestId: string,
  ): { readonly caseId: string; readonly diagnosticReportId: string | null } | undefined
  findRequestScopeByRequestId(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    requestId: string,
  ): { readonly caseId: string; readonly diagnosticReportId: string | null; readonly executionTaskId: string } | undefined
}

export interface DiagnosticsAssetLibrariesPort {
  readonly imagingLibrary: ImagingAssetLibrary
  readonly pathologyLibrary: PathologyAssetLibrary
}

export const DIAGNOSTICS_OUTPATIENT_PEER_PORT = createPortToken<DiagnosticsOutpatientPeerPort>(
  'diagnostics.outpatient-peer',
  {
    owner: 'diagnostics',
    description: 'Consumer-defined outpatient host & order prerequisite port implemented by outpatient',
  },
)

export const DIAGNOSTICS_INPATIENT_PEER_PORT = createPortToken<DiagnosticsInpatientPeerPort>(
  'diagnostics.inpatient-peer',
  {
    owner: 'diagnostics',
    description: 'Consumer-defined inpatient host & admission owner port implemented by inpatient',
  },
)

export const DIAGNOSTIC_SIMULATION_RESOLVER_PORT = createPortToken<DiagnosticSimulationResolverPort>(
  'diagnostics.simulation-resolver',
  {
    owner: 'diagnostics',
    description: 'Consumer-defined sandbox simulation resolver port implemented by case-simulation in sandbox world only',
  },
)

export const DIAGNOSTICS_SCOPE_LOOKUP_PORT = createPortToken<DiagnosticsScopeLookupPort>(
  'diagnostics.scope-lookup',
  {
    owner: 'diagnostics',
    description: 'Read-only diagnostics request scope lookups for agent-runtime patient scope guard',
  },
)

export const DIAGNOSTICS_ASSET_LIBRARIES_PORT = createPortToken<DiagnosticsAssetLibrariesPort>(
  'diagnostics.asset-libraries',
  {
    owner: 'diagnostics',
    description: 'Shared ImagingAssetLibrary and PathologyAssetLibrary handles owned by diagnostics',
  },
)

export interface DiagnosticsPreparedBatchContext {
  readonly imagingReadyExamCodes?: ReadonlySet<ImagingExamCode> | undefined
  readonly pathologyOffering?: {
    readonly readyExamCodes: ReadonlySet<PathologyExamCode>
    readonly sourceProcedures: ReadonlyMap<PathologyExamCode, PathologySourceProcedure[]>
  } | undefined
}

export interface DiagnosticsChangesetExecutionResult {
  readonly catalogOperationId: string
  readonly commandOperation: string
  readonly data: Record<string, unknown>
  readonly effects: readonly CommandEffect[]
  readonly warnings: readonly string[]
  readonly updatedVersions: Readonly<Record<string, string>>
}

export interface DiagnosticsChangesetExecutorPort {
  prepareOutpatientInvestigationBatch(
    context: ActorContext,
    input: {
      readonly caseId: string
      readonly investigationKind: ClinicalRequestKind
    },
  ): Promise<DiagnosticsPreparedBatchContext>
  executeOutpatientInvestigationBatch(input: {
    readonly context: ActorContext
    readonly caseId: string
    readonly encounterId: string
    readonly investigationKind: ClinicalRequestKind
    readonly payload: Record<string, unknown>
    readonly expectedVersions: Readonly<Record<string, string>>
    readonly idempotencyKey: string
    readonly prepared?: DiagnosticsPreparedBatchContext | undefined
    readonly clinicalOverride?: ClinicalOverrideInput | undefined
    readonly draftingAgentActorIds?: readonly string[] | undefined
    readonly onBeforeItemIssue?: ((index: number, item: unknown) => void) | undefined
  }): DiagnosticsChangesetExecutionResult
  prepareInpatientInvestigation(
    context: ActorContext,
    input: {
      readonly admissionId: string
      readonly investigationKind: 'laboratory' | 'examination' | 'imaging' | null
    },
  ): Promise<DiagnosticsPreparedBatchContext>
  executeInpatientInvestigationGroup(input: {
    readonly context: ActorContext
    readonly admissionId: string
    readonly payload: Record<string, unknown>
    readonly expectedVersions: Readonly<Record<string, string>>
    readonly idempotencyKey: string
    readonly prepared?: DiagnosticsPreparedBatchContext | undefined
    readonly clinicalOverride?: ClinicalOverrideInput | undefined
    readonly draftingAgentActorIds?: readonly string[] | undefined
  }): DiagnosticsChangesetExecutionResult
}

export const DIAGNOSTICS_CHANGESET_EXECUTOR_PORT = createPortToken<DiagnosticsChangesetExecutorPort>(
  'diagnostics.changeset-executor',
  {
    owner: 'diagnostics',
    description: 'Internal changeset group executor for outpatient investigation-batch and inpatient investigation-issue groups',
  },
)
