import { createHash } from 'node:crypto'
import {
  CHANGESET_GROUP_ROOT_PREFIX,
  CLINICAL_PROPOSAL_ERROR_CODES,
  canonicalJsonStringify,
  committedDraftRowSchema,
  changesetSignGroupErrorSchema,
  hasDraftClinicianContent,
  isEmptyDraftGroup,
  isEnabledChangesetGroupKind,
  isEnabledChangesetSubjectKind,
  isPhysicalExamFindingFieldPath,
  isPhysicalExamMeasurementFieldPath,
  parseChangesetFieldPath,
  physicalExamMeasurementItemSchema,
  type ChangesetAgentDraftEntry,
  type ClinicalChangesetAttentionReason,
  type ClinicalChangesetDownstreamStatus,
  type ClinicalChangesetExecutionBinding,
  type ClinicalChangesetGroupKind,
  type ClinicalChangesetGroupStatus,
  type ClinicalChangesetInvestigationKind,
  type ClinicalChangesetOrderAction,
  type ClinicalChangesetReturnResolution,
  type ClinicalChangesetSignPreviewResult,
  type ClinicalChangesetSubjectKind,
  type EnabledChangesetGroupKind,
  type EnabledChangesetSubjectKind,
  type ParsedChangesetFieldPath,
  type ProposeDraftEntryInput,
  type PhysicalExamMeasurementCode,
  type PhysicalExamMeasurementItem,
} from '@clinmesh/contracts/clinical-proposal'
import type {
  clinicalDocumentDraftContentSchema,
  DiagnosisDraftEntry,
  EncounterCompletionTarget,
  PrescriptionDraftItem,
} from '@clinmesh/contracts/his'
import type {
  ExternalClinicalWriteCapabilities,
  ExternalClinicalWriteKind,
} from '@clinmesh/contracts/narrow-ports'
import type { z } from 'zod'
import { ClinicalProposalError } from './errors.ts'

// ── W4 Reservation & Subject/Group Compatibility Guards ──────────────────────

export function assertEnabledSubjectKind(
  subjectKind: ClinicalChangesetSubjectKind,
): EnabledChangesetSubjectKind {
  if (!isEnabledChangesetSubjectKind(subjectKind)) {
    throw new ClinicalProposalError(
      CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_KIND_NOT_ENABLED,
      `主体类别 "${subjectKind}" 当前版本尚未启用，将在后续阶段开放`,
      422,
    )
  }
  return subjectKind
}

export function assertEnabledGroupKind(
  groupKind: ClinicalChangesetGroupKind,
  subjectKind: EnabledChangesetSubjectKind,
  options?: {
    readonly investigationKind?: ClinicalChangesetInvestigationKind | null | undefined
    readonly orderAction?: ClinicalChangesetOrderAction | null | undefined
  },
): EnabledChangesetGroupKind {
  if (!isEnabledChangesetGroupKind(groupKind)) {
    throw new ClinicalProposalError(
      CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_KIND_NOT_ENABLED,
      `组类型 "${groupKind}" 当前版本尚未启用，将在后续阶段开放`,
      422,
    )
  }
  if (groupKind === 'investigation-batch' && (options?.investigationKind === undefined || options.investigationKind === null)) {
    throw new ClinicalProposalError(
      CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
      'investigation-batch 组必须指定 investigationKind',
      400,
    )
  }
  if (groupKind !== 'investigation-batch' && options?.investigationKind !== undefined && options.investigationKind !== null) {
    throw new ClinicalProposalError(
      CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
      `组类型 "${groupKind}" 不允许指定 investigationKind`,
      400,
    )
  }
  if (groupKind === 'inpatient-order' && (options?.orderAction === undefined || options.orderAction === null)) {
    throw new ClinicalProposalError(
      CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
      'inpatient-order 组必须指定 orderAction',
      400,
    )
  }
  if (groupKind !== 'inpatient-order' && options?.orderAction !== undefined && options.orderAction !== null) {
    throw new ClinicalProposalError(
      CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
      `组类型 "${groupKind}" 不允许指定 orderAction`,
      400,
    )
  }
  if (
    subjectKind === 'outpatient'
    && (groupKind === 'inpatient-order' || groupKind === 'inpatient-discharge')
  ) {
    throw new ClinicalProposalError(
      CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
      `门诊主体不支持住院组类型 "${groupKind}"`,
      400,
    )
  }
  if (
    subjectKind === 'inpatient'
    && (groupKind === 'prescription-sheet' || groupKind === 'medication-conclusion')
  ) {
    throw new ClinicalProposalError(
      CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
      `住院主体不支持门诊用药组类型 "${groupKind}"`,
      400,
    )
  }
  return groupKind
}

// ── Field Path Locking Rules ─────────────────────────────────────────────────

export function addLockedFieldPaths(
  existing: readonly string[],
  additions: readonly string[],
): string[] {
  const merged = new Set<string>(existing)
  for (const path of additions) {
    const trimmed = path.trim()
    if (trimmed.length > 0) merged.add(trimmed)
  }
  return [...merged].toSorted()
}

export function isFieldPathLocked(
  lockedPaths: readonly string[],
  fieldPath: string,
  groupKind: EnabledChangesetGroupKind,
): boolean {
  const rootPrefix = CHANGESET_GROUP_ROOT_PREFIX[groupKind]
  const trimmed = fieldPath.trim()
  for (const locked of lockedPaths) {
    if (locked === rootPrefix || locked === '*') return true
    if (locked === trimmed) return true
    // 行级锁定覆盖该行下所有子字段
    if (trimmed.startsWith(`${locked}.`)) return true
    // 列表级锁定覆盖列表内全部行与子字段
    if (trimmed.startsWith(`${locked}[`)) return true
  }
  return false
}

/**
 * 从已导入的旧路径草稿载荷提取全部规范字段路径（标量字段与列表行路径），
 * 供首次编辑导入时合并写入 `locked_field_paths_json`。
 */
export function extractLockedFieldPathsFromPayload(
  groupKind: EnabledChangesetGroupKind,
  payload: Record<string, unknown>,
): string[] {
  const rootPrefix = CHANGESET_GROUP_ROOT_PREFIX[groupKind]
  const extracted: string[] = []
  for (const [key, value] of Object.entries(payload)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
          const rowId = (item as { readonly rowId?: unknown }).rowId
          if (typeof rowId === 'string' && rowId.trim().length > 0) {
            extracted.push(`${rootPrefix}.${key}[${rowId.trim()}]`)
          }
        }
      }
      continue
    }
    extracted.push(`${rootPrefix}.${key}`)
  }
  return addLockedFieldPaths([], extracted)
}

// ── Immutable Payload Mutation Helpers ───────────────────────────────────────

function clonePayload(payload: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(payload)) as Record<string, unknown>
}

function readItemsArray(
  payload: Record<string, unknown>,
  listField: string,
): Array<Record<string, unknown>> {
  const raw = payload[listField]
  if (!Array.isArray(raw)) return []
  return raw.filter((item): item is Record<string, unknown> => (
    typeof item === 'object' && item !== null && !Array.isArray(item)
  ))
}

export function applyFieldSet(
  payload: Record<string, unknown>,
  parsedPath: ParsedChangesetFieldPath,
  value: unknown,
): Record<string, unknown> {
  const next = clonePayload(payload)
  if (parsedPath.kind === 'scalar') {
    next[parsedPath.field] = value
    return next
  }
  if (parsedPath.kind === 'list') {
    if (!Array.isArray(value)) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
        `列表字段 "${parsedPath.canonicalPath}" 的值必须为数组`,
        400,
      )
    }
    next[parsedPath.listField] = value
    return next
  }
  const items = readItemsArray(next, parsedPath.listField)
  if (parsedPath.kind === 'list-row') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
        `列表行 "${parsedPath.canonicalPath}" 的值必须为对象`,
        400,
      )
    }
    const rowObject: Record<string, unknown> = {
      ...(value as Record<string, unknown>),
      rowId: parsedPath.rowId,
    }
    const existingIndex = items.findIndex(item => item.rowId === parsedPath.rowId)
    if (existingIndex >= 0) {
      items[existingIndex] = rowObject
    } else {
      items.push(rowObject)
    }
    next[parsedPath.listField] = items
    return next
  }
  // list-row-field
  const existingIndex = items.findIndex(item => item.rowId === parsedPath.rowId)
  if (existingIndex < 0) {
    throw new ClinicalProposalError(
      CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
      `未找到待修改的列表行 "${parsedPath.rowId}"`,
      400,
    )
  }
  const updated = { ...items[existingIndex], [parsedPath.subField]: value }
  if (parsedPath.root === 'diagnosis' && parsedPath.subField === 'catalogItemId' && items[existingIndex]?.catalogItemId !== value) {
    delete updated.evidence
  }
  items[existingIndex] = updated
  next[parsedPath.listField] = items
  return next
}

export function applyFieldClear(
  payload: Record<string, unknown>,
  parsedPath: ParsedChangesetFieldPath,
): Record<string, unknown> {
  const next = clonePayload(payload)
  if (parsedPath.kind === 'scalar') {
    delete next[parsedPath.field]
    return next
  }
  if (parsedPath.kind === 'list') {
    next[parsedPath.listField] = []
    return next
  }
  const items = readItemsArray(next, parsedPath.listField)
  if (parsedPath.kind === 'list-row') {
    next[parsedPath.listField] = items.filter(item => item.rowId !== parsedPath.rowId)
    return next
  }
  const existingIndex = items.findIndex(item => item.rowId === parsedPath.rowId)
  if (existingIndex >= 0) {
    const updatedRow = { ...items[existingIndex] }
    delete updatedRow[parsedPath.subField]
    items[existingIndex] = updatedRow
    next[parsedPath.listField] = items
  }
  return next
}

export function applyRowUpsert(
  payload: Record<string, unknown>,
  parsedPath: ParsedChangesetFieldPath,
  rowId: string,
  rowValue: Record<string, unknown>,
): Record<string, unknown> {
  if (parsedPath.kind !== 'list' && parsedPath.kind !== 'list-row') {
    throw new ClinicalProposalError(
      CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
      `字段路径 "${parsedPath.canonicalPath}" 不支持行级写入`,
      400,
    )
  }
  if (parsedPath.kind === 'list-row' && parsedPath.rowId !== rowId) {
    throw new ClinicalProposalError(
      CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
      `路径中的行编号 "${parsedPath.rowId}" 与 rowId "${rowId}" 不一致`,
      400,
    )
  }
  const next = clonePayload(payload)
  const items = readItemsArray(next, parsedPath.listField)
  const normalizedRow: Record<string, unknown> = { ...rowValue, rowId }
  const existingIndex = items.findIndex(item => item.rowId === rowId)
  if (existingIndex >= 0) {
    items[existingIndex] = normalizedRow
  } else {
    items.push(normalizedRow)
  }
  next[parsedPath.listField] = items
  return next
}

export function applyRowDelete(
  payload: Record<string, unknown>,
  parsedPath: ParsedChangesetFieldPath,
  rowId: string,
): Record<string, unknown> {
  if (parsedPath.kind !== 'list' && parsedPath.kind !== 'list-row') {
    throw new ClinicalProposalError(
      CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
      `字段路径 "${parsedPath.canonicalPath}" 不支持行级删除`,
      400,
    )
  }
  if (parsedPath.kind === 'list-row' && parsedPath.rowId !== rowId) {
    throw new ClinicalProposalError(
      CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
      `路径中的行编号 "${parsedPath.rowId}" 与 rowId "${rowId}" 不一致`,
      400,
    )
  }
  const next = clonePayload(payload)
  const items = readItemsArray(next, parsedPath.listField)
  next[parsedPath.listField] = items.filter(item => item.rowId !== rowId)
  return next
}

export function carryForwardDrafts(
  drafts: ChangesetAgentDraftEntry[],
  payload: Record<string, unknown>,
  now: string,
): ChangesetAgentDraftEntry[] {
  const rows = readItemsArray(payload, 'items')
  return drafts.map(entry => {
    if (entry.rowId === undefined || entry.kind === 'list-add') return entry
    const row = rows.find(item => item.rowId === entry.rowId)
    if (row === undefined) return entry
    return {
      ...entry,
      committedRow: committedDraftRowSchema.parse(row),
      stale: true,
      staleReason: entry.staleReason ?? 'target-row-committed',
      staleDetectedAt: entry.staleDetectedAt ?? now,
    }
  })
}

export function resolveDraftRowId(
  path: ParsedChangesetFieldPath,
  entry: ProposeDraftEntryInput | Pick<ChangesetAgentDraftEntry, 'kind' | 'rowId' | 'value'>,
): string | undefined {
  const operation = 'operation' in entry ? entry.operation : entry.kind
  const pathRowId = path.kind === 'list-row' || path.kind === 'list-row-field' ? path.rowId : undefined
  const valueRowId = (operation === 'list-add' || path.kind === 'list-row')
    && typeof entry.value === 'object' && entry.value !== null && 'rowId' in entry.value
    && typeof entry.value.rowId === 'string' && entry.value.rowId.length > 0 ? entry.value.rowId : undefined
  const rowId = pathRowId ?? entry.rowId ?? valueRowId
  const targetsRow = pathRowId !== undefined || (path.kind === 'list' && (operation === 'list-add' || operation === 'list-remove'))
  if ((rowId !== undefined && !targetsRow) || (entry.rowId !== undefined && entry.rowId !== rowId)
    || (valueRowId !== undefined && valueRowId !== rowId)) {
    if ('operation' in entry) {
      throw new ClinicalProposalError('CHANGESET_INVALID_FIELD_PATH', '字段路径与行编号不一致，请核对 rowId', 400)
    }
    throw new ClinicalProposalError('CHANGESET_REV_CONFLICT', '旧草稿的字段路径与行编号不一致，请逐条丢弃后重新提议', 409)
  }
  return rowId
}

export function applyAgentDraftEntryToPayload(
  payload: Record<string, unknown>,
  groupKind: EnabledChangesetGroupKind,
  entry: Pick<ChangesetAgentDraftEntry, 'fieldPath' | 'kind' | 'rowId' | 'value' | 'committedRow'>,
  options?: {
    readonly investigationKind?: ClinicalChangesetInvestigationKind | null | undefined
    readonly orderAction?: ClinicalChangesetOrderAction | null | undefined
    readonly hasConfirmedPrimaryDiagnosis?: boolean | undefined
  },
): {
  readonly payload: Record<string, unknown>
  readonly lockPaths: readonly string[]
} {
  const parsedPath = parseChangesetFieldPath(groupKind, entry.fieldPath, options)
  if (parsedPath === undefined) {
    throw new ClinicalProposalError(
      CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
      `无法识别的字段路径 "${entry.fieldPath}"`,
      400,
    )
  }
  const rowId = resolveDraftRowId(parsedPath, entry)
  if (entry.committedRow !== undefined) {
    if (entry.kind === 'list-remove') {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_MISMATCH,
        '原行已签批，不能通过草稿移除，请丢弃该建议',
        409,
      )
    }
    // 单条确认后才补回目标行。后续字段采纳以医生当前编辑为准。
    if (parsedPath.kind === 'list-row-field' && parsedPath.rowId === entry.committedRow.rowId) {
      const rows = readItemsArray(payload, parsedPath.listField)
      if (!rows.some(row => row.rowId === parsedPath.rowId)) {
        payload = { ...payload, [parsedPath.listField]: [...rows, entry.committedRow] }
      }
    }
  }
  if (entry.kind === 'list-add') {
    if (typeof entry.value !== 'object' || entry.value === null || Array.isArray(entry.value)) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
        `列表新增草稿 "${entry.fieldPath}" 缺少行对象内容`,
        400,
      )
    }
    const rowValue = entry.value as Record<string, unknown>
    if (rowId === undefined || rowId.length === 0) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
        `列表新增草稿 "${entry.fieldPath}" 缺少 rowId`,
        400,
      )
    }
    const listField = parsedPath.kind === 'list' || parsedPath.kind === 'list-row'
      ? parsedPath.listField
      : 'items'
    const rowCanonical = `${parsedPath.root}.${listField}[${rowId}]`
    // 尚无有效主诊断时，采纳首条非排除诊断建议自动落为主诊断；省略 verificationStatus 的非排除次诊断建议默认标为 unconfirmed（疑似/待查）。
    const isNonRefutedSecondaryDiagnosis =
      groupKind === 'diagnosis-set'
      && rowValue.role === 'secondary'
      && rowValue.verificationStatus !== 'refuted'
      && options?.hasConfirmedPrimaryDiagnosis !== undefined
    const promoteToPrimary =
      isNonRefutedSecondaryDiagnosis
      && options.hasConfirmedPrimaryDiagnosis === false
      && !readItemsArray(payload, listField).some(item => item.role === 'primary')
    const normalizedRowValue = isNonRefutedSecondaryDiagnosis
      ? {
          ...rowValue,
          ...(promoteToPrimary ? { role: 'primary' } : {}),
          ...(rowValue.verificationStatus === undefined ? { verificationStatus: 'unconfirmed' } : {}),
        }
      : rowValue
    return {
      payload: applyRowUpsert(payload, parsedPath, rowId, normalizedRowValue),
      lockPaths: [rowCanonical],
    }
  }
  if (entry.kind === 'list-remove') {
    if (rowId === undefined || rowId.length === 0) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
        `列表删除草稿 "${entry.fieldPath}" 缺少 rowId`,
        400,
      )
    }
    const listField = parsedPath.kind === 'list' || parsedPath.kind === 'list-row'
      ? parsedPath.listField
      : 'items'
    const rowCanonical = `${parsedPath.root}.${listField}[${rowId}]`
    return {
      payload: applyRowDelete(payload, parsedPath, rowId),
      lockPaths: [rowCanonical],
    }
  }
  // 核实状态属于原疾病，不能随着助手替换编码移交给另一诊断。
  if (groupKind === 'diagnosis-set' && parsedPath.kind === 'list-row-field' && parsedPath.subField === 'catalogItemId') {
    const row = readItemsArray(payload, parsedPath.listField).find(item => item.rowId === parsedPath.rowId)
    if (row && row.catalogItemId !== entry.value) {
      const statusPath = `${parsedPath.root}.${parsedPath.listField}[${parsedPath.rowId}].verificationStatus`
      const changed = applyFieldSet(payload, parsedPath, entry.value)
      return {
        payload: applyFieldSet(changed, { ...parsedPath, subField: 'verificationStatus', canonicalPath: statusPath }, 'unconfirmed'),
        lockPaths: [parsedPath.canonicalPath, statusPath],
      }
    }
  }
  return {
    payload: applyFieldSet(payload, parsedPath, entry.value),
    lockPaths: [parsedPath.canonicalPath],
  }
}

// ── B5 Physical Exam Boundary & Verbatim Vital-Signs Verification ────────────

const PHYSICAL_EXAM_MEASUREMENT_LOINC: Readonly<Record<PhysicalExamMeasurementCode, string>> = Object.freeze({
  temperature: '8310-5',
  pulse: '8867-4',
  respiration: '9279-1',
  'systolic-bp': '8480-6',
  'diastolic-bp': '8462-4',
  spo2: '59408-5',
  weight: '29463-7',
  height: '8302-2',
})

function normalizeMeasurementUnit(raw: string): string {
  const trimmed = raw.trim()
  const lower = trimmed.toLowerCase()
  if (lower === '°c' || lower === '℃' || lower === 'cel') return '°c'
  if (lower === '°f' || lower === '℉' || lower === '[degf]') return '°f'
  if (lower === 'mmhg' || lower === 'mm[hg]') return 'mmhg'
  if (lower === '/min' || lower === 'bpm' || trimmed === '次/分') return '/min'
  if (lower === '%' || lower === 'percent') return '%'
  if (lower === 'kg' || lower === 'cm') return lower
  return lower
}

interface FhirCodingLike {
  readonly code?: unknown
}

interface FhirQuantityLike {
  readonly code?: unknown
  readonly unit?: unknown
  readonly value?: unknown
}

interface FhirObservationComponentLike {
  readonly code?: { readonly coding?: readonly FhirCodingLike[] }
  readonly valueQuantity?: FhirQuantityLike
}

interface FhirObservationResourceLike {
  readonly resourceType?: unknown
  readonly id?: unknown
  readonly status?: unknown
  readonly subject?: { readonly reference?: unknown }
  readonly category?: ReadonlyArray<{ readonly coding?: readonly FhirCodingLike[] }>
  readonly code?: { readonly coding?: readonly FhirCodingLike[] }
  readonly valueQuantity?: FhirQuantityLike
  readonly component?: readonly FhirObservationComponentLike[]
  readonly meta?: { readonly versionId?: unknown }
}

export function assertPhysicalExamProposalBoundary(
  groupKind: EnabledChangesetGroupKind,
  rawFieldPath: string,
  operation: 'set' | 'list-add' | 'list-remove',
  value: unknown,
  context: {
    readonly patientId: string
    readonly readObservation: (observationId: string) => FhirObservationResourceLike | undefined
    readonly examTranscript?: string | undefined
  },
): ReadonlyArray<{ readonly reference: string; readonly versionId: string }> {
  if (groupKind !== 'clinical-note') return []
  if (isPhysicalExamFindingFieldPath(rawFieldPath)) {
    if (rawFieldPath === 'clinicalNote.physicalExamination' && operation === 'set'
      && context.examTranscript !== undefined && value === context.examTranscript) return []
    throw new ClinicalProposalError(
      CLINICAL_PROPOSAL_ERROR_CODES.PHYSICAL_EXAM_SOURCE_NOT_ALLOWED,
      '体格检查发现只能逐字引用同诊次口述查体专道的有效定稿',
      422,
    )
  }
  if (!isPhysicalExamMeasurementFieldPath(rawFieldPath)) return []
  if (operation === 'list-remove') return []

  const itemsToVerify: PhysicalExamMeasurementItem[] = []
  const trimmedPath = rawFieldPath.trim()
  if (trimmedPath === 'clinicalNote.physicalExamMeasurements' && operation === 'set') {
    if (!Array.isArray(value) || value.length === 0) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.PHYSICAL_EXAM_SOURCE_NOT_ALLOWED,
        '体格检查客观测量草稿必须提供带来源引用的已记录测量项',
        422,
      )
    }
    for (const rawItem of value) {
      const parsed = physicalExamMeasurementItemSchema.safeParse(rawItem)
      if (!parsed.success) {
        throw new ClinicalProposalError(
          CLINICAL_PROPOSAL_ERROR_CODES.PHYSICAL_EXAM_SOURCE_NOT_ALLOWED,
          '体格检查客观测量草稿缺少合法来源引用或测量值格式无效',
          422,
        )
      }
      itemsToVerify.push(parsed.data)
    }
  } else {
    const parsed = physicalExamMeasurementItemSchema.safeParse(value)
    if (!parsed.success) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.PHYSICAL_EXAM_SOURCE_NOT_ALLOWED,
        '体格检查客观测量草稿必须携带合法的已记录测量来源引用（Observation/<id>）与原值',
        422,
      )
    }
    itemsToVerify.push(parsed.data)
  }

  const verifiedRefs: Array<{ readonly reference: string; readonly versionId: string }> = []
  for (const item of itemsToVerify) {
    const observationId = item.sourceReference.slice('Observation/'.length)
    const observation = context.readObservation(observationId)
    if (
      observation === undefined
      || observation.resourceType !== 'Observation'
      || observation.status === 'cancelled'
      || observation.status === 'entered-in-error'
      || observation.subject?.reference !== `Patient/${context.patientId}`
    ) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.PHYSICAL_EXAM_SOURCE_NOT_ALLOWED,
        `体格检查测量来源 "${item.sourceReference}" 不存在或不属于当前患者`,
        422,
      )
    }
    const isVitalSigns = observation.category?.some(
      cat => cat.coding?.some(coding => coding.code === 'vital-signs'),
    ) === true
    if (!isVitalSigns) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.PHYSICAL_EXAM_SOURCE_NOT_ALLOWED,
        `体格检查测量来源 "${item.sourceReference}" 不是已记录的生命体征客观测量`,
        422,
      )
    }
    const expectedLoinc = PHYSICAL_EXAM_MEASUREMENT_LOINC[item.code]
    const matchedComponent = observation.component?.find(comp => (
      comp.code?.coding?.some(coding => coding.code === expectedLoinc) === true
    ))
    const directMatches = observation.code?.coding?.some(coding => coding.code === expectedLoinc) === true
    const recordedQuantity = matchedComponent?.valueQuantity ?? (directMatches ? observation.valueQuantity : undefined)
    if (
      recordedQuantity === undefined
      || typeof recordedQuantity.value !== 'number'
      || Math.abs(recordedQuantity.value - item.value) > 1e-6
    ) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.PHYSICAL_EXAM_SOURCE_NOT_ALLOWED,
        `体格检查测量值与来源 "${item.sourceReference}" 的客观记录原值不一致`,
        422,
      )
    }
    const recordedUnits = [recordedQuantity.unit, recordedQuantity.code]
      .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      .map(normalizeMeasurementUnit)
    if (recordedUnits.length > 0 && !recordedUnits.includes(normalizeMeasurementUnit(item.unit))) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.PHYSICAL_EXAM_SOURCE_NOT_ALLOWED,
        `体格检查测量单位 "${item.unit}" 与来源 "${item.sourceReference}" 的客观记录单位不一致`,
        422,
      )
    }
    const versionId = typeof observation.meta?.versionId === 'string' && observation.meta.versionId.length > 0
      ? observation.meta.versionId
      : '1'
    verifiedRefs.push({
      reference: item.sourceReference,
      versionId,
    })
  }
  return verifiedRefs
}

// ── Legacy Outpatient Draft Converters (A8 First-Edit Import) ────────────────

export function legacyClinicalDocumentToNotePayload(
  doc: z.infer<typeof clinicalDocumentDraftContentSchema>,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {}
  if (doc.chiefComplaint.length > 0) payload.chiefComplaint = doc.chiefComplaint
  if (doc.historyOfPresentIllness.length > 0) payload.presentIllness = doc.historyOfPresentIllness
  if (doc.priorMedicalHistory !== undefined && doc.priorMedicalHistory.length > 0) {
    payload.pastHistory = doc.priorMedicalHistory
  }
  if (doc.allergyHistory !== undefined && doc.allergyHistory.length > 0) {
    payload.allergyHistory = doc.allergyHistory
  }
  if (doc.familyHistory !== undefined && doc.familyHistory.length > 0) {
    payload.familyHistory = doc.familyHistory
  }
  if (doc.menstrualHistory !== undefined && doc.menstrualHistory.length > 0) {
    payload.menstrualHistory = doc.menstrualHistory
  }
  if (doc.obstetricHistory !== undefined && doc.obstetricHistory.length > 0) {
    payload.obstetricHistory = doc.obstetricHistory
  }
  if (doc.physicalExamination.length > 0) payload.physicalExamination = doc.physicalExamination
  if (doc.auxiliaryExamination !== undefined && doc.auxiliaryExamination.length > 0) {
    payload.auxiliaryExamination = doc.auxiliaryExamination
  }
  if (doc.assessment.length > 0) payload.assessment = doc.assessment
  if (doc.disposition.length > 0) payload.disposition = doc.disposition
  if (doc.followUp.length > 0) payload.followUp = doc.followUp
  return payload
}

export function legacyDiagnosisToGroupPayload(
  entries: readonly DiagnosisDraftEntry[],
): Record<string, unknown> {
  return {
    items: entries.map((entry, index) => ({
      rowId: `legacy-dx-${index + 1}`,
      catalogItemId: entry.catalogItemId,
      role: entry.role,
      evidence: entry.evidence, verificationStatus: entry.verificationStatus,
      ...(entry.note === undefined ? {} : { note: entry.note }),
    })),
  }
}

export function legacyPrescriptionToGroupPayload(
  items: readonly PrescriptionDraftItem[],
): Record<string, unknown> {
  return {
    items: items.map((item, index) => ({
      rowId: `legacy-rx-${index + 1}`,
      catalogItemId: item.catalogItemId,
      doseText: item.doseText,
      frequencyCode: item.frequencyCode,
      routeCode: item.routeCode,
      quantity: item.quantity,
      ...(item.courseDays === undefined ? {} : { courseDays: item.courseDays }),
      ...(item.instructions === undefined ? {} : { instructions: item.instructions }),
    })),
  }
}

export function legacyInvestigationToGroupPayload(
  draft:
    | { readonly kind: 'laboratory'; readonly catalogItemId: string; readonly indicationCode: string }
    | { readonly kind: 'examination' | 'imaging'; readonly serviceId: string; readonly indication: string }
    | { readonly kind: 'pathology'; readonly serviceId: string; readonly purpose: string; readonly sourceProcedureReference: string },
): Record<string, unknown> {
  if (draft.kind === 'laboratory') {
    return {
      items: [{
        rowId: 'legacy-lab-1',
        catalogItemId: draft.catalogItemId,
        indicationCode: draft.indicationCode,
      }],
    }
  }
  if (draft.kind === 'pathology') {
    return {
      items: [{
        rowId: 'legacy-pathology-1',
        serviceId: draft.serviceId,
        purpose: draft.purpose,
        sourceProcedureReference: draft.sourceProcedureReference,
      }],
    }
  }
  return {
    items: [{
      rowId: `legacy-${draft.kind}-1`,
      serviceId: draft.serviceId,
      indication: draft.indication,
    }],
  }
}

// ── Sign Payload Digests, Ordering & Execution Metadata ──────────────────────

export function hasAdoptedGroupContent(
  groupKind: ClinicalChangesetGroupKind,
  payload: Record<string, unknown>,
): boolean {
  if (groupKind === 'diagnosis-set' || groupKind === 'investigation-batch' || groupKind === 'prescription-sheet') {
    return Array.isArray(payload.items) && payload.items.length > 0
  }
  if (groupKind === 'medication-conclusion') {
    return payload.decision === 'no-medication'
  }
  return Object.entries(payload).some(([, value]) => {
    if (value === undefined || value === null) return false
    if (typeof value === 'string') return value.trim().length > 0
    if (Array.isArray(value)) return value.length > 0
    return true
  })
}

export { hasDraftClinicianContent, isEmptyDraftGroup }

export function computeGroupPayloadSha256(payload: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJsonStringify(payload)).digest('hex')
}

export function computePreviewPayloadDigest(
  rev: number,
  sortedGroups: ReadonlyArray<{
    readonly groupId: string
    readonly groupKind: ClinicalChangesetGroupKind
    readonly investigationKind: ClinicalChangesetInvestigationKind | null
    readonly orderAction: ClinicalChangesetOrderAction | null
    readonly executionBinding?: ClinicalChangesetExecutionBinding | null | undefined
    readonly payloadSha256: string
  }>,
  preview: Omit<ClinicalChangesetSignPreviewResult, 'payloadDigest' | 'checkedAt'>,
): string {
  return createHash('sha256').update(canonicalJsonStringify({
    rev,
    changesetId: preview.changesetId,
    subjectKind: preview.subjectKind,
    subjectId: preview.subjectId,
    expectedVersions: preview.expectedVersions,
    selectedGroupIds: preview.selectedGroupIds,
    ...(preview.reportReview ? { reportReview: preview.reportReview } : {}),
    results: preview.groups,
    canSign: preview.canSign,
    degraded: preview.degraded,
    degradedMessage: preview.degradedMessage,
    requiresSummaryConfirmation: preview.requiresSummaryConfirmation,
    unadoptedAgentDraftCount: preview.unadoptedAgentDraftCount,
    groups: sortedGroups.map(group => ({
      groupId: group.groupId,
      groupKind: group.groupKind,
      investigationKind: group.investigationKind,
      orderAction: group.orderAction,
      ...(group.executionBinding === undefined ? {} : { executionBinding: group.executionBinding }),
      payloadSha256: group.payloadSha256,
    })),
  })).digest('hex')
}

export interface ResolvedGroupExecutionMetadata {
  readonly executionBinding: ClinicalChangesetExecutionBinding
  readonly catalogOperationId: string
  readonly commandOperation: string
}

export function mapGroupToExternalWriteKind(
  groupKind: EnabledChangesetGroupKind,
  orderAction?: ClinicalChangesetOrderAction | null,
): ExternalClinicalWriteKind | null {
  switch (groupKind) {
    case 'clinical-note':
    case 'diagnosis-set':
    case 'inpatient-discharge':
      // 病历、诊断与出院医嘱仅走内部命令，不得降级为外部写端口或结构化指令
      return null
    case 'investigation-batch':
      return 'diagnostic-request-draft'
    case 'prescription-sheet':
    case 'medication-conclusion':
      return 'medication-order-draft'
    case 'inpatient-order':
      if (orderAction === 'investigation-issue') return 'diagnostic-request-draft'
      if (orderAction === 'issue' || orderAction === 'request-stop') return 'medication-order-draft'
      return null
  }
}

export function isStructuredDirectiveSupportedGroup(
  subjectKind: EnabledChangesetSubjectKind,
  groupKind: EnabledChangesetGroupKind,
): boolean {
  return subjectKind === 'outpatient' && (
    groupKind === 'prescription-sheet'
    || groupKind === 'medication-conclusion'
    || groupKind === 'investigation-batch'
  )
}

export interface ResolveGroupExecutionBindingInput {
  readonly subjectKind: EnabledChangesetSubjectKind
  readonly groupKind: EnabledChangesetGroupKind
  readonly orderAction?: ClinicalChangesetOrderAction | null | undefined
  readonly hasOutpatientModule: boolean
  readonly hasInpatientModule: boolean
  readonly hasDiagnosticsModule: boolean
  readonly hasPharmacyModule: boolean
  readonly externalWriteProvider: 'internal' | 'external-adapter' | 'unconnected'
  readonly externalWriteCapabilities?: ExternalClinicalWriteCapabilities | undefined
}

/**
 * 按规则确定单组执行绑定（签批冻结时确定，冻结后不可更改）：
 * 1. 病历（clinical-note）与诊断（diagnosis-set）只能走 internal-command；
 * 2. 负责该组的内置模块已启用 → internal-command；
 * 3. 否则，内核端口注册表中 external-clinical-write 的提供方不是 unconnected 且能力声明支持该类写入 → external-write-port；
 * 4. 否则，属于结构化指令覆盖范围（门诊处方、无需用药、门诊检查）→ structured-directive；
 * 5. 其余不可执行组合抛出 422 CHANGESET_GROUP_KIND_NOT_ENABLED。
 */
export function resolveGroupExecutionBinding(
  input: ResolveGroupExecutionBindingInput,
): ClinicalChangesetExecutionBinding {
  if (input.groupKind === 'clinical-note' || input.groupKind === 'diagnosis-set') {
    if (!input.hasOutpatientModule) {
      throw new ClinicalProposalError(
        CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_KIND_NOT_ENABLED,
        `组类型 "${input.groupKind}" 仅支持内部命令执行，但门诊模块未启用`,
        422,
      )
    }
    return 'internal-command'
  }

  let builtInModuleEnabled = false
  switch (input.groupKind) {
    case 'investigation-batch':
      builtInModuleEnabled = input.hasDiagnosticsModule
      break
    case 'prescription-sheet':
    case 'medication-conclusion':
      builtInModuleEnabled = input.hasPharmacyModule
      break
    case 'inpatient-order':
      builtInModuleEnabled = input.orderAction === 'investigation-issue'
        ? input.hasDiagnosticsModule
        : input.hasPharmacyModule
      break
    case 'inpatient-discharge':
      builtInModuleEnabled = input.hasInpatientModule
      break
  }

  if (builtInModuleEnabled) {
    return 'internal-command'
  }

  const writeKind = mapGroupToExternalWriteKind(input.groupKind, input.orderAction)
  if (
    writeKind !== null
    && input.externalWriteProvider !== 'unconnected'
    && input.externalWriteCapabilities !== undefined
    && input.externalWriteCapabilities.provider !== 'unconnected'
    && !input.externalWriteCapabilities.readOnly
    && input.externalWriteCapabilities.supportedWriteKinds.includes(writeKind)
  ) {
    return 'external-write-port'
  }

  if (isStructuredDirectiveSupportedGroup(input.subjectKind, input.groupKind)) {
    return 'structured-directive'
  }

  throw new ClinicalProposalError(
    CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_GROUP_KIND_NOT_ENABLED,
    `组类型 "${input.groupKind}" 对应的内置模块未启用且外部临床写入通道未支持，当前装配不支持执行`,
    422,
  )
}

export function resolveGroupExecutionMetadata(
  groupKind: EnabledChangesetGroupKind,
  options: {
    readonly investigationKind?: ClinicalChangesetInvestigationKind | null | undefined
    readonly orderAction?: ClinicalChangesetOrderAction | null | undefined
    readonly hasSignedClinicalNote?: boolean | undefined
    readonly executionBinding?: ClinicalChangesetExecutionBinding | undefined
  },
): ResolvedGroupExecutionMetadata {
  const executionBinding: ClinicalChangesetExecutionBinding = options.executionBinding ?? 'internal-command'
  switch (groupKind) {
    case 'clinical-note':
      return options.hasSignedClinicalNote === true
        ? {
            executionBinding,
            catalogOperationId: 'clinical-document.revise',
            commandOperation: 'clinical-document.revise',
          }
        : {
            executionBinding,
            catalogOperationId: 'encounter.clinical-document.sign',
            commandOperation: 'clinical-document.sign',
          }
    case 'diagnosis-set':
      return {
        executionBinding,
        catalogOperationId: 'encounter.diagnosis.confirm',
        commandOperation: 'encounter.confirm-diagnosis',
      }
    case 'investigation-batch':
      switch (options.investigationKind) {
        case 'laboratory':
          return {
            executionBinding,
            catalogOperationId: 'encounter.laboratory-request.issue',
            commandOperation: 'laboratory-request.issue',
          }
        case 'examination':
          return {
            executionBinding,
            catalogOperationId: 'encounter.examination-request.issue',
            commandOperation: 'examination-request.issue',
          }
        case 'imaging':
          return {
            executionBinding,
            catalogOperationId: 'encounter.imaging-request.issue',
            commandOperation: 'imaging-request.issue',
          }
        case 'pathology':
          return {
            executionBinding,
            catalogOperationId: 'encounter.pathology-request.issue',
            commandOperation: 'pathology-request.issue',
          }
        default:
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
            'investigation-batch 组缺少合法的 investigationKind',
            400,
          )
      }
    case 'prescription-sheet':
      return {
        executionBinding,
        catalogOperationId: 'encounter.prescription.issue',
        commandOperation: 'encounter.issue-prescription',
      }
    case 'medication-conclusion':
      return {
        executionBinding,
        catalogOperationId: 'encounter.medication-conclusion.confirm-none',
        commandOperation: 'encounter.confirm-no-medication',
      }
    case 'inpatient-order':
      switch (options.orderAction) {
        case 'issue':
          return {
            executionBinding,
            catalogOperationId: 'inpatient.order.issue',
            commandOperation: 'inpatient.order.issue',
          }
        case 'request-stop':
          return {
            executionBinding,
            catalogOperationId: 'inpatient.order.request-stop',
            commandOperation: 'inpatient.order.request-stop',
          }
        case 'investigation-issue':
          return {
            executionBinding,
            catalogOperationId: 'inpatient.investigation.issue',
            commandOperation: 'inpatient.investigation.issue',
          }
        default:
          throw new ClinicalProposalError(
            CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_INVALID_FIELD_PATH,
            'inpatient-order 组缺少合法的 orderAction',
            400,
          )
      }
    case 'inpatient-discharge':
      return {
        executionBinding,
        catalogOperationId: 'inpatient.discharge.issue',
        commandOperation: 'inpatient.discharge.issue',
      }
  }
}

/**
 * 按优先级计算待签批变更的待处理原因：
 * 失败（`fencing-lost` / `group-failed`）优先于对账冻结（`outcome-ambiguous`），
 * 两者均优先于下游退回或取消（`downstream-returned`）；均不存在时返回 `null`（变更回到 `open`）。
 */
export function resolveChangesetAttentionReason(
  groups: ReadonlyArray<{
    readonly status: ClinicalChangesetGroupStatus
    readonly error_json?: string | null | undefined
    readonly reconciliation_state?: string | null | undefined
    readonly downstream_status?: ClinicalChangesetDownstreamStatus | null | undefined
    readonly return_resolution?: ClinicalChangesetReturnResolution | null | undefined
  }>,
): ClinicalChangesetAttentionReason | null {
  const failedGroups = groups.filter(group => group.status === 'failed')
  if (failedGroups.length > 0) {
    const hasFencingLost = failedGroups.some(group => {
      if (typeof group.error_json !== 'string') return false
      try {
        const parsed = changesetSignGroupErrorSchema.safeParse(JSON.parse(group.error_json))
        return parsed.success && parsed.data.code === CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_FENCING_LOST
      } catch {
        return false
      }
    })
    return hasFencingLost ? 'fencing-lost' : 'group-failed'
  }
  const hasAmbiguousOrFrozen = groups.some(
    group => group.status === 'ambiguous' || group.reconciliation_state === 'frozen',
  )
  if (hasAmbiguousOrFrozen) {
    return 'outcome-ambiguous'
  }
  const hasUnresolvedDownstreamReturn = groups.some(
    group => group.status === 'committed'
      && (group.downstream_status === 'returned' || group.downstream_status === 'cancelled')
      && (group.return_resolution === null || group.return_resolution === undefined),
  )
  if (hasUnresolvedDownstreamReturn) {
    return 'downstream-returned'
  }
  return null
}

const EXECUTION_BINDING_ORDER: Readonly<Record<ClinicalChangesetExecutionBinding, number>> = Object.freeze({
  'internal-command': 0,
  'external-write-port': 1,
  'structured-directive': 2,
})

export function sortGroupsForExecution<
  T extends {
    readonly stepNo: number
    readonly createdSeq: number
    readonly executionBinding: ClinicalChangesetExecutionBinding
  },
>(groups: readonly T[]): T[] {
  return [...groups].toSorted((left, right) => {
    if (left.stepNo !== right.stepNo) return left.stepNo - right.stepNo
    const bindingDiff = EXECUTION_BINDING_ORDER[left.executionBinding] - EXECUTION_BINDING_ORDER[right.executionBinding]
    if (bindingDiff !== 0) return bindingDiff
    return left.createdSeq - right.createdSeq
  })
}

export function mapGroupKindToCompletionTarget(
  groupKind: ClinicalChangesetGroupKind,
  investigationKind: ClinicalChangesetInvestigationKind | null,
): EncounterCompletionTarget {
  switch (groupKind) {
    case 'diagnosis-set':
      return 'diagnosis'
    case 'investigation-batch':
      return investigationKind ?? 'laboratory'
    case 'prescription-sheet':
    case 'medication-conclusion':
      return 'medication-conclusion'
    default:
      return 'clinical-document'
  }
}
