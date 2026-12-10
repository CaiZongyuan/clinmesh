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
import { diseasePackRuntimeBundleSchema, diseasePackToggleResponseSchema, type DiseasePackToggleBody } from '@clinmesh/contracts/disease-pack'
import { type ClinicalOverrideInput, type ClinicalQualityCheck } from '@clinmesh/contracts/clinical-quality'
import type { MedicationRoute } from '@clinmesh/contracts/medication-safety'
import {
  orderSetDraftBundleSchema,
  type OrderSetTemplateId,
} from '@clinmesh/contracts/order-set-templates'
import { chargeAdjustmentResponseSchema, refundCaseSchema, refundPreviewResponseSchema, refundResponseSchema,
  type chargeAdjustmentInputSchema, type refundPreviewInputSchema } from '@clinmesh/contracts/refunds'
import { insuranceStateSchema, insurancePreviewResponseSchema, insuranceResponseSchema, type InsuranceTarget } from '@clinmesh/contracts/insurance'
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
  apiErrorSchema,
  retryConsultationReplyResponseSchema,
  sendConsultationMessageResponseSchema,
  billingQueueSchema,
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
  commandResponseSchema,
  correlationIdSchema,
  confirmNoMedicationResponseSchema,
  confirmDiagnosisResponseSchema,
  correctLaboratoryReportResponseSchema,
  createPatientResponseSchema,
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
  paymentPreviewResponseSchema,
  billingCaseSchema,
  type paymentTendersSchema,
  type paymentSimulatorRuleSchema,
  paymentResponseSchema,
  pharmacyQueueSchema,
  prescriptionDraftResponseSchema,
  prescriptionReviewResponseSchema,
  dispenseResponseSchema,
  encounterCompletionPreviewSchema,
  encounterCompletionResponseSchema,
  patientSearchSchema,
  registrationCatalogSchema,
  registrationQueueSchema,
  registrationResponseSchema,
  revisitDraftResponseSchema,
  scenarioCommandResponseSchema,
  scenarioStateSchema,
  sessionContextSchema,
  startVisitResponseSchema,
  triageQueueSchema,
  triageResponseSchema,
  withdrawPrescriptionResponseSchema,
  workspaceClockSchema,
  type ApiConflict,
  type ClinicalDocumentContent,
  type clinicalDocumentAgentFactSchema,
  type DiagnosisDraftEntry,
  type DoctorQueueView,
  type LaboratoryRequestCatalogItemId,
  type PrescriptionDraftItem,
  type ScenarioState,
  type SessionContext,
  type WorkspaceClock,
} from '@clinmesh/contracts/his'
import {
  administratorImagingAssetSchema,
  administratorImagingPreparationSchema,
  imagingCoverageSchema,
  imagingPreparationBatchSchema,
  imagingStudyViewSchema,
} from '@clinmesh/contracts/imaging'
import {
  administratorPathologyAssetSchema,
  administratorPathologyPreparationSchema,
  pathologyCoverageSchema,
  pathologyPreparationBatchSchema,
} from '@clinmesh/contracts/pathology'
import {
  administratorCaseTruthSchema,
  patientPersonaRevisionListSchema,
  patientPersonaRevisionSchema,
  startSyntheticCaseResultSchema,
  syntheticCaseRegistrationListSchema,
  syntheticPatientProfileDetailSchema,
  syntheticSourceHistoryGroupListSchema,
  syntheticSourceResourceDetailSchema,
  syntheticCaseInstanceSchema,
  syntheticPatientProfileListSchema,
  type SyntheticPatientIdentity,
} from '@clinmesh/contracts/scenario'
import { referenceDataReleaseListSchema } from '@clinmesh/contracts/reference-data'
import {
  doctorCaseHistorySchema,
  doctorCaseHistoryDetailSchema,
} from '@clinmesh/contracts/agent'
import {
  referenceDiagnosisCatalogSearchSchema,
  referenceMedicationCatalogSearchSchema,
} from '@clinmesh/contracts/reference-data'
import { z } from 'zod'
import { buildLlmRequestHeaders } from './llm-settings-storage.ts'
import {
  isModuleDisabledError,
  markModuleDisabledFromError,
  sessionQueryKey,
  syncSessionEnabledModules,
} from './module-availability.ts'
import { runSignOutCleanups } from './sign-out-cleanup.ts'
import {
  buildPractitionerRoleHeader,
  clearPagePractitionerRole,
  getPagePractitionerRole,
  setPagePractitionerRole,
  shouldAttachPractitionerRoleHeader,
} from './page-practitioner-role.ts'
import {
  confirmDoctorPreparationRequestSchema,
  confirmDoctorPreparationResponseSchema,
  type DoctorPreparationSelection,
  type DoctorRecommendationKind,
} from '@clinmesh/contracts/doctor-recommendations'
import {
  createStaffAccountResponseSchema,
  staffAccountListResponseSchema,
  staffActivationCompleteResponseSchema,
  type CreateStaffAccountInput,
  type StaffAccountListResponse,
  type StaffActivationCompleteInput,
  type StaffActivationCompleteResponse,
} from '@clinmesh/contracts/staff-accounts'

export { sessionQueryKey }
export const workspaceClockQueryKey = ['workspace', 'clock'] as const
export const staffAccountsQueryKey = ['identity', 'staff-accounts'] as const

let configuredApiBasePath = ''
let authenticationRevision = 0
let authenticationFailureHandler: ((error: ApiClientError) => void) | undefined

/** Bind authentication failures to the mounted application; disposed requests cannot notify a new owner. */
export function onAuthenticationFailure(handler: (error: ApiClientError) => void): () => void {
  let active = true
  const notify = (error: ApiClientError) => { if (active) handler(error) }
  authenticationFailureHandler = notify
  return () => {
    active = false
    if (authenticationFailureHandler === notify) authenticationFailureHandler = undefined
  }
}

export function configureApiBasePath(basePath: string): () => void {
  const normalized = basePath === '' ? '' : `/${basePath.replace(/^\/+|\/+$/g, '')}`
  const previous = configuredApiBasePath
  configuredApiBasePath = normalized
  return () => {
    if (configuredApiBasePath === normalized) configuredApiBasePath = previous
  }
}

export function resolveApiPath(path: string, method = 'GET'): string {
  if (configuredApiBasePath === '') return path
  if (method === 'GET' && /^\/fhir\/R5\/Patient\/(?!\.{1,2}$)[A-Za-z0-9.-]{1,64}$/.test(path)) {
    return `${configuredApiBasePath}/_${path.slice(1)}`
  }
  if (path !== '/api' && !path.startsWith('/api/')) return path
  return `${configuredApiBasePath}${path.slice('/api'.length)}`
}

export class ApiClientError extends Error {
  readonly clinicalQuality: ClinicalQualityCheck | undefined
  readonly code: string
  readonly conflict: ApiConflict | undefined
  readonly correlationId: string | undefined
  readonly details: Record<string, unknown> | undefined
  /** 服务端机器可读的拒绝成因（如处方开具拦截的具体原因）；多数错误不携带。 */
  readonly reason: string | undefined
  readonly status: number

  constructor(
    status: number,
    code: string,
    message: string,
    conflict?: ApiConflict,
    correlationId?: string,
    reasonOrDetails?: string | {
      reason?: string | undefined
      clinicalQuality?: ClinicalQualityCheck | undefined
      details?: Record<string, unknown> | undefined
    },
  ) {
    super(message)
    const extra = typeof reasonOrDetails === 'string' ? { reason: reasonOrDetails } : reasonOrDetails
    this.name = 'ApiClientError'
    this.clinicalQuality = extra?.clinicalQuality
    this.code = code
    this.conflict = conflict
    this.correlationId = correlationId
    this.details = extra?.details
    this.reason = extra?.reason
    this.status = status
  }
}

function responseCorrelationId(response: Response): string | undefined {
  const parsed = correlationIdSchema.safeParse(response.headers.get('x-correlation-id'))
  return parsed.success ? parsed.data : undefined
}

function mergeRequestHeaders(
  headers: HeadersInit | undefined,
  extra: Record<string, string>,
): HeadersInit | undefined {
  const extraEntries = Object.entries(extra)
  if (extraEntries.length === 0) return headers
  if (headers === undefined) return { ...extra }
  if (headers instanceof Headers) {
    const merged = new Headers(headers)
    for (const [key, value] of extraEntries) {
      if (!merged.has(key)) merged.set(key, value)
    }
    return merged
  }
  if (Array.isArray(headers)) {
    const existingKeys = new Set(headers.map(([key]) => key.toLowerCase()))
    const appended = extraEntries.filter(([key]) => !existingKeys.has(key.toLowerCase()))
    return [...headers, ...appended]
  }
  const existingKeys = new Set(Object.keys(headers).map(key => key.toLowerCase()))
  const merged: Record<string, string> = { ...headers }
  for (const [key, value] of extraEntries) {
    if (!existingKeys.has(key.toLowerCase())) merged[key] = value
  }
  return merged
}

async function requestApi<Result>(
  path: string,
  init: RequestInit,
  read: (response: Response) => Promise<Result>,
  options: { readonly practitionerRoleId?: string | undefined } = {},
): Promise<Result> {
  const notifyAuthenticationFailure = authenticationFailureHandler
  const requestAuthenticationRevision = authenticationRevision
  const callerSignal = init.signal ?? undefined
  const requestController = new AbortController()
  let timedOut = false
  const abortFromCaller = () => requestController.abort()
  if (callerSignal?.aborted === true) {
    abortFromCaller()
  } else {
    callerSignal?.addEventListener('abort', abortFromCaller, { once: true })
  }
  const timeout = setTimeout(() => {
    timedOut = true
    requestController.abort()
  }, 30_000)
  const roleHeaders = shouldAttachPractitionerRoleHeader(path)
    ? buildPractitionerRoleHeader(options.practitionerRoleId)
    : {}
  const requestHeaders = mergeRequestHeaders(init.headers, roleHeaders)
  try {
    const response = await fetch(resolveApiPath(path, init.method), {
      ...init,
      ...(requestHeaders === undefined ? {} : { headers: requestHeaders }),
      signal: requestController.signal,
    })
    const result = await read(response)
    if (path === '/api/auth/sign-in/email' || path === '/api/auth/sign-out') authenticationRevision += 1
    return result
  } catch (error) {
    if (timedOut) {
      throw new ApiClientError(0, 'REQUEST_TIMEOUT', 'The ClinMesh request timed out')
    }
    if (callerSignal?.aborted === true) {
      throw new ApiClientError(0, 'REQUEST_CANCELLED', 'The ClinMesh request was cancelled')
    }
    if (error instanceof ApiClientError) {
      if (isModuleDisabledError(error)) {
        markModuleDisabledFromError(error, path)
      }
      if (error.status === 401 && requestAuthenticationRevision === authenticationRevision && path.startsWith('/api/')
        && path !== '/api/auth/context' && path !== '/api/auth/sign-in/email') {
        notifyAuthenticationFailure?.(error)
      }
      throw error
    }
    throw new ApiClientError(0, 'NETWORK_ERROR', 'ClinMesh could not be reached')
  } finally {
    clearTimeout(timeout)
    callerSignal?.removeEventListener('abort', abortFromCaller)
  }
}

async function parseResponse<Schema extends z.ZodType>(
  response: Response,
  schema: Schema,
): Promise<z.infer<Schema>> {
  const correlationId = responseCorrelationId(response)
  let body: unknown
  try {
    body = await response.json() as unknown
  } catch {
    throw new ApiClientError(
      response.status,
      'UNEXPECTED_RESPONSE',
      'ClinMesh returned an unreadable response',
      undefined,
      correlationId,
    )
  }
  if (!response.ok) {
    const parsed = apiErrorSchema.safeParse(body)
    throw new ApiClientError(
      response.status,
      parsed.success ? parsed.data.error.code : 'UNEXPECTED_RESPONSE',
      parsed.success ? parsed.data.error.message : `Request failed with status ${response.status}`,
      parsed.success ? parsed.data.error.conflict : undefined,
      parsed.success ? parsed.data.error.correlationId ?? correlationId : correlationId,
      parsed.success
        ? {
            reason: parsed.data.error.reason,
            clinicalQuality: parsed.data.error.clinicalQuality,
            details: parsed.data.error.details,
          }
        : undefined,
    )
  }
  const parsed = schema.safeParse(body)
  if (!parsed.success) {
    throw new ApiClientError(
      response.status,
      'UNEXPECTED_RESPONSE',
      'ClinMesh returned a response that does not match the expected contract',
      undefined,
      correlationId,
    )
  }
  return parsed.data
}

/** 读取二进制响应；失败时响应仍是 JSON 错误信封。 */
async function parseBinaryResponse(response: Response): Promise<Uint8Array> {
  if (!response.ok) return await parseResponse(response, z.never())
  return new Uint8Array(await response.arrayBuffer())
}

export async function apiGetBinary(
  path: string,
  signal?: AbortSignal,
  options?: { readonly practitionerRoleId?: string | undefined },
): Promise<Uint8Array> {
  return requestApi(path, {
    credentials: 'same-origin',
    headers: { accept: 'application/octet-stream' },
    ...(signal === undefined ? {} : { signal }),
  }, parseBinaryResponse, options)
}

export async function apiGet<Schema extends z.ZodType>(
  path: string,
  schema: Schema,
  signal?: AbortSignal,
  options?: { readonly practitionerRoleId?: string | undefined },
): Promise<z.infer<Schema>> {
  return requestApi(path, {
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
    ...(signal === undefined ? {} : { signal }),
  }, response => parseResponse(response, schema), options)
}

export async function apiMutation<Schema extends z.ZodType>(
  path: string,
  schema: Schema,
  body?: unknown,
  options: {
    extraHeaders?: Record<string, string>
    idempotencyKey?: string
    method?: 'DELETE' | 'PATCH' | 'POST' | 'PUT'
    practitionerRoleId?: string | undefined
    signal?: AbortSignal
  } = {},
): Promise<z.infer<Schema>> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json',
    ...options.extraHeaders,
  }
  if (options.idempotencyKey !== undefined) {
    headers['idempotency-key'] = options.idempotencyKey
  }
  return requestApi(path, {
    body: JSON.stringify(body ?? {}),
    credentials: 'same-origin',
    headers,
    method: options.method ?? 'POST',
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  }, response => parseResponse(response, schema), {
    practitionerRoleId: options.practitionerRoleId,
  })
}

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

export function getCurrentScenario(signal?: AbortSignal): Promise<ScenarioState> {
  return apiGet('/api/sim/v1/scenario-runs/current', scenarioStateSchema, signal)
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

export function resetScenario(scenarioRunId: string, idempotencyKey: string, clearPatientLibrary = false) {
  return apiMutation(
    `/api/sim/v1/scenario-runs/${encodeURIComponent(scenarioRunId)}/actions/reset`,
    scenarioCommandResponseSchema,
    { clearPatientLibrary },
    { idempotencyKey },
  )
}

export function getSyntheticPatientProfiles(signal?: AbortSignal, page = 1, search?: string) {
  const parameters = new URLSearchParams({ page: String(page), pageSize: '20' })
  if (search !== undefined && search !== '') parameters.set('search', search)
  return apiGet(
    `/api/sim/v1/synthetic-patients?${parameters.toString()}`,
    syntheticPatientProfileListSchema,
    signal,
  )
}

export function getSyntheticPatientProfile(profileId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/sim/v1/synthetic-patients/${encodeURIComponent(profileId)}`,
    syntheticPatientProfileDetailSchema,
    signal,
  )
}

export function getAdministratorCaseTruth(caseId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/sim/v1/admin/synthetic-cases/${encodeURIComponent(caseId)}/truth`,
    administratorCaseTruthSchema,
    signal,
  )
}

export function getAdministratorImagingPreparation(caseId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/sim/v1/admin/synthetic-cases/${encodeURIComponent(caseId)}/imaging-preparation`,
    administratorImagingPreparationSchema,
    signal,
  )
}

export function getImagingCoverage(signal?: AbortSignal) {
  return apiGet('/api/sim/v1/admin/imaging-coverage', imagingCoverageSchema, signal)
}

export function getAdministratorImagingAsset(assetId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/sim/v1/admin/imaging-assets/${encodeURIComponent(assetId)}`,
    administratorImagingAssetSchema,
    signal,
  )
}

/** `blockPath` 是相对检查的像素块路径，由阅片器按序列 `kind` 生成，例如 `series/0/frames/3/blocks/0`。 */
export function getAdministratorImagingAssetBlock(assetId: string, blockPath: string, signal?: AbortSignal) {
  return apiGetBinary(`/api/sim/v1/admin/imaging-assets/${encodeURIComponent(assetId)}/${blockPath}`, signal)
}

export function getAdministratorPathologyPreparation(caseId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/sim/v1/admin/synthetic-cases/${encodeURIComponent(caseId)}/pathology-preparation`,
    administratorPathologyPreparationSchema,
    signal,
  )
}

export function getPathologyCoverage(signal?: AbortSignal) {
  return apiGet('/api/sim/v1/admin/pathology-coverage', pathologyCoverageSchema, signal)
}

export function getAdministratorPathologyAsset(assetId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/sim/v1/admin/pathology-assets/${encodeURIComponent(assetId)}`,
    administratorPathologyAssetSchema,
    signal,
  )
}

/** `tilePath` 是相对切片素材的瓦片路径，由阅片器生成，例如 `series/0/levels/2/tiles/3/1`。 */
export function getAdministratorPathologyAssetTile(assetId: string, tilePath: string, signal?: AbortSignal) {
  return apiGetBinary(`/api/sim/v1/admin/pathology-assets/${encodeURIComponent(assetId)}/${tilePath}`, signal)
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

/** 不指定病例时准备下一批尚未按当前清单准备过的病例。 */
export function prepareImagingCases(caseIds: string[] | undefined, idempotencyKey: string) {
  return apiMutation(
    '/api/sim/v1/admin/imaging-preparations',
    commandResponseSchema(imagingPreparationBatchSchema),
    { input: caseIds === undefined ? {} : { caseIds } },
    { idempotencyKey },
  )
}

/** 不指定病例时准备下一批尚未按当前病理清单准备过的病例。 */
export function preparePathologyCases(caseIds: string[] | undefined, idempotencyKey: string) {
  return apiMutation(
    '/api/sim/v1/admin/pathology-preparations',
    commandResponseSchema(pathologyPreparationBatchSchema),
    { input: caseIds === undefined ? {} : { caseIds } },
    { idempotencyKey },
  )
}

export function getSyntheticCaseHistory(caseId: string, signal?: AbortSignal, page = 1) {
  const parameters = new URLSearchParams({ page: String(page), pageSize: '20' })
  return apiGet(
    `/api/sim/v1/synthetic-cases/${encodeURIComponent(caseId)}/history?${parameters.toString()}`,
    syntheticSourceHistoryGroupListSchema,
    signal,
  )
}

export function getSyntheticCaseHistoryDetail(
  caseId: string,
  sourceReference: string,
  signal?: AbortSignal,
) {
  const parameters = new URLSearchParams({ sourceReference })
  return apiGet(
    `/api/sim/v1/synthetic-cases/${encodeURIComponent(caseId)}/history/detail?${parameters.toString()}`,
    syntheticSourceResourceDetailSchema,
    signal,
  )
}

export function getPatientPersonaRevisions(caseId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/sim/v1/synthetic-cases/${encodeURIComponent(caseId)}/patient-persona-revisions`,
    patientPersonaRevisionListSchema,
    signal,
  )
}

export function selectPatientPersonaRevision(input: {
  briefRevision: number
  caseId: string
  expectedCaseRevision: number
}, idempotencyKey: string) {
  return apiMutation(
    `/api/sim/v1/synthetic-cases/${encodeURIComponent(input.caseId)}/patient-persona-revisions/active`,
    commandResponseSchema(syntheticCaseInstanceSchema),
    {
      personaRevision: input.briefRevision,
      expectedCaseRevision: input.expectedCaseRevision,
    },
    { idempotencyKey, method: 'PUT' },
  )
}


export function createPatientPersonaRevision(input: {
  caseId: string
  content: unknown
  forceDiagnosisLeakOverride?: boolean
}, idempotencyKey: string) {
  return apiMutation(
    `/api/sim/v1/synthetic-cases/${encodeURIComponent(input.caseId)}/patient-persona-revisions`,
    commandResponseSchema(patientPersonaRevisionSchema),
    {
      input: {
        content: input.content,
        ...(input.forceDiagnosisLeakOverride === undefined
          ? {}
          : { forceDiagnosisLeakOverride: input.forceDiagnosisLeakOverride }),
      },
    },
    { idempotencyKey },
  )
}

export function startSyntheticCaseVisit(input: {
  activeBriefRevision: number
  caseId: string
  departmentId: string
  expectedCaseRevision: number
  locationId: string
  visitDate: string
  visitTypeId: string
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/synthetic-cases/${encodeURIComponent(input.caseId)}/actions/start-outpatient-visit`,
    commandResponseSchema(startSyntheticCaseResultSchema),
    {
      activeBriefRevision: input.activeBriefRevision,
      departmentId: input.departmentId,
      expectedCaseRevision: input.expectedCaseRevision,
      locationId: input.locationId,
      visitDate: input.visitDate,
      visitTypeId: input.visitTypeId,
    },
    { idempotencyKey },
  )
}

export function updateSyntheticPatientProfile(input: {
  expectedRevision: number
  identity: SyntheticPatientIdentity
  profileId: string
}, idempotencyKey: string) {
  return apiMutation(
    `/api/sim/v1/synthetic-patients/${encodeURIComponent(input.profileId)}`,
    commandResponseSchema(syntheticPatientProfileDetailSchema),
    { expectedRevision: input.expectedRevision, input: input.identity },
    { idempotencyKey, method: 'PUT' },
  )
}

export function newIdempotencyKey(): string {
  return globalThis.crypto.randomUUID()
}

export function getRegistrationCatalog(signal?: AbortSignal) {
  return apiGet('/api/his/v1/catalogs/registration', registrationCatalogSchema, signal)
}

export function getRegistrationQueue(signal?: AbortSignal, page = 1) {
  const search = new URLSearchParams({ page: String(page), pageSize: '20' })
  return apiGet(`/api/his/v1/registrations?${search.toString()}`, registrationQueueSchema, signal)
}

export function getSyntheticCasesAwaitingRegistration(
  signal?: AbortSignal,
  page = 1,
  search?: string,
) {
  const parameters = new URLSearchParams({ page: String(page), pageSize: '20' })
  if (search !== undefined && search !== '') parameters.set('search', search)
  return apiGet(
    `/api/his/v1/registration/synthetic-cases?${parameters.toString()}`,
    syntheticCaseRegistrationListSchema,
    signal,
  )
}

export function searchPatients(query: string, signal?: AbortSignal, page = 1) {
  const search = new URLSearchParams({ page: String(page), pageSize: '20', query })
  return apiGet(`/api/his/v1/patients?${search.toString()}`, patientSearchSchema, signal)
}

export function createSyntheticPatient(input: {
  birthDate: string
  gender: 'female' | 'male' | 'other' | 'unknown'
  identifier: string
  name: string
}, idempotencyKey: string) {
  return apiMutation(
    '/api/his/v1/patients',
    createPatientResponseSchema,
    { expectedVersions: {}, input },
    { idempotencyKey },
  )
}

export function registerOutpatient(input: {
  departmentId: string
  locationId: string
  patientId: string
  patientVersion: string
  visitDate: string
  visitTypeId: string
}, idempotencyKey: string) {
  return apiMutation(
    '/api/his/v1/registrations/actions/register',
    registrationResponseSchema,
    {
      expectedVersions: { [`Patient/${input.patientId}`]: input.patientVersion },
      input: {
        departmentId: input.departmentId,
        locationId: input.locationId,
        patientId: input.patientId,
        visitDate: input.visitDate,
        visitTypeId: input.visitTypeId,
      },
    },
    { idempotencyKey },
  )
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
    sendConsultationMessageResponseSchema,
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

export async function confirmDoctorPreparation(state: {
  caseId: string; kind: DoctorRecommendationKind; encounterId: string; encounterVersion: string
  generation?: number | undefined; inputFingerprint?: string | undefined
}, expectedDraftVersion: number, selections: DoctorPreparationSelection[], idempotencyKey: string, resolveExistingDraft = false, clinicalOverride?: ClinicalOverrideInput) {
  const proof = selections.some(selection => selection.source === 'agent')
    ? { generation: state.generation, inputFingerprint: state.inputFingerprint } : {}
  const body = confirmDoctorPreparationRequestSchema.parse({
    expectedVersions: { [`Encounter/${state.encounterId}`]: state.encounterVersion },
    input: {
      ...proof,
      expectedDraftVersion,
      selections,
      ...(resolveExistingDraft ? { resolveExistingDraft: true } : {}),
      ...(clinicalOverride === undefined ? {} : { clinicalOverride }),
    },
  })
  const response = await apiMutation(
    `/api/his/v1/doctor/cases/${encodeURIComponent(state.caseId)}/recommendations/${state.kind}/actions/confirm`,
    confirmDoctorPreparationResponseSchema, body, { idempotencyKey },
  )
  if (response.data.kind !== state.kind || response.data.caseId !== undefined && response.data.caseId !== state.caseId
    || response.data.results !== undefined && response.data.results.length !== selections.length) {
    throw new ApiClientError(502, 'INVALID_RESPONSE', 'The confirmation result does not match the original selection')
  }
  return response.data
}

export async function getDoctorInvestigationConfirmation(caseId: string, kind: DoctorRecommendationKind, idempotencyKey: string) {
  const response = await apiGet(`/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/recommendations/${kind}/confirmations/${encodeURIComponent(idempotencyKey)}`,
    confirmDoctorPreparationResponseSchema)
  if (response.data.kind !== kind || response.data.caseId !== undefined && response.data.caseId !== caseId) {
    throw new ApiClientError(502, 'INVALID_RESPONSE', 'The confirmation receipt does not match the original target')
  }
  return response.data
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

export function getBillingQueue(
  category: 'laboratory' | 'imaging' | 'pathology' | 'examination' | 'medication',
  status: 'ambiguous' | 'declined' | 'paid' | 'pending',
  signal?: AbortSignal,
  page = 1,
) {
  const search = new URLSearchParams({ category, page: String(page), pageSize: '20', status })
  return apiGet(`/api/his/v1/billing/queue?${search.toString()}`, billingQueueSchema, signal)
}

export function previewPayment(input: {
  caseId: string
  category: 'laboratory' | 'imaging' | 'pathology' | 'examination' | 'medication'
  chargeItemId: string
  chargeVersion: number
  simulatorRule: z.infer<typeof paymentSimulatorRuleSchema>
  tenders?: z.infer<typeof paymentTendersSchema> | undefined
}, idempotencyKey: string) {
  return apiMutation(
    '/api/his/v1/payments/actions/preview',
    paymentPreviewResponseSchema,
    {
      expectedVersions: { [`ChargeItem/${input.chargeItemId}`]: String(input.chargeVersion) },
      input: {
        caseId: input.caseId,
        category: input.category,
        chargeItemId: input.chargeItemId,
        simulatorRule: input.simulatorRule,
        ...(input.tenders === undefined ? {} : { tenders: input.tenders }),
      },
    },
    { idempotencyKey },
  )
}

export function confirmPayment(input: {
  chargeItemId: string
  chargeVersion: number
  commitToken: string
  previewId: string
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/payments/${encodeURIComponent(input.previewId)}/actions/confirm`,
    paymentResponseSchema,
    {
      expectedVersions: { [`ChargeItem/${input.chargeItemId}`]: String(input.chargeVersion) },
      input: { commitToken: input.commitToken },
    },
    { idempotencyKey },
  )
}

export function getBillingCase(caseId: string, signal?: AbortSignal, page = 1) {
  return apiGet(`/api/his/v1/billing/cases/${encodeURIComponent(caseId)}?page=${page}&pageSize=20`, billingCaseSchema, signal)
}

export function getRefundCase(caseId: string, signal?: AbortSignal) {
  return apiGet(`/api/his/v1/billing/cases/${encodeURIComponent(caseId)}/refunds`, refundCaseSchema, signal)
}
export function adjustBillingCharge(caseId: string, input: z.infer<typeof chargeAdjustmentInputSchema>, chargeVersion: number, idempotencyKey: string) {
  return apiMutation(`/api/his/v1/billing/cases/${encodeURIComponent(caseId)}/adjustments`, chargeAdjustmentResponseSchema,
    { expectedVersions: { [`ChargeItem/${input.chargeItemId}`]: String(chargeVersion) }, input }, { idempotencyKey })
}
export function previewRefund(input: z.infer<typeof refundPreviewInputSchema>, chargeItemId: string, chargeVersion: number, idempotencyKey: string) {
  return apiMutation('/api/his/v1/refunds/actions/preview', refundPreviewResponseSchema,
    { expectedVersions: { [`ChargeItem/${chargeItemId}`]: String(chargeVersion) }, input }, { idempotencyKey })
}
export function confirmRefund(previewId: string, commitToken: string, chargeItemId: string, chargeVersion: number, idempotencyKey: string) {
  return apiMutation(`/api/his/v1/refunds/${encodeURIComponent(previewId)}/actions/confirm`, refundResponseSchema,
    { expectedVersions: { [`ChargeItem/${chargeItemId}`]: String(chargeVersion) }, input: { commitToken } }, { idempotencyKey })
}
export function recoverRefund(refundId: string, expectedRefundVersion: number, chargeItemId: string, chargeVersion: number, idempotencyKey: string) {
  return apiMutation(`/api/his/v1/refunds/${encodeURIComponent(refundId)}/actions/recover`, refundResponseSchema,
    { expectedVersions: { [`ChargeItem/${chargeItemId}`]: String(chargeVersion) }, input: { expectedRefundVersion } }, { idempotencyKey })
}

export function recoverPayment(input: {
  paymentId: string
  expectedPaymentVersion: number
  chargeItemId: string
  chargeVersion: number
}, idempotencyKey: string) {
  return apiMutation(`/api/his/v1/payments/${encodeURIComponent(input.paymentId)}/actions/recover`, paymentResponseSchema, {
    expectedVersions: { [`ChargeItem/${input.chargeItemId}`]: String(input.chargeVersion) },
    input: { expectedPaymentVersion: input.expectedPaymentVersion },
  }, { idempotencyKey })
}

export function getPharmacyQueue(
  status: 'completed' | 'exception' | 'pending',
  signal?: AbortSignal,
  page = 1,
) {
  const search = new URLSearchParams({ page: String(page), pageSize: '20', status })
  return apiGet(`/api/his/v1/pharmacy/queue?${search.toString()}`, pharmacyQueueSchema, signal)
}

export function reviewPrescription(input: {
  encounterId: string
  encounterVersion: string
  medications: Array<{
    medicationRequestId: string
    medicationRequestVersion: string
  }>
  note: string
  prescriptionId: string
  prescriptionVersion: number
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/prescriptions/${encodeURIComponent(input.prescriptionId)}/actions/review`,
    prescriptionReviewResponseSchema,
    {
      expectedVersions: Object.fromEntries([
        [`Encounter/${input.encounterId}`, input.encounterVersion],
        ...input.medications.map(medication => [
          `MedicationRequest/${medication.medicationRequestId}`,
          medication.medicationRequestVersion,
        ]),
      ]),
      input: {
        expectedPrescriptionVersion: input.prescriptionVersion,
        note: input.note,
      },
    },
    { idempotencyKey },
  )
}

export function dispensePrescription(input: {
  encounterId: string
  encounterVersion: string
  medications: Array<{
    medicationRequestId: string
    medicationRequestVersion: string
  }>
  prescriptionId: string
  prescriptionVersion: number
  lotSelections: Array<{
    expectedVersion: number
    lotId: string
    quantity: number
  }>
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/prescriptions/${encodeURIComponent(input.prescriptionId)}/actions/dispense`,
    dispenseResponseSchema,
    {
      expectedVersions: Object.fromEntries([
        [`Encounter/${input.encounterId}`, input.encounterVersion],
        ...input.medications.map(medication => [
          `MedicationRequest/${medication.medicationRequestId}`,
          medication.medicationRequestVersion,
        ]),
      ]),
      input: {
        expectedPrescriptionVersion: input.prescriptionVersion,
        lotSelections: input.lotSelections,
      },
    },
    { idempotencyKey },
  )
}

export function getInsuranceState(target: InsuranceTarget, signal?: AbortSignal) {
  return apiGet('/api/his/v1/insurance/'+target.kind+'/'+encodeURIComponent(target.id),insuranceStateSchema,signal)
}
export function previewInsurance(target: InsuranceTarget, planCode: 'employee-v1' | 'resident-v1', key: string) {
  return apiMutation('/api/his/v1/insurance/'+target.kind+'/'+encodeURIComponent(target.id)+'/preview',insurancePreviewResponseSchema,{input:{planCode},expectedVersions:{}},{idempotencyKey:key})
}
export function confirmInsurance(target: InsuranceTarget, input: {previewId:string;commitToken:string}, key: string) {
  return apiMutation('/api/his/v1/insurance/'+target.kind+'/'+encodeURIComponent(target.id)+'/confirm',insuranceResponseSchema,{input,expectedVersions:{}},{idempotencyKey:key})
}
export function cancelInsurance(target: InsuranceTarget, input: {settlementId:string;expectedBalanceVersion:number}, key: string) {
  return apiMutation('/api/his/v1/insurance/'+target.kind+'/'+encodeURIComponent(target.id)+'/cancel',insuranceResponseSchema,{input,expectedVersions:{}},{idempotencyKey:key})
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

export function listStaffAccounts(signal?: AbortSignal): Promise<StaffAccountListResponse> {
  return apiGet('/api/his/v1/identity/staff-accounts', staffAccountListResponseSchema, signal)
}

export function createStaffAccount(
  input: CreateStaffAccountInput,
  idempotencyKey: string,
) {
  return apiMutation(
    '/api/his/v1/identity/staff-accounts',
    createStaffAccountResponseSchema,
    { input },
    { idempotencyKey },
  )
}

export function completeStaffActivation(
  input: StaffActivationCompleteInput,
): Promise<StaffActivationCompleteResponse> {
  return apiMutation(
    '/api/auth/staff-activation/complete',
    staffActivationCompleteResponseSchema,
    input,
  )
}
