import { prescriptionConflictReasonSchema, type PrescriptionConflictReason } from '@clinmesh/contracts/his'
import { ApiClientError } from './api-client.ts'
import { getWorkspaceMessages, type WorkspaceLocale, type WorkspaceMessages } from './workspace-i18n.ts'

function getConflictOwner(
  owner: NonNullable<ApiClientError['conflict']>['owner'],
  messages: WorkspaceMessages,
): string {
  switch (owner) {
    case 'clinical-document': return messages.conflictOwner_clinicalDocument
    case 'examination-report': return messages.conflictOwner_examinationReport
    case 'examination-request': return messages.conflictOwner_examinationRequest
    case 'examination-request-draft': return messages.conflictOwner_examinationRequestDraft
    case 'imaging-report': return messages.conflictOwner_imagingReport
    case 'imaging-request': return messages.conflictOwner_imagingRequest
    case 'imaging-request-draft': return messages.conflictOwner_imagingRequestDraft
    case 'laboratory-report': return messages.conflictOwner_laboratoryReport
    case 'laboratory-request': return messages.conflictOwner_laboratoryRequest
    case 'laboratory-request-draft': return messages.conflictOwner_laboratoryRequestDraft
    case 'pathology-report': return messages.conflictOwner_pathologyReport
    case 'pathology-request': return messages.conflictOwner_pathologyRequest
    case 'pathology-request-draft': return messages.conflictOwner_pathologyRequestDraft
    case 'prescription': return messages.conflictOwner_prescription
    case 'prescription-draft': return messages.conflictOwner_prescriptionDraft
  }
}

function getConflictStatus(
  owner: NonNullable<ApiClientError['conflict']>['owner'],
  status: NonNullable<NonNullable<ApiClientError['conflict']>['currentStatus']>,
  messages: WorkspaceMessages,
): string {
  switch (status) {
    case 'accepted': return messages.laboratoryRequestStatus_accepted
    case 'acknowledged': return messages.laboratoryRequestStatus_acknowledged
    case 'cancelled': return messages.laboratoryRequestStatus_cancelled
    case 'closed': return messages.conflictStatus_closed
    case 'dispensed': return messages.prescriptionStatus_dispensed
    case 'dispensing-started': return messages.conflictStatus_dispensingStarted
    case 'draft': return messages.conflictStatus_draft
    case 'empty': return messages.conflictStatus_empty
    case 'generation-failed': return messages.laboratoryRequestStatus_generationFailed
    case 'in-progress': return messages.laboratoryRequestStatus_inProgress
    case 'issued': return messages.laboratoryRequestStatus_issued
    case 'missing': return messages.conflictStatus_missing
    case 'paid': return messages.prescriptionStatus_paid
    case 'reported': return messages.laboratoryRequestStatus_reported
    case 'signed': return owner === 'clinical-document'
      ? messages.conflictStatus_clinicalDocumentSigned
      : messages.prescriptionStatus_signed
    case 'superseded': return messages.conflictStatus_superseded
    case 'returned': return messages.prescriptionStatus_returned
    case 'withdrawn': return messages.prescriptionStatus_withdrawn
  }
}

function getConflictMessage(
  error: ApiClientError,
  messages: WorkspaceMessages,
): string | undefined {
  const conflict = error.conflict
  if (conflict === undefined) return undefined
  const owner = getConflictOwner(conflict.owner, messages)
  if (conflict.currentStatus === undefined) {
    if (conflict.currentVersion !== undefined && conflict.expectedVersion !== undefined) {
      return messages.conflictExpectedVersionDescription
        .replace('{owner}', owner)
        .replace('{currentVersion}', conflict.currentVersion)
        .replace('{expectedVersion}', conflict.expectedVersion)
    }
    if (conflict.currentVersion !== undefined) {
      return messages.conflictVersionDescription
        .replace('{owner}', owner)
        .replace('{currentVersion}', conflict.currentVersion)
    }
    return undefined
  }
  const status = getConflictStatus(conflict.owner, conflict.currentStatus, messages)
  if (conflict.currentVersion !== undefined && conflict.expectedVersion !== undefined) {
    return messages.conflictStatusExpectedVersionDescription
      .replace('{owner}', owner)
      .replace('{status}', status)
      .replace('{currentVersion}', conflict.currentVersion)
      .replace('{expectedVersion}', conflict.expectedVersion)
  }
  if (conflict.currentVersion === undefined) {
    return messages.conflictStatusDescription
      .replace('{owner}', owner)
      .replace('{status}', status)
  }
  return messages.conflictStatusVersionDescription
    .replace('{owner}', owner)
    .replace('{status}', status)
    .replace('{currentVersion}', conflict.currentVersion)
}

export function getWorkspaceErrorTitle(
  error: Error,
  messages: WorkspaceMessages,
  fallback: string,
): string {
  if (!(error instanceof ApiClientError)) return fallback
  if (error.status === 401) return messages.authenticationRequired
  if (error.code === 'DEMO_PROFILE_CAPABILITY_DISABLED') {
    return messages === getWorkspaceMessages('zh-CN') ? '当前演示配置未开放此能力' : 'Disabled in demo profile'
  }
  if (error.status === 403) return messages.permissionDenied
  if (error.status === 409) return messages.operationConflict
  if (error.status === 503 && error.code === 'MODULE_DISABLED') {
    return messages === getWorkspaceMessages('zh-CN') ? '所属模块未启用' : 'Module disabled'
  }
  return fallback
}

const PRESCRIPTION_REASON_MESSAGE_KEYS: Record<PrescriptionConflictReason, keyof WorkspaceMessages> = {
  PRESCRIPTION_ENCOUNTER_NOT_ACTIVE: 'prescriptionIssueReason_encounterNotActive',
  PRESCRIPTION_NO_MEDICATION_RECORDED: 'prescriptionIssueReason_noMedicationRecorded',
  PRESCRIPTION_DRAFT_STALE: 'prescriptionIssueReason_draftStale',
  PRESCRIPTION_ALLERGY_CONFLICT: 'prescriptionIssueReason_allergyConflict',
  PRESCRIPTION_DIAGNOSIS_UNCONFIRMED: 'prescriptionIssueReason_diagnosisUnconfirmed',
  PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED: 'prescriptionIssueReason_diagnosisNotAllowed',
  PRESCRIPTION_COMBINATION_NOT_ALLOWED: 'prescriptionIssueReason_combinationNotAllowed',
  PRESCRIPTION_DOSAGE_NOT_ALLOWED: 'prescriptionIssueReason_dosageNotAllowed',
  PRESCRIPTION_ROUTE_NOT_ALLOWED: 'prescriptionIssueReason_routeNotAllowed',
}

function prescriptionIssueReasonMessage(
  reason: string | undefined,
  messages: WorkspaceMessages,
): string | null {
  if (reason === undefined) return null
  const inpatientMedicationReasonMap: Record<string, keyof WorkspaceMessages> = {
    MEDICATION_ALLERGY_CONFLICT: 'prescriptionIssueReason_allergyConflict',
    MEDICATION_DIAGNOSIS_UNCONFIRMED: 'prescriptionIssueReason_diagnosisUnconfirmed',
    MEDICATION_DIAGNOSIS_NOT_ALLOWED: 'prescriptionIssueReason_diagnosisNotAllowed',
    MEDICATION_COMBINATION_NOT_ALLOWED: 'prescriptionIssueReason_combinationNotAllowed',
    MEDICATION_DOSAGE_NOT_ALLOWED: 'prescriptionIssueReason_dosageNotAllowed',
    MEDICATION_ROUTE_NOT_ALLOWED: 'prescriptionIssueReason_routeNotAllowed',
  }
  const mappedKey = inpatientMedicationReasonMap[reason]
  if (mappedKey !== undefined) {
    const mappedText = messages[mappedKey]
    if (typeof mappedText === 'string') return mappedText
  }
  const parsed = prescriptionConflictReasonSchema.safeParse(reason)
  if (!parsed.success) return null
  const text = messages[PRESCRIPTION_REASON_MESSAGE_KEYS[parsed.data]]
  return typeof text === 'string' ? text : null
}

/** 开具拦截按成因给可操作文案：告诉医生哪一步未满足、去哪里处理，而不是笼统拒绝。 */
export function getPrescriptionIssueErrorMessage(
  error: Error,
  messages: WorkspaceMessages,
): string {
  if (
    error instanceof ApiClientError
    && prescriptionIssueReasonMessage(error.reason, messages) === null
    && (error.code === 'CATALOG_CONFLICT' || error.code === 'WORKFLOW_CONFLICT')
  ) {
    return messages.prescriptionIssueConflictDescription
  }
  return getWorkspaceErrorMessage(error, messages)
}

export function getWorkspaceErrorMessage(
  error: Error,
  messages: WorkspaceMessages,
  fallback = messages.serviceErrorDescription,
): string {
  if (!(error instanceof ApiClientError)) return fallback
  if (error.status === 503 && error.code === 'MODULE_DISABLED') {
    return messages === getWorkspaceMessages('zh-CN')
      ? '该功能所属模块当前未启用，可在设置中心启用后重启生效。'
      : 'The module for this feature is disabled in the active runtime profile.'
  }
  if (error.code === 'CLINICAL_DOCUMENT_UNSIGNED') return messages.outpatientOrderGate_documentUnsigned
  if (error.code === 'DIAGNOSIS_UNCONFIRMED') return messages.outpatientOrderGate_diagnosisUnconfirmed
  if (error.reason === 'CLINICAL_HISTORY_REQUIRED') return messages.clinicalHistoryRequiredError
  if (error.code === 'CLINICAL_QUALITY_RED_LINE' || error.code === 'CLINICAL_QUALITY_ALERT') {
    const red = error.code === 'CLINICAL_QUALITY_RED_LINE'
    return messages === getWorkspaceMessages('zh-CN')
      ? error.message || (red ? '触发药事安全红线，不可越权放行。' : '存在临床质控警示，请补齐依据或登记原因后重新提交。')
      : red ? 'Medication safety red-line block; adjust or remove the blocked item.' : 'Clinical quality alert requires workup/orders or an override reason.'
  }
  const byReason = prescriptionIssueReasonMessage(error.reason ?? error.code, messages)
  if (byReason !== null) return byReason
  if (error.status === 401 || error.code === 'AUTHENTICATION_REQUIRED') {
    return messages.authenticationRequiredDescription
  }
  if (error.code === 'OPERATION_IDENTITY_NOT_ALLOWED') {
    return messages.operationIdentityNotAllowedDescription
  }
  if (error.code === 'DEMO_PROFILE_CAPABILITY_DISABLED') {
    const capability = typeof error.details?.capability === 'string' ? error.details.capability : undefined
    if (capability === 'longitudinal-enrollment-and-multi-pack') {
      return messages === getWorkspaceMessages('zh-CN')
        ? '首期演示每次就诊仅支持启用一个完整专病管理包；请先停用当前专病包、点击“更换”，或切换至完整医院配置。'
        : 'The M1 outpatient demo profile supports one active management disease pack per visit. Disable or replace the active pack, or switch to the full-hospital profile.'
    }
    return messages === getWorkspaceMessages('zh-CN')
      ? '当前首期演示配置已关闭此能力；如需使用请切换至完整医院配置。'
      : 'This capability is disabled in the current M1 outpatient demo profile; switch to the full-hospital profile to use it.'
  }
  if (error.code === 'PATIENT_CHANNEL_SCOPE_DENIED') {
    return messages === getWorkspaceMessages('zh-CN')
      ? '当前账号无权签发或访问该患者通道入口，请核对权限与工作项状态后重试。'
      : 'Not authorized to issue or access this patient channel entry. Check permissions and item status.'
  }
  if (error.code === 'PRACTITIONER_ROLE_REQUIRED') {
    return messages === getWorkspaceMessages('zh-CN')
      ? '当前请求缺少有效岗位上下文，请刷新页面或重新选择岗位后重试。'
      : 'This request is missing an active Practitioner Role. Refresh the page or select a role and try again.'
  }
  if (error.status === 403 || ['CSRF_FAILED', 'ROLE_NOT_ALLOWED'].includes(error.code)) {
    return messages.permissionDeniedDescription
  }
  if (error.code === 'ACTIVATION_CODE_INVALID') return messages.activationCodeInvalidDescription
  if (error.code === 'ACTIVATION_CODE_EXPIRED') return messages.activationCodeExpiredDescription
  if (error.code === 'PASSWORD_TOO_SHORT') return messages.passwordTooShortDescription
  if (error.code === 'PASSWORD_TOO_LONG') return messages.passwordTooLongDescription
  if (error.code === 'STAFF_DEPARTMENT_REQUIRED') return messages.staffDepartmentRequiredDescription
  if (error.code === 'STAFF_WARD_REQUIRED') return messages.staffWardRequiredDescription
  if (error.code === 'STAFF_DEPARTMENT_NOT_FOUND') return messages.staffDepartmentNotFoundDescription
  if (error.code === 'STAFF_WARD_NOT_FOUND') return messages.staffWardNotFoundDescription
  if (error.code === 'STAFF_WARD_DEPARTMENT_MISMATCH') return messages.staffWardDepartmentMismatchDescription
  if (error.code === 'STAFF_EMAIL_ALREADY_EXISTS') return messages.staffEmailAlreadyExistsDescription
  if (error.code === 'INSURANCE_PREVIEW_INVALID' || error.code === 'INSURANCE_PREVIEW_STALE') {
    return messages.insurancePreviewStaleDescription
  }
  if (error.code === 'INSURANCE_SOURCE_STALE') return messages.insuranceSourceStaleDescription
  if (error.code === 'INSURANCE_BALANCE_CONFLICT') return messages.insuranceBalanceConflictDescription
  if (error.code === 'INVESTIGATION_REVIEW_CHANGED') {
    return messages === getWorkspaceMessages('zh-CN')
      ? '申请内容或状态已变化，请重新核对；该项未发送。'
      : 'Request content or status changed. Review again; this item was not sent.'
  }
  const zh = messages === getWorkspaceMessages('zh-CN')
  const inpatientMessages: Record<string, string> = {
    INPATIENT_MONITORING_DEMO_WARD_NOT_EMPTY: zh
      ? '当前数据世代已存在住院记录，为避免覆盖现有演练数据，请先在上方「仿真管理」点击「重置数据」后再准备 3 床住院监护演示病例。'
      : 'The current epoch already has inpatient admissions. Reset the scenario in Simulation Management first to avoid overwriting existing data.',
    INPATIENT_MONITORING_DEMO_EPOCH_CONFLICT: zh
      ? '当前数据世代已变化，请刷新页面核对世代后再重新准备住院监护演示病例。'
      : 'The current scenario epoch has changed. Refresh the page and retry preparing the monitoring demo.',
    INPATIENT_MONITORING_DEMO_IN_PROGRESS: zh
      ? '当前数据世代正在准备 3 床住院监护演示病例，请稍候完成后再试。'
      : 'The 3-bed inpatient monitoring demo is already being prepared for this epoch. Wait for it to finish.',
    INPATIENT_MONITORING_DEMO_UNAVAILABLE: zh
      ? '当前环境未启用完整住院／药房／检验／临床决策模块或缺少演练岗位，无法准备 3 床住院监护演示病例。'
      : 'Required inpatient, pharmacy, diagnostics, CDS modules, or seeded demo roles are unavailable in this workspace.',
    INPATIENT_INVESTIGATION_NOT_FOUND: messages.inpatientInvestigationConflictDescription,
    INPATIENT_INVESTIGATION_VERSION_CONFLICT: messages.inpatientInvestigationConflictDescription,
    INPATIENT_INVESTIGATION_STATE_CONFLICT: messages.inpatientInvestigationConflictDescription,
    INPATIENT_INVESTIGATION_UNAVAILABLE: messages.catalogConflictDescription,
    INPATIENT_INVESTIGATION_CATALOG_CONFLICT: messages.catalogConflictDescription,
    INPATIENT_INVESTIGATION_PENDING: messages.inpatientInvestigationPendingDescription,
    INPATIENT_TRANSFER_NOT_FOUND: messages.inpatientTransferConflictDescription,
    INPATIENT_TRANSFER_VERSION_CONFLICT: messages.inpatientTransferConflictDescription,
    INPATIENT_TRANSFER_STATE_CONFLICT: messages.inpatientTransferConflictDescription,
    INPATIENT_TRANSFER_TARGET_INVALID: messages.inpatientTransferConflictDescription,
    INPATIENT_TRANSFER_PENDING: messages.inpatientTransferConflictDescription,
    INPATIENT_TRANSFER_ORDERS_PENDING: messages.inpatientTransferPendingDescription,
    INPATIENT_TRANSFER_EXECUTIONS_PENDING: messages.inpatientTransferPendingDescription,
    INPATIENT_TRANSFER_INVESTIGATIONS_PENDING: messages.inpatientTransferPendingDescription,
    INPATIENT_BED_UNAVAILABLE: messages.inpatientBedOccupiedDescription,
    INPATIENT_BED_OCCUPIED: messages.inpatientBedOccupiedDescription,
    INPATIENT_BED_INVALID: messages.inpatientBedInvalidDescription,
    INPATIENT_WARD_NOT_FOUND: messages.inpatientWardUnavailableDescription,
    INPATIENT_WARD_UNAVAILABLE: messages.inpatientWardClosedDescription,
    INPATIENT_NOT_FOUND: messages.inpatientNotFoundDescription,
    INPATIENT_STATE_CONFLICT: messages.inpatientStateConflictDescription,
    INPATIENT_SWAP_INVALID: messages.inpatientStateConflictDescription,
    INPATIENT_REFERRAL_INVALID: messages.inpatientReferralInvalidDescription,
    INPATIENT_SOURCE_INVALID: messages.inpatientSourceInvalidDescription,
    INPATIENT_SOURCE_AMBIGUOUS: messages.inpatientSourceInvalidDescription,
    INPATIENT_SURGERY_CONFLICT: messages.inpatientSurgeryConflictDescription,
    INPATIENT_SURGERY_NOT_FOUND: messages.inpatientSurgeryConflictDescription,
    INPATIENT_SURGERY_NOT_READY: messages.inpatientSurgeryNotReadyDescription,
    INPATIENT_SURGERY_EXECUTION_REQUIRED: messages.inpatientSurgeryExecutionRequiredDescription,
    INPATIENT_SURGERY_TIME_CONFLICT: messages.inpatientSurgeryTimeDescription,
    INPATIENT_SURGERY_NOTE_REQUIRED: messages === getWorkspaceMessages('zh-CN') ? (error.message || messages.inpatientSurgeryNoteRequiredDescription) : messages.inpatientSurgeryNoteRequiredDescription,
    INPATIENT_DISCHARGE_PENDING_ORDERS: messages.inpatientDischargeOrdersDescription,
    INPATIENT_SETTLEMENT_PREVIEW_STALE: messages.inpatientSettlementStaleDescription,
    INPATIENT_SETTLEMENT_FUNDS_CONFLICT: messages.inpatientSettlementStaleDescription,
    INPATIENT_FUNDS_PENDING: messages.inpatientFundsPendingDescription,
    INPATIENT_FUNDS_REQUIRED: messages.inpatientFundsRequiredDescription,
    INPATIENT_PAYMENT_PREVIEW_STALE: messages.inpatientPaymentStaleDescription,
    INPATIENT_PAYMENT_CONFLICT: messages.inpatientFundsConflictDescription,
    INPATIENT_FUNDS_CONFLICT: messages.inpatientFundsConflictDescription,
    INPATIENT_RECALL_WINDOW_CLOSED: messages.inpatientRecallClosedDescription,
    INPATIENT_RECORD_STALE: messages.inpatientRecordStaleDescription,
    INPATIENT_RECORD_CODING_UNSUPPORTED: messages.inpatientRecordCodingDescription,
    INPATIENT_RECORD_INCOMPLETE: messages.inpatientRecordIncompleteDescription,
    INPATIENT_RECORD_MAIN_PROCEDURE_REQUIRED: messages.inpatientRecordIncompleteDescription,
    INPATIENT_RECORD_ARCHIVED: messages.inpatientRecordArchivedDescription,
    INPATIENT_RECORD_REVIEW_REQUIRED: messages.inpatientRecordReviewDescription,
    INPATIENT_RECORD_DISCHARGE_REQUIRED: messages.inpatientRecordDischargeDescription,
    INPATIENT_RECORD_FINANCIAL_CONFLICT: messages.inpatientRecordFinancialDescription,
    INPATIENT_ACCOUNT_SETTLED: messages.inpatientAccountSettledDescription,
    INPATIENT_SURGERY_PENDING: messages.inpatientSurgeryPendingDescription,
    INPATIENT_ORDER_CONFLICT: messages.inpatientOrderConflictDescription,
    INPATIENT_ORDER_NOT_FOUND: messages.inpatientOrderConflictDescription,
    INPATIENT_EXECUTION_CONFLICT: messages.inpatientExecutionConflictDescription,
    INPATIENT_EXECUTION_NOT_FOUND: messages.inpatientExecutionConflictDescription,
    INPATIENT_STOCK_CONFLICT: messages.inpatientStockConflictDescription,
    INPATIENT_DISPENSE_CONFLICT: messages.inpatientDispenseConflictDescription,
    INPATIENT_CHARGE_CONFLICT: messages.inpatientChargeConflictDescription,
    INPATIENT_DIAGNOSIS_CONFLICT: messages.inpatientDiagnosisConflictDescription,
    INPATIENT_INTENT_PENDING: messages.inpatientIntentPendingDescription,
    INPATIENT_INTENT_CONTEXT_CHANGED: messages.inpatientContextChangedDescription,
    INPATIENT_EPOCH_CONFLICT: messages.inpatientContextChangedDescription,
    SCENARIO_RUN_MISMATCH: messages.inpatientContextChangedDescription,
    INPATIENT_INTENT_STORAGE_UNAVAILABLE: messages.inpatientIntentStorageDescription,
    VIRTUAL_TIME_CONFLICT: messages.virtualTimeConflictDescription,
    VIRTUAL_TIME_ADVANCE_LIMIT: messages.virtualTimeLimitDescription,
  }
  const inpatientMessage = inpatientMessages[error.code]
  if (inpatientMessage !== undefined) return inpatientMessage
  if (error.code === 'SCENARIO_GENERATION_RUNNING') return messages.scenarioGenerationRunningDescription
  if (error.code === 'INVALID_READ_REQUEST') return messages.invalidReadDescription
  if (error.code === 'INVALID_INPUT') return messages.invalidInputDescription
  if (error.code === 'NETWORK_ERROR') return messages.networkErrorDescription
  if (error.code === 'REQUEST_TIMEOUT') return messages.requestTimeoutDescription
  if (error.code === 'UNEXPECTED_RESPONSE') return messages.unexpectedResponseDescription
  if (error.code === 'LLM_PROVIDER_UNCONFIGURED') return messages.llmProviderUnconfiguredDescription
  if (error.code === 'LLM_AUTH_FAILED' || error.code === 'AI_AUTH_FAILED') return messages.aiAuthenticationFailedDescription
  if (error.code === 'LLM_RATE_LIMITED') return messages.llmRateLimitedDescription
  if (error.code === 'LLM_REQUEST_FAILED' || error.code === 'AI_REQUEST_FAILED') return messages.aiRequestFailedDescription
  if (error.code === 'LLM_TIMEOUT' || error.code === 'AI_TIMEOUT') return messages.aiTimeoutDescription
  if (error.code === 'AI_RESPONSE_INVALID') return messages.aiResponseInvalidDescription
  if (error.code === 'AI_REQUEST_TOO_LARGE' || error.code === 'AI_RESPONSE_TOO_LARGE') {
    return messages.aiSizeLimitDescription
  }
  if (error.code === 'LABORATORY_GENERATION_UNSUPPORTED') {
    return messages.laboratoryGenerationUnsupportedDescription
  }
  if (error.code === 'CATALOG_CONFLICT') return messages.catalogConflictDescription
  if (error.code === 'DIAGNOSIS_PRIMARY_REQUIRED') {
    return messages.diagnosisPrimaryRequiredDescription
  }
  if (error.code === 'DUPLICATE_PATIENT') return messages.duplicatePatientDescription
  if (error.code === 'PROFILE_VERSION_CONFLICT') {
    return messages.profileVersionConflictDescription
  }
  if (error.code === 'LABORATORY_REQUEST_DUPLICATE') {
    return messages.laboratoryRequestDuplicateDescription
  }
  const conflictMessage = getConflictMessage(error, messages)
  if (conflictMessage !== undefined) return conflictMessage
  if (error.code === 'LABORATORY_REQUEST_NOT_CANCELLABLE') {
    return messages.laboratoryRequestNotCancellableDescription
  }
  if (error.code === 'LABORATORY_REQUEST_VERSION_CONFLICT') {
    return messages.laboratoryRequestVersionConflictDescription
  }
  if (error.code === 'WORK_ITEM_IN_PERSON_REQUIRED') {
    return messages === getWorkspaceMessages('zh-CN')
      ? '面对面随访工作项禁止自动完成，须完成真实复诊核销或人工处置结案。'
      : 'In-person follow-up work items cannot be auto-completed; verify the visit or resolve manually.'
  }
  if (error.code === 'CARE_PLAN_PATIENT_DECEASED') {
    return messages === getWorkspaceMessages('zh-CN')
      ? '患者已死亡或通道已关闭，禁止继续外发或交付随访入口。'
      : 'The patient is deceased or the channel is closed; outbound delivery is blocked.'
  }
  if (error.code === 'WORK_ITEM_NOT_FOUND') {
    return messages === getWorkspaceMessages('zh-CN')
      ? '未找到该随访工作项，请刷新随访队列后重试。'
      : 'Follow-up work item was not found. Refresh the queue and try again.'
  }
  if (error.code === 'PATIENT_CHANNEL_RATE_LIMITED') {
    return messages === getWorkspaceMessages('zh-CN')
      ? '患者入口签发或核对过于频繁，请稍后重试。'
      : 'Too many patient channel requests. Wait a moment and try again.'
  }
  if (error.code === 'CHANGESET_REV_CONFLICT') {
    const { currentRev, expectedRev } = error.details ?? {}
    const versions = typeof currentRev === 'number' && typeof expectedRev === 'number' ? ` (${expectedRev} → ${currentRev})` : ''
    return messages === getWorkspaceMessages('zh-CN')
      ? `待签批内容已更新${versions}，请核对最新内容后重试。`
      : `Pending changes updated${versions}. Review the latest content and retry.`
  }
  if (error.code === 'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED') {
    return messages === getWorkspaceMessages('zh-CN') ? '引用资料已更新，请核对修改并确认。' : 'Review changes to the source and confirm.'
  }
  if (error.code === 'CLINICAL_FACT_VERSION_CONFLICT') {
    return messages === getWorkspaceMessages('zh-CN') ? '就诊资料已更新，请重新核对所选依据。' : 'Clinical information changed. Review the evidence again.'
  }
  if (error.code === 'GOLDEN_CASE_IMAGING_ASSET_NOT_INSTALLED') {
    return messages === getWorkspaceMessages('zh-CN')
      ? '本地尚未安装胸部 CT 影像素材，请先运行 pnpm imaging:sync 安装后再启动三维影像演示病例。'
      : 'Local chest CT imaging assets are not installed. Run pnpm imaging:sync first to launch the 3D imaging demo.'
  }
  if (error.code === 'GOLDEN_CASE_IMAGING_UNAVAILABLE') {
    return messages === getWorkspaceMessages('zh-CN')
      ? '当前工作区未启用完整的门诊、放射或收费模块，无法启动三维影像演示病例。'
      : 'Outpatient, radiology, or billing modules are unavailable in this workspace; cannot launch the 3D imaging demo.'
  }
  if (error.code === 'GOLDEN_CASE_IMAGING_REPORT_FAILED') {
    return messages === getWorkspaceMessages('zh-CN')
      ? '胸部 CT 平扫报告生成失败，请核对本地影像素材安装状态（pnpm imaging:check）。'
      : 'Chest CT report generation failed. Verify local imaging assets with pnpm imaging:check.'
  }
  if (error.status === 409 || error.code === 'WORKFLOW_CONFLICT') {
    return messages.operationConflictDescription
  }
  return fallback
}

/** Localize stored batch failures without rendering a server message in the English workspace. */
export function getBatchFailureMessage(
  error: { code: string; message?: string | undefined; status?: number | undefined; reason?: string | undefined } | undefined,
  locale: WorkspaceLocale,
): string {
  const medicationReasons: Record<string, [string, string]> = {
    MEDICATION_ONCE_REQUIRES_TEMPORARY: ['ONCE 仅允许用于临时医嘱', 'ONCE requires a temporary order.'],
    MEDICATION_DOSAGE_NOT_ALLOWED: ['剂量、频次或每次数量超出药品安全范围', 'The dose, frequency or quantity exceeds the medication safety limits.'],
    MEDICATION_ROUTE_NOT_ALLOWED: ['给药途径不在该药品允许范围内', 'The administration route is not allowed for this medication.'],
    MEDICATION_DIAGNOSIS_NOT_ALLOWED: ['当前已确认的诊断不符合药品适应证', 'The current diagnoses do not match the medication indications.'],
    MEDICATION_ALLERGY_CONFLICT: ['药品与已确认的药物过敏冲突', 'The medication conflicts with a confirmed allergy.'],
    MEDICATION_COMBINATION_NOT_ALLOWED: ['药品组合存在药理类别互斥，请调整医嘱', 'The medications have mutually exclusive pharmacology classes. Adjust the orders.'],
  }
  const medicationReason = error?.reason ? medicationReasons[error.reason] : undefined
  if (medicationReason) return medicationReason[locale === 'zh-CN' ? 0 : 1]
  if (error?.code === 'INPATIENT_RESERVATION_CONFLICT') {
    if (error.reason === 'RESERVATION_NOT_RELEASABLE') return locale === 'zh-CN'
      ? '此项已不处于预留状态，无法释放。请核对当前状态。'
      : 'This item is no longer reserved and cannot be released. Review its current status.'
    if (error.reason === 'RESERVATION_REMAINDER_CHANGED') return locale === 'zh-CN'
      ? '耗材预留已变化，请重新核对当前余量后释放。'
      : 'The reservation changed. Review the current remaining quantity before releasing it.'
    if (locale === 'en-US') return 'The reservation changed or can no longer be released. Review its status and remaining quantity.'
  }
  if (error?.code === 'INPATIENT_RESERVATION_NOT_FOUND') return locale === 'zh-CN'
    ? '本次住院找不到此项耗材预留，请刷新清单后核对。'
    : 'This reservation was not found in the current admission. Refresh the list and review the item.'
  if (locale === 'zh-CN' && error?.message) return error.message
  if (error?.code === 'DISPENSE_REVIEW_CHANGED') return locale === 'zh-CN'
    ? '医嘱、执行任务、过敏风险或库存已变化；本项未发送，请重新核对。'
    : 'The order, task, allergy information or stock changed. This item was not sent; review it again.'
  return getWorkspaceErrorMessage(new ApiClientError(error?.status ?? 409, error?.code ?? '', ''), getWorkspaceMessages(locale))
}
