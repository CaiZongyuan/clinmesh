import { confirmPatientPackBindingResponseSchema, exitImpactResponseSchema, readPatientPackBindingsResponseSchema, type ExitPatientPackBindingBody } from '@clinmesh/contracts/patient-pack-binding'
import {
  clinicalScoreBundleSchema,
  outpatientRiskAssessmentResponseSchema,
  type ClinicalRiskAssessmentFieldsInput,
} from '@clinmesh/contracts/clinical-scores'
import { clinicalFactVerificationResponseSchema, type RecordClinicalFactVerificationBody } from '@clinmesh/contracts/clinical-fact-ledger'
import {
  clinicalPromptBundleSchema,
  clinicalPromptDismissResponseSchema,
  encodeClinicalPromptReadQuery,
  type ClinicalPromptDismissBody,
  type ClinicalPromptReadQuery,
} from '@clinmesh/contracts/clinical-prompt-cards'
import { diseasePackRuntimeBundleSchema, diseasePackToggleResponseSchema, type DiseasePackToggleBody } from '@clinmesh/contracts/disease-pack-runtime'
import { type ClinicalOverrideInput } from '@clinmesh/contracts/clinical-quality'
import type { MedicationRoute } from '@clinmesh/contracts/medication-safety'
import {
  orderSetDraftBundleSchema,
  type OrderSetTemplateId,
} from '@clinmesh/contracts/order-set-templates'
import {
  acknowledgeExaminationReportResponseSchema,
  caseExaminationServiceCatalogSchema,
  examinationRequestActionResponseSchema,
  examinationRequestDraftResponseSchema,
  issueExaminationRequestResponseSchema,
  type ExaminationRequest,
  type ExaminationReport,
  acknowledgeImagingReportResponseSchema,
  caseImagingServiceCatalogSchema,
  correctImagingReportResponseSchema,
  imagingRequestActionResponseSchema,
  imagingRequestDraftResponseSchema,
  issueImagingRequestResponseSchema,
  type ImagingReport,
  type ImagingRequest,
  acknowledgePathologyReportResponseSchema,
  casePathologyServiceCatalogSchema,
  correctPathologyReportResponseSchema,
  issuePathologyRequestResponseSchema,
  pathologyRequestActionResponseSchema,
  pathologyRequestDraftResponseSchema,
  type PathologyReport,
  type PathologyRequest,
  acknowledgeLaboratoryReportResponseSchema,
  retryConsultationReplyResponseSchema,
  consultationQuestionResponseSchema,
  caseLaboratoryCatalogSearchSchema,
  laboratoryRequestActionResponseSchema,
  clinicalDocumentDraftResponseSchema,
  confirmClinicalVisitKindResponseSchema,
  clinicalDocumentRevisionResponseSchema,
  clinicalDocumentSignPreviewResponseSchema,
  clinicalDocumentSignResponseSchema,
  cancelClinicalDocumentSignResponseSchema,
  clinicalSignPreviewResponseSchema,
  clinicalSignResponseSchema,
  confirmNoMedicationResponseSchema,
  confirmDiagnosisResponseSchema,
  correctLaboratoryReportResponseSchema,
  clinicalCatalogSchema,
  diagnosisDraftResponseSchema,
  doctorCaseDetailSchema,
  doctorCompletedCaseDetailSchema,
  doctorCompletedCaseListSchema,
  doctorQueueSchema,
  firstVisitDraftResponseSchema,
  issueLaboratoryRequestResponseSchema,
  issuePrescriptionResponseSchema,
  laboratoryOrderResponseSchema,
  laboratoryRequestDraftResponseSchema,
  prescriptionDraftResponseSchema,
  encounterCompletionPreviewSchema,
  encounterCompletionResponseSchema,
  revisitDraftResponseSchema,
  sessionContextSchema,
  startVisitResponseSchema,
  triageQueueSchema,
  triageResponseSchema,
  withdrawPrescriptionResponseSchema,
  workspaceClockSchema,
  type ClinicalDocumentContent,
  type clinicalDocumentAgentFactSchema,
  type DiagnosisDraftEntry,
  type DoctorQueueView,
  type LaboratoryRequestCatalogItemId,
  type PrescriptionDraftItem,
  type SessionContext,
  type WorkspaceClock,
} from '@clinmesh/contracts/his'
import { imagingStudyViewSchema } from '@clinmesh/contracts/imaging'
import { referenceDataReleaseListSchema } from '@clinmesh/contracts/reference-data'
import {
  doctorCaseHistorySchema,
  doctorCaseHistoryDetailSchema,
} from '@clinmesh/contracts/doctor-history'
import {
  referenceDiagnosisCatalogSearchSchema,
  referenceMedicationCatalogSearchSchema,
} from '@clinmesh/contracts/reference-data'
import { z } from 'zod'
import { buildLlmRequestHeaders } from './llm-settings-storage.ts'
import { sessionQueryKey, syncSessionEnabledModules } from './module-availability.ts'
import { runSignOutCleanups } from './sign-out-cleanup.ts'
import { clearPagePractitionerRole, getPagePractitionerRole, setPagePractitionerRole } from './page-practitioner-role.ts'
import {
  apiGet,
  apiGetBinary,
  apiMutation,
  ApiClientError,
} from './api-transport.ts'

export * from './api-transport.ts'
export * from './registration-api.ts'
export * from './simulation-api.ts'
export * from './billing-api.ts'
export * from './staff-accounts-api.ts'
export * from './pharmacy-api.ts'

export { sessionQueryKey }
export const workspaceClockQueryKey = ['workspace', 'clock'] as const

let roleSelectionRevision = 0

export async function getSession(signal?: AbortSignal): Promise<SessionContext> {
  const requestRoleRevision = roleSelectionRevision
  let session: SessionContext
  try {
    session = await apiGet('/api/auth/context', sessionContextSchema, signal)
  } catch (error) {
    if (error instanceof ApiClientError && error.status === 401) {
      roleSelectionRevision += 1
      clearPagePractitionerRole()
      throw error
    }
    if (
      error instanceof ApiClientError
      && error.status === 403
      && error.code === 'ROLE_NOT_ALLOWED'
      && getPagePractitionerRole() !== null
      && requestRoleRevision === roleSelectionRevision
    ) {
      // 当浏览器共享 Cookie 已切换到其他账号或本页缓存的岗位已停用时，清除陈旧页面岗位并按会话默认岗位重新初始化。
      clearPagePractitionerRole()
      session = await apiGet('/api/auth/context', sessionContextSchema, signal)
    } else {
      throw error
    }
  }
  if (
    requestRoleRevision === roleSelectionRevision
    && session.actor.practitionerRoleId !== undefined
    && session.actor.practitionerRoleId.length > 0
  ) {
    setPagePractitionerRole(session.actor.practitionerRoleId)
  }
  syncSessionEnabledModules(session.enabledModules)
  return session
}

export async function signIn(email: string, password: string): Promise<void> {
  await apiMutation(
    '/api/auth/sign-in/email',
    z.object({ user: z.object({ id: z.string().min(1) }).loose() }).loose(),
    { email, password },
  )
  roleSelectionRevision += 1
  clearPagePractitionerRole()
}

export async function signOut(): Promise<void> {
  roleSelectionRevision += 1
  try {
    await apiMutation('/api/auth/sign-out', z.object({}).loose())
  } finally {
    runSignOutCleanups()
  }
}

/**
 * 仅在当前标签页内切换活动岗位：通过 GET /api/auth/context + X-ClinMesh-Practitioner-Role
 * 向服务端校验岗位归属与激活状态，不修改服务端共享会话默认岗位，从而保持多标签页岗位隔离。
 */
export async function selectRole(practitionerRoleId: string): Promise<SessionContext> {
  const targetRoleId = practitionerRoleId.trim()
  if (targetRoleId.length === 0) {
    throw new ApiClientError(403, 'ROLE_NOT_ALLOWED', 'The selected Practitioner Role is not available')
  }
  const selectionRevision = ++roleSelectionRevision
  const session = await apiGet('/api/auth/context', sessionContextSchema, undefined, {
    practitionerRoleId: targetRoleId,
  })
  if (session.actor.practitionerRoleId !== targetRoleId) {
    throw new ApiClientError(403, 'ROLE_NOT_ALLOWED', 'The selected Practitioner Role is not available')
  }
  if (selectionRevision === roleSelectionRevision) {
    setPagePractitionerRole(targetRoleId)
  }
  syncSessionEnabledModules(session.enabledModules)
  return session
}

/** 解析当前会话可用的管理员岗位 ID，供跨角色管理员写操作在单次请求头中显式声明。 */
export function resolveAdministratorRoleId(session: SessionContext): string {
  if (session.actor.roleCode === 'administrator') {
    const currentRoleId = session.actor.practitionerRoleId?.trim() ?? ''
    if (currentRoleId.length > 0) return currentRoleId
  }
  const administratorRole = session.availableRoles.find(role => role.code === 'administrator')
  if (administratorRole !== undefined && administratorRole.id.trim().length > 0) {
    return administratorRole.id.trim()
  }
  throw new ApiClientError(403, 'ROLE_NOT_ALLOWED', 'An administrator role is required')
}

export function getWorkspaceClock(signal?: AbortSignal): Promise<WorkspaceClock> {
  return apiGet('/api/his/v1/workspace/clock', workspaceClockSchema, signal)
}

export function getReferenceDataReleases(signal?: AbortSignal) {
  return apiGet(
    '/api/his/v1/reference-data/releases',
    referenceDataReleaseListSchema,
    signal,
  )
}

function referenceCatalogPath(kind: 'diagnoses' | 'laboratory' | 'medications', query: string, page: number) {
  const parameters = new URLSearchParams({ page: String(page), pageSize: '20' })
  if (query.length > 0) parameters.set('query', query)
  return `/api/his/v1/reference-catalogs/${kind}?${parameters.toString()}`
}

export function readReferenceDiagnosis(conceptId: string, signal?: AbortSignal) {
  return apiGet(`/api/his/v1/reference-catalogs/diagnoses?${new URLSearchParams({ conceptId })}`, referenceDiagnosisCatalogSearchSchema, signal)
}

export function searchReferenceDiagnoses(query: string, page = 1, signal?: AbortSignal) {
  return apiGet(
    referenceCatalogPath('diagnoses', query, page),
    referenceDiagnosisCatalogSearchSchema,
    signal,
  )
}

export function searchReferenceLaboratory(
  caseId: string,
  query: string,
  page = 1,
  signal?: AbortSignal,
) {
  const parameters = new URLSearchParams({ page: String(page), pageSize: '20' })
  if (query.length > 0) parameters.set('query', query)
  return apiGet(
    `/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/reference-catalogs/laboratory?${parameters.toString()}`,
    caseLaboratoryCatalogSearchSchema,
    signal,
  )
}

export function readReferenceMedication(productId: string, signal?: AbortSignal) {
  return apiGet(`/api/his/v1/reference-catalogs/medications?${new URLSearchParams({ productId })}`, referenceMedicationCatalogSearchSchema, signal)
}

export function searchReferenceMedications(query: string, page = 1, signal?: AbortSignal) {
  return apiGet(
    referenceCatalogPath('medications', query, page),
    referenceMedicationCatalogSearchSchema,
    signal,
  )
}

export function getImagingStudy(studyId: string, signal?: AbortSignal) {
  return apiGet(`/api/his/v1/imaging-studies/${encodeURIComponent(studyId)}`, imagingStudyViewSchema, signal)
}

export function getImagingStudyBlock(studyId: string, blockPath: string, signal?: AbortSignal) {
  return apiGetBinary(`/api/his/v1/imaging-studies/${encodeURIComponent(studyId)}/${blockPath}`, signal)
}

export function getCaseExaminationServices(caseId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/examination-services`,
    caseExaminationServiceCatalogSchema,
    signal,
  )
}

export function saveExaminationRequestDraft(input: {
  encounterId: string
  encounterVersion: string
  expectedDraftVersion: number
  indication: string
  serviceId: string
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/examination-request/draft`,
    examinationRequestDraftResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: {
        expectedDraftVersion: input.expectedDraftVersion,
        indication: input.indication,
        serviceId: input.serviceId,
      },
    },
    { idempotencyKey, method: 'PUT' },
  )
}

export function deleteExaminationRequestDraft(input: {
  encounterId: string
  encounterVersion: string
  expectedDraftVersion: number
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/examination-request/draft`,
    examinationRequestDraftResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: { expectedDraftVersion: input.expectedDraftVersion },
    },
    { idempotencyKey, method: 'DELETE' },
  )
}

export function issueExaminationRequest(input: {
  clinicalOverride?: ClinicalOverrideInput | undefined
  encounterId: string
  encounterVersion: string
  expectedDraftVersion: number
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/examination-request/actions/issue`,
    issueExaminationRequestResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: {
        expectedDraftVersion: input.expectedDraftVersion,
        ...(input.clinicalOverride === undefined ? {} : { clinicalOverride: input.clinicalOverride }),
      },
    },
    { idempotencyKey },
  )
}

/** 取消与重试都按申请当前的 ServiceRequest、Task 与申请版本提交。 */
export function cancelExaminationRequest(request: ExaminationRequest, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/examination-requests/${encodeURIComponent(request.id)}/actions/cancel`,
    examinationRequestActionResponseSchema,
    {
      expectedVersions: {
        [`ServiceRequest/${request.serviceRequestId}`]: request.serviceRequestVersion,
        [`Task/${request.taskId}`]: request.taskVersion,
      },
      input: { expectedRequestVersion: request.version, reasonCode: 'no-longer-needed' },
    },
    { idempotencyKey },
  )
}

export function retryExaminationRequest(request: ExaminationRequest, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/examination-requests/${encodeURIComponent(request.id)}/actions/retry`,
    examinationRequestActionResponseSchema,
    {
      expectedVersions: { [`Task/${request.taskId}`]: request.taskVersion },
      input: { expectedRequestVersion: request.version },
    },
    { idempotencyKey },
  )
}

export function acknowledgeExaminationReport(request: ExaminationRequest, report: ExaminationReport, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/examination-requests/${encodeURIComponent(request.id)}/reports/${encodeURIComponent(report.diagnosticReportId)}/actions/acknowledge`,
    acknowledgeExaminationReportResponseSchema,
    {
      expectedVersions: { [`DiagnosticReport/${report.diagnosticReportId}`]: report.diagnosticReportVersion },
      input: { expectedRequestVersion: request.version },
    },
    { idempotencyKey },
  )
}

export function getCaseImagingServices(caseId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/imaging-services`,
    caseImagingServiceCatalogSchema,
    signal,
  )
}

export function saveImagingRequestDraft(input: {
  encounterId: string
  encounterVersion: string
  expectedDraftVersion: number
  indication: string
  serviceId: string
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/imaging-request/draft`,
    imagingRequestDraftResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: {
        expectedDraftVersion: input.expectedDraftVersion,
        indication: input.indication,
        serviceId: input.serviceId,
      },
    },
    { idempotencyKey, method: 'PUT' },
  )
}

export function deleteImagingRequestDraft(input: {
  encounterId: string
  encounterVersion: string
  expectedDraftVersion: number
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/imaging-request/draft`,
    imagingRequestDraftResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: { expectedDraftVersion: input.expectedDraftVersion },
    },
    { idempotencyKey, method: 'DELETE' },
  )
}

export function issueImagingRequest(input: {
  clinicalOverride?: ClinicalOverrideInput | undefined
  encounterId: string
  encounterVersion: string
  expectedDraftVersion: number
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/imaging-request/actions/issue`,
    issueImagingRequestResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: {
        expectedDraftVersion: input.expectedDraftVersion,
        ...(input.clinicalOverride === undefined ? {} : { clinicalOverride: input.clinicalOverride }),
      },
    },
    { idempotencyKey },
  )
}

/** 取消与重试都按申请当前的 ServiceRequest、Task 与申请版本提交。 */
export function cancelImagingRequest(request: ImagingRequest, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/imaging-requests/${encodeURIComponent(request.id)}/actions/cancel`,
    imagingRequestActionResponseSchema,
    {
      expectedVersions: {
        [`ServiceRequest/${request.serviceRequestId}`]: request.serviceRequestVersion,
        [`Task/${request.taskId}`]: request.taskVersion,
      },
      input: { expectedRequestVersion: request.version, reasonCode: 'no-longer-needed' },
    },
    { idempotencyKey },
  )
}

export function retryImagingRequest(request: ImagingRequest, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/imaging-requests/${encodeURIComponent(request.id)}/actions/retry`,
    imagingRequestActionResponseSchema,
    {
      expectedVersions: { [`Task/${request.taskId}`]: request.taskVersion },
      input: { expectedRequestVersion: request.version },
    },
    { idempotencyKey },
  )
}

export function acknowledgeImagingReport(request: ImagingRequest, report: ImagingReport, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/imaging-requests/${encodeURIComponent(request.id)}/reports/${encodeURIComponent(report.diagnosticReportId)}/actions/acknowledge`,
    acknowledgeImagingReportResponseSchema,
    {
      expectedVersions: { [`DiagnosticReport/${report.diagnosticReportId}`]: report.diagnosticReportVersion },
      input: { expectedRequestVersion: request.version },
    },
    { idempotencyKey },
  )
}

/** 管理员更正：从同一素材已核对发布的报告内容修订中选一份重新签发。 */
export function correctImagingReport(
  request: ImagingRequest,
  report: ImagingReport,
  input: { reason: string; reportRevision: number },
  idempotencyKey: string,
  options?: { readonly practitionerRoleId?: string | undefined },
) {
  return apiMutation(
    `/api/his/v1/imaging-requests/${encodeURIComponent(request.id)}/reports/${encodeURIComponent(report.diagnosticReportId)}/actions/correct`,
    correctImagingReportResponseSchema,
    {
      expectedVersions: { [`DiagnosticReport/${report.diagnosticReportId}`]: report.diagnosticReportVersion },
      input: { ...input, expectedRequestVersion: request.version },
    },
    { idempotencyKey, practitionerRoleId: options?.practitionerRoleId },
  )
}

export function getCasePathologyServices(caseId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/pathology-services`,
    casePathologyServiceCatalogSchema,
    signal,
  )
}

export function savePathologyRequestDraft(input: {
  encounterId: string
  encounterVersion: string
  expectedDraftVersion: number
  purpose: string
  serviceId: string
  sourceProcedureReference: string
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/pathology-request/draft`,
    pathologyRequestDraftResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: {
        expectedDraftVersion: input.expectedDraftVersion,
        purpose: input.purpose,
        serviceId: input.serviceId,
        sourceProcedureReference: input.sourceProcedureReference,
      },
    },
    { idempotencyKey, method: 'PUT' },
  )
}

export function deletePathologyRequestDraft(input: {
  encounterId: string
  encounterVersion: string
  expectedDraftVersion: number
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/pathology-request/draft`,
    pathologyRequestDraftResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: { expectedDraftVersion: input.expectedDraftVersion },
    },
    { idempotencyKey, method: 'DELETE' },
  )
}

export function issuePathologyRequest(input: {
  encounterId: string
  encounterVersion: string
  expectedDraftVersion: number
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/pathology-request/actions/issue`,
    issuePathologyRequestResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: { expectedDraftVersion: input.expectedDraftVersion },
    },
    { idempotencyKey },
  )
}

/** 取消与重试都按申请当前的 ServiceRequest、Task 与申请版本提交。 */
export function cancelPathologyRequest(request: PathologyRequest, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/pathology-requests/${encodeURIComponent(request.id)}/actions/cancel`,
    pathologyRequestActionResponseSchema,
    {
      expectedVersions: {
        [`ServiceRequest/${request.serviceRequestId}`]: request.serviceRequestVersion,
        [`Task/${request.taskId}`]: request.taskVersion,
      },
      input: { expectedRequestVersion: request.version, reasonCode: 'no-longer-needed' },
    },
    { idempotencyKey },
  )
}

export function retryPathologyRequest(request: PathologyRequest, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/pathology-requests/${encodeURIComponent(request.id)}/actions/retry`,
    pathologyRequestActionResponseSchema,
    {
      expectedVersions: { [`Task/${request.taskId}`]: request.taskVersion },
      input: { expectedRequestVersion: request.version },
    },
    { idempotencyKey },
  )
}

export function acknowledgePathologyReport(request: PathologyRequest, report: PathologyReport, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/pathology-requests/${encodeURIComponent(request.id)}/reports/${encodeURIComponent(report.diagnosticReportId)}/actions/acknowledge`,
    acknowledgePathologyReportResponseSchema,
    {
      expectedVersions: { [`DiagnosticReport/${report.diagnosticReportId}`]: report.diagnosticReportVersion },
      input: { expectedRequestVersion: request.version },
    },
    { idempotencyKey },
  )
}

/** 管理员更正：从同一切片素材已核对发布的报告内容修订中选一份重新签发。 */
export function correctPathologyReport(
  request: PathologyRequest,
  report: PathologyReport,
  input: { reason: string; reportRevision: number },
  idempotencyKey: string,
  options?: { readonly practitionerRoleId?: string | undefined },
) {
  return apiMutation(
    `/api/his/v1/pathology-requests/${encodeURIComponent(request.id)}/reports/${encodeURIComponent(report.diagnosticReportId)}/actions/correct`,
    correctPathologyReportResponseSchema,
    {
      expectedVersions: { [`DiagnosticReport/${report.diagnosticReportId}`]: report.diagnosticReportVersion },
      input: { ...input, expectedRequestVersion: request.version },
    },
    { idempotencyKey, practitionerRoleId: options?.practitionerRoleId },
  )
}

export function newIdempotencyKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  // Fallback for non-HTTPS LAN origins where crypto.randomUUID is unavailable but getRandomValues is supported.
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function getTriageQueue(
  status: 'completed' | 'exception' | 'pending',
  signal?: AbortSignal,
  page = 1,
) {
  const search = new URLSearchParams({ page: String(page), pageSize: '20', status })
  return apiGet(`/api/his/v1/triage/queue?${search.toString()}`, triageQueueSchema, signal)
}

export function recordTriage(input: {
  acuityCode: 'level-1' | 'level-2' | 'level-3' | 'level-4'
  bloodPressure: { diastolicMmHg: number; systolicMmHg: number }
  chiefComplaint: string
  encounterId: string
  encounterVersion: string
  heightCm?: number | undefined
  oxygenSaturationPct: number
  pulseBpm: number
  respirationBpm: number
  taskId: string
  taskVersion: string
  temperatureC: number
  weightKg?: number | undefined
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/actions/record-triage`,
    triageResponseSchema,
    {
      expectedVersions: {
        [`Encounter/${input.encounterId}`]: input.encounterVersion,
        [`Task/${input.taskId}`]: input.taskVersion,
      },
      input: {
        acuityCode: input.acuityCode,
        bloodPressure: input.bloodPressure,
        chiefComplaint: input.chiefComplaint,
        ...(input.heightCm === undefined ? {} : { heightCm: input.heightCm }),
        oxygenSaturationPct: input.oxygenSaturationPct,
        pulseBpm: input.pulseBpm,
        respirationBpm: input.respirationBpm,
        temperatureC: input.temperatureC,
        ...(input.weightKg === undefined ? {} : { weightKg: input.weightKg }),
      },
    },
    { idempotencyKey },
  )
}

export function getOutpatientClinicalScores(caseId: string, signal?: AbortSignal) {
  return apiGet(`/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/clinical-scores`, clinicalScoreBundleSchema, signal)
}

/** 专病包界面的读写目标：门诊病例或住院入院。 */
export type DiseasePackTarget = { caseId: string; kind: 'outpatient' } | { admissionId: string; kind: 'inpatient' }

function diseasePackBase(target: DiseasePackTarget, outpatientPrefix: string) {
  return target.kind === 'outpatient'
    ? `/api/his/v1/${outpatientPrefix}/cases/${encodeURIComponent(target.caseId)}`
    : `/api/his/v1/inpatient/admissions/${encodeURIComponent(target.admissionId)}`
}

export function getDiseasePacks(target: DiseasePackTarget, signal?: AbortSignal) {
  return apiGet(`${diseasePackBase(target, 'outpatient')}/disease-packs`, diseasePackRuntimeBundleSchema, signal)
}

const patientPackPath = (patientId: string) => `/api/his/v1/patients/${encodeURIComponent(patientId)}/disease-pack-bindings`

export function getPatientPacks(patientId: string, signal: AbortSignal) {
  return apiGet(patientPackPath(patientId), readPatientPackBindingsResponseSchema, signal)
}

export function getPackExitImpact(patientId: string, packId: string, signal: AbortSignal) {
  return apiGet(`${patientPackPath(patientId)}/${encodeURIComponent(packId)}/exit-impact`, exitImpactResponseSchema, signal)
}

export function exitPatientPack(patientId: string, input: ExitPatientPackBindingBody, idempotencyKey: string) {
  return apiMutation(`${patientPackPath(patientId)}/exit`, confirmPatientPackBindingResponseSchema, { input }, { idempotencyKey })
}

export function toggleDiseasePack(target: DiseasePackTarget, packId: string, body: DiseasePackToggleBody, idempotencyKey: string) {
  return apiMutation(
    `${diseasePackBase(target, 'outpatient')}/disease-packs/${encodeURIComponent(packId)}/toggle`,
    diseasePackToggleResponseSchema,
    { input: body },
    { idempotencyKey },
  )
}

/** 未给出的查询字段不入 URL；布尔值按服务端约定写 true/false。 */
export function getClinicalPrompts(target: DiseasePackTarget, query: ClinicalPromptReadQuery, signal?: AbortSignal) {
  const params = new URLSearchParams(encodeClinicalPromptReadQuery(query))
  const search = params.toString()
  return apiGet(`${diseasePackBase(target, 'doctor')}/clinical-prompts${search ? `?${search}` : ''}`, clinicalPromptBundleSchema, signal)
}

export function dismissClinicalPrompt(target: DiseasePackTarget, cardId: string, body: ClinicalPromptDismissBody, idempotencyKey: string) {
  return apiMutation(
    `${diseasePackBase(target, 'doctor')}/clinical-prompts/${encodeURIComponent(cardId)}/dismiss`,
    clinicalPromptDismissResponseSchema,
    { input: body },
    { idempotencyKey },
  )
}

export function verifyClinicalFact(
  target: DiseasePackTarget | { kind: 'patient' | 'care-plan' | 'diagnostic-closure'; patientId: string; subjectId: string },
  body: RecordClinicalFactVerificationBody,
  idempotencyKey: string,
) {
  if (target.kind !== 'outpatient' && target.kind !== 'inpatient') {
    return apiMutation(
      `/api/his/v1/patients/${encodeURIComponent(target.patientId)}/clinical-fact-verifications`,
      clinicalFactVerificationResponseSchema,
      { input: { ...body, subjectKind: target.kind, subjectId: target.subjectId } },
      { idempotencyKey },
    )
  }
  return apiMutation(
    `${diseasePackBase(target, 'outpatient')}/clinical-fact-verifications`,
    clinicalFactVerificationResponseSchema,
    { input: body },
    { idempotencyKey },
  )
}

export function getOrderSetDrafts(
  target: { caseId: string; scope: 'outpatient' } | { admissionId: string; scope: 'inpatient'; surgeryExecutionId?: string | undefined },
  templateId?: OrderSetTemplateId,
  signal?: AbortSignal,
) {
  const base = target.scope === 'outpatient'
    ? `/api/his/v1/doctor/cases/${encodeURIComponent(target.caseId)}`
    : `/api/his/v1/inpatient/admissions/${encodeURIComponent(target.admissionId)}`
  const params = new URLSearchParams()
  if (templateId) params.set('templateId', templateId)
  if (target.scope === 'inpatient' && target.surgeryExecutionId) {
    params.set('surgeryExecutionId', target.surgeryExecutionId)
  }
  const query = params.toString()
  return apiGet(`${base}/order-set-drafts${query ? `?${query}` : ''}`, orderSetDraftBundleSchema, signal)
}

export function recordOutpatientRiskAssessment(input: {
  encounterId: string
  encounterVersion: string
  expectedRevision: number
  fields: ClinicalRiskAssessmentFieldsInput
  questionnaireAnswers?: import('@clinmesh/contracts/clinical-scores').BedsideQuestionnaireValueInput[]
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/risk-assessment`,
    outpatientRiskAssessmentResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: { expectedRevision: input.expectedRevision, fields: input.fields, ...(input.questionnaireAnswers === undefined ? {} : { questionnaireAnswers: input.questionnaireAnswers }) },
    },
    { idempotencyKey, method: 'PUT' },
  )
}

export function getClinicalCatalog(signal?: AbortSignal) {
  return apiGet('/api/his/v1/catalogs/clinical', clinicalCatalogSchema, signal)
}

export function getDoctorQueue(signal?: AbortSignal, page = 1, view?: DoctorQueueView) {
  const search = new URLSearchParams({ page: String(page), pageSize: '20' })
  if (view !== undefined) search.set('view', view)
  return apiGet(`/api/his/v1/doctor/queue?${search.toString()}`, doctorQueueSchema, signal)
}

export interface DoctorCompletedCaseFilters {
  completedFrom?: string
  completedTo?: string
  diagnosisCatalogItemId?: string
  patientId?: string
}

export function getDoctorCompletedCases(
  filters: DoctorCompletedCaseFilters,
  signal?: AbortSignal,
  page = 1,
) {
  const search = new URLSearchParams({ page: String(page), pageSize: '20' })
  if (filters.completedFrom !== undefined) search.set('completedFrom', filters.completedFrom)
  if (filters.completedTo !== undefined) search.set('completedTo', filters.completedTo)
  if (filters.diagnosisCatalogItemId !== undefined) {
    search.set('diagnosisCatalogItemId', filters.diagnosisCatalogItemId)
  }
  if (filters.patientId !== undefined) search.set('patientId', filters.patientId)
  return apiGet(
    `/api/his/v1/doctor/completed-cases?${search.toString()}`,
    doctorCompletedCaseListSchema,
    signal,
  )
}

export function getDoctorCompletedCase(caseId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/his/v1/doctor/completed-cases/${encodeURIComponent(caseId)}`,
    doctorCompletedCaseDetailSchema,
    signal,
  )
}

export function getDoctorCaseHistory(caseId: string, page: number, signal?: AbortSignal) {
  const query = new URLSearchParams({ source: 'local-completed', page: String(page), pageSize: '10' })
  return apiGet(`/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/history?${query}`, doctorCaseHistorySchema, signal)
}

export function getDoctorCaseHistoryDetail(caseId: string, entryId: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ source: 'local-completed', entryId })
  return apiGet(`/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/history/detail?${query}`, doctorCaseHistoryDetailSchema, signal)
}

export function sendConsultationMessage(input: {
  encounterId: string
  encounterVersion: string
  expectedConsultationVersion: number
  message: string
  taskId: string
  taskVersion: string
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/actions/ask-consultation-question`,
    consultationQuestionResponseSchema,
    {
      expectedVersions: {
        [`Encounter/${input.encounterId}`]: input.encounterVersion,
        [`Task/${input.taskId}`]: input.taskVersion,
      },
      input: {
        expectedConsultationVersion: input.expectedConsultationVersion,
        message: input.message,
      },
    },
    {
      extraHeaders: buildLlmRequestHeaders('patient'),
      idempotencyKey,
    },
  )
}

export function retryConsultationReply(input: {
  encounterId: string
  expectedConsultationVersion: number
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/actions/retry-consultation-reply`,
    retryConsultationReplyResponseSchema,
    {
      expectedVersions: {},
      input: {
        expectedConsultationVersion: input.expectedConsultationVersion,
      },
    },
    {
      extraHeaders: buildLlmRequestHeaders('patient'),
      idempotencyKey,
    },
  )
}

export function getDoctorCase(caseId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}`,
    doctorCaseDetailSchema,
    signal,
  )
}

export function getEncounterCompletion(encounterId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/his/v1/encounters/${encodeURIComponent(encounterId)}/completion`,
    encounterCompletionPreviewSchema,
    signal,
  )
}

export function completeEncounter(input: {
  clinicalOverride?: ClinicalOverrideInput | undefined
  encounterId: string
  encounterVersion: string
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/actions/complete`,
    encounterCompletionResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: input.clinicalOverride === undefined ? {} : { clinicalOverride: input.clinicalOverride },
    },
    { idempotencyKey },
  )
}

export function saveDiagnosisDraft(input: {
  encounterId: string
  encounterVersion: string
  entries: DiagnosisDraftEntry[]
  expectedDraftVersion: number
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/diagnosis/draft`,
    diagnosisDraftResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: {
        entries: input.entries.map(({ referenceConcept: _snapshot, ...entry }) => entry),
        expectedDraftVersion: input.expectedDraftVersion,
      },
    },
    { idempotencyKey, method: 'PUT' },
  )
}

export function confirmDiagnosis(input: {
  encounterId: string
  encounterVersion: string
  expectedDraftVersion: number
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/diagnosis/actions/confirm`,
    confirmDiagnosisResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: { expectedDraftVersion: input.expectedDraftVersion },
    },
    { idempotencyKey },
  )
}

export function savePrescriptionDraft(input: {
  encounterId: string
  encounterVersion: string
  expectedDraftVersion: number
  items: PrescriptionDraftItem[]
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/prescription/draft`,
    prescriptionDraftResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: {
        expectedDraftVersion: input.expectedDraftVersion,
        items: input.items.map(({ referenceProduct: _snapshot, ...item }) => item),
      },
    },
    { idempotencyKey, method: 'PUT' },
  )
}

export function deletePrescriptionDraft(input: {
  encounterId: string
  encounterVersion: string
  expectedDraftVersion: number
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/prescription/draft`,
    prescriptionDraftResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: { expectedDraftVersion: input.expectedDraftVersion },
    },
    { idempotencyKey, method: 'DELETE' },
  )
}

export function issuePrescription(input: {
  clinicalOverride?: ClinicalOverrideInput | undefined
  encounterId: string
  encounterVersion: string
  expectedDraftVersion: number
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/prescription/actions/issue`,
    issuePrescriptionResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: {
        expectedDraftVersion: input.expectedDraftVersion,
        ...(input.clinicalOverride === undefined ? {} : { clinicalOverride: input.clinicalOverride }),
      },
    },
    { idempotencyKey },
  )
}

export function confirmNoMedication(input: {
  encounterId: string
  encounterVersion: string
  expectedDraftVersion: number
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/medication-conclusion/actions/confirm-no-medication`,
    confirmNoMedicationResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: { expectedDraftVersion: input.expectedDraftVersion },
    },
    { idempotencyKey },
  )
}

export function withdrawPrescription(input: {
  expectedPrescriptionVersion: number
  medicationRequests: Array<{ id: string; version: string }>
  prescriptionId: string
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/prescriptions/${encodeURIComponent(input.prescriptionId)}/actions/withdraw`,
    withdrawPrescriptionResponseSchema,
    {
      expectedVersions: Object.fromEntries(input.medicationRequests.map(request => [
        `MedicationRequest/${request.id}`,
        request.version,
      ])),
      input: { expectedPrescriptionVersion: input.expectedPrescriptionVersion },
    },
    { idempotencyKey },
  )
}

export function startFirstVisit(input: {
  encounterId: string
  encounterVersion: string
  taskId: string
  taskVersion: string
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/actions/start-first-visit`,
    startVisitResponseSchema,
    {
      expectedVersions: {
        [`Encounter/${input.encounterId}`]: input.encounterVersion,
        [`Task/${input.taskId}`]: input.taskVersion,
      },
      input: {},
    },
    { idempotencyKey },
  )
}

export function saveFirstVisitDraft(input: {
  assessment: string
  encounterId: string
  encounterVersion: string
  expectedDraftVersion: number
  historyOfPresentIllness: string
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/drafts/first-visit`,
    firstVisitDraftResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: {
        assessment: input.assessment,
        expectedDraftVersion: input.expectedDraftVersion,
        historyOfPresentIllness: input.historyOfPresentIllness,
      },
    },
    { idempotencyKey, method: 'PUT' },
  )
}

export function confirmClinicalVisitKind(input: {
  encounterId: string; encounterVersion: string; visitKind: 'initial' | 'follow-up'; reason: string
}, idempotencyKey: string) {
  return apiMutation(`/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/clinical-document/visit-kind`,
    confirmClinicalVisitKindResponseSchema, {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: { visitKind: input.visitKind, reason: input.reason },
    }, { idempotencyKey, method: 'PUT' })
}

export function saveClinicalDocumentDraft(input: {
  agentGenerated?: boolean
  agentFacts?: Array<z.infer<typeof clinicalDocumentAgentFactSchema>>
  document: ClinicalDocumentContent
  encounterId: string
  encounterVersion: string
  expectedDraftVersion: number
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/clinical-document/draft`,
    clinicalDocumentDraftResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: {
        ...(input.agentGenerated === undefined ? {} : { agentGenerated: input.agentGenerated }),
        ...(input.agentFacts === undefined ? {} : { agentFacts: input.agentFacts }),
        document: input.document,
        expectedDraftVersion: input.expectedDraftVersion,
      },
    },
    { idempotencyKey, method: 'PUT' },
  )
}

export function previewStructuredClinicalDocumentSign(input: {
  encounterId: string
  encounterVersion: string
  expectedDraftVersion: number
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/clinical-document/actions/preview-sign`,
    clinicalDocumentSignPreviewResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: { expectedDraftVersion: input.expectedDraftVersion },
    },
    { idempotencyKey },
  )
}

export function signStructuredClinicalDocument(input: {
  commitToken: string
  encounterId: string
  encounterVersion: string
  previewId: string
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/clinical-document/actions/sign`,
    clinicalDocumentSignResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: {
        commitToken: input.commitToken,
        previewId: input.previewId,
      },
    },
    { idempotencyKey },
  )
}

export function cancelStructuredClinicalDocumentSign(input: {
  encounterId: string; encounterVersion: string; previewId: string
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/clinical-document/actions/cancel-sign`,
    cancelClinicalDocumentSignResponseSchema,
    { expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion }, input: { previewId: input.previewId } },
    { idempotencyKey },
  )
}

export function reviseStructuredClinicalDocument(input: {
  compositionId: string
  compositionVersion: string
  document: ClinicalDocumentContent
  encounterId: string
  encounterVersion: string
  reason: string
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/clinical-documents/${encodeURIComponent(input.compositionId)}/actions/revise`,
    clinicalDocumentRevisionResponseSchema,
    {
      expectedVersions: {
        [`Composition/${input.compositionId}`]: input.compositionVersion,
        [`Encounter/${input.encounterId}`]: input.encounterVersion,
      },
      input: {
        document: input.document,
        reason: input.reason,
      },
    },
    { idempotencyKey },
  )
}

export function issueLaboratoryOrder(input: {
  catalogItemId: string
  encounterId: string
  encounterVersion: string
  expectedDraftVersion: number
  indicationCode: string
  taskId: string
  taskVersion: string
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/actions/issue-laboratory-order`,
    laboratoryOrderResponseSchema,
    {
      expectedVersions: {
        [`Encounter/${input.encounterId}`]: input.encounterVersion,
        [`Task/${input.taskId}`]: input.taskVersion,
      },
      input: {
        catalogItemId: input.catalogItemId,
        expectedDraftVersion: input.expectedDraftVersion,
        indicationCode: input.indicationCode,
      },
    },
    { idempotencyKey },
  )
}

export function saveLaboratoryRequestDraft(input: {
  catalogItemId: LaboratoryRequestCatalogItemId
  encounterId: string
  encounterVersion: string
  expectedDraftVersion: number
  indicationCode: string
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/laboratory-request/draft`,
    laboratoryRequestDraftResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: {
        catalogItemId: input.catalogItemId,
        expectedDraftVersion: input.expectedDraftVersion,
        indicationCode: input.indicationCode,
      },
    },
    { idempotencyKey, method: 'PUT' },
  )
}

export function deleteLaboratoryRequestDraft(input: {
  encounterId: string
  encounterVersion: string
  expectedDraftVersion: number
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/laboratory-request/draft`,
    laboratoryRequestDraftResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: { expectedDraftVersion: input.expectedDraftVersion },
    },
    { idempotencyKey, method: 'DELETE' },
  )
}

export function issueLaboratoryRequest(input: {
  clinicalOverride?: ClinicalOverrideInput | undefined
  encounterId: string
  encounterVersion: string
  expectedDraftVersion: number
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/laboratory-request/actions/issue`,
    issueLaboratoryRequestResponseSchema,
    {
      expectedVersions: { [`Encounter/${input.encounterId}`]: input.encounterVersion },
      input: {
        expectedDraftVersion: input.expectedDraftVersion,
        ...(input.clinicalOverride === undefined ? {} : { clinicalOverride: input.clinicalOverride }),
      },
    },
    { idempotencyKey },
  )
}

export function cancelLaboratoryRequest(input: {
  requestId: string
  requestVersion: number
  serviceRequestId: string
  serviceRequestVersion: string
  taskId: string
  taskVersion: string
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/laboratory-requests/${encodeURIComponent(input.requestId)}/actions/cancel`,
    laboratoryRequestActionResponseSchema,
    {
      expectedVersions: {
        [`ServiceRequest/${input.serviceRequestId}`]: input.serviceRequestVersion,
        [`Task/${input.taskId}`]: input.taskVersion,
      },
      input: {
        expectedRequestVersion: input.requestVersion,
        reasonCode: 'no-longer-needed',
      },
    },
    { idempotencyKey },
  )
}

export function retryLaboratoryResultGeneration(input: {
  requestId: string
  requestVersion: number
  taskId: string
  taskVersion: string
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/laboratory-requests/${encodeURIComponent(input.requestId)}/actions/retry-generation`,
    laboratoryRequestActionResponseSchema,
    {
      expectedVersions: { [`Task/${input.taskId}`]: input.taskVersion },
      input: { expectedRequestVersion: input.requestVersion },
    },
    { idempotencyKey },
  )
}

export function acknowledgeLaboratoryReport(input: {
  diagnosticReportId: string
  diagnosticReportVersion: string
  requestId: string
  requestVersion: number
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/laboratory-requests/${encodeURIComponent(input.requestId)}/reports/${encodeURIComponent(input.diagnosticReportId)}/actions/acknowledge`,
    acknowledgeLaboratoryReportResponseSchema,
    {
      expectedVersions: {
        [`DiagnosticReport/${input.diagnosticReportId}`]: input.diagnosticReportVersion,
      },
      input: { expectedRequestVersion: input.requestVersion },
    },
    { idempotencyKey },
  )
}

export function correctLaboratoryReport(input: {
  conclusion: string
  diagnosticReportId: string
  diagnosticReportVersion: string
  reason: string
  requestId: string
  requestVersion: number
  results: Array<{ code: string; value: number }>
}, idempotencyKey: string, options?: { readonly practitionerRoleId?: string | undefined }) {
  return apiMutation(
    `/api/his/v1/laboratory-requests/${encodeURIComponent(input.requestId)}/reports/${encodeURIComponent(input.diagnosticReportId)}/actions/correct`,
    correctLaboratoryReportResponseSchema,
    {
      expectedVersions: {
        [`DiagnosticReport/${input.diagnosticReportId}`]: input.diagnosticReportVersion,
      },
      input: {
        conclusion: input.conclusion,
        expectedRequestVersion: input.requestVersion,
        reason: input.reason,
        results: input.results,
      },
    },
    { idempotencyKey, practitionerRoleId: options?.practitionerRoleId },
  )
}

export function startRevisit(input: {
  encounterId: string
  encounterVersion: string
  taskId: string
  taskVersion: string
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/actions/start-revisit`,
    startVisitResponseSchema,
    {
      expectedVersions: {
        [`Encounter/${input.encounterId}`]: input.encounterVersion,
        [`Task/${input.taskId}`]: input.taskVersion,
      },
      input: {},
    },
    { idempotencyKey },
  )
}

export function saveRevisitDraft(input: {
  diagnosis: { code: string; display: string }
  document: { assessment: string; plan: string }
  draftVersions: { documentDraft: number; prescription: number; revisitDraft: number }
  encounterId: string
  expectedVersions: Record<string, string>
  medications: Array<{
    catalogItemId: string
    doseText: string
    frequencyCode: string
    quantity: number
    routeCode: MedicationRoute
  }>
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/drafts/revisit`,
    revisitDraftResponseSchema,
    {
      expectedVersions: input.expectedVersions,
      input: {
        diagnosis: input.diagnosis,
        document: input.document,
        expectedVersions: input.draftVersions,
        medications: input.medications,
      },
    },
    { idempotencyKey, method: 'PUT' },
  )
}

export function previewClinicalSign(input: {
  draftVersions: { documentDraft: number; prescription: number; revisitDraft: number }
  encounterId: string
  expectedVersions: Record<string, string>
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/actions/preview-sign`,
    clinicalSignPreviewResponseSchema,
    {
      expectedVersions: input.expectedVersions,
      input: { expectedDraftVersions: input.draftVersions },
    },
    { idempotencyKey },
  )
}

export function signClinicalDocument(input: {
  commitToken: string
  encounterId: string
  expectedVersions: Record<string, string>
  previewId: string
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/encounters/${encodeURIComponent(input.encounterId)}/actions/sign-and-complete`,
    clinicalSignResponseSchema,
    {
      expectedVersions: input.expectedVersions,
      input: {
        commitToken: input.commitToken,
        previewId: input.previewId,
      },
    },
    { idempotencyKey },
  )
}

const runtimeOperationsSummarySchema = z.object({
  bootedModules: z.array(z.string()),
  worldMode: z.enum(['sandbox', 'live']).optional(),
})

export const runtimeBootedModulesQueryKey = ['runtime-booted-modules'] as const

export async function getRuntimeBootedModules(signal?: AbortSignal): Promise<readonly string[]> {
  const payload = await apiGet('/api/his/v1/operations', runtimeOperationsSummarySchema, signal)
  return payload.bootedModules
}
