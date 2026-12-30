import { getHisOperation } from '@clinmesh/contracts/his-operations'
import {
  CommandExecutor,
  FhirRepository,
  type ClinMeshDatabase,
} from '../../../kernel/index.ts'
import type { BillingScopeLookupPort } from '../../billing/ports.ts'
import type { DiagnosticsScopeLookupPort } from '../../diagnostics/ports.ts'
import type { InpatientScopeLookupPort } from '../../inpatient/ports.ts'
import type { LongitudinalScopeLookupPort } from '../../longitudinal-care/ports.ts'
import type { OutpatientScopeLookupPort } from '../../outpatient/ports.ts'
import type { PharmacyScopeLookupPort } from '../../pharmacy/ports.ts'
import type {
  AgentScopeResolverPort,
  AssistantSessionScope,
  ResolvedClinicalSubject,
  ResolvedPatientScope,
} from '../ports.ts'

export type { ResolvedPatientScope }

interface WorkspaceScope {
  readonly workspaceId: string
  readonly epoch: string
}

export interface AgentScopeLookupPorts {
  readonly fhir: FhirRepository
  readonly commands: CommandExecutor
  readonly getOutpatient?: () => OutpatientScopeLookupPort | undefined
  readonly getInpatient?: () => InpatientScopeLookupPort | undefined
  readonly getDiagnostics?: () => DiagnosticsScopeLookupPort | undefined
  readonly getPharmacy?: () => PharmacyScopeLookupPort | undefined
  readonly getBilling?: () => BillingScopeLookupPort | undefined
  readonly getLongitudinal?: () => LongitudinalScopeLookupPort | undefined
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
  'DocumentReference',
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
  'DocumentReference',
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
  'identity-quarantine.list',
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
  'laboratory-report.correct',
  'examination-request.cancel',
  'examination-request.retry',
  'examination-report.correct',
  'imaging-request.cancel',
  'imaging-request.retry',
  'imaging-report.correct',
  'pathology-request.cancel',
  'pathology-request.retry',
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
  ports: AgentScopeLookupPorts,
  ws: WorkspaceScope,
  caseId: string,
): { caseId: string; encounterId: string; patientId: string } | null {
  const row = ports.getOutpatient?.()?.findCaseScopeByCaseId(ws, caseId)
  return row === undefined ? null : { caseId: row.caseId, encounterId: row.encounterId, patientId: row.patientId }
}

function lookupOutpatientCaseByEncounterId(
  ports: AgentScopeLookupPorts,
  ws: WorkspaceScope,
  encounterId: string,
): { caseId: string; encounterId: string; patientId: string } | null {
  const row = ports.getOutpatient?.()?.findCaseScopeByEncounterId(ws, encounterId)
  return row === undefined ? null : { caseId: row.caseId, encounterId: row.encounterId, patientId: row.patientId }
}

function lookupInpatientAdmission(
  ports: AgentScopeLookupPorts,
  ws: WorkspaceScope,
  admissionId: string,
): { caseId: string; encounterId: string; patientId: string; sourceCaseId: string | null } | null {
  const row = ports.getInpatient?.()?.findAdmissionPatientScope(ws, admissionId)
  return row === undefined ? null : {
    caseId: row.caseId,
    encounterId: row.encounterId,
    patientId: row.patientId,
    sourceCaseId: row.sourceCaseId,
  }
}

function patientExists(ports: AgentScopeLookupPorts, ws: WorkspaceScope, patientId: string): boolean {
  if (ports.fhir.exists(ws, 'Patient', patientId)) return true
  if (ports.getOutpatient?.()?.hasCaseForPatient(ws, patientId) === true) return true
  if (ports.getInpatient?.()?.hasAdmissionForPatient(ws, patientId) === true) return true
  return false
}

function extractFhirResourceScopeFromJson(
  ports: AgentScopeLookupPorts,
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
    const outCase = lookupOutpatientCaseByEncounterId(ports, ws, encounterId)
    if (outCase !== null) {
      caseId = outCase.caseId
      patientId = patientId ?? outCase.patientId
    } else {
      const adm = lookupInpatientAdmission(ports, ws, encounterId)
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
      const sub = lookupFhirResourceOwnership(ports, ws, tType, tId, undefined, depth + 1)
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
  ports: AgentScopeLookupPorts,
  ws: WorkspaceScope,
  resourceType: string,
  resourceId: string,
  versionId?: string,
  depth = 0,
): ResolvedPatientScope | null {
  if (resourceType === 'Patient') {
    if (!patientExists(ports, ws, resourceId)) return null
    return { patientId: resourceId, encounterId: null, caseId: null }
  }
  if (resourceType === 'Encounter') {
    const outCase = lookupOutpatientCaseByEncounterId(ports, ws, resourceId)
    if (outCase !== null) return outCase
    const adm = lookupInpatientAdmission(ports, ws, resourceId)
    if (adm !== null) return { patientId: adm.patientId, encounterId: adm.encounterId, caseId: adm.caseId }
  }

  const rawJson = ports.fhir.readRawContentJson(ws, resourceType, resourceId, versionId)
  if (rawJson === undefined) return null
  return extractFhirResourceScopeFromJson(ports, ws, resourceType, resourceId, rawJson, depth)
}

const SESSION_SCOPE_CONFLICT_MESSAGE = '会话作用域冲突：传入的病例、就诊与患者标识不一致。'

function resolveScopeWithPorts(
  ports: AgentScopeLookupPorts,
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
    const outCase = lookupOutpatientCaseByCaseId(ports, ws, reqCaseId)
    if (outCase !== null) {
      if (reqEncounterId !== null && reqEncounterId !== outCase.encounterId) {
        throw new Error(SESSION_SCOPE_CONFLICT_MESSAGE)
      }
      if (reqPatientId !== null && reqPatientId !== outCase.patientId) {
        throw new Error(SESSION_SCOPE_CONFLICT_MESSAGE)
      }
      return outCase
    }

    const admission = lookupInpatientAdmission(ports, ws, reqCaseId)
    if (admission !== null) {
      if (reqEncounterId !== null && reqEncounterId !== admission.encounterId) {
        throw new Error(SESSION_SCOPE_CONFLICT_MESSAGE)
      }
      if (reqPatientId !== null && reqPatientId !== admission.patientId) {
        throw new Error(SESSION_SCOPE_CONFLICT_MESSAGE)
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
    const outCase = lookupOutpatientCaseByEncounterId(ports, ws, reqEncounterId)
    if (outCase !== null) {
      if (reqPatientId !== null && reqPatientId !== outCase.patientId) {
        throw new Error(SESSION_SCOPE_CONFLICT_MESSAGE)
      }
      return outCase
    }

    const admission = lookupInpatientAdmission(ports, ws, reqEncounterId)
    if (admission !== null) {
      if (reqPatientId !== null && reqPatientId !== admission.patientId) {
        throw new Error(SESSION_SCOPE_CONFLICT_MESSAGE)
      }
      return {
        patientId: admission.patientId,
        encounterId: admission.encounterId,
        caseId: admission.caseId,
      }
    }

    const fhirEnc = lookupFhirResourceOwnership(ports, ws, 'Encounter', reqEncounterId)
    if (fhirEnc !== null && fhirEnc.patientId !== null) {
      if (reqPatientId !== null && reqPatientId !== fhirEnc.patientId) {
        throw new Error(SESSION_SCOPE_CONFLICT_MESSAGE)
      }
      return {
        patientId: fhirEnc.patientId,
        encounterId: reqEncounterId,
        caseId: fhirEnc.caseId,
      }
    }

    throw new Error(`会话作用域无效：未找到对应的就诊记录（encounterId=${reqEncounterId}）。`)
  }

  if (!patientExists(ports, ws, reqPatientId!)) {
    throw new Error(`会话作用域无效：未找到对应的患者记录（patientId=${reqPatientId}）。`)
  }
  return {
    patientId: reqPatientId,
    encounterId: null,
    caseId: null,
  }
}

function enrichBoundScope(
  ports: AgentScopeLookupPorts | undefined,
  auth: AssistantSessionScope,
): ResolvedPatientScope {
  const initial: ResolvedPatientScope = {
    patientId: trimOrNull(auth.patientId ?? null),
    encounterId: trimOrNull(auth.encounterId),
    caseId: trimOrNull(auth.caseId),
  }
  if (ports === undefined) return initial
  if (initial.patientId !== null && initial.encounterId !== null && initial.caseId !== null) {
    return initial
  }
  if (initial.patientId === null && initial.encounterId === null && initial.caseId === null) {
    return initial
  }
  try {
    return resolveScopeWithPorts(ports, {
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
  ports: AgentScopeLookupPorts,
  ws: WorkspaceScope,
  id: string,
): ResolvedPatientScope | null {
  const outCase = lookupOutpatientCaseByCaseId(ports, ws, id)
  if (outCase !== null) return outCase
  const adm = lookupInpatientAdmission(ports, ws, id)
  if (adm !== null) return { patientId: adm.patientId, encounterId: adm.encounterId, caseId: adm.caseId }
  return null
}

function lookupChargeRecordScope(
  ports: AgentScopeLookupPorts,
  ws: WorkspaceScope,
  chargeItemId: string,
): ResolvedPatientScope | null {
  const caseId = ports.getBilling?.()?.findChargeRecordCaseId(ws, chargeItemId)
  if (caseId === undefined) return null
  return resolveCaseOrAdmissionScope(ports, ws, caseId)
}

function lookupCollectionTransactionScope(
  ports: AgentScopeLookupPorts,
  ws: WorkspaceScope,
  paymentId: string,
): ResolvedPatientScope | null {
  const found = ports.getBilling?.()?.findCollectionTransactionScope(ws, paymentId)
  if (found === undefined) return null
  if ('allocatedCaseId' in found) {
    return lookupOutpatientCaseByCaseId(ports, ws, found.allocatedCaseId)
  }
  const outCase = lookupOutpatientCaseByCaseId(ports, ws, found.ownerId)
    ?? lookupOutpatientCaseByEncounterId(ports, ws, found.encounterId)
  if (outCase !== null) return outCase
  const adm = lookupInpatientAdmission(ports, ws, found.ownerId)
    ?? lookupInpatientAdmission(ports, ws, found.encounterId)
  if (adm !== null) return { patientId: adm.patientId, encounterId: adm.encounterId, caseId: adm.caseId }
  return {
    patientId: found.patientId,
    encounterId: found.encounterId,
    caseId: found.ownerId,
  }
}

function assertSubResourceOwnership(
  ports: AgentScopeLookupPorts | undefined,
  auth: AssistantSessionScope,
  bound: ResolvedPatientScope,
  operationId: string,
  input: Record<string, unknown>,
): void {
  const ws: WorkspaceScope = { workspaceId: auth.workspaceId, epoch: auth.epoch }

  const requirePorts = (): AgentScopeLookupPorts => {
    if (ports === undefined) {
      scopeConflict(`当前会话已绑定患者作用域，无法在无数据库上下文时验证子资源操作 ${operationId} 的归属。`)
    }
    return ports
  }

  if (
    operationId === 'doctor.completed-cases.list'
    || operationId === 'evidence.external-report.list'
    || operationId === 'longitudinal.work-item.list'
    || operationId === 'longitudinal.closure.list'
    || operationId === 'longitudinal.care-plan.list'
  ) {
    const requestedPatientId = trimOrNull(input.patientId)
    if (requestedPatientId === null || bound.patientId === null || requestedPatientId !== bound.patientId) {
      scopeConflict(`当前会话已绑定患者作用域（patientId=${bound.patientId ?? 'unknown'}），${operationId} 必须显式限定当前患者 patientId。`)
    }
    return
  }

  if (operationId === 'longitudinal.closure.read') {
    const id = trimOrNull(input.closureId)
    if (id === null) {
      scopeConflict('longitudinal.closure.read 缺少 closureId。')
    }
    const ownerPatientId = requirePorts().getLongitudinal?.()?.findClosurePatientId(ws, id)
    if (!ownerPatientId || !bound.patientId || ownerPatientId !== bound.patientId) {
      scopeConflict(`当前会话已绑定患者作用域（patientId=${bound.patientId ?? 'unknown'}），禁止跨患者读取检查闭环 closureId=${id}。`)
    }
    return
  }

  if (operationId === 'agent-action.list') {
    if (input.nonPatientOnly === true) {
      scopeConflict('当前会话已绑定患者作用域，禁止通过 agent-action.list(nonPatientOnly=true) 查询非患者级全局提议。')
    }
    const requestedPatientId = trimOrNull(input.patientId)
    const subjectKind = trimOrNull(input.subjectKind)
    const subjectId = trimOrNull(input.subjectId)
    if (subjectId !== null && subjectKind === null) {
      scopeConflict('agent-action.list 传入 subjectId 时必须同时指定 subjectKind。')
    }
    if (requestedPatientId !== null) {
      if (bound.patientId === null || requestedPatientId !== bound.patientId) {
        scopeConflict(`当前会话已绑定患者作用域（patientId=${bound.patientId ?? 'unknown'}），禁止跨患者查询操作提议 patientId=${requestedPatientId}。`)
      }
      return
    }
    if (subjectKind !== null && subjectId !== null) {
      // inspectRecord has already validated subjectKind/subjectId belongs to bound scope.
      return
    }
    scopeConflict(`当前会话已绑定患者作用域（patientId=${bound.patientId ?? 'unknown'}），agent-action.list 必须限定当前患者 patientId 或当前主体。`)
  }

  if (operationId === 'longitudinal.work-item.read' || operationId === 'longitudinal.work-item.outreach.list') {
    const id = trimOrNull(input.workItemId)
    const ownerPatientId = id ? requirePorts().getLongitudinal?.()?.findWorkItemPatientId(ws, id) : undefined
    if (!ownerPatientId || !bound.patientId || ownerPatientId !== bound.patientId) {
      scopeConflict('随访工作项不属于当前会话患者。')
    }
    return
  }

  if (operationId === 'longitudinal.care-plan.read' || input.subjectKind === 'care-plan') {
    const id = trimOrNull(operationId === 'longitudinal.care-plan.read' ? input.planId : input.subjectId)
    const plan = id && lookupFhirResourceOwnership(requirePorts(), ws, 'CarePlan', id)
    if (!plan || !bound.patientId || plan.patientId !== bound.patientId) scopeConflict('照护计划不属于当前会话患者。')
    return
  }

  if (operationId === 'care-team.list') {
    const subjectKind = trimOrNull(input.subjectKind)
    const subjectId = trimOrNull(input.subjectId)
    if (subjectKind === null || subjectId === null) {
      scopeConflict('care-team.list 缺少 subjectKind 或 subjectId。')
    }
    if (subjectKind === 'patient') {
      if (bound.patientId === null || subjectId !== bound.patientId) {
        scopeConflict(`当前会话已绑定患者作用域（patientId=${bound.patientId ?? 'unknown'}），禁止跨患者查询照护团队 subjectId=${subjectId}。`)
      }
      return
    }
    const p = requirePorts()
    if (subjectKind === 'outpatient') {
      assertTargetMatchesBoundScope(
        bound,
        lookupOutpatientCaseByCaseId(p, ws, subjectId),
        `care-team.list(outpatient/${subjectId})`,
      )
      return
    }
    if (subjectKind === 'inpatient') {
      assertTargetMatchesBoundScope(
        bound,
        lookupInpatientAdmission(p, ws, subjectId),
        `care-team.list(inpatient/${subjectId})`,
      )
      return
    }
    if (subjectKind === 'diagnostic-closure') {
      const ownerPatientId = p.getLongitudinal?.()?.findClosurePatientId(ws, subjectId)
      if (!ownerPatientId || !bound.patientId || ownerPatientId !== bound.patientId) {
        scopeConflict(`当前会话已绑定患者作用域（patientId=${bound.patientId ?? 'unknown'}），禁止跨患者查询检查闭环照护团队 subjectId=${subjectId}。`)
      }
      return
    }
    if (subjectKind === 'care-plan') {
      const plan = lookupFhirResourceOwnership(p, ws, 'CarePlan', subjectId)
      if (!plan || !bound.patientId || plan.patientId !== bound.patientId) {
        scopeConflict(`当前会话已绑定患者作用域（patientId=${bound.patientId ?? 'unknown'}），禁止跨患者查询照护计划照护团队 subjectId=${subjectId}。`)
      }
      return
    }
    scopeConflict(`当前会话已绑定患者作用域，暂不支持查询 subjectKind=${subjectKind} 的照护团队记录。`)
  }

  if (operationId === 'prescription.withdraw') {
    const prescriptionId = trimOrNull(input.prescriptionId)
    if (prescriptionId === null) scopeConflict('prescription.withdraw 缺少 prescriptionId。')
    const p = requirePorts()
    const caseId = p.getPharmacy?.()?.findPrescriptionCaseId(ws, prescriptionId)
    const target = caseId === undefined ? null : lookupOutpatientCaseByCaseId(p, ws, caseId)
    assertTargetMatchesBoundScope(bound, target, `prescriptionId=${prescriptionId}`)
    return
  }

  if (operationId === 'service.complete') {
    const serviceRequestId = trimOrNull(input.serviceRequestId)
    if (serviceRequestId === null) scopeConflict('service.complete 缺少 serviceRequestId。')
    const p = requirePorts()
    const labRow = p.getDiagnostics?.()?.findRequestScopeByServiceRequestId(ws, serviceRequestId)
    let target: ResolvedPatientScope | null = labRow === undefined
      ? null
      : resolveCaseOrAdmissionScope(p, ws, labRow.caseId)
    if (target === null) {
      const caseRow = p.getOutpatient?.()?.findCaseScopeByServiceRequestId(ws, serviceRequestId)
      if (caseRow !== undefined) {
        target = { caseId: caseRow.caseId, encounterId: caseRow.encounterId, patientId: caseRow.patientId }
      }
    }
    if (target === null) {
      target = lookupFhirResourceOwnership(p, ws, 'ServiceRequest', serviceRequestId)
    }
    assertTargetMatchesBoundScope(bound, target, `serviceRequestId=${serviceRequestId}`)
    return
  }

  if (LAB_STYLE_REQUEST_OPS.has(operationId)) {
    const requestId = trimOrNull(input.requestId)
    if (requestId === null) scopeConflict(`${operationId} 缺少 requestId。`)
    const p = requirePorts()
    const row = p.getDiagnostics?.()?.findRequestScopeByRequestId(ws, requestId)
    const target = row === undefined ? null : resolveCaseOrAdmissionScope(p, ws, row.caseId)
    assertTargetMatchesBoundScope(bound, target, `requestId=${requestId}`)
    const diagnosticReportId = trimOrNull(input.diagnosticReportId)
    if (diagnosticReportId !== null) {
      const reportTarget = lookupFhirResourceOwnership(p, ws, 'DiagnosticReport', diagnosticReportId)
      if (reportTarget !== null) {
        assertTargetMatchesBoundScope(bound, reportTarget, `diagnosticReportId=${diagnosticReportId}`)
      } else if (row?.diagnosticReportId !== diagnosticReportId) {
        scopeConflict(`diagnosticReportId=${diagnosticReportId} 未匹配当前患者或申请单。`)
      }
    }
    return
  }

  if (operationId === 'payment.confirm') {
    const previewId = trimOrNull(input.previewId)
    const chargeItemId = trimOrNull(input.chargeItemId)
    if (previewId === null || chargeItemId === null) scopeConflict('payment.confirm 缺少 previewId 或 chargeItemId。')
    const p = requirePorts()
    const previewCaseId = p.getBilling?.()?.findPaymentPreviewCaseId(ws, previewId)
    assertTargetMatchesBoundScope(
      bound,
      previewCaseId === undefined ? null : lookupOutpatientCaseByCaseId(p, ws, previewCaseId),
      `previewId=${previewId}`,
    )
    assertTargetMatchesBoundScope(
      bound,
      lookupChargeRecordScope(p, ws, chargeItemId),
      `chargeItemId=${chargeItemId}`,
    )
    return
  }

  if (operationId === 'payment.recover') {
    const paymentId = trimOrNull(input.paymentId)
    const chargeItemId = trimOrNull(input.chargeItemId)
    if (paymentId === null || chargeItemId === null) scopeConflict('payment.recover 缺少 paymentId 或 chargeItemId。')
    const p = requirePorts()
    assertTargetMatchesBoundScope(bound, lookupCollectionTransactionScope(p, ws, paymentId), `paymentId=${paymentId}`)
    assertTargetMatchesBoundScope(bound, lookupChargeRecordScope(p, ws, chargeItemId), `chargeItemId=${chargeItemId}`)
    return
  }

  if (operationId === 'payment.multi-charge.confirm') {
    const previewId = trimOrNull(input.previewId)
    if (previewId === null) scopeConflict('payment.multi-charge.confirm 缺少 previewId。')
    const p = requirePorts()
    const previewRow = p.getBilling?.()?.findMultiChargePaymentPreviewScope(ws, previewId)
    assertTargetMatchesBoundScope(
      bound,
      previewRow === undefined
        ? null
        : { caseId: previewRow.caseId, patientId: previewRow.patientId, encounterId: previewRow.encounterId },
      `previewId=${previewId}`,
    )
    const charges = Array.isArray(input.charges) ? input.charges : []
    for (const item of charges) {
      const cid = typeof item === 'object' && item !== null
        ? trimOrNull((item as { chargeItemId?: unknown }).chargeItemId)
        : null
      if (cid === null) scopeConflict('payment.multi-charge.confirm 包含无效 chargeItemId。')
      assertTargetMatchesBoundScope(bound, lookupChargeRecordScope(p, ws, cid), `chargeItemId=${cid}`)
    }
    return
  }

  if (operationId === 'payment.multi-charge.recover') {
    const paymentId = trimOrNull(input.paymentId)
    if (paymentId === null) scopeConflict('payment.multi-charge.recover 缺少 paymentId。')
    const p = requirePorts()
    assertTargetMatchesBoundScope(bound, lookupCollectionTransactionScope(p, ws, paymentId), `paymentId=${paymentId}`)
    const charges = Array.isArray(input.charges) ? input.charges : []
    for (const item of charges) {
      const cid = typeof item === 'object' && item !== null
        ? trimOrNull((item as { chargeItemId?: unknown }).chargeItemId)
        : null
      if (cid === null) scopeConflict('payment.multi-charge.recover 包含无效 chargeItemId。')
      assertTargetMatchesBoundScope(bound, lookupChargeRecordScope(p, ws, cid), `chargeItemId=${cid}`)
    }
    return
  }

  if (INSURANCE_OPS.has(operationId)) {
    const kind = trimOrNull(input.kind)
    const id = trimOrNull(input.id)
    if (kind === null || id === null) scopeConflict(`${operationId} 缺少 kind 或 id。`)
    const p = requirePorts()
    let target: ResolvedPatientScope | null = null
    if (kind === 'outpatient') {
      target = lookupOutpatientCaseByCaseId(p, ws, id)
    } else if (kind === 'inpatient') {
      const adm = lookupInpatientAdmission(p, ws, id)
      target = adm === null ? null : { patientId: adm.patientId, encounterId: adm.encounterId, caseId: adm.caseId }
    }
    assertTargetMatchesBoundScope(bound, target, `insurance(${kind}/${id})`)
    if (operationId === 'insurance.cancel') {
      const settlementId = trimOrNull(input.settlementId)
      if (settlementId !== null) {
        const ev = p.getBilling?.()?.findInsuranceEventScope(ws, settlementId)
        if (ev === undefined || ev.targetKind !== kind || ev.targetId !== id) {
          scopeConflict(`insurance.cancel settlementId=${settlementId} 与当前患者目标不匹配。`)
        }
        if (bound.patientId !== null && ev.patientId !== bound.patientId) {
          scopeConflict(`insurance.cancel settlementId=${settlementId} 归属其他患者。`)
        }
      }
    }
    return
  }

  if (operationId === 'refund.allocation.preview' || operationId === 'refund.preview') {
    const paymentId = trimOrNull(input.paymentId)
    const chargeItemId = trimOrNull(input.chargeItemId)
    if (paymentId === null || chargeItemId === null) scopeConflict(`${operationId} 缺少 paymentId 或 chargeItemId。`)
    const p = requirePorts()
    assertTargetMatchesBoundScope(bound, lookupCollectionTransactionScope(p, ws, paymentId), `paymentId=${paymentId}`)
    assertTargetMatchesBoundScope(bound, lookupChargeRecordScope(p, ws, chargeItemId), `chargeItemId=${chargeItemId}`)
    return
  }

  if (operationId === 'refund.confirm') {
    const previewId = trimOrNull(input.previewId)
    const chargeItemId = trimOrNull(input.chargeItemId)
    if (previewId === null || chargeItemId === null) scopeConflict('refund.confirm 缺少 previewId 或 chargeItemId。')
    const p = requirePorts()
    const previewRow = p.getBilling?.()?.findOutpatientRefundPreviewScope(ws, previewId)
    if (previewRow === undefined) {
      scopeConflict(`refund.confirm previewId=${previewId} 不存在或无权访问。`)
    }
    assertTargetMatchesBoundScope(
      bound,
      lookupCollectionTransactionScope(p, ws, previewRow.paymentId),
      `refundPreview(${previewId}).paymentId=${previewRow.paymentId}`,
    )
    assertTargetMatchesBoundScope(
      bound,
      lookupChargeRecordScope(p, ws, previewRow.chargeItemId),
      `refundPreview(${previewId}).chargeItemId=${previewRow.chargeItemId}`,
    )
    assertTargetMatchesBoundScope(bound, lookupChargeRecordScope(p, ws, chargeItemId), `chargeItemId=${chargeItemId}`)
    return
  }

  if (operationId === 'refund.recover') {
    const refundId = trimOrNull(input.refundId)
    const chargeItemId = trimOrNull(input.chargeItemId)
    if (refundId === null || chargeItemId === null) scopeConflict('refund.recover 缺少 refundId 或 chargeItemId。')
    const p = requirePorts()
    const refundRow = p.getBilling?.()?.findRefundTransactionScope(ws, refundId)
    if (refundRow === undefined) {
      scopeConflict(`refund.recover refundId=${refundId} 不存在或无权访问。`)
    }
    const ownerTarget = resolveCaseOrAdmissionScope(p, ws, refundRow.ownerId)
      ?? lookupCollectionTransactionScope(p, ws, refundRow.sourceId)
    assertTargetMatchesBoundScope(bound, ownerTarget, `refundId=${refundId}`)
    assertTargetMatchesBoundScope(bound, lookupChargeRecordScope(p, ws, chargeItemId), `chargeItemId=${chargeItemId}`)
    return
  }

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
    const p = requirePorts()
    const versionId = operationId === 'fhir.resource.vread' ? (trimOrNull(input.versionId) ?? undefined) : undefined
    const target = lookupFhirResourceOwnership(p, ws, resourceType, resourceId, versionId)
    assertTargetMatchesBoundScope(bound, target, `${resourceType}/${resourceId}`, {
      allowPatientOnlyMatch: true,
    })
    return
  }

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
        const p = requirePorts()
        const encTarget = lookupFhirResourceOwnership(p, ws, 'Encounter', searchedEncounterId)
        assertTargetMatchesBoundScope(bound, encTarget, `encounter=${searchedEncounterId}`)
      }
    }

    if (searchedPatientId === null && searchedEncounterId === null) {
      scopeConflict(`当前会话已绑定患者作用域，fhir.resource.search(${resourceType}) 必须限定 patient=${bound.patientId ?? ''} 或当前 encounter。`)
    }
    return
  }

  if (operationId === 'agent-action.propose') {
    const proposedOpId = trimOrNull(input.operationId)
    if (proposedOpId !== null) {
      if (BOUND_SESSION_BLOCKED_CROSS_PATIENT_OPS.has(proposedOpId)) {
        scopeConflict(`当前会话已绑定单一患者作用域，禁止通过 agent-action.propose 提出跨患者操作 ${proposedOpId}。`)
      }
      if (input.input !== null && input.input !== undefined && typeof input.input === 'object' && !Array.isArray(input.input)) {
        assertSubResourceOwnership(ports, auth, bound, proposedOpId, input.input as Record<string, unknown>)
      }
    }
    return
  }

  if (operationId === 'command.receipt.get') {
    const targetOpId = trimOrNull(input.operationId)
    const idempotencyKey = trimOrNull(input.idempotencyKey)
    if (targetOpId === null || idempotencyKey === null) {
      scopeConflict('command.receipt.get 缺少 operationId 或 idempotencyKey。')
    }
    const p = requirePorts()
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

    const matchedRow = p.commands.lookupCommandReceiptForScope(
      ws,
      auth.actorId ?? undefined,
      candidatePairs,
    )

    if (matchedRow === undefined) {
      scopeConflict(`当前会话已绑定患者作用域，无法验证回执（${targetOpId} / ${idempotencyKey}）归属当前患者，已按安全策略拦截。`)
    }

    let verifiedOwnMatch = false
    for (const effect of matchedRow.effects) {
      const refMatch = /^([A-Z][A-Za-z]+)\/([A-Za-z0-9._-]+)$/.exec(effect.reference.trim())
      if (refMatch === null) continue
      const [, refType, refId] = refMatch
      if (refType === undefined || refId === undefined || GLOBAL_FHIR_RESOURCE_TYPES.has(refType)) continue
      const refScope = lookupFhirResourceOwnership(p, ws, refType, refId)
      if (refScope !== null) {
        assertTargetMatchesBoundScope(bound, refScope, `command_effect(${effect.reference})`, {
          allowPatientOnlyMatch: true,
        })
        verifiedOwnMatch = true
      }
    }

    if (matchedRow.responseJson !== null) {
      try {
        const parsed = JSON.parse(matchedRow.responseJson) as unknown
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

function assertScopeWithPorts(
  ports: AgentScopeLookupPorts | undefined,
  auth: AssistantSessionScope,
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

  const bound = enrichBoundScope(ports, auth)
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
        if (ports === undefined || bound.patientId === null) {
          scopeConflict(`当前会话仅绑定患者维度，无法验证 ${caseField}=${value} 归属当前患者。`)
        }
        const resolved = resolveCaseOrAdmissionScope(ports, ws, value)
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
        if (ports === undefined || bound.patientId === null) {
          scopeConflict(`当前会话仅绑定患者维度，无法验证 ${encField}=${value} 归属当前患者。`)
        }
        const resolved = lookupOutpatientCaseByEncounterId(ports, ws, value)
          ?? lookupInpatientAdmission(ports, ws, value)
          ?? lookupFhirResourceOwnership(ports, ws, 'Encounter', value)
        assertTargetMatchesBoundScope(bound, resolved, `${encField}=${value}`)
      }
    }

    const subjectKind = trimOrNull(record.subjectKind)
    const subjectId = trimOrNull(record.subjectId)
    if (subjectKind !== null && subjectId !== null) {
      if (subjectKind === 'outpatient-case' || subjectKind === 'outpatient') {
        if (bound.caseId !== null) {
          if (subjectId !== bound.caseId) {
            scopeConflict(`当前会话已绑定患者作用域（caseId=${bound.caseId}），禁止跨患者访问 subjectId=${subjectId}。`)
          }
        } else {
          if (ports === undefined || bound.patientId === null) {
            scopeConflict(`当前会话仅绑定患者维度，无法验证 ${subjectKind}/${subjectId} 归属当前患者。`)
          }
          const resolved = resolveCaseOrAdmissionScope(ports, ws, subjectId)
          assertTargetMatchesBoundScope(bound, resolved, `${subjectKind}/${subjectId}`)
        }
      } else if (subjectKind === 'inpatient-admission' || subjectKind === 'inpatient') {
        const expectedAdm = bound.encounterId ?? bound.caseId
        if (expectedAdm !== null) {
          if (subjectId !== expectedAdm) {
            scopeConflict(`当前会话已绑定患者作用域（admissionId=${expectedAdm}），禁止跨患者访问 subjectId=${subjectId}。`)
          }
        } else {
          if (ports === undefined || bound.patientId === null) {
            scopeConflict(`当前会话仅绑定患者维度，无法验证 ${subjectKind}/${subjectId} 归属当前患者。`)
          }
          const resolved = lookupInpatientAdmission(ports, ws, subjectId)
            ?? lookupFhirResourceOwnership(ports, ws, 'Encounter', subjectId)
          assertTargetMatchesBoundScope(bound, resolved, `${subjectKind}/${subjectId}`)
        }
      } else if (subjectKind === 'patient') {
        if (bound.patientId === null) {
          scopeConflict(`当前会话未解析到权威 patientId，拒绝访问 patient/${subjectId}。`)
        }
        if (subjectId !== bound.patientId) {
          scopeConflict(`当前会话已绑定患者作用域（patientId=${bound.patientId}），禁止跨患者访问 patient/${subjectId}。`)
        }
      } else if (subjectKind === 'diagnostic-closure') {
        const p = ports ?? scopeConflict(`当前会话已绑定患者作用域，无法在无数据库上下文时验证检查闭环 diagnostic-closure/${subjectId} 归属。`)
        const ownerPatientId = p.getLongitudinal?.()?.findClosurePatientId(ws, subjectId)
        if (!ownerPatientId || bound.patientId === null || ownerPatientId !== bound.patientId) {
          scopeConflict(`当前会话已绑定患者作用域（patientId=${bound.patientId ?? 'unknown'}），禁止跨患者访问检查闭环 diagnostic-closure/${subjectId}。`)
        }
      } else if (subjectKind === 'care-plan') {
        const p = ports ?? scopeConflict(`当前会话已绑定患者作用域，无法在无数据库上下文时验证照护计划 care-plan/${subjectId} 归属。`)
        const plan = lookupFhirResourceOwnership(p, ws, 'CarePlan', subjectId)
        if (!plan || bound.patientId === null || plan.patientId !== bound.patientId) {
          scopeConflict(`当前会话已绑定患者作用域（patientId=${bound.patientId ?? 'unknown'}），禁止跨患者访问照护计划 care-plan/${subjectId}。`)
        }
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
    assertSubResourceOwnership(ports, auth, bound, operationId, recordArgs)
  }
}

function resolveClinicalSubjectWithPorts(
  ports: AgentScopeLookupPorts,
  input: {
    workspaceId: string
    epoch: string
    patientId: string | null
    encounterId: string | null
    caseId: string | null
  },
): ResolvedClinicalSubject | null {
  const ws: WorkspaceScope = { workspaceId: input.workspaceId, epoch: input.epoch }
  const reqPatientId = trimOrNull(input.patientId)
  const reqEncounterId = trimOrNull(input.encounterId)
  const reqCaseId = trimOrNull(input.caseId)

  if (reqCaseId !== null) {
    const outCase = lookupOutpatientCaseByCaseId(ports, ws, reqCaseId)
    if (outCase !== null) {
      return { subjectKind: 'outpatient', subjectId: outCase.caseId, patientId: outCase.patientId }
    }
    const admission = lookupInpatientAdmission(ports, ws, reqCaseId)
    if (admission !== null) {
      return { subjectKind: 'inpatient', subjectId: admission.caseId, patientId: admission.patientId }
    }
    return null
  }

  if (reqEncounterId !== null) {
    const outCase = lookupOutpatientCaseByEncounterId(ports, ws, reqEncounterId)
    if (outCase !== null) {
      return { subjectKind: 'outpatient', subjectId: outCase.caseId, patientId: outCase.patientId }
    }
    const admission = lookupInpatientAdmission(ports, ws, reqEncounterId)
    if (admission !== null) {
      return { subjectKind: 'inpatient', subjectId: admission.caseId, patientId: admission.patientId }
    }
    const fhirEnc = lookupFhirResourceOwnership(ports, ws, 'Encounter', reqEncounterId)
    if (fhirEnc !== null && fhirEnc.patientId !== null) {
      return { subjectKind: 'patient', subjectId: fhirEnc.patientId, patientId: fhirEnc.patientId }
    }
    return null
  }

  if (reqPatientId !== null && patientExists(ports, ws, reqPatientId)) {
    return { subjectKind: 'patient', subjectId: reqPatientId, patientId: reqPatientId }
  }

  return null
}

const BOUND_PATIENT_AUTOFILL_LIST_OPS = new Set([
  'doctor.completed-cases.list',
  'evidence.external-report.list',
  'longitudinal.work-item.list',
  'longitudinal.closure.list',
  'longitudinal.care-plan.list',
  'agent-action.list',
])

function normalizeAndAssertScopeWithPorts(
  ports: AgentScopeLookupPorts | undefined,
  auth: AssistantSessionScope,
  operationId: string,
  rawArgs: Record<string, unknown>,
): Record<string, unknown> {
  const isBound =
    trimOrNull(auth.patientId ?? null) !== null
    || trimOrNull(auth.encounterId) !== null
    || trimOrNull(auth.caseId) !== null
  if (!isBound) return rawArgs

  if (BOUND_SESSION_BLOCKED_CROSS_PATIENT_OPS.has(operationId)) {
    scopeConflict(`当前会话已绑定单一患者作用域，禁止调用跨患者操作 ${operationId}。`)
  }

  // First check explicit scope fields so any explicit conflict is rejected instead of overwritten.
  assertScopeWithPorts(ports, auth, undefined, rawArgs)
  const bound = enrichBoundScope(ports, auth)

  let next: Record<string, unknown> = { ...rawArgs }
  if (BOUND_PATIENT_AUTOFILL_LIST_OPS.has(operationId)) {
    if (operationId === 'agent-action.list' && next.nonPatientOnly === true) {
      scopeConflict('当前会话已绑定患者作用域，禁止通过 agent-action.list(nonPatientOnly=true) 查询非患者级全局提议。')
    }
    if (next.patientId === undefined && bound.patientId !== null) {
      if (operationId !== 'agent-action.list' || (next.subjectKind === undefined && next.subjectId === undefined)) {
        next = { ...next, patientId: bound.patientId }
      }
    }
  } else if (operationId === 'fhir.resource.search') {
    const resourceType = trimOrNull(next.resourceType)
    if (resourceType !== null && !GLOBAL_FHIR_RESOURCE_TYPES.has(resourceType) && PATIENT_SCOPED_FHIR_SEARCH_TYPES.has(resourceType)) {
      const rawParams = next.parameters
      if (rawParams === undefined || (rawParams !== null && typeof rawParams === 'object' && !Array.isArray(rawParams))) {
        const params = rawParams === undefined ? {} : { ...(rawParams as Record<string, unknown>) }
        if (params.patient === undefined && params.encounter === undefined) {
          if (bound.patientId !== null) {
            params.patient = `Patient/${bound.patientId}`
            next = { ...next, parameters: params }
          } else if (bound.encounterId !== null && ENCOUNTER_SEARCHABLE_FHIR_TYPES.has(resourceType)) {
            params.encounter = `Encounter/${bound.encounterId}`
            next = { ...next, parameters: params }
          }
        }
      }
    }
  }

  assertScopeWithPorts(ports, auth, operationId, next)
  return next
}

export function createAgentScopeResolverFromPorts(ports: AgentScopeLookupPorts): AgentScopeResolverPort {
  return {
    resolveAuthoritativeSessionScope: input => resolveScopeWithPorts(ports, input),
    resolveClinicalSubject: input => resolveClinicalSubjectWithPorts(ports, input),
    assertBoundPatientScopeForOperation: (auth, operationId, rawArgs) => (
      assertScopeWithPorts(ports, auth, operationId, rawArgs)
    ),
    normalizeAndAssertBoundPatientScopeForOperation: (auth, operationId, rawArgs) => (
      normalizeAndAssertScopeWithPorts(ports, auth, operationId, rawArgs)
    ),
  }
}

/**
 * Convenience helper for unit tests that only hold a `ClinMeshDatabase` without
 * full `ModuleHost` port wiring (uses L0 `FhirRepository` + `CommandExecutor` only).
 */
export function createMinimalAgentScopeResolver(database: ClinMeshDatabase): AgentScopeResolverPort {
  const fhir = new FhirRepository(database)
  const commands = new CommandExecutor(database, fhir)
  return createAgentScopeResolverFromPorts({ fhir, commands })
}
