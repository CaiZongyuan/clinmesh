import { getHisOperation } from '@clinmesh/contracts/his-operations'
import { diseasePackRuntimeBundleSchema } from '@clinmesh/contracts/disease-pack'
import type { ClinMeshDatabase } from '../kernel/index.ts'
import type {
  AgentScopeResolverPort,
  EphemeralHisAuthContext,
  ResolvedPatientScope,
} from '../modules/agent-runtime/index.ts'

export type { ResolvedPatientScope }

interface WorkspaceScope {
  readonly workspaceId: string
  readonly epoch: string
}

const GLOBAL_FHIR_RESOURCE_TYPES = new Set([
  'Organization',
  'Location',
  'Practitioner',
  'PractitionerRole',
  'Medication',
  'InventoryItem',
])

const PATIENT_SCOPED_FHIR_SEARCH_TYPES = new Set([
  'AllergyIntolerance',
  'Condition',
  'Encounter',
  'Task',
  'Account',
  'ChargeItem',
  'Observation',
  'ServiceRequest',
  'Specimen',
  'DiagnosticReport',
  'MedicationRequest',
  'MedicationDispense',
  'MedicationAdministration',
  'Composition',
  'Procedure',
  'ImagingStudy',
])

const ENCOUNTER_SEARCHABLE_FHIR_TYPES = new Set([
  'Condition',
  'ChargeItem',
  'Observation',
  'ServiceRequest',
  'DiagnosticReport',
  'MedicationRequest',
  'MedicationDispense',
  'MedicationAdministration',
  'Composition',
  'Procedure',
  'ImagingStudy',
])

export const BOUND_SESSION_BLOCKED_CROSS_PATIENT_OPS = new Set([
  'inpatient.admission.swap-bed',
  'patient.search',
  'patient.create',
  'doctor.queue.list',
  'inpatient.admission.list',
  'registration.list',
  'registration.synthetic-case.list',
  'registration.synthetic-case.start',
  'registration.synthetic-case.start-inpatient',
  'triage.queue.list',
  'billing.queue.list',
  'pharmacy.queue.list',
  'inpatient.transfer.incoming',
  'inpatient.pharmacy.list',
  'inpatient.referral.list',
])

const LAB_STYLE_REQUEST_OPS = new Set([
  'laboratory-request.cancel',
  'laboratory-request.retry-generation',
  'laboratory-report.acknowledge',
  'laboratory-report.correct',
  'examination-request.cancel',
  'examination-request.retry',
  'examination-report.acknowledge',
  'imaging-request.cancel',
  'imaging-request.retry',
  'imaging-report.acknowledge',
  'imaging-report.correct',
  'pathology-request.cancel',
  'pathology-request.retry',
  'pathology-report.acknowledge',
  'pathology-report.correct',
])

const INSURANCE_OPS = new Set([
  'insurance.get',
  'insurance.preview',
  'insurance.confirm',
  'insurance.cancel',
])

function trimOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function scopeConflict(detail: string): never {
  throw new Error(`AGENT_SCOPE_CONFLICT: ${detail}`)
}

function parseRefId(reference: unknown, expectedType: string): string | null {
  if (typeof reference !== 'string') return null
  const trimmed = reference.trim()
  const prefix = `${expectedType}/`
  if (trimmed.startsWith(prefix)) {
    const id = trimmed.slice(prefix.length).trim()
    return id.length > 0 ? id : null
  }
  return null
}

function lookupOutpatientCaseByCaseId(
  database: ClinMeshDatabase,
  ws: WorkspaceScope,
  caseId: string,
): { caseId: string; encounterId: string; patientId: string } | null {
  const row = database.driver.prepare(`
    SELECT case_id, encounter_id, patient_id
    FROM outpatient_case
    WHERE workspace_id = ? AND epoch = ? AND case_id = ?
  `).get(ws.workspaceId, ws.epoch, caseId) as
    | { case_id: string; encounter_id: string; patient_id: string }
    | undefined
  if (row === undefined) return null
  return {
    caseId: row.case_id,
    encounterId: row.encounter_id,
    patientId: row.patient_id,
  }
}

function lookupOutpatientCaseByEncounterId(
  database: ClinMeshDatabase,
  ws: WorkspaceScope,
  encounterId: string,
): { caseId: string; encounterId: string; patientId: string } | null {
  const row = database.driver.prepare(`
    SELECT case_id, encounter_id, patient_id
    FROM outpatient_case
    WHERE workspace_id = ? AND epoch = ? AND encounter_id = ?
  `).get(ws.workspaceId, ws.epoch, encounterId) as
    | { case_id: string; encounter_id: string; patient_id: string }
    | undefined
  if (row === undefined) return null
  return {
    caseId: row.case_id,
    encounterId: row.encounter_id,
    patientId: row.patient_id,
  }
}

function lookupInpatientAdmission(
  database: ClinMeshDatabase,
  ws: WorkspaceScope,
  admissionId: string,
): { caseId: string; encounterId: string; patientId: string; sourceCaseId: string | null } | null {
  const row = database.driver.prepare(`
    SELECT admission_id, patient_id, source_case_id
    FROM inpatient_admission
    WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
  `).get(ws.workspaceId, ws.epoch, admissionId) as
    | { admission_id: string; patient_id: string; source_case_id: string | null }
    | undefined
  if (row === undefined) return null
  return {
    caseId: row.admission_id,
    encounterId: row.admission_id,
    patientId: row.patient_id,
    sourceCaseId: row.source_case_id,
  }
}

function patientExists(database: ClinMeshDatabase, ws: WorkspaceScope, patientId: string): boolean {
  const fhirRow = database.driver.prepare(`
    SELECT 1 AS present
    FROM fhir_resource
    WHERE workspace_id = ? AND epoch = ? AND resource_type = 'Patient' AND resource_id = ? AND deleted = 0
  `).get(ws.workspaceId, ws.epoch, patientId)
  if (fhirRow !== undefined) return true
  const outRow = database.driver.prepare(`
    SELECT 1 AS present
    FROM outpatient_case
    WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
    LIMIT 1
  `).get(ws.workspaceId, ws.epoch, patientId)
  if (outRow !== undefined) return true
  const inpRow = database.driver.prepare(`
    SELECT 1 AS present
    FROM inpatient_admission
    WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
    LIMIT 1
  `).get(ws.workspaceId, ws.epoch, patientId)
  return inpRow !== undefined
}

function extractFhirResourceScopeFromJson(
  database: ClinMeshDatabase,
  ws: WorkspaceScope,
  resourceType: string,
  resourceId: string,
  rawJson: string,
  depth = 0,
): ResolvedPatientScope | null {
  let parsed: Record<string, unknown>
  try {
    const val = JSON.parse(rawJson) as unknown
    if (val === null || typeof val !== 'object' || Array.isArray(val)) return null
    parsed = val as Record<string, unknown>
  } catch {
    return null
  }

  if (resourceType === 'Patient') {
    return { patientId: resourceId, encounterId: null, caseId: null }
  }

  const readRef = (obj: unknown, type: string): string | null => {
    if (obj === null || obj === undefined) return null
    if (Array.isArray(obj)) {
      for (const item of obj) {
        const found = readRef(item, type)
        if (found !== null) return found
      }
      return null
    }
    if (typeof obj === 'object') {
      return parseRefId((obj as { reference?: unknown }).reference, type)
    }
    return null
  }

  let patientId: string | null =
    readRef(parsed.subject, 'Patient')
    ?? readRef(parsed.patient, 'Patient')
    ?? readRef(parsed.for, 'Patient')
    ?? readRef(parsed.beneficiary, 'Patient')
  let encounterId: string | null =
    resourceType === 'Encounter'
      ? resourceId
      : (readRef(parsed.encounter, 'Encounter') ?? readRef(parsed.context, 'Encounter'))
  let caseId: string | null = null

  if (encounterId !== null) {
    const outCase = lookupOutpatientCaseByEncounterId(database, ws, encounterId)
    if (outCase !== null) {
      caseId = outCase.caseId
      patientId = patientId ?? outCase.patientId
    } else {
      const adm = lookupInpatientAdmission(database, ws, encounterId)
      if (adm !== null) {
        caseId = adm.caseId
        patientId = patientId ?? adm.patientId
      }
    }
  }

  if (patientId === null && resourceType === 'Provenance' && depth < 1 && Array.isArray(parsed.target)) {
    const targetScopes: ResolvedPatientScope[] = []
    for (const entry of parsed.target) {
      const ref = typeof entry === 'object' && entry !== null ? (entry as { reference?: unknown }).reference : null
      if (typeof ref !== 'string') return null
      const match = /^([A-Z][A-Za-z]+)\/([A-Za-z0-9._-]+)$/.exec(ref.trim())
      if (match === null) return null
      const [, tType, tId] = match
      if (tType === undefined || tId === undefined) return null
      const sub = lookupFhirResourceOwnership(database, ws, tType, tId, undefined, depth + 1)
      if (sub === null || sub.patientId === null) return null
      targetScopes.push(sub)
    }
    if (targetScopes.length === 0) return null
    const firstPatient = targetScopes[0]!.patientId
    if (targetScopes.some(s => s.patientId !== firstPatient)) return null
    const encIds = new Set(targetScopes.map(s => s.encounterId).filter((id): id is string => id !== null))
    return {
      patientId: firstPatient,
      encounterId: encIds.size === 1 ? [...encIds][0]! : null,
      caseId: null,
    }
  }

  if (patientId === null && encounterId === null) {
    return null
  }
  return { patientId, encounterId, caseId }
}

function lookupFhirResourceOwnership(
  database: ClinMeshDatabase,
  ws: WorkspaceScope,
  resourceType: string,
  resourceId: string,
  versionId?: string,
  depth = 0,
): ResolvedPatientScope | null {
  if (resourceType === 'Patient') {
    if (!patientExists(database, ws, resourceId)) return null
    return { patientId: resourceId, encounterId: null, caseId: null }
  }
  if (resourceType === 'Encounter') {
    const outCase = lookupOutpatientCaseByEncounterId(database, ws, resourceId)
    if (outCase !== null) return outCase
    const adm = lookupInpatientAdmission(database, ws, resourceId)
    if (adm !== null) return { patientId: adm.patientId, encounterId: adm.encounterId, caseId: adm.caseId }
  }

  let row: { content_json: string } | undefined
  if (versionId !== undefined) {
    const parsedVersion = Number.parseInt(versionId, 10)
    if (Number.isInteger(parsedVersion) && parsedVersion > 0) {
      row = database.driver.prepare(`
        SELECT content_json
        FROM fhir_history
        WHERE workspace_id = ? AND epoch = ? AND resource_type = ? AND resource_id = ? AND version_id = ?
      `).get(ws.workspaceId, ws.epoch, resourceType, resourceId, parsedVersion) as { content_json: string } | undefined
    }
  } else {
    row = database.driver.prepare(`
      SELECT content_json
      FROM fhir_resource
      WHERE workspace_id = ? AND epoch = ? AND resource_type = ? AND resource_id = ?
    `).get(ws.workspaceId, ws.epoch, resourceType, resourceId) as { content_json: string } | undefined
    if (row === undefined) {
      row = database.driver.prepare(`
        SELECT content_json
        FROM fhir_history
        WHERE workspace_id = ? AND epoch = ? AND resource_type = ? AND resource_id = ?
        ORDER BY version_id DESC
        LIMIT 1
      `).get(ws.workspaceId, ws.epoch, resourceType, resourceId) as { content_json: string } | undefined
    }
  }
  if (row === undefined) return null
  return extractFhirResourceScopeFromJson(database, ws, resourceType, resourceId, row.content_json, depth)
}

/**
 * Authoritatively resolves and validates a clinician session's `(patientId, encounterId, caseId)`
 * binding against SQLite on session creation. Backfills missing tuple fields from authoritative
 * outpatient/inpatient records and fails closed on non-existent or conflicting combinations.
 */
export function resolveAuthoritativeSessionScope(
  database: ClinMeshDatabase,
  input: {
    workspaceId: string
    epoch: string
    patientId: string | null
    encounterId: string | null
    caseId: string | null
  },
): ResolvedPatientScope {
  const ws: WorkspaceScope = { workspaceId: input.workspaceId, epoch: input.epoch }
  const reqPatientId = trimOrNull(input.patientId)
  const reqEncounterId = trimOrNull(input.encounterId)
  const reqCaseId = trimOrNull(input.caseId)

  if (reqPatientId === null && reqEncounterId === null && reqCaseId === null) {
    return { patientId: null, encounterId: null, caseId: null }
  }

  if (reqCaseId !== null) {
    const outCase = lookupOutpatientCaseByCaseId(database, ws, reqCaseId)
    if (outCase !== null) {
      if (reqEncounterId !== null && reqEncounterId !== outCase.encounterId) {
        throw new Error(`会话作用域冲突：caseId=${reqCaseId} 对应的 encounterId 为 ${outCase.encounterId}，与传入的 ${reqEncounterId} 不一致。`)
      }
      if (reqPatientId !== null && reqPatientId !== outCase.patientId) {
        throw new Error(`会话作用域冲突：caseId=${reqCaseId} 对应的 patientId 为 ${outCase.patientId}，与传入的 ${reqPatientId} 不一致。`)
      }
      return outCase
    }

    const admission = lookupInpatientAdmission(database, ws, reqCaseId)
    if (admission !== null) {
      if (reqEncounterId !== null && reqEncounterId !== admission.encounterId) {
        throw new Error(`会话作用域冲突：住院单 ${reqCaseId} 对应的 encounterId 为 ${admission.encounterId}，与传入的 ${reqEncounterId} 不一致。`)
      }
      if (reqPatientId !== null && reqPatientId !== admission.patientId) {
        throw new Error(`会话作用域冲突：住院单 ${reqCaseId} 对应的 patientId 为 ${admission.patientId}，与传入的 ${reqPatientId} 不一致。`)
      }
      return {
        patientId: admission.patientId,
        encounterId: admission.encounterId,
        caseId: admission.caseId,
      }
    }

    throw new Error(`会话作用域无效：未找到对应的病例或住院单（caseId=${reqCaseId}）。`)
  }

  if (reqEncounterId !== null) {
    const outCase = lookupOutpatientCaseByEncounterId(database, ws, reqEncounterId)
    if (outCase !== null) {
      if (reqPatientId !== null && reqPatientId !== outCase.patientId) {
        throw new Error(`会话作用域冲突：encounterId=${reqEncounterId} 对应的 patientId 为 ${outCase.patientId}，与传入的 ${reqPatientId} 不一致。`)
      }
      return outCase
    }

    const admission = lookupInpatientAdmission(database, ws, reqEncounterId)
    if (admission !== null) {
      if (reqPatientId !== null && reqPatientId !== admission.patientId) {
        throw new Error(`会话作用域冲突：住院单 ${reqEncounterId} 对应的 patientId 为 ${admission.patientId}，与传入的 ${reqPatientId} 不一致。`)
      }
      return {
        patientId: admission.patientId,
        encounterId: admission.encounterId,
        caseId: admission.caseId,
      }
    }

    const fhirEnc = lookupFhirResourceOwnership(database, ws, 'Encounter', reqEncounterId)
    if (fhirEnc !== null && fhirEnc.patientId !== null) {
      if (reqPatientId !== null && reqPatientId !== fhirEnc.patientId) {
        throw new Error(`会话作用域冲突：encounterId=${reqEncounterId} 对应的 patientId 为 ${fhirEnc.patientId}，与传入的 ${reqPatientId} 不一致。`)
      }
      return {
        patientId: fhirEnc.patientId,
        encounterId: reqEncounterId,
        caseId: fhirEnc.caseId,
      }
    }

    throw new Error(`会话作用域无效：未找到对应的就诊记录（encounterId=${reqEncounterId}）。`)
  }

  // Only patientId was supplied
  if (!patientExists(database, ws, reqPatientId!)) {
    throw new Error(`会话作用域无效：未找到对应的患者记录（patientId=${reqPatientId}）。`)
  }
  return {
    patientId: reqPatientId,
    encounterId: null,
    caseId: null,
  }
}

function enrichBoundScope(
  database: ClinMeshDatabase | undefined,
  auth: EphemeralHisAuthContext,
): ResolvedPatientScope {
  const initial: ResolvedPatientScope = {
    patientId: trimOrNull(auth.patientId ?? null),
    encounterId: trimOrNull(auth.encounterId),
    caseId: trimOrNull(auth.caseId),
  }
  if (database === undefined) return initial
  if (initial.patientId !== null && initial.encounterId !== null && initial.caseId !== null) {
    return initial
  }
  if (initial.patientId === null && initial.encounterId === null && initial.caseId === null) {
    return initial
  }
  try {
    return resolveAuthoritativeSessionScope(database, {
      workspaceId: auth.workspaceId,
      epoch: auth.epoch,
      ...initial,
    })
  } catch {
    return initial
  }
}

function assertTargetMatchesBoundScope(
  bound: ResolvedPatientScope,
  target: ResolvedPatientScope | null,
  label: string,
  options: { allowPatientOnlyMatch?: boolean } = {},
): void {
  if (target === null) {
    scopeConflict(`当前会话已绑定患者作用域，无法验证目标资源（${label}）归属当前患者，已按安全策略拦截。`)
  }
  if (bound.patientId !== null) {
    if (target.patientId === null || target.patientId !== bound.patientId) {
      scopeConflict(`当前会话已绑定患者（patientId=${bound.patientId}），禁止跨患者访问 ${label}（patientId=${target.patientId ?? 'unknown'}）。`)
    }
  }
  if (bound.encounterId !== null) {
    if (target.encounterId !== null) {
      if (target.encounterId !== bound.encounterId) {
        scopeConflict(`当前会话已绑定就诊（encounterId=${bound.encounterId}），禁止跨就诊访问 ${label}（encounterId=${target.encounterId}）。`)
      }
    } else if (!options.allowPatientOnlyMatch) {
      scopeConflict(`当前会话已绑定就诊（encounterId=${bound.encounterId}），无法确认 ${label} 归属当前就诊，已按安全策略拦截。`)
    }
  }
  if (bound.caseId !== null && target.caseId !== null && target.caseId !== bound.caseId) {
    scopeConflict(`当前会话已绑定病例（caseId=${bound.caseId}），禁止跨病例访问 ${label}（caseId=${target.caseId}）。`)
  }
}

function resolveCaseOrAdmissionScope(
  database: ClinMeshDatabase,
  ws: WorkspaceScope,
  id: string,
): ResolvedPatientScope | null {
  const outCase = lookupOutpatientCaseByCaseId(database, ws, id)
  if (outCase !== null) return outCase
  const adm = lookupInpatientAdmission(database, ws, id)
  if (adm !== null) return { patientId: adm.patientId, encounterId: adm.encounterId, caseId: adm.caseId }
  return null
}

function lookupChargeRecordScope(
  database: ClinMeshDatabase,
  ws: WorkspaceScope,
  chargeItemId: string,
): ResolvedPatientScope | null {
  const row = database.driver.prepare(`
    SELECT case_id
    FROM charge_record
    WHERE workspace_id = ? AND epoch = ? AND charge_item_id = ?
  `).get(ws.workspaceId, ws.epoch, chargeItemId) as { case_id: string } | undefined
  if (row === undefined) return null
  return resolveCaseOrAdmissionScope(database, ws, row.case_id)
}

function lookupCollectionTransactionScope(
  database: ClinMeshDatabase,
  ws: WorkspaceScope,
  paymentId: string,
): ResolvedPatientScope | null {
  const row = database.driver.prepare(`
    SELECT owner_kind, owner_id, patient_id, encounter_id
    FROM collection_transaction
    WHERE workspace_id = ? AND epoch = ? AND payment_id = ?
  `).get(ws.workspaceId, ws.epoch, paymentId) as
    | { owner_kind: string; owner_id: string; patient_id: string; encounter_id: string }
    | undefined
  if (row !== undefined) {
    const outCase = lookupOutpatientCaseByCaseId(database, ws, row.owner_id)
      ?? lookupOutpatientCaseByEncounterId(database, ws, row.encounter_id)
    if (outCase !== null) return outCase
    const adm = lookupInpatientAdmission(database, ws, row.owner_id)
      ?? lookupInpatientAdmission(database, ws, row.encounter_id)
    if (adm !== null) return { patientId: adm.patientId, encounterId: adm.encounterId, caseId: adm.caseId }
    return {
      patientId: row.patient_id,
      encounterId: row.encounter_id,
      caseId: row.owner_id,
    }
  }
  const alloc = database.driver.prepare(`
    SELECT case_id
    FROM outpatient_payment_allocation
    WHERE workspace_id = ? AND epoch = ? AND payment_id = ?
    LIMIT 1
  `).get(ws.workspaceId, ws.epoch, paymentId) as { case_id: string } | undefined
  if (alloc !== undefined) {
    return lookupOutpatientCaseByCaseId(database, ws, alloc.case_id)
  }
  return null
}

function assertSubResourceOwnership(
  database: ClinMeshDatabase | undefined,
  auth: EphemeralHisAuthContext,
  bound: ResolvedPatientScope,
  operationId: string,
  input: Record<string, unknown>,
): void {
  const ws: WorkspaceScope = { workspaceId: auth.workspaceId, epoch: auth.epoch }

  const requireDb = (): ClinMeshDatabase => {
    if (database === undefined) {
      scopeConflict(`当前会话已绑定患者作用域，无法在无数据库上下文时验证子资源操作 ${operationId} 的归属。`)
    }
    return database
  }

  // 0. doctor.completed-cases.list (optional patientId -> must strictly match bound patient)
  if (operationId === 'doctor.completed-cases.list') {
    const requestedPatientId = trimOrNull(input.patientId)
    if (requestedPatientId === null || bound.patientId === null || requestedPatientId !== bound.patientId) {
      scopeConflict(`当前会话已绑定患者作用域（patientId=${bound.patientId ?? 'unknown'}），doctor.completed-cases.list 必须显式限定当前患者 patientId。`)
    }
    return
  }

  // 1. prescription.withdraw
  if (operationId === 'prescription.withdraw') {
    const prescriptionId = trimOrNull(input.prescriptionId)
    if (prescriptionId === null) scopeConflict('prescription.withdraw 缺少 prescriptionId。')
    const db = requireDb()
    const row = db.driver.prepare(`
      SELECT case_id FROM prescription
      WHERE workspace_id = ? AND epoch = ? AND prescription_id = ?
    `).get(ws.workspaceId, ws.epoch, prescriptionId) as { case_id: string } | undefined
    const target = row === undefined ? null : lookupOutpatientCaseByCaseId(db, ws, row.case_id)
    assertTargetMatchesBoundScope(bound, target, `prescriptionId=${prescriptionId}`)
    return
  }

  // 2. service.complete
  if (operationId === 'service.complete') {
    const serviceRequestId = trimOrNull(input.serviceRequestId)
    if (serviceRequestId === null) scopeConflict('service.complete 缺少 serviceRequestId。')
    const db = requireDb()
    const labRow = db.driver.prepare(`
      SELECT case_id FROM laboratory_request
      WHERE workspace_id = ? AND epoch = ? AND service_request_id = ?
      LIMIT 1
    `).get(ws.workspaceId, ws.epoch, serviceRequestId) as { case_id: string } | undefined
    let target: ResolvedPatientScope | null = labRow === undefined
      ? null
      : resolveCaseOrAdmissionScope(db, ws, labRow.case_id)
    if (target === null) {
      const caseRow = db.driver.prepare(`
        SELECT case_id, encounter_id, patient_id FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND service_request_id = ?
        LIMIT 1
      `).get(ws.workspaceId, ws.epoch, serviceRequestId) as
        | { case_id: string; encounter_id: string; patient_id: string }
        | undefined
      if (caseRow !== undefined) {
        target = { caseId: caseRow.case_id, encounterId: caseRow.encounter_id, patientId: caseRow.patient_id }
      }
    }
    if (target === null) {
      target = lookupFhirResourceOwnership(db, ws, 'ServiceRequest', serviceRequestId)
    }
    assertTargetMatchesBoundScope(bound, target, `serviceRequestId=${serviceRequestId}`)
    return
  }

  // 3-17. 15 lab / exam / imaging / pathology cancel/retry/acknowledge/correct ops
  if (LAB_STYLE_REQUEST_OPS.has(operationId)) {
    const requestId = trimOrNull(input.requestId)
    if (requestId === null) scopeConflict(`${operationId} 缺少 requestId。`)
    const db = requireDb()
    const row = db.driver.prepare(`
      SELECT case_id, diagnostic_report_id
      FROM laboratory_request
      WHERE workspace_id = ? AND epoch = ? AND request_id = ?
    `).get(ws.workspaceId, ws.epoch, requestId) as
      | { case_id: string; diagnostic_report_id: string | null }
      | undefined
    const target = row === undefined ? null : resolveCaseOrAdmissionScope(db, ws, row.case_id)
    assertTargetMatchesBoundScope(bound, target, `requestId=${requestId}`)
    const diagnosticReportId = trimOrNull(input.diagnosticReportId)
    if (diagnosticReportId !== null) {
      const reportTarget = lookupFhirResourceOwnership(db, ws, 'DiagnosticReport', diagnosticReportId)
      if (reportTarget !== null) {
        assertTargetMatchesBoundScope(bound, reportTarget, `diagnosticReportId=${diagnosticReportId}`)
      } else if (row?.diagnostic_report_id !== diagnosticReportId) {
        scopeConflict(`diagnosticReportId=${diagnosticReportId} 未匹配当前患者或申请单。`)
      }
    }
    return
  }

  // 18. payment.confirm
  if (operationId === 'payment.confirm') {
    const previewId = trimOrNull(input.previewId)
    const chargeItemId = trimOrNull(input.chargeItemId)
    if (previewId === null || chargeItemId === null) scopeConflict('payment.confirm 缺少 previewId 或 chargeItemId。')
    const db = requireDb()
    const previewRow = db.driver.prepare(`
      SELECT case_id FROM payment_preview
      WHERE workspace_id = ? AND epoch = ? AND preview_id = ?
    `).get(ws.workspaceId, ws.epoch, previewId) as { case_id: string } | undefined
    assertTargetMatchesBoundScope(
      bound,
      previewRow === undefined ? null : lookupOutpatientCaseByCaseId(db, ws, previewRow.case_id),
      `previewId=${previewId}`,
    )
    assertTargetMatchesBoundScope(
      bound,
      lookupChargeRecordScope(db, ws, chargeItemId),
      `chargeItemId=${chargeItemId}`,
    )
    return
  }

  // 19. payment.recover
  if (operationId === 'payment.recover') {
    const paymentId = trimOrNull(input.paymentId)
    const chargeItemId = trimOrNull(input.chargeItemId)
    if (paymentId === null || chargeItemId === null) scopeConflict('payment.recover 缺少 paymentId 或 chargeItemId。')
    const db = requireDb()
    assertTargetMatchesBoundScope(
      bound,
      lookupCollectionTransactionScope(db, ws, paymentId),
      `paymentId=${paymentId}`,
    )
    assertTargetMatchesBoundScope(
      bound,
      lookupChargeRecordScope(db, ws, chargeItemId),
      `chargeItemId=${chargeItemId}`,
    )
    return
  }

  // 20. payment.multi-charge.confirm
  if (operationId === 'payment.multi-charge.confirm') {
    const previewId = trimOrNull(input.previewId)
    if (previewId === null) scopeConflict('payment.multi-charge.confirm 缺少 previewId。')
    const db = requireDb()
    const previewRow = db.driver.prepare(`
      SELECT case_id, patient_id, encounter_id
      FROM multi_charge_payment_preview
      WHERE workspace_id = ? AND epoch = ? AND preview_id = ?
    `).get(ws.workspaceId, ws.epoch, previewId) as
      | { case_id: string; patient_id: string; encounter_id: string }
      | undefined
    assertTargetMatchesBoundScope(
      bound,
      previewRow === undefined
        ? null
        : { caseId: previewRow.case_id, patientId: previewRow.patient_id, encounterId: previewRow.encounter_id },
      `previewId=${previewId}`,
    )
    const charges = Array.isArray(input.charges) ? input.charges : []
    for (const item of charges) {
      const cid = typeof item === 'object' && item !== null
        ? trimOrNull((item as { chargeItemId?: unknown }).chargeItemId)
        : null
      if (cid === null) scopeConflict('payment.multi-charge.confirm 包含无效 chargeItemId。')
      assertTargetMatchesBoundScope(bound, lookupChargeRecordScope(db, ws, cid), `chargeItemId=${cid}`)
    }
    return
  }

  // 21. payment.multi-charge.recover
  if (operationId === 'payment.multi-charge.recover') {
    const paymentId = trimOrNull(input.paymentId)
    if (paymentId === null) scopeConflict('payment.multi-charge.recover 缺少 paymentId。')
    const db = requireDb()
    assertTargetMatchesBoundScope(
      bound,
      lookupCollectionTransactionScope(db, ws, paymentId),
      `paymentId=${paymentId}`,
    )
    const charges = Array.isArray(input.charges) ? input.charges : []
    for (const item of charges) {
      const cid = typeof item === 'object' && item !== null
        ? trimOrNull((item as { chargeItemId?: unknown }).chargeItemId)
        : null
      if (cid === null) scopeConflict('payment.multi-charge.recover 包含无效 chargeItemId。')
      assertTargetMatchesBoundScope(bound, lookupChargeRecordScope(db, ws, cid), `chargeItemId=${cid}`)
    }
    return
  }

  // 22-25. insurance.get / preview / confirm / cancel
  if (INSURANCE_OPS.has(operationId)) {
    const kind = trimOrNull(input.kind)
    const id = trimOrNull(input.id)
    if (kind === null || id === null) scopeConflict(`${operationId} 缺少 kind 或 id。`)
    const db = requireDb()
    let target: ResolvedPatientScope | null = null
    if (kind === 'outpatient') {
      target = lookupOutpatientCaseByCaseId(db, ws, id)
    } else if (kind === 'inpatient') {
      const adm = lookupInpatientAdmission(db, ws, id)
      target = adm === null ? null : { patientId: adm.patientId, encounterId: adm.encounterId, caseId: adm.caseId }
    }
    assertTargetMatchesBoundScope(bound, target, `insurance(${kind}/${id})`)
    if (operationId === 'insurance.cancel') {
      const settlementId = trimOrNull(input.settlementId)
      if (settlementId !== null) {
        const ev = db.driver.prepare(`
          SELECT patient_id, target_kind, target_id
          FROM insurance_event
          WHERE workspace_id = ? AND epoch = ? AND event_id = ?
        `).get(ws.workspaceId, ws.epoch, settlementId) as
          | { patient_id: string; target_kind: string; target_id: string }
          | undefined
        if (ev === undefined || ev.target_kind !== kind || ev.target_id !== id) {
          scopeConflict(`insurance.cancel settlementId=${settlementId} 与当前患者目标不匹配。`)
        }
        if (bound.patientId !== null && ev.patient_id !== bound.patientId) {
          scopeConflict(`insurance.cancel settlementId=${settlementId} 归属其他患者。`)
        }
      }
    }
    return
  }

  // 26-27. refund.allocation.preview / refund.preview
  if (operationId === 'refund.allocation.preview' || operationId === 'refund.preview') {
    const paymentId = trimOrNull(input.paymentId)
    const chargeItemId = trimOrNull(input.chargeItemId)
    if (paymentId === null || chargeItemId === null) scopeConflict(`${operationId} 缺少 paymentId 或 chargeItemId。`)
    const db = requireDb()
    assertTargetMatchesBoundScope(
      bound,
      lookupCollectionTransactionScope(db, ws, paymentId),
      `paymentId=${paymentId}`,
    )
    assertTargetMatchesBoundScope(
      bound,
      lookupChargeRecordScope(db, ws, chargeItemId),
      `chargeItemId=${chargeItemId}`,
    )
    return
  }

  // 28. refund.confirm
  if (operationId === 'refund.confirm') {
    const previewId = trimOrNull(input.previewId)
    const chargeItemId = trimOrNull(input.chargeItemId)
    if (previewId === null || chargeItemId === null) scopeConflict('refund.confirm 缺少 previewId 或 chargeItemId。')
    const db = requireDb()
    const previewRow = db.driver.prepare(`
      SELECT payment_id, charge_item_id
      FROM outpatient_refund_preview
      WHERE workspace_id = ? AND epoch = ? AND preview_id = ?
    `).get(ws.workspaceId, ws.epoch, previewId) as
      | { payment_id: string; charge_item_id: string }
      | undefined
    if (previewRow === undefined) {
      scopeConflict(`refund.confirm previewId=${previewId} 不存在或无权访问。`)
    }
    assertTargetMatchesBoundScope(
      bound,
      lookupCollectionTransactionScope(db, ws, previewRow.payment_id),
      `refundPreview(${previewId}).paymentId=${previewRow.payment_id}`,
    )
    assertTargetMatchesBoundScope(
      bound,
      lookupChargeRecordScope(db, ws, previewRow.charge_item_id),
      `refundPreview(${previewId}).chargeItemId=${previewRow.charge_item_id}`,
    )
    assertTargetMatchesBoundScope(
      bound,
      lookupChargeRecordScope(db, ws, chargeItemId),
      `chargeItemId=${chargeItemId}`,
    )
    return
  }

  // 29. refund.recover
  if (operationId === 'refund.recover') {
    const refundId = trimOrNull(input.refundId)
    const chargeItemId = trimOrNull(input.chargeItemId)
    if (refundId === null || chargeItemId === null) scopeConflict('refund.recover 缺少 refundId 或 chargeItemId。')
    const db = requireDb()
    const refundRow = db.driver.prepare(`
      SELECT owner_kind, owner_id, source_kind, source_id
      FROM refund_transaction
      WHERE workspace_id = ? AND epoch = ? AND refund_id = ?
    `).get(ws.workspaceId, ws.epoch, refundId) as
      | { owner_kind: string; owner_id: string; source_kind: string; source_id: string }
      | undefined
    if (refundRow === undefined) {
      scopeConflict(`refund.recover refundId=${refundId} 不存在或无权访问。`)
    }
    const ownerTarget = resolveCaseOrAdmissionScope(db, ws, refundRow.owner_id)
      ?? lookupCollectionTransactionScope(db, ws, refundRow.source_id)
    assertTargetMatchesBoundScope(bound, ownerTarget, `refundId=${refundId}`)
    assertTargetMatchesBoundScope(
      bound,
      lookupChargeRecordScope(db, ws, chargeItemId),
      `chargeItemId=${chargeItemId}`,
    )
    return
  }

  // 30-32. fhir.resource.read / vread / history
  if (
    operationId === 'fhir.resource.read'
    || operationId === 'fhir.resource.vread'
    || operationId === 'fhir.resource.history'
  ) {
    const resourceType = trimOrNull(input.resourceType)
    const resourceId = trimOrNull(input.resourceId)
    if (resourceType === null || resourceId === null) {
      scopeConflict(`${operationId} 缺少 resourceType 或 resourceId。`)
    }
    if (GLOBAL_FHIR_RESOURCE_TYPES.has(resourceType)) {
      return
    }
    const db = requireDb()
    const versionId = operationId === 'fhir.resource.vread' ? (trimOrNull(input.versionId) ?? undefined) : undefined
    const target = lookupFhirResourceOwnership(db, ws, resourceType, resourceId, versionId)
    assertTargetMatchesBoundScope(bound, target, `${resourceType}/${resourceId}`, {
      allowPatientOnlyMatch: true,
    })
    return
  }

  // 33. fhir.resource.search
  if (operationId === 'fhir.resource.search') {
    const resourceType = trimOrNull(input.resourceType)
    if (resourceType === null) scopeConflict('fhir.resource.search 缺少 resourceType。')
    if (GLOBAL_FHIR_RESOURCE_TYPES.has(resourceType)) {
      return
    }
    if (!PATIENT_SCOPED_FHIR_SEARCH_TYPES.has(resourceType)) {
      scopeConflict(`当前会话已绑定患者作用域，禁止通过 fhir.resource.search 检索无患者范围约束的资源类型 ${resourceType}。`)
    }
    const rawParams = input.parameters
    if (rawParams === null || rawParams === undefined || typeof rawParams !== 'object' || Array.isArray(rawParams)) {
      scopeConflict(`当前会话已绑定患者作用域，fhir.resource.search(${resourceType}) 必须显式限定当前患者或当前就诊。`)
    }
    const params = rawParams as Record<string, unknown>

    const extractStrictSingleRef = (rawVal: unknown, refType: string, paramName: string): string | null => {
      if (rawVal === undefined || rawVal === null) return null
      const list = Array.isArray(rawVal) ? rawVal : [rawVal]
      if (list.length !== 1) {
        scopeConflict(`当前会话已绑定患者作用域，fhir.resource.search 参数 ${paramName} 不允许传递多值。`)
      }
      const item = list[0]
      if (typeof item !== 'string') {
        scopeConflict(`fhir.resource.search 参数 ${paramName} 必须为字符串。`)
      }
      const trimmed = item.trim()
      if (trimmed.length === 0 || trimmed.includes(',')) {
        scopeConflict(`当前会话已绑定患者作用域，fhir.resource.search 参数 ${paramName} 禁止使用逗号多目标检索。`)
      }
      if (trimmed.includes('/')) {
        const parsed = parseRefId(trimmed, refType)
        if (parsed === null) {
          scopeConflict(`fhir.resource.search 参数 ${paramName}=${trimmed} 格式无效。`)
        }
        return parsed
      }
      return trimmed
    }

    const searchedPatientId = extractStrictSingleRef(params.patient, 'Patient', 'patient')
    const searchedEncounterId = extractStrictSingleRef(params.encounter, 'Encounter', 'encounter')

    if (searchedPatientId !== null) {
      if (bound.patientId === null || searchedPatientId !== bound.patientId) {
        scopeConflict(`当前会话已绑定患者（patientId=${bound.patientId ?? 'unknown'}），禁止检索 patient=${searchedPatientId}。`)
      }
    }
    if (searchedEncounterId !== null) {
      if (!ENCOUNTER_SEARCHABLE_FHIR_TYPES.has(resourceType)) {
        scopeConflict(`fhir.resource.search(${resourceType}) 不支持按 encounter 参数限定患者作用域。`)
      }
      if (bound.encounterId !== null) {
        if (searchedEncounterId !== bound.encounterId) {
          scopeConflict(`当前会话已绑定就诊（encounterId=${bound.encounterId}），禁止检索 encounter=${searchedEncounterId}。`)
        }
      } else {
        const db = requireDb()
        const encTarget = lookupFhirResourceOwnership(db, ws, 'Encounter', searchedEncounterId)
        assertTargetMatchesBoundScope(bound, encTarget, `encounter=${searchedEncounterId}`)
      }
    }

    if (searchedPatientId === null && searchedEncounterId === null) {
      scopeConflict(`当前会话已绑定患者作用域，fhir.resource.search(${resourceType}) 必须限定 patient=${bound.patientId ?? ''} 或当前 encounter。`)
    }
    return
  }

  // 34. command.receipt.get
  if (operationId === 'command.receipt.get') {
    const targetOpId = trimOrNull(input.operationId)
    const idempotencyKey = trimOrNull(input.idempotencyKey)
    if (targetOpId === null || idempotencyKey === null) {
      scopeConflict('command.receipt.get 缺少 operationId 或 idempotencyKey。')
    }
    const db = requireDb()
    let commandOp = targetOpId
    try {
      const opDef = getHisOperation(targetOpId === 'synthetic-case.authored-pack.prepare' ? 'admin.authored-case-pack.prepare' : targetOpId)
      commandOp = opDef.commandOperation ?? opDef.id
    } catch {
      // Keep raw operationId for lookup
    }
    const candidatePairs: Array<[string, string]> = [[commandOp, idempotencyKey]]
    if (targetOpId === 'encounter.consultation.ask') {
      candidatePairs.push(['consultation.doctor-turn.append', `${idempotencyKey}:doctor-turn`])
    } else if (targetOpId === 'encounter.consultation.reply.retry') {
      candidatePairs.push(['consultation.reply.accept', idempotencyKey])
    }

    let matchedRow: { actor_id: string; operation: string; idempotency_key: string; response_json: string | null } | undefined
    for (const [opName, key] of candidatePairs) {
      const sql = auth.actorId
        ? `SELECT actor_id, operation, idempotency_key, response_json
           FROM command_receipt
           WHERE workspace_id = ? AND epoch = ? AND actor_id = ? AND operation = ? AND idempotency_key = ?
           LIMIT 1`
        : `SELECT actor_id, operation, idempotency_key, response_json
           FROM command_receipt
           WHERE workspace_id = ? AND epoch = ? AND operation = ? AND idempotency_key = ?
           LIMIT 1`
      const args = auth.actorId
        ? [ws.workspaceId, ws.epoch, auth.actorId, opName, key]
        : [ws.workspaceId, ws.epoch, opName, key]
      const row = db.driver.prepare(sql).get(...args) as
        | { actor_id: string; operation: string; idempotency_key: string; response_json: string | null }
        | undefined
      if (row !== undefined) {
        matchedRow = row
        break
      }
    }

    if (matchedRow === undefined) {
      scopeConflict(`当前会话已绑定患者作用域，无法验证回执（${targetOpId} / ${idempotencyKey}）归属当前患者，已按安全策略拦截。`)
    }

    const effects = db.driver.prepare(`
      SELECT kind, reference
      FROM command_effect
      WHERE workspace_id = ? AND epoch = ? AND actor_id = ? AND operation = ? AND idempotency_key = ?
    `).all(ws.workspaceId, ws.epoch, matchedRow.actor_id, matchedRow.operation, matchedRow.idempotency_key) as Array<{
      kind: string
      reference: string
    }>

    let verifiedOwnMatch = false
    for (const effect of effects) {
      const refMatch = /^([A-Z][A-Za-z]+)\/([A-Za-z0-9._-]+)$/.exec(effect.reference.trim())
      if (refMatch === null) continue
      const [, refType, refId] = refMatch
      if (refType === undefined || refId === undefined || GLOBAL_FHIR_RESOURCE_TYPES.has(refType)) continue
      const refScope = lookupFhirResourceOwnership(db, ws, refType, refId)
      if (refScope !== null) {
        assertTargetMatchesBoundScope(bound, refScope, `command_effect(${effect.reference})`, {
          allowPatientOnlyMatch: true,
        })
        verifiedOwnMatch = true
      }
    }

    if (matchedRow.response_json !== null) {
      try {
        const parsed = JSON.parse(matchedRow.response_json) as unknown
        if (targetOpId === 'doctor.case.consultation-clues.record' || targetOpId === 'doctor.case.disease-pack-preloads.dismiss') {
          const data = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>).data
            : undefined
          const bundle = diseasePackRuntimeBundleSchema.safeParse(data)
          if (!bundle.success || bundle.data.subjectKind !== 'outpatient') {
            scopeConflict(`回执 ${targetOpId} 缺少有效的门诊专病运行态归属，禁止在绑定会话中读取。`)
          }
          assertTargetMatchesBoundScope(
            bound,
            lookupOutpatientCaseByCaseId(db, ws, bundle.data.subjectId),
            `command_receipt(${targetOpId}/${bundle.data.subjectId})`,
          )
          verifiedOwnMatch = true
        }
        const visit = (val: unknown, depth: number): void => {
          if (depth > 5 || val === null || val === undefined || typeof val !== 'object') return
          if (Array.isArray(val)) {
            for (const item of val) visit(item, depth + 1)
            return
          }
          const rec = val as Record<string, unknown>
          const checkField = (field: string, expected: string | null) => {
            const v = trimOrNull(rec[field])
            if (v === null) return
            if (expected !== null) {
              if (v !== expected) {
                scopeConflict(`回执 ${targetOpId} 包含其他患者字段 ${field}=${v}，禁止在当前绑定会话中读取。`)
              }
              verifiedOwnMatch = true
            }
          }
          checkField('patientId', bound.patientId)
          checkField('encounterId', bound.encounterId)
          checkField('admissionId', bound.encounterId ?? bound.caseId)
          checkField('caseId', bound.caseId)
          checkField('outpatientCaseId', bound.caseId)
          if (typeof rec.patient === 'object' && rec.patient !== null) {
            const pid = trimOrNull((rec.patient as { id?: unknown }).id)
            if (pid !== null && bound.patientId !== null) {
              if (pid !== bound.patientId) {
                scopeConflict(`回执 ${targetOpId} 归属其他患者 patient.id=${pid}。`)
              }
              verifiedOwnMatch = true
            }
          }
          if (typeof rec.encounter === 'object' && rec.encounter !== null) {
            const eid = trimOrNull((rec.encounter as { id?: unknown }).id)
            if (eid !== null && bound.encounterId !== null) {
              if (eid !== bound.encounterId) {
                scopeConflict(`回执 ${targetOpId} 归属其他就诊 encounter.id=${eid}。`)
              }
              verifiedOwnMatch = true
            }
          }
          for (const child of Object.values(rec)) {
            if (typeof child === 'object' && child !== null) visit(child, depth + 1)
          }
        }
        visit(parsed, 0)
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('AGENT_SCOPE_CONFLICT:')) throw error
      }
    }

    if (!verifiedOwnMatch) {
      scopeConflict(`当前会话已绑定患者作用域，无法确认回执（${targetOpId}）归属当前患者，已按安全策略拦截。`)
    }
  }
}

export function assertBoundPatientScopeForOperation(
  database: ClinMeshDatabase | undefined,
  auth: EphemeralHisAuthContext,
  operationId: string | undefined,
  rawArgs: unknown,
): void {
  const isBound =
    trimOrNull(auth.patientId ?? null) !== null
    || trimOrNull(auth.encounterId) !== null
    || trimOrNull(auth.caseId) !== null
  if (!isBound) return

  if (operationId !== undefined && BOUND_SESSION_BLOCKED_CROSS_PATIENT_OPS.has(operationId)) {
    scopeConflict(`当前会话已绑定单一患者作用域，禁止调用跨患者操作 ${operationId}。`)
  }

  const bound = enrichBoundScope(database, auth)
  const ws: WorkspaceScope = { workspaceId: auth.workspaceId, epoch: auth.epoch }

  const inspectRecord = (record: Record<string, unknown>, depth: number): void => {
    if (depth > 3) return

    const otherAdm = trimOrNull(record.otherAdmissionId)
    if (otherAdm !== null) {
      scopeConflict(`当前会话已绑定单一患者作用域，禁止操作跨患者字段 otherAdmissionId=${otherAdm}。`)
    }

    const checkPatientId = trimOrNull(record.patientId)
    if (checkPatientId !== null) {
      if (bound.patientId === null) {
        scopeConflict(`当前会话未解析到权威 patientId，拒绝在绑定会话中传入 patientId=${checkPatientId}。`)
      }
      if (checkPatientId !== bound.patientId) {
        scopeConflict(`当前会话已绑定患者作用域（patientId=${bound.patientId}），禁止跨患者读取或修改 patientId=${checkPatientId}。`)
      }
    }

    for (const caseField of ['caseId', 'outpatientCaseId'] as const) {
      const value = trimOrNull(record[caseField])
      if (value === null) continue
      if (bound.caseId !== null) {
        if (value !== bound.caseId) {
          scopeConflict(`当前会话已绑定患者作用域（${caseField}=${bound.caseId}），禁止跨患者读取或修改 ${caseField}=${value}。`)
        }
      } else {
        if (database === undefined || bound.patientId === null) {
          scopeConflict(`当前会话仅绑定患者维度，无法验证 ${caseField}=${value} 归属当前患者。`)
        }
        const resolved = resolveCaseOrAdmissionScope(database, ws, value)
        assertTargetMatchesBoundScope(bound, resolved, `${caseField}=${value}`)
      }
    }

    for (const encField of ['encounterId', 'admissionId'] as const) {
      const value = trimOrNull(record[encField])
      if (value === null) continue
      const expectedEnc = bound.encounterId ?? bound.caseId
      if (expectedEnc !== null) {
        if (value !== expectedEnc) {
          scopeConflict(`当前会话已绑定患者作用域（${encField}=${expectedEnc}），禁止跨患者读取或修改 ${encField}=${value}。`)
        }
      } else {
        if (database === undefined || bound.patientId === null) {
          scopeConflict(`当前会话仅绑定患者维度，无法验证 ${encField}=${value} 归属当前患者。`)
        }
        const resolved = lookupOutpatientCaseByEncounterId(database, ws, value)
          ?? lookupInpatientAdmission(database, ws, value)
          ?? lookupFhirResourceOwnership(database, ws, 'Encounter', value)
        assertTargetMatchesBoundScope(bound, resolved, `${encField}=${value}`)
      }
    }

    const nestedInput = record.input
    if (nestedInput !== null && nestedInput !== undefined && typeof nestedInput === 'object' && !Array.isArray(nestedInput)) {
      inspectRecord(nestedInput as Record<string, unknown>, depth + 1)
    }
  }

  if (rawArgs !== null && rawArgs !== undefined && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    inspectRecord(rawArgs as Record<string, unknown>, 0)
  }

  if (operationId !== undefined) {
    const recordArgs = rawArgs !== null && rawArgs !== undefined && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : {}
    assertSubResourceOwnership(database, auth, bound, operationId, recordArgs)
  }
}

export function createAgentScopeResolver(database: ClinMeshDatabase): AgentScopeResolverPort {
  return {
    resolveAuthoritativeSessionScope: input => resolveAuthoritativeSessionScope(database, input),
    assertBoundPatientScopeForOperation: (auth, operationId, rawArgs) => (
      assertBoundPatientScopeForOperation(database, auth, operationId, rawArgs)
    ),
  }
}
