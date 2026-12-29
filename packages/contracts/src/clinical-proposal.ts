import { changesetFieldOriginsMapSchema, changesetSourceReferenceSchema } from './clinical-document-origin.ts'
import { z } from 'zod'
import { clinicalReportedFactReferenceSchema } from './clinical-reported-fact.ts'
import { clinicalOverrideInputSchema } from './clinical-quality.ts'
import { commandResponseSchema, diagnosisDraftEntrySchema, diagnosisVerificationStatusSchema } from './his.ts'
import { medicationRouteSchema } from './medication-safety.ts'

// ── Subject, Status, Group Kind & Step Constants ─────────────────────────────

export const clinicalChangesetSubjectKindSchema = z.enum([
  'outpatient',
  'inpatient',
  'patient',
  'care-plan',
  'diagnostic-closure',
])
export type ClinicalChangesetSubjectKind = z.infer<typeof clinicalChangesetSubjectKindSchema>

export const ENABLED_CHANGESET_SUBJECT_KINDS = ['outpatient', 'inpatient'] as const
export type EnabledChangesetSubjectKind = (typeof ENABLED_CHANGESET_SUBJECT_KINDS)[number]

export const clinicalChangesetStatusSchema = z.enum([
  'open',
  'executing',
  'attention-required',
  'closed',
])
export type ClinicalChangesetStatus = z.infer<typeof clinicalChangesetStatusSchema>

export const clinicalChangesetAttentionReasonSchema = z.enum([
  'group-failed',
  'outcome-ambiguous',
  'fencing-lost',
  'downstream-returned',
])
export type ClinicalChangesetAttentionReason = z.infer<typeof clinicalChangesetAttentionReasonSchema>

export const clinicalChangesetClosedReasonSchema = z.enum([
  'encounter-completed',
  'discharged',
  'encounter-cancelled',
])
export type ClinicalChangesetClosedReason = z.infer<typeof clinicalChangesetClosedReasonSchema>

export const clinicalChangesetGroupKindSchema = z.enum([
  'clinical-note',
  'diagnosis-set',
  'investigation-batch',
  'prescription-sheet',
  'medication-conclusion',
  'inpatient-order',
  'inpatient-discharge',
  'longitudinal-action',
])
export type ClinicalChangesetGroupKind = z.infer<typeof clinicalChangesetGroupKindSchema>

export const ENABLED_CHANGESET_GROUP_KINDS = [
  'clinical-note',
  'diagnosis-set',
  'investigation-batch',
  'prescription-sheet',
  'medication-conclusion',
  'inpatient-order',
  'inpatient-discharge',
] as const
export type EnabledChangesetGroupKind = (typeof ENABLED_CHANGESET_GROUP_KINDS)[number]

export const clinicalChangesetInvestigationKindSchema = z.enum([
  'laboratory',
  'examination',
  'imaging',
  'pathology',
])
export type ClinicalChangesetInvestigationKind = z.infer<typeof clinicalChangesetInvestigationKindSchema>

export const clinicalChangesetOrderActionSchema = z.enum([
  'issue',
  'request-stop',
  'investigation-issue',
])
export type ClinicalChangesetOrderAction = z.infer<typeof clinicalChangesetOrderActionSchema>

export const clinicalChangesetGroupStatusSchema = z.enum([
  'draft',
  'queued',
  'executing',
  'committed',
  'ambiguous',
  'failed',
  'skipped',
  'discarded',
])
export type ClinicalChangesetGroupStatus = z.infer<typeof clinicalChangesetGroupStatusSchema>

export const clinicalChangesetExecutionBindingSchema = z.enum([
  'internal-command',
  'external-write-port',
  'structured-directive',
])
export type ClinicalChangesetExecutionBinding = z.infer<typeof clinicalChangesetExecutionBindingSchema>

export const clinicalChangesetReconciliationStateSchema = z.enum([
  'frozen',
  'confirmed-applied',
  'confirmed-not-applied',
])
export type ClinicalChangesetReconciliationState = z.infer<typeof clinicalChangesetReconciliationStateSchema>

export const clinicalChangesetReconciliationVerdictSchema = z.enum([
  'confirmed-applied',
  'confirmed-not-applied',
])
export type ClinicalChangesetReconciliationVerdict = z.infer<typeof clinicalChangesetReconciliationVerdictSchema>

export const clinicalDirectiveKindSchema = z.enum([
  'investigation-batch',
  'prescription-sheet',
  'medication-conclusion',
])
export type ClinicalDirectiveKind = z.infer<typeof clinicalDirectiveKindSchema>

export const clinicalDirectiveReceiptStatusSchema = z.enum([
  'pending-copy-acknowledgement',
  'acknowledged',
])
export type ClinicalDirectiveReceiptStatus = z.infer<typeof clinicalDirectiveReceiptStatusSchema>

export const clinicalChangesetDownstreamStatusSchema = z.enum([
  'accepted',
  'returned',
  'cancelled',
  'completed',
])
export type ClinicalChangesetDownstreamStatus = z.infer<typeof clinicalChangesetDownstreamStatusSchema>

export const clinicalChangesetDownstreamSourceSchema = z.enum([
  'internal-pharmacist-review',
  'internal-ward-nurse-verification',
  'internal-pharmacist-dispensing',
  'external-system',
])
export type ClinicalChangesetDownstreamSource = z.infer<typeof clinicalChangesetDownstreamSourceSchema>

export const clinicalChangesetReturnResolutionSchema = z.enum([
  'resubmitted',
  'abandoned',
])
export type ClinicalChangesetReturnResolution = z.infer<typeof clinicalChangesetReturnResolutionSchema>

export const CHANGESET_GROUP_STEP_NO: Readonly<Record<ClinicalChangesetGroupKind, number>> = Object.freeze({
  'clinical-note': 0,
  'diagnosis-set': 1,
  'investigation-batch': 2,
  'prescription-sheet': 3,
  'medication-conclusion': 3,
  'inpatient-order': 5,
  'inpatient-discharge': 6,
  'longitudinal-action': 7,
})

export const CHANGESET_GROUP_ROOT_PREFIX: Readonly<Record<EnabledChangesetGroupKind, string>> = Object.freeze({
  'clinical-note': 'clinicalNote',
  'diagnosis-set': 'diagnosis',
  'investigation-batch': 'investigation',
  'prescription-sheet': 'prescription',
  'medication-conclusion': 'medicationConclusion',
  'inpatient-order': 'inpatientOrder',
  'inpatient-discharge': 'inpatientDischarge',
})

export const CHANGESET_SAGA_DEFINITION_VERSION = 'changeset-sign-v1' as const
export const CHANGESET_PREVIEW_BUDGET_MS = 80 as const
export const CHANGESET_PREVIEW_DEGRADED_MESSAGE = '部分安全校验将在签批执行时进行' as const

export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalJsonStringify(item)).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJsonStringify(entryValue)}`).join(',')}}`
}

export const CLINICAL_PROPOSAL_ERROR_CODES = {
  CHANGESET_REV_CONFLICT: 'CHANGESET_REV_CONFLICT',
  CHANGESET_PREVIEW_STALE: 'CHANGESET_PREVIEW_STALE',
  CHANGESET_EXECUTING: 'CHANGESET_EXECUTING',
  CHANGESET_ATTENTION_REQUIRED: 'CHANGESET_ATTENTION_REQUIRED',
  CHANGESET_PREREQUISITE_UNSIGNED: 'CHANGESET_PREREQUISITE_UNSIGNED',
  CHANGESET_FENCING_LOST: 'CHANGESET_FENCING_LOST',
  CHANGESET_OWNS_DRAFT: 'CHANGESET_OWNS_DRAFT',
  CHANGESET_GROUP_RECONCILIATION_FROZEN: 'CHANGESET_GROUP_RECONCILIATION_FROZEN',
  CHANGESET_GROUP_KIND_NOT_ENABLED: 'CHANGESET_GROUP_KIND_NOT_ENABLED',
  PHYSICAL_EXAM_SOURCE_NOT_ALLOWED: 'PHYSICAL_EXAM_SOURCE_NOT_ALLOWED',
  CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED: 'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED',
  CHANGESET_NOT_FOUND: 'CHANGESET_NOT_FOUND',
  CHANGESET_CLOSED: 'CHANGESET_CLOSED',
  CHANGESET_INVALID_FIELD_PATH: 'CHANGESET_INVALID_FIELD_PATH',
  CHANGESET_DRAFT_NOT_FOUND: 'CHANGESET_DRAFT_NOT_FOUND',
  CHANGESET_GROUP_MISMATCH: 'CHANGESET_GROUP_MISMATCH',
  CHANGESET_NO_ADOPTED_CONTENT: 'CHANGESET_NO_ADOPTED_CONTENT',
} as const

export function isEnabledChangesetSubjectKind(
  kind: ClinicalChangesetSubjectKind,
): kind is EnabledChangesetSubjectKind {
  return kind === 'outpatient' || kind === 'inpatient'
}

export function isEnabledChangesetGroupKind(
  kind: ClinicalChangesetGroupKind,
): kind is EnabledChangesetGroupKind {
  return kind !== 'longitudinal-action'
}

export const changesetReturnSourceSchema = z.object({
  changesetId: z.string().min(1).max(128),
  groupId: z.string().min(1).max(128),
  downstreamStatusSeq: z.number().int().nonnegative(),
}).strict()
export type ChangesetReturnSource = z.infer<typeof changesetReturnSourceSchema>

const personalItemKey = z.string().regex(/^[a-f0-9]{64}$/)
export const personalItemsQuerySchema = z.object({ key: personalItemKey.optional() }).strict()
export const personalReturnSchema = z.object({
  key: personalItemKey,
  kind: z.literal('downstream-return'),
  patientName: z.string().min(1),
  target: changesetReturnSourceSchema.extend({ subjectId: z.string().min(1),
    section: z.enum(['prescription', 'laboratory']), investigationKind: clinicalChangesetInvestigationKindSchema.nullable(),
  }),
}).strict()
export const personalDomainItemSchema = z.object({
  key: personalItemKey,
  kind: z.enum(['closure-review', 'followup-escalation', 'post-visit-return', 'previsit-red-flag']),
  target: z.object({ reference: z.string().min(1).max(128), revision: z.number().int().nonnegative() }).strict(),
}).strict()
export type PersonalDomainItem = z.infer<typeof personalDomainItemSchema>
export const personalItemsResponseSchema = z.object({ items: z.array(z.union([personalReturnSchema, personalDomainItemSchema])) }).strict()
export type PersonalReturn = z.infer<typeof personalReturnSchema>
export type PersonalItemsResponse = z.infer<typeof personalItemsResponseSchema>

export function downstreamReturnDraftGroupId(
  group: { readonly groupId: string; readonly createdSeq: number },
  groups: readonly { readonly groupId: string; readonly status: ClinicalChangesetGroupStatus }[] = [],
): string {
  const prefix = `return-${group.createdSeq}`
  let candidate = prefix
  let attempt = 0
  while (candidate === group.groupId || groups.some(existing => existing.groupId === candidate)) {
    candidate = `${prefix}-${++attempt}`
  }
  return candidate
}

export function changesetGroupSlotKey(
  groupKind: ClinicalChangesetGroupKind,
  investigationKind?: ClinicalChangesetInvestigationKind | null,
): string | null {
  if (groupKind === 'inpatient-order') return null
  const slotGroup = groupKind === 'prescription-sheet' || groupKind === 'medication-conclusion'
    ? 'medication'
    : groupKind
  return `${slotGroup}:${investigationKind ?? ''}`
}

function hasNonEmptyDraftValue(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim().length > 0
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'boolean') return true
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(hasNonEmptyDraftValue)
  }
  return true
}

/**
 * 判断草稿组的医生内容层（`payload`）是否包含任意非空字段。
 * 与“是否可签批”语义（`hasAdoptedGroupContent`）独立：例如 `medication-conclusion`
 * 仅含非空 `reason` 尚未设 `decision` 时不可签批，但已包含医生内容，不可视为可自动丢弃的空草稿。
 */
export function hasDraftClinicianContent(
  groupKind: ClinicalChangesetGroupKind,
  payload: Record<string, unknown>,
): boolean {
  switch (groupKind) {
    case 'diagnosis-set':
    case 'investigation-batch':
    case 'prescription-sheet':
      return (Array.isArray(payload.items) && payload.items.length > 0)
        || Object.entries(payload).some(([key, value]) => key !== 'items' && hasNonEmptyDraftValue(value))
    case 'medication-conclusion':
      return payload.decision === 'no-medication'
        || (typeof payload.reason === 'string' && payload.reason.trim().length > 0)
        || Object.entries(payload).some(
          ([key, value]) => key !== 'decision' && key !== 'reason' && hasNonEmptyDraftValue(value),
        )
    case 'clinical-note':
    case 'inpatient-order':
    case 'inpatient-discharge':
    case 'longitudinal-action':
      return Object.values(payload).some(hasNonEmptyDraftValue)
  }
}

export function isEmptyDraftGroup(
  groupKind: ClinicalChangesetGroupKind,
  payload: Record<string, unknown>,
  agentDraftCount: number,
): boolean {
  return agentDraftCount === 0 && !hasDraftClinicianContent(groupKind, payload)
}

export interface DownstreamReturnCandidateGroup {
  readonly groupId: string
  readonly groupKind: ClinicalChangesetGroupKind
  readonly investigationKind: ClinicalChangesetInvestigationKind | null
  readonly status: ClinicalChangesetGroupStatus
  readonly payload: Record<string, unknown>
  readonly agentDraftCount: number
  readonly returnSource?: Pick<ChangesetReturnSource, 'groupId' | 'downstreamStatusSeq'> | undefined
}

export interface DownstreamReturnTargetRef {
  readonly groupId: string
  readonly groupKind: ClinicalChangesetGroupKind
  readonly investigationKind: ClinicalChangesetInvestigationKind | null
  readonly downstreamStatusSeq?: number | null | undefined
}

export function isDownstreamReturnLinkedGroup(
  candidate: Pick<DownstreamReturnCandidateGroup, 'returnSource'>,
  target: Pick<DownstreamReturnTargetRef, 'groupId' | 'downstreamStatusSeq'>,
): boolean {
  return target.downstreamStatusSeq !== undefined
    && target.downstreamStatusSeq !== null
    && candidate.returnSource?.groupId === target.groupId
    && candidate.returnSource.downstreamStatusSeq === target.downstreamStatusSeq
}

const OPEN_SLOT_GROUP_STATUSES: ReadonlySet<ClinicalChangesetGroupStatus> = new Set([
  'draft',
  'queued',
  'executing',
  'failed',
  'ambiguous',
])

/**
 * 统一判定下游退回重签的占位冲突与可自动清理的空草稿组，供服务端 `edit(returnSource)` 与前端
 * `DownstreamReturnPanel` 共用，确保包括 `inpatient-order` 在内的所有组类型判定完全对称。
 */
export function inspectDownstreamReturnOccupancy<T extends DownstreamReturnCandidateGroup>(
  target: DownstreamReturnTargetRef,
  groups: readonly T[],
): {
  readonly blockingGroups: readonly T[]
  readonly blockingDraft: T | undefined
  readonly autoDiscardableEmptyDrafts: readonly T[]
} {
  const targetSlotKey = changesetGroupSlotKey(target.groupKind, target.investigationKind)
  const blockingGroups: T[] = []
  const autoDiscardableEmptyDrafts: T[] = []

  for (const group of groups) {
    if (group.status === 'discarded' || group.status === 'skipped') continue
    const linked = isDownstreamReturnLinkedGroup(group, target)
    const occupiesSlot = targetSlotKey !== null
      && OPEN_SLOT_GROUP_STATUSES.has(group.status)
      && changesetGroupSlotKey(group.groupKind, group.investigationKind) === targetSlotKey
    if (!linked && !occupiesSlot) continue

    if (group.status === 'draft' && isEmptyDraftGroup(group.groupKind, group.payload, group.agentDraftCount)) {
      autoDiscardableEmptyDrafts.push(group)
    } else {
      blockingGroups.push(group)
    }
  }

  const blockingDraft = blockingGroups.find(group => group.status === 'draft')
  return {
    blockingGroups,
    blockingDraft,
    autoDiscardableEmptyDrafts,
  }
}

// ── Canonical Field Identifiers & Group Payload Schemas ──────────────────────

export const changesetRowIdSchema = z.string().trim().regex(/^[A-Za-z0-9._-]{1,64}$/)

export const physicalExamMeasurementCodeSchema = z.enum([
  'temperature',
  'pulse',
  'respiration',
  'systolic-bp',
  'diastolic-bp',
  'spo2',
  'weight',
  'height',
])
export type PhysicalExamMeasurementCode = z.infer<typeof physicalExamMeasurementCodeSchema>

export const physicalExamMeasurementItemSchema = z.object({
  rowId: changesetRowIdSchema,
  code: physicalExamMeasurementCodeSchema,
  label: z.string().trim().min(1).max(64).optional(),
  value: z.number().finite(),
  unit: z.string().trim().min(1).max(32),
  sourceReference: z.string().trim().regex(/^Observation\/[A-Za-z0-9._-]{1,128}$/),
  recordedAt: z.iso.datetime({ offset: true }).optional(),
}).strict()
export type PhysicalExamMeasurementItem = z.infer<typeof physicalExamMeasurementItemSchema>

export const clinicalNoteGroupPayloadSchema = z.object({
  chiefComplaint: z.string().max(1_000).optional(),
  presentIllness: z.string().max(5_000).optional(),
  pastHistory: z.string().max(4_000).optional(),
  allergyHistory: z.string().max(4_000).optional(),
  familyHistory: z.string().max(4_000).optional(),
  menstrualHistory: z.string().max(4_000).optional(),
  obstetricHistory: z.string().max(4_000).optional(),
  physicalExamination: z.string().max(4_000).optional(),
  physicalExamMeasurements: z.array(physicalExamMeasurementItemSchema).max(32).optional(),
  auxiliaryExamination: z.string().max(4_000).optional(),
  assessment: z.string().max(4_000).optional(),
  disposition: z.string().max(4_000).optional(),
  followUp: z.string().max(4_000).optional(),
}).strict()
export type ClinicalNoteGroupPayload = z.infer<typeof clinicalNoteGroupPayloadSchema>

export const diagnosisGroupItemSchema = z.object({
  evidence: diagnosisDraftEntrySchema.shape.evidence,
  verificationStatus: diagnosisVerificationStatusSchema.optional(),
  rowId: changesetRowIdSchema,
  catalogItemId: z.string().trim().min(1).max(128),
  role: z.enum(['primary', 'secondary']),
  note: z.string().max(500).optional(),
}).strict()
export type DiagnosisGroupItem = z.infer<typeof diagnosisGroupItemSchema>

export const diagnosisSetGroupPayloadSchema = z.object({
  items: z.array(diagnosisGroupItemSchema).max(32).default([]),
}).strict()
export type DiagnosisSetGroupPayload = z.infer<typeof diagnosisSetGroupPayloadSchema>

export const laboratoryBatchItemSchema = z.object({
  rowId: changesetRowIdSchema,
  catalogItemId: z.string().trim().min(1).max(128),
  indicationCode: z.string().trim().min(1).max(128),
}).strict()
export type LaboratoryBatchItem = z.infer<typeof laboratoryBatchItemSchema>

export const serviceIndicationBatchItemSchema = z.object({
  rowId: changesetRowIdSchema,
  serviceId: z.string().trim().min(1).max(128),
  indication: z.string().trim().min(1).max(500),
}).strict()
export type ServiceIndicationBatchItem = z.infer<typeof serviceIndicationBatchItemSchema>

export const pathologyBatchItemSchema = z.object({
  rowId: changesetRowIdSchema,
  serviceId: z.string().trim().min(1).max(128),
  purpose: z.string().trim().min(1).max(500),
  sourceProcedureReference: z.string().trim().min(1).max(200),
}).strict()
export type PathologyBatchItem = z.infer<typeof pathologyBatchItemSchema>

export const investigationBatchItemSchema = z.union([
  laboratoryBatchItemSchema,
  serviceIndicationBatchItemSchema,
  pathologyBatchItemSchema,
])
export type InvestigationBatchItem = z.infer<typeof investigationBatchItemSchema>

export const investigationBatchGroupPayloadSchema = z.object({
  items: z.array(investigationBatchItemSchema).max(32).default([]),
}).strict()
export type InvestigationBatchGroupPayload = z.infer<typeof investigationBatchGroupPayloadSchema>

export const prescriptionGroupItemSchema = z.object({
  rowId: changesetRowIdSchema,
  catalogItemId: z.string().trim().min(1).max(128),
  doseText: z.string().trim().min(1).max(120),
  frequencyCode: z.string().trim().min(1).max(64),
  routeCode: medicationRouteSchema,
  quantity: z.number().int().positive(),
  courseDays: z.number().int().positive().max(90).optional(),
  instructions: z.string().trim().min(1).max(500).optional(),
}).strict()
export type PrescriptionGroupItem = z.infer<typeof prescriptionGroupItemSchema>

export const prescriptionSheetGroupPayloadSchema = z.object({
  items: z.array(prescriptionGroupItemSchema).max(32).default([]),
}).strict()
export type PrescriptionSheetGroupPayload = z.infer<typeof prescriptionSheetGroupPayloadSchema>

export const medicationConclusionGroupPayloadSchema = z.object({
  decision: z.literal('no-medication').optional(),
  reason: z.string().trim().max(500).optional(),
}).strict()
export type MedicationConclusionGroupPayload = z.infer<typeof medicationConclusionGroupPayloadSchema>

export const inpatientOrderIssueGroupPayloadSchema = z.object({
  kind: z.enum(['medication', 'service']).optional(),
  duration: z.enum(['temporary', 'long', 'prn']).optional(),
  catalogItemId: z.string().trim().min(1).max(128).optional(),
  catalogVersion: z.number().int().positive().optional(),
  doseText: z.string().trim().min(1).max(120).optional(),
  doseQuantity: z.number().positive().optional(),
  frequencyCode: z.string().trim().min(1).max(64).optional(),
  routeCode: medicationRouteSchema.optional(),
  reason: z.string().trim().max(500).optional(),
  surgeryExecutionId: z.string().trim().min(1).max(128).optional(),
}).strict()
export type InpatientOrderIssueGroupPayload = z.infer<typeof inpatientOrderIssueGroupPayloadSchema>

export const inpatientOrderStopGroupPayloadSchema = z.object({
  orderId: z.string().trim().min(1).max(128).optional(),
  expectedOrderVersion: z.number().int().positive().optional(),
  reason: z.string().trim().max(500).optional(),
}).strict()
export type InpatientOrderStopGroupPayload = z.infer<typeof inpatientOrderStopGroupPayloadSchema>

export const inpatientOrderInvestigationGroupPayloadSchema = z.object({
  investigationKind: z.enum(['laboratory', 'examination', 'imaging']).optional(),
  catalogItemId: z.string().trim().min(1).max(128).optional(),
  indicationCode: z.string().trim().min(1).max(128).optional(),
  serviceId: z.string().trim().min(1).max(128).optional(),
  indication: z.string().trim().min(1).max(500).optional(),
  catalogVersion: z.number().int().positive().optional(),
  surgeryExecutionId: z.string().trim().min(1).max(128).optional(),
}).strict()
export type InpatientOrderInvestigationGroupPayload = z.infer<typeof inpatientOrderInvestigationGroupPayloadSchema>

export const inpatientDischargeGroupPayloadSchema = z.object({
  reason: z.string().trim().max(500).optional(),
  followUpPlan: z.string().trim().max(2_000).optional(),
  dischargeSummary: z.string().trim().max(4_000).optional(),
  medicationsNote: z.string().trim().max(2_000).optional(),
}).strict()
export type InpatientDischargeGroupPayload = z.infer<typeof inpatientDischargeGroupPayloadSchema>

// ── Canonical Field Paths Registry & Parser ──────────────────────────────────

export const CLINICAL_NOTE_SCALAR_FIELDS = [
  'chiefComplaint',
  'presentIllness',
  'pastHistory',
  'allergyHistory',
  'familyHistory',
  'menstrualHistory',
  'obstetricHistory',
  'physicalExamination',
  'auxiliaryExamination',
  'assessment',
  'disposition',
  'followUp',
] as const

export const PHYSICAL_EXAM_MEASUREMENT_SUBFIELDS = [
  'code',
  'label',
  'value',
  'unit',
  'sourceReference',
  'recordedAt',
] as const

export const DIAGNOSIS_ITEM_SUBFIELDS = ['catalogItemId', 'role', 'verificationStatus', 'note'] as const

export const INVESTIGATION_ITEM_SUBFIELDS_BY_KIND: Readonly<
  Record<ClinicalChangesetInvestigationKind, readonly string[]>
> = Object.freeze({
  laboratory: ['catalogItemId', 'indicationCode'],
  examination: ['serviceId', 'indication'],
  imaging: ['serviceId', 'indication'],
  pathology: ['serviceId', 'purpose', 'sourceProcedureReference'],
})

export const PRESCRIPTION_ITEM_SUBFIELDS = [
  'catalogItemId',
  'doseText',
  'frequencyCode',
  'routeCode',
  'quantity',
  'courseDays',
  'instructions',
] as const

export const MEDICATION_CONCLUSION_SCALAR_FIELDS = ['decision', 'reason'] as const

export const INPATIENT_ORDER_SCALAR_FIELDS_BY_ACTION: Readonly<
  Record<ClinicalChangesetOrderAction, readonly string[]>
> = Object.freeze({
  issue: [
    'kind',
    'duration',
    'catalogItemId',
    'catalogVersion',
    'doseText',
    'doseQuantity',
    'frequencyCode',
    'routeCode',
    'reason',
    'surgeryExecutionId',
  ],
  'request-stop': ['orderId', 'expectedOrderVersion', 'reason'],
  'investigation-issue': [
    'investigationKind',
    'catalogItemId',
    'indicationCode',
    'serviceId',
    'indication',
    'catalogVersion',
    'surgeryExecutionId',
  ],
})

export const INPATIENT_DISCHARGE_SCALAR_FIELDS = [
  'reason',
  'followUpPlan',
  'dischargeSummary',
  'medicationsNote',
] as const

export type ParsedChangesetFieldPath =
  | {
      readonly kind: 'scalar'
      readonly root: string
      readonly field: string
      readonly canonicalPath: string
    }
  | {
      readonly kind: 'list'
      readonly root: string
      readonly listField: string
      readonly canonicalPath: string
    }
  | {
      readonly kind: 'list-row'
      readonly root: string
      readonly listField: string
      readonly rowId: string
      readonly canonicalPath: string
    }
  | {
      readonly kind: 'list-row-field'
      readonly root: string
      readonly listField: string
      readonly rowId: string
      readonly subField: string
      readonly canonicalPath: string
    }

const ROW_FIELD_REGEX = /^([A-Za-z][A-Za-z0-9]*)\.([A-Za-z][A-Za-z0-9]*)\[([A-Za-z0-9._-]{1,64})\](?:\.([A-Za-z][A-Za-z0-9]*))?$/
const SIMPLE_FIELD_REGEX = /^([A-Za-z][A-Za-z0-9]*)\.([A-Za-z][A-Za-z0-9]*)$/

export function parseChangesetFieldPath(
  groupKind: EnabledChangesetGroupKind,
  rawFieldPath: string,
  options?: {
    readonly investigationKind?: ClinicalChangesetInvestigationKind | null | undefined
    readonly orderAction?: ClinicalChangesetOrderAction | null | undefined
  },
): ParsedChangesetFieldPath | undefined {
  const fieldPath = rawFieldPath.trim()
  const expectedRoot = CHANGESET_GROUP_ROOT_PREFIX[groupKind]

  const rowMatch = ROW_FIELD_REGEX.exec(fieldPath)
  if (rowMatch !== null) {
    const [, root, listField, rowId, subField] = rowMatch
    if (root !== expectedRoot || listField === undefined || rowId === undefined) return undefined
    let allowedSubFields: readonly string[] | undefined
    if (groupKind === 'clinical-note' && listField === 'physicalExamMeasurements') {
      allowedSubFields = PHYSICAL_EXAM_MEASUREMENT_SUBFIELDS
    } else if (groupKind === 'diagnosis-set' && listField === 'items') {
      allowedSubFields = DIAGNOSIS_ITEM_SUBFIELDS
    } else if (groupKind === 'investigation-batch' && listField === 'items') {
      if (options?.investigationKind === undefined || options.investigationKind === null) return undefined
      allowedSubFields = INVESTIGATION_ITEM_SUBFIELDS_BY_KIND[options.investigationKind]
    } else if (groupKind === 'prescription-sheet' && listField === 'items') {
      allowedSubFields = PRESCRIPTION_ITEM_SUBFIELDS
    }
    if (allowedSubFields === undefined) return undefined
    if (subField === undefined) {
      return {
        kind: 'list-row',
        root,
        listField,
        rowId,
        canonicalPath: `${root}.${listField}[${rowId}]`,
      }
    }
    if (!allowedSubFields.includes(subField)) return undefined
    return {
      kind: 'list-row-field',
      root,
      listField,
      rowId,
      subField,
      canonicalPath: `${root}.${listField}[${rowId}].${subField}`,
    }
  }

  const simpleMatch = SIMPLE_FIELD_REGEX.exec(fieldPath)
  if (simpleMatch !== null) {
    const [, root, field] = simpleMatch
    if (root !== expectedRoot || field === undefined) return undefined
    if (groupKind === 'clinical-note') {
      if (field === 'physicalExamMeasurements') {
        return { kind: 'list', root, listField: field, canonicalPath: `${root}.${field}` }
      }
      if ((CLINICAL_NOTE_SCALAR_FIELDS as readonly string[]).includes(field)) {
        return { kind: 'scalar', root, field, canonicalPath: `${root}.${field}` }
      }
      return undefined
    }
    if (groupKind === 'diagnosis-set' || groupKind === 'investigation-batch' || groupKind === 'prescription-sheet') {
      if (field === 'items') {
        return { kind: 'list', root, listField: 'items', canonicalPath: `${root}.items` }
      }
      return undefined
    }
    if (groupKind === 'medication-conclusion') {
      if ((MEDICATION_CONCLUSION_SCALAR_FIELDS as readonly string[]).includes(field)) {
        return { kind: 'scalar', root, field, canonicalPath: `${root}.${field}` }
      }
      return undefined
    }
    if (groupKind === 'inpatient-order') {
      const action = options?.orderAction
      if (action === undefined || action === null) return undefined
      if (INPATIENT_ORDER_SCALAR_FIELDS_BY_ACTION[action].includes(field)) {
        return { kind: 'scalar', root, field, canonicalPath: `${root}.${field}` }
      }
      return undefined
    }
    if (groupKind === 'inpatient-discharge') {
      if ((INPATIENT_DISCHARGE_SCALAR_FIELDS as readonly string[]).includes(field)) {
        return { kind: 'scalar', root, field, canonicalPath: `${root}.${field}` }
      }
      return undefined
    }
  }

  return undefined
}

const CLINICAL_NOTE_FIELD_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  chiefcomplaint: 'chiefComplaint',
  presentillness: 'presentIllness',
  historyofpresentillness: 'presentIllness',
  hpi: 'presentIllness',
  pasthistory: 'pastHistory',
  priormedicalhistory: 'pastHistory',
  allergyhistory: 'allergyHistory',
  familyhistory: 'familyHistory',
  menstrualhistory: 'menstrualHistory',
  obstetrichistory: 'obstetricHistory',
  physicalexamination: 'physicalExamination',
  physicalexam: 'physicalExamination',
  auxiliaryexamination: 'auxiliaryExamination',
  assessment: 'assessment',
  disposition: 'disposition',
  plan: 'disposition',
  followup: 'followUp',
})

function listValidChangesetPathsSummary(
  groupKind: EnabledChangesetGroupKind,
  options?: {
    readonly investigationKind?: ClinicalChangesetInvestigationKind | null | undefined
    readonly orderAction?: ClinicalChangesetOrderAction | null | undefined
  },
): string {
  const root = CHANGESET_GROUP_ROOT_PREFIX[groupKind]
  switch (groupKind) {
    case 'clinical-note':
      return `${root}.{${CLINICAL_NOTE_SCALAR_FIELDS.join('|')}} 或 ${root}.physicalExamMeasurements[${'<rowId>'}].{${PHYSICAL_EXAM_MEASUREMENT_SUBFIELDS.join('|')}}`
    case 'diagnosis-set':
      return `${root}.items 或 ${root}.items[<rowId>].{${DIAGNOSIS_ITEM_SUBFIELDS.join('|')}}`
    case 'investigation-batch': {
      const kind = options?.investigationKind
      if (!kind) {
        return `${root}.items（必须先指定 investigationKind: laboratory | examination | imaging | pathology）`
      }
      const subFields = INVESTIGATION_ITEM_SUBFIELDS_BY_KIND[kind]
      return `${root}.items 或 ${root}.items[<rowId>].{${subFields.join('|')}}`
    }
    case 'prescription-sheet':
      return `${root}.items 或 ${root}.items[<rowId>].{${PRESCRIPTION_ITEM_SUBFIELDS.join('|')}}`
    case 'medication-conclusion':
      return `${root}.{${MEDICATION_CONCLUSION_SCALAR_FIELDS.join('|')}}`
    case 'inpatient-order': {
      const action = options?.orderAction
      if (!action) {
        return `${root}.<field>（必须先指定 orderAction: issue | request-stop | investigation-issue）`
      }
      return `${root}.{${INPATIENT_ORDER_SCALAR_FIELDS_BY_ACTION[action].join('|')}}`
    }
    case 'inpatient-discharge':
      return `${root}.{${INPATIENT_DISCHARGE_SCALAR_FIELDS.join('|')}}`
  }
}

export function suggestChangesetFieldPath(
  groupKind: EnabledChangesetGroupKind,
  rawFieldPath: string,
  options?: {
    readonly investigationKind?: ClinicalChangesetInvestigationKind | null | undefined
    readonly orderAction?: ClinicalChangesetOrderAction | null | undefined
  },
): {
  readonly suggestedPath?: string
  readonly validPathsSummary: string
  readonly hint: string
} {
  const trimmed = rawFieldPath.trim()
  const expectedRoot = CHANGESET_GROUP_ROOT_PREFIX[groupKind]
  const validPathsSummary = listValidChangesetPathsSummary(groupKind, options)

  if (groupKind === 'investigation-batch' && !options?.investigationKind) {
    return {
      validPathsSummary,
      hint: `请先指定 investigationKind（laboratory / examination / imaging / pathology），再使用合法路径：${validPathsSummary}`,
    }
  }
  if (groupKind === 'inpatient-order' && !options?.orderAction) {
    return {
      validPathsSummary,
      hint: `请先指定 orderAction（issue / request-stop / investigation-issue），再使用合法路径：${validPathsSummary}`,
    }
  }

  let candidate: string | undefined
  const dotIndex = trimmed.indexOf('.')
  const suffix = dotIndex >= 0 ? trimmed.slice(dotIndex + 1) : trimmed
  const bracketMatch = /^([A-Za-z][A-Za-z0-9]*)(\[[^\]]+\](?:\.[A-Za-z][A-Za-z0-9]*)?)$/.exec(suffix)

  const directCandidate = `${expectedRoot}.${suffix}`
  if (parseChangesetFieldPath(groupKind, directCandidate, options) !== undefined) {
    candidate = directCandidate
  } else if (groupKind === 'clinical-note') {
    const aliasField = CLINICAL_NOTE_FIELD_ALIASES[suffix.toLowerCase()]
    if (aliasField !== undefined) {
      const aliasPath = `${expectedRoot}.${aliasField}`
      if (parseChangesetFieldPath(groupKind, aliasPath, options) !== undefined) {
        candidate = aliasPath
      }
    }
  } else if (bracketMatch !== null) {
    const listCandidate = `${expectedRoot}.${bracketMatch[1]}${bracketMatch[2]}`
    if (parseChangesetFieldPath(groupKind, listCandidate, options) !== undefined) {
      candidate = listCandidate
    }
  }

  if (candidate !== undefined && candidate !== trimmed) {
    return {
      suggestedPath: candidate,
      validPathsSummary,
      hint: `请改用规范路径 "${candidate}"。合法路径：${validPathsSummary}`,
    }
  }
  return {
    validPathsSummary,
    hint: `字段路径必须带前缀 "${expectedRoot}."。合法路径：${validPathsSummary}`,
  }
}

/**
 * 判断字段路径是否属于体格检查发现类字段（禁止智能体起草）。
 * 带来源引用的客观测量值字段 `clinicalNote.physicalExamMeasurements*` 返回 false。
 */
export function isPhysicalExamFindingFieldPath(rawFieldPath: string): boolean {
  const trimmed = rawFieldPath.trim()
  if (trimmed === 'clinicalNote.physicalExamination') return true
  if (trimmed.startsWith('clinicalNote.physicalExamination.')) return true
  if (trimmed.startsWith('clinicalNote.physicalExamination[')) return true
  if (trimmed === 'clinicalNote.physicalExam') return true
  if (trimmed.startsWith('clinicalNote.physicalExam.')) return true
  if (trimmed.startsWith('clinicalNote.physicalExam[')) return true
  return false
}

export function isPhysicalExamMeasurementFieldPath(rawFieldPath: string): boolean {
  const trimmed = rawFieldPath.trim()
  return trimmed === 'clinicalNote.physicalExamMeasurements'
    || trimmed.startsWith('clinicalNote.physicalExamMeasurements[')
}

export function validateChangesetGroupPayload(
  groupKind: EnabledChangesetGroupKind,
  payload: unknown,
  options?: {
    readonly investigationKind?: ClinicalChangesetInvestigationKind | null | undefined
    readonly orderAction?: ClinicalChangesetOrderAction | null | undefined
  },
): { readonly success: true; readonly data: Record<string, unknown> } | { readonly success: false; readonly issues: readonly string[] } {
  let schema: z.ZodType<Record<string, unknown>>
  switch (groupKind) {
    case 'clinical-note':
      schema = clinicalNoteGroupPayloadSchema
      break
    case 'diagnosis-set':
      schema = diagnosisSetGroupPayloadSchema
      break
    case 'investigation-batch': {
      const kind = options?.investigationKind
      if (kind === 'laboratory') {
        schema = z.object({ items: z.array(laboratoryBatchItemSchema).max(32).default([]) }).strict()
      } else if (kind === 'examination' || kind === 'imaging') {
        schema = z.object({ items: z.array(serviceIndicationBatchItemSchema).max(32).default([]) }).strict()
      } else if (kind === 'pathology') {
        schema = z.object({ items: z.array(pathologyBatchItemSchema).max(32).default([]) }).strict()
      } else {
        return { success: false, issues: ['investigation-batch requires investigationKind'] }
      }
      break
    }
    case 'prescription-sheet':
      schema = prescriptionSheetGroupPayloadSchema
      break
    case 'medication-conclusion':
      schema = medicationConclusionGroupPayloadSchema
      break
    case 'inpatient-order': {
      const action = options?.orderAction
      if (action === 'issue') {
        schema = inpatientOrderIssueGroupPayloadSchema
      } else if (action === 'request-stop') {
        schema = inpatientOrderStopGroupPayloadSchema
      } else if (action === 'investigation-issue') {
        schema = inpatientOrderInvestigationGroupPayloadSchema
      } else {
        return { success: false, issues: ['inpatient-order requires orderAction'] }
      }
      break
    }
    case 'inpatient-discharge':
      schema = inpatientDischargeGroupPayloadSchema
      break
  }
  const parsed = schema.safeParse(payload)
  if (!parsed.success) {
    return {
      success: false,
      issues: parsed.error.issues.map(issue => (
        issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message
      )),
    }
  }
  return { success: true, data: parsed.data }
}

// ── Agent Draft Entry, Source References & Static Precheck ───────────────────

export { changesetSourceReferenceSchema, type ChangesetSourceReference } from './clinical-document-origin.ts'

export const changesetStaticPrecheckIssueSchema = z.object({
  severity: z.enum(['hard-block', 'warning']),
  code: z.string().min(1),
  message: z.string().min(1),
  fieldPath: z.string().min(1).optional(),
  source: z.enum(['schema', 'cds', 'domain']),
}).strict()
export type ChangesetStaticPrecheckIssue = z.infer<typeof changesetStaticPrecheckIssueSchema>

export const changesetStaticPrecheckResultSchema = z.object({
  status: z.enum(['passed', 'warning', 'blocked']),
  cdsEvaluated: z.boolean(),
  checkedAt: z.iso.datetime({ offset: true }),
  issues: z.array(changesetStaticPrecheckIssueSchema),
}).strict()
export type ChangesetStaticPrecheckResult = z.infer<typeof changesetStaticPrecheckResultSchema>

export const changesetAgentDraftKindSchema = z.enum([
  'fill',
  'suggestion',
  'list-add',
  'list-remove',
])
export type ChangesetAgentDraftKind = z.infer<typeof changesetAgentDraftKindSchema>

export const ambientSourceLocatorSchema = z.strictObject({
  sessionId: z.string().min(1).max(128), seq: z.int().nonnegative(), streamId: z.string().min(1).max(64),
  startMs: z.int().nonnegative(), endMs: z.int().nonnegative(),
})
export type AmbientSourceLocator = z.infer<typeof ambientSourceLocatorSchema>
export const ambientDraftSourceSchema = ambientSourceLocatorSchema.extend({
  text: z.string().min(1), finalized: z.literal(true), examLane: z.boolean(),
})
export type AmbientDraftSource = z.infer<typeof ambientDraftSourceSchema>

export function isAllowedAmbientField(source: AmbientDraftSource, fieldPath: string): boolean {
  if (source.examLane) return fieldPath === 'clinicalNote.physicalExamination'
  return ['clinicalNote.chiefComplaint', 'clinicalNote.presentIllness', 'clinicalNote.pastHistory',
    'clinicalNote.familyHistory', 'clinicalNote.allergyHistory'].includes(fieldPath)
}

export function ambientSegmentReference(source: AmbientSourceLocator) {
  return `AmbientScribeSegment/${source.sessionId}:${source.seq}`
}

export const committedDraftRowSchema = z.union([diagnosisGroupItemSchema, investigationBatchItemSchema, prescriptionGroupItemSchema])

export const changesetAgentDraftEntrySchema = z.object({
  committedRow: committedDraftRowSchema.optional(),
  draftId: z.string().min(1),
  turnId: z.string().min(1),
  fieldPath: z.string().min(1),
  rowId: changesetRowIdSchema.optional(),
  kind: changesetAgentDraftKindSchema,
  value: z.unknown().optional(),
  rationale: z.string().max(1_000).optional(),
  proposedByActorId: z.string().min(1),
  proposedByPractitionerRoleId: z.string().min(1).nullable(),
  proposedAt: z.iso.datetime({ offset: true }),
  ambientSource: ambientDraftSourceSchema.optional(),
  sourceReferences: z.array(changesetSourceReferenceSchema),
  reportedFactReferences: z.array(clinicalReportedFactReferenceSchema).max(32).optional(),
  stale: z.boolean(),
  staleReason: z.string().min(1).nullable(),
  staleDetectedAt: z.iso.datetime({ offset: true }).nullable(),
  precheck: changesetStaticPrecheckResultSchema,
}).strict()
export type ChangesetAgentDraftEntry = z.infer<typeof changesetAgentDraftEntrySchema>

export function classifyClinicalNoteDraft(current: unknown, proposed: unknown,
  origin?: import('./clinical-document-origin.ts').ChangesetFieldOrigin, locked = false): 'fill' | 'append' | 'conflict' {
  if (typeof current !== 'string' || !current.trim() || current === proposed) return 'fill'
  if (typeof proposed === 'string' && proposed.startsWith(current)) return 'append'
  return locked && origin?.adoptionMode === 'ai-adopted'
    && (origin.sourceKind === 'ambient-trigger' || origin.sourceKind === 'assistant-chat') ? 'fill' : 'conflict'
}

// ── Sign Preview Snapshot & Changeset Read View DTOs ─────────────────────────

export const changesetSignPreviewIssueSchema = z.object({
  severity: z.enum(['hard-block', 'warning']),
  code: z.string().min(1),
  message: z.string().min(1),
  fieldPath: z.string().min(1).optional(),
  rowId: changesetRowIdSchema.optional(),
  overridable: z.boolean(),
  source: z.enum(['executor', 'cds', 'domain', 'schema']),
}).strict()
export type ChangesetSignPreviewIssue = z.infer<typeof changesetSignPreviewIssueSchema>

export const prescriptionSplitPreviewBucketSchema = z.object({
  category: z.enum(['western-or-patent', 'external']),
  batchSequence: z.number().int().positive(),
  batchTotal: z.number().int().positive(),
  itemCount: z.number().int().positive(),
  rowIds: z.array(changesetRowIdSchema).min(1),
  catalogItemIds: z.array(z.string().min(1)).min(1),
}).strict()
export type PrescriptionSplitPreviewBucket = z.infer<typeof prescriptionSplitPreviewBucketSchema>

export const prescriptionSplitPreviewSchema = z.object({
  totalItemCount: z.number().int().positive(),
  prescriptionCount: z.number().int().positive(),
  localPrescriptionCount: z.number().int().nonnegative(),
  externalPrescriptionCount: z.number().int().nonnegative(),
  buckets: z.array(prescriptionSplitPreviewBucketSchema).min(1),
}).strict()
export type PrescriptionSplitPreview = z.infer<typeof prescriptionSplitPreviewSchema>

export const changesetSignPreviewGroupResultSchema = z.object({
  groupId: z.string().min(1),
  groupKind: clinicalChangesetGroupKindSchema,
  investigationKind: clinicalChangesetInvestigationKindSchema.nullable(),
  orderAction: clinicalChangesetOrderActionSchema.nullable(),
  stepNo: z.number().int().min(0).max(9),
  executionBinding: clinicalChangesetExecutionBindingSchema,
  catalogOperationId: z.string().min(1),
  commandOperation: z.string().min(1),
  payloadSha256: z.string().regex(/^[0-9a-f]{64}$/),
  status: z.enum(['ready', 'warning', 'blocked', 'degraded']),
  issues: z.array(changesetSignPreviewIssueSchema),
  unadoptedAgentDraftCount: z.number().int().nonnegative(),
  prescriptionSplit: prescriptionSplitPreviewSchema.optional(),
}).strict()
export type ChangesetSignPreviewGroupResult = z.infer<typeof changesetSignPreviewGroupResultSchema>

export const pendingReportReviewSchema = z.object({
  reportId: z.string().min(1),
  version: z.string().regex(/^[1-9]\d*$/),
  revision: z.number().int().positive(),
  name: z.string().min(1),
}).strict()
export type PendingReportReview = z.infer<typeof pendingReportReviewSchema>

export const clinicalChangesetSignPreviewResultSchema = z.object({
  reportReview: z.object({
    groupId: z.string().min(1), reports: z.array(pendingReportReviewSchema).min(1),
  }).strict().optional(),
  changesetId: z.string().min(1),
  subjectKind: clinicalChangesetSubjectKindSchema,
  subjectId: z.string().min(1),
  rev: z.number().int().positive(),
  selectedGroupIds: z.array(z.string().min(1)),
  payloadDigest: z.string().regex(/^[0-9a-f]{64}$/),
  expectedVersions: z.record(z.string(), z.string()),
  canSign: z.boolean(),
  degraded: z.boolean(),
  degradedMessage: z.string().min(1).nullable(),
  requiresSummaryConfirmation: z.boolean(),
  unadoptedAgentDraftCount: z.number().int().nonnegative(),
  checkedAt: z.iso.datetime({ offset: true }),
  groups: z.array(changesetSignPreviewGroupResultSchema),
}).strict()
export type ClinicalChangesetSignPreviewResult = z.infer<typeof clinicalChangesetSignPreviewResultSchema>

export const changesetSignGroupErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  reason: z.string().min(1).optional(),
  httpStatus: z.number().int().optional(),
}).strict()
export type ChangesetSignGroupError = z.infer<typeof changesetSignGroupErrorSchema>

export const clinicalDirectiveReceiptViewSchema = z.object({
  directiveId: z.string().min(1),
  changesetId: z.string().min(1),
  groupId: z.string().min(1),
  patientId: z.string().min(1),
  directiveKind: clinicalDirectiveKindSchema,
  investigationKind: clinicalChangesetInvestigationKindSchema.nullable().optional(),
  status: clinicalDirectiveReceiptStatusSchema,
  authoredByActorId: z.string().min(1),
  authoredByPractitionerRoleId: z.string().min(1),
  structuredSummary: z.record(z.string(), z.unknown()),
  copyAcknowledgedAt: z.iso.datetime({ offset: true }).nullable(),
  copyAcknowledgedByActorId: z.string().min(1).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
}).strict()
export type ClinicalDirectiveReceiptView = z.infer<typeof clinicalDirectiveReceiptViewSchema>

const returnHistoryEntrySchema = z.object({
  downstreamStatus: z.enum(['returned', 'cancelled']),
  downstreamStatusSeq: z.number().int().nonnegative(),
  downstreamSource: clinicalChangesetDownstreamSourceSchema,
  downstreamReason: z.string().min(1),
  downstreamUpdatedAt: z.iso.datetime({ offset: true }),
  returnResolution: clinicalChangesetReturnResolutionSchema,
  returnResolvedByGroupId: z.string().min(1).nullable(),
  returnResolvedAt: z.iso.datetime({ offset: true }),
}).strict()

const correctionBaseSchema = returnHistoryEntrySchema.omit({
  returnResolvedAt: true, returnResolvedByGroupId: true,
}).extend({
  downstreamSource: z.literal('external-system'),
  returnResolution: z.literal('correction'),
})

export const downstreamCorrectionSchema = z.discriminatedUnion('downstreamStatus', [
  correctionBaseSchema.extend({ downstreamStatus: z.literal('returned'), returnedBy: z.string().trim().min(1) }),
  correctionBaseSchema.extend({ downstreamStatus: z.literal('cancelled'), returnedBy: z.never().optional() }),
])

export const changesetReturnHistorySchema = z.array(z.union([returnHistoryEntrySchema, downstreamCorrectionSchema]))

export const clinicalNoteReportSummarySchema = z.object({
  reviewFields: z.array(z.enum(['assessment', 'disposition'])).optional(),
  obsoleteLines: z.array(z.string().min(1)).optional(),
  status: z.enum(['applied', 'suggested', 'stale']),
  previous: z.string(),
  text: z.string().min(1),
  sources: z.array(z.object({
    previousReports: z.array(z.object({ reportId: z.string().min(1), line: z.string().min(1) }).strict()).optional(),
    decision: z.enum(['adopt', 'edit', 'ignore']).optional(),
    name: z.string().min(1),
    reportId: z.string().min(1),
    version: z.string().regex(/^[1-9]\d*$/),
    line: z.string().min(1),
  }).strict()).min(1),
}).strict()
export type ClinicalNoteReportSummary = z.infer<typeof clinicalNoteReportSummarySchema>

export { changesetFieldOriginSchema, type ChangesetFieldOrigin, changesetFieldOriginsMapSchema, type ChangesetFieldOriginsMap } from './clinical-document-origin.ts'

export const committedPrescriptionMetaSchema = z.object({
  prescriptionId: z.string().min(1),
  prescriptionNumber: z.string().min(1),
  category: z.enum(['western-or-patent', 'external']),
  batchId: z.string().min(1).nullable().optional(),
  batchSequence: z.number().int().positive().nullable().optional(),
  batchTotal: z.number().int().positive().nullable().optional(),
}).strict()
export type CommittedPrescriptionMeta = z.infer<typeof committedPrescriptionMetaSchema>

export const clinicalChangesetGroupViewSchema = z.object({
  reportSummary: clinicalNoteReportSummarySchema.optional(),
  fieldOrigins: changesetFieldOriginsMapSchema.optional(),
  prescriptionMeta: committedPrescriptionMetaSchema.optional(),
  groupId: z.string().min(1),
  groupKind: clinicalChangesetGroupKindSchema,
  investigationKind: clinicalChangesetInvestigationKindSchema.nullable(),
  orderAction: clinicalChangesetOrderActionSchema.nullable(),
  stepNo: z.number().int().min(0).max(9),
  createdSeq: z.number().int().positive(),
  status: clinicalChangesetGroupStatusSchema,
  payload: z.record(z.string(), z.unknown()),
  lockedFieldPaths: z.array(z.string().min(1)),
  agentDrafts: z.array(changesetAgentDraftEntrySchema),
  dismissedAgentDrafts: z.array(changesetAgentDraftEntrySchema).optional(),
  executionBinding: clinicalChangesetExecutionBindingSchema.nullable(),
  executionIdempotencyKey: z.string().min(1).nullable().optional(),
  attemptActorId: z.string().min(1).nullable().optional(),
  attemptPractitionerRoleId: z.string().min(1).nullable().optional(),
  leaseVersion: z.number().int().nonnegative().optional(),
  reconciliationState: clinicalChangesetReconciliationStateSchema.nullable().optional(),
  supersededByGroupId: z.string().min(1).nullable().optional(),
  directiveReceipt: clinicalDirectiveReceiptViewSchema.nullable().optional(),
  error: changesetSignGroupErrorSchema.nullable().optional(),
  downstreamStatus: clinicalChangesetDownstreamStatusSchema.nullable(),
  downstreamSource: clinicalChangesetDownstreamSourceSchema.nullable(),
  downstreamReason: z.string().nullable(),
  returnSource: changesetReturnSourceSchema.optional(),
  returnHistory: changesetReturnHistorySchema.optional(),
  downstreamStatusSeq: z.number().int().nonnegative().nullable().optional(),
  downstreamUpdatedAt: z.iso.datetime({ offset: true }).nullable().optional(),
  returnResolvedByGroupId: z.string().min(1).nullable().optional(),
  returnResolvedAt: z.iso.datetime({ offset: true }).nullable().optional(),
  returnResolution: clinicalChangesetReturnResolutionSchema.nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
}).strict()
export type ClinicalChangesetGroupView = z.infer<typeof clinicalChangesetGroupViewSchema>

export const clinicalChangesetViewSchema = z.object({
  changesetId: z.string().min(1),
  patientId: z.string().min(1),
  subjectKind: clinicalChangesetSubjectKindSchema,
  subjectId: z.string().min(1),
  rev: z.number().int().positive(),
  status: clinicalChangesetStatusSchema,
  attentionReason: clinicalChangesetAttentionReasonSchema.nullable(),
  lastPreviewRev: z.number().int().positive().nullable(),
  lastPreviewAt: z.iso.datetime({ offset: true }).nullable(),
  lastPreview: clinicalChangesetSignPreviewResultSchema.nullable().optional(),
  openedByActorId: z.string().min(1),
  closedReason: clinicalChangesetClosedReasonSchema.nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
  closedAt: z.iso.datetime({ offset: true }).nullable(),
  groups: z.array(clinicalChangesetGroupViewSchema),
}).strict()
export type ClinicalChangesetView = z.infer<typeof clinicalChangesetViewSchema>

export const adoptedDraftAuditEntrySchema = z.object({
  draftId: z.string().min(1),
  groupId: z.string().min(1),
  fieldPath: z.string().min(1),
  kind: changesetAgentDraftKindSchema,
  proposedByActorId: z.string().min(1),
  proposedByPractitionerRoleId: z.string().min(1).nullable(),
  adoptedByActorId: z.string().min(1),
  adoptedByPractitionerRoleId: z.string().min(1).nullable(),
  mode: z.enum(['explicit-adopt', 'direct-edit']),
  reportedFactReferences: z.array(clinicalReportedFactReferenceSchema).max(32).optional(),
  staleConfirmed: z.boolean(),
}).strict()
export type AdoptedDraftAuditEntry = z.infer<typeof adoptedDraftAuditEntrySchema>

// ── Operation 1: clinical-changeset.read ─────────────────────────────────────

export const readClinicalChangesetQuerySchema = z.object({
  subjectKind: clinicalChangesetSubjectKindSchema,
  subjectId: z.string().trim().min(1).max(128),
}).strict()
export type ReadClinicalChangesetQuery = z.infer<typeof readClinicalChangesetQuerySchema>

export const readClinicalChangesetResponseSchema = z.object({
  subjectKind: clinicalChangesetSubjectKindSchema,
  subjectId: z.string().min(1),
  changeset: clinicalChangesetViewSchema.nullable(),
}).strict()
export type ReadClinicalChangesetResponse = z.infer<typeof readClinicalChangesetResponseSchema>

// ── Operation 2: clinical-changeset.propose ──────────────────────────────────

export const proposeDraftEntryInputSchema = z.object({
  ambientSource: ambientSourceLocatorSchema.optional(),
  draftId: z.string().trim().min(1).max(128).optional(),
  fieldPath: z.string().trim().min(1).max(256),
  operation: z.enum(['set', 'list-add', 'list-remove']).default('set'),
  rowId: changesetRowIdSchema.optional(),
  value: z.unknown().optional(),
  rationale: z.string().trim().max(1_000).optional(),
  sourceReferences: z.array(changesetSourceReferenceSchema).max(32).default([]),
  reportedFactReferences: z.array(clinicalReportedFactReferenceSchema).max(32).optional(),
}).strict()
export type ProposeDraftEntryInput = z.infer<typeof proposeDraftEntryInputSchema>

export const proposeGroupDraftInputSchema = z.object({
  groupId: z.string().trim().min(1).max(128).optional(),
  groupKind: clinicalChangesetGroupKindSchema,
  investigationKind: clinicalChangesetInvestigationKindSchema.optional(),
  orderAction: clinicalChangesetOrderActionSchema.optional(),
  entries: z.array(proposeDraftEntryInputSchema).min(1).max(64),
}).strict()
export type ProposeGroupDraftInput = z.infer<typeof proposeGroupDraftInputSchema>

export const proposeClinicalChangesetInputSchema = z.object({
  subjectKind: clinicalChangesetSubjectKindSchema,
  subjectId: z.string().trim().min(1).max(128),
  expectedRev: z.number().int().nonnegative(),
  turnId: z.string().trim().min(1).max(128),
  proposals: z.array(proposeGroupDraftInputSchema).min(1).max(16),
}).strict()
export type ProposeClinicalChangesetInput = z.infer<typeof proposeClinicalChangesetInputSchema>

export const proposeClinicalChangesetRequestSchema = z.object({
  input: proposeClinicalChangesetInputSchema,
}).strict()

export const proposeClinicalChangesetDataSchema = z.object({
  changeset: clinicalChangesetViewSchema,
  appliedDraftIds: z.array(z.string().min(1)),
  precheckByGroup: z.record(z.string(), changesetStaticPrecheckResultSchema),
}).strict()
export type ProposeClinicalChangesetData = z.infer<typeof proposeClinicalChangesetDataSchema>

export const proposeClinicalChangesetResponseSchema = commandResponseSchema(
  proposeClinicalChangesetDataSchema,
)
export type ProposeClinicalChangesetResponse = z.infer<typeof proposeClinicalChangesetResponseSchema>

// ── Operation 3: clinical-changeset.edit ─────────────────────────────────────

export const clinicianFieldEditOperationSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('set'),
    fieldPath: z.string().trim().min(1).max(256),
    value: z.unknown(),
    adoptedFromDraftId: z.string().trim().min(1).max(128).optional(),
    confirmStale: z.boolean().optional(),
  }).strict(),
  z.object({
    kind: z.literal('clear'),
    fieldPath: z.string().trim().min(1).max(256),
  }).strict(),
  z.object({
    kind: z.literal('upsert-row'),
    fieldPath: z.string().trim().min(1).max(256),
    rowId: changesetRowIdSchema,
    value: z.record(z.string(), z.unknown()),
    adoptedFromDraftId: z.string().trim().min(1).max(128).optional(),
    confirmStale: z.boolean().optional(),
  }).strict(),
  z.object({
    kind: z.literal('delete-row'),
    fieldPath: z.string().trim().min(1).max(256),
    rowId: changesetRowIdSchema,
  }).strict(),
])
export type ClinicianFieldEditOperation = z.infer<typeof clinicianFieldEditOperationSchema>

const reportChoiceSchema = z.object({
  reportId: z.string().min(1),
  version: z.string().min(1),
  action: z.enum(['adopt', 'ignore', 'edit']),
  text: z.string().trim().min(1).max(4000).optional(),
}).strict().refine(choice => (choice.action === 'edit') === (choice.text !== undefined))
export type ReportChoice = z.infer<typeof reportChoiceSchema>

// 报告身份由编号和版本确定。文本仅用于判断能否无损地换行。
export function reportLineChange(source: ClinicalNoteReportSummary['sources'][number], value: string, text = source.line) {
  const lines = value.split('\n')
  const old = source.previousReports?.map(report => report.line) ?? []
  const obsolete = lines.filter(line => old.some(item => line.includes(item)))
  if (obsolete.some(line => !old.includes(line.trim()))) return { kind: 'manual' } as const
  if (old.some(line => value.includes(line) && !obsolete.some(item => item.trim() === line))) return { kind: 'manual' } as const
  const present = value.includes(source.line)
  if (present && !obsolete.length) return { kind: 'present' } as const
  let inserted = present
  const next = lines.flatMap(line => {
    if (line.trim() === '暂无辅助检查结果。') return []
    if (!obsolete.includes(line)) return [line]
    if (inserted) return []
    inserted = true
    return [text]
  })
  if (!inserted) {
    if (!value.trim() || value.trim() === '暂无辅助检查结果。') next.length = 0
    next.push(text)
  }
  return { kind: obsolete.length ? 'replace' : 'add', value: next.join('\n') } as const
}

export function pendingReportSources(summary: ClinicalNoteReportSummary | undefined, value: unknown) {
  if (!summary || summary.status === 'stale') return []
  const current = typeof value === 'string' ? value : summary.previous
  return summary.sources.filter(source => !source.decision && reportLineChange(source, current).kind !== 'present')
}

export const editGroupInputSchema = z.object({
  returnSource: changesetReturnSourceSchema.optional(),
  groupId: z.string().trim().min(1).max(128).optional(),
  groupKind: clinicalChangesetGroupKindSchema,
  investigationKind: clinicalChangesetInvestigationKindSchema.optional(),
  orderAction: clinicalChangesetOrderActionSchema.optional(),
  action: z.enum(['patch', 'discard-group']).default('patch'),
  reportChoices: z.array(reportChoiceSchema).min(1).optional(),
  operations: z.array(clinicianFieldEditOperationSchema).min(1).max(64).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.reportChoices && (value.action !== 'patch' || value.groupKind !== 'clinical-note')) {
    ctx.addIssue({ code: 'custom', path: ['reportChoices'], message: 'Report choices require a clinical note patch' })
  }
  if (value.action === 'patch' && !value.reportChoices && (value.operations === undefined || value.operations.length === 0)) {
    ctx.addIssue({
      code: 'custom',
      path: ['operations'],
      message: 'operations is required when action is patch',
    })
  }
})
export type EditGroupInput = z.infer<typeof editGroupInputSchema>

export const editClinicalChangesetInputSchema = z.object({
  subjectKind: clinicalChangesetSubjectKindSchema,
  subjectId: z.string().trim().min(1).max(128),
  expectedRev: z.number().int().nonnegative(),
  edits: z.array(editGroupInputSchema).min(1).max(16),
}).strict()
export type EditClinicalChangesetInput = z.infer<typeof editClinicalChangesetInputSchema>

export const editClinicalChangesetRequestSchema = z.object({
  input: editClinicalChangesetInputSchema,
}).strict()

export const editClinicalChangesetDataSchema = z.object({
  changeset: clinicalChangesetViewSchema,
  importedLegacyGroupKinds: z.array(clinicalChangesetGroupKindSchema),
  adoptedEntries: z.array(adoptedDraftAuditEntrySchema),
}).strict()
export type EditClinicalChangesetData = z.infer<typeof editClinicalChangesetDataSchema>

export const editClinicalChangesetResponseSchema = commandResponseSchema(
  editClinicalChangesetDataSchema,
)
export type EditClinicalChangesetResponse = z.infer<typeof editClinicalChangesetResponseSchema>

// ── Operation 4: clinical-changeset.adopt ────────────────────────────────────

export const adoptClinicalChangesetInputSchema = z.object({
  subjectKind: clinicalChangesetSubjectKindSchema,
  subjectId: z.string().trim().min(1).max(128),
  expectedRev: z.number().int().positive(),
  scope: z.enum(['entry', 'field', 'row', 'section', 'all']),
  draftIds: z.array(z.string().trim().min(1).max(128)).min(1).max(64).optional(),
  groupId: z.string().trim().min(1).max(128).optional(),
  draftId: z.string().trim().min(1).max(128).optional(),
  fieldPath: z.string().trim().min(1).max(256).optional(),
  rowId: changesetRowIdSchema.optional(),
  confirmStale: z.boolean().optional(),
}).strict().superRefine((value, ctx) => {
  if (value.draftIds && (value.scope !== 'section' || value.draftId || value.fieldPath || value.rowId)) {
    ctx.addIssue({ code: 'custom', path: ['draftIds'], message: 'draftIds 仅用于按组选择草稿' })
  }
  if (value.scope === 'entry' && value.draftId === undefined) {
    ctx.addIssue({ code: 'custom', path: ['draftId'], message: 'draftId is required when scope is entry' })
  }
  if (value.scope === 'field' && value.fieldPath === undefined) {
    ctx.addIssue({ code: 'custom', path: ['fieldPath'], message: 'fieldPath is required when scope is field' })
  }
  if (value.scope === 'row' && value.rowId === undefined) {
    ctx.addIssue({ code: 'custom', path: ['rowId'], message: 'rowId is required when scope is row' })
  }
  if (value.scope === 'section' && !value.draftIds) {
    ctx.addIssue({ code: 'custom', path: ['draftIds'], message: '按组采纳必须指定已核对的草稿编号' })
  }
  if (value.scope === 'section' && value.groupId === undefined) {
    ctx.addIssue({ code: 'custom', path: ['groupId'], message: 'groupId is required when scope is section' })
  }
})
export type AdoptClinicalChangesetInput = z.infer<typeof adoptClinicalChangesetInputSchema>

export const adoptClinicalChangesetRequestSchema = z.object({
  input: adoptClinicalChangesetInputSchema,
}).strict()

export const adoptClinicalChangesetDataSchema = z.object({
  changeset: clinicalChangesetViewSchema,
  adoptedEntries: z.array(adoptedDraftAuditEntrySchema),
  skippedStaleDraftIds: z.array(z.string().min(1)),
}).strict()
export type AdoptClinicalChangesetData = z.infer<typeof adoptClinicalChangesetDataSchema>

export const adoptClinicalChangesetResponseSchema = commandResponseSchema(
  adoptClinicalChangesetDataSchema,
)
export type AdoptClinicalChangesetResponse = z.infer<typeof adoptClinicalChangesetResponseSchema>

// ── Operation 5: clinical-changeset.dismiss ──────────────────────────────────

export const dismissClinicalChangesetInputSchema = z.object({
  subjectKind: clinicalChangesetSubjectKindSchema,
  subjectId: z.string().trim().min(1).max(128),
  expectedRev: z.number().int().positive(),
  mode: z.enum(['entries', 'turn']),
  groupId: z.string().trim().min(1).max(128).optional(),
  draftIds: z.array(z.string().trim().min(1).max(128)).min(1).max(64).optional(),
  turnId: z.string().trim().min(1).max(128).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.mode === 'entries' && (value.draftIds === undefined || value.draftIds.length === 0)) {
    ctx.addIssue({ code: 'custom', path: ['draftIds'], message: 'draftIds is required when mode is entries' })
  }
  if (value.mode === 'turn' && value.turnId === undefined) {
    ctx.addIssue({ code: 'custom', path: ['turnId'], message: 'turnId is required when mode is turn' })
  }
  if (value.mode === 'turn' && (value.groupId !== undefined || value.draftIds !== undefined)) {
    ctx.addIssue({ code: 'custom', message: '整轮撤销不能指定组或草稿编号' })
  }
})
export type DismissClinicalChangesetInput = z.infer<typeof dismissClinicalChangesetInputSchema>

export const dismissClinicalChangesetRequestSchema = z.object({
  input: dismissClinicalChangesetInputSchema,
}).strict()

export const dismissClinicalChangesetDataSchema = z.object({
  changeset: clinicalChangesetViewSchema,
  dismissedDraftIds: z.array(z.string().min(1)),
}).strict()
export type DismissClinicalChangesetData = z.infer<typeof dismissClinicalChangesetDataSchema>

export const dismissClinicalChangesetResponseSchema = commandResponseSchema(
  dismissClinicalChangesetDataSchema,
)
export type DismissClinicalChangesetResponse = z.infer<typeof dismissClinicalChangesetResponseSchema>

// ── Operation 5b: clinical-changeset.restore ─────────────────────────────────

export const restoreClinicalChangesetInputSchema = z.object({
  subjectKind: clinicalChangesetSubjectKindSchema,
  subjectId: z.string().trim().min(1).max(128),
  expectedRev: z.number().int().positive(),
  groupId: z.string().trim().min(1).max(128).optional(),
  draftIds: z.array(z.string().trim().min(1).max(128)).min(1).max(64),
}).strict()
export type RestoreClinicalChangesetInput = z.infer<typeof restoreClinicalChangesetInputSchema>

export const restoreClinicalChangesetRequestSchema = z.object({
  input: restoreClinicalChangesetInputSchema,
}).strict()

export const restoreClinicalChangesetDataSchema = z.object({
  changeset: clinicalChangesetViewSchema,
  restoredDraftIds: z.array(z.string().min(1)),
}).strict()
export type RestoreClinicalChangesetData = z.infer<typeof restoreClinicalChangesetDataSchema>

export const restoreClinicalChangesetResponseSchema = commandResponseSchema(
  restoreClinicalChangesetDataSchema,
)
export type RestoreClinicalChangesetResponse = z.infer<typeof restoreClinicalChangesetResponseSchema>

// ── Operation 6: clinical-changeset.sign.preview ─────────────────────────────

const changesetExpectedVersionsSchema = z.record(
  z.string().regex(/^[A-Za-z]+\/[A-Za-z0-9._-]{1,128}$/),
  z.string().trim().min(1).max(64),
)

export const previewClinicalChangesetSignInputSchema = z.object({
  subjectKind: clinicalChangesetSubjectKindSchema,
  subjectId: z.string().trim().min(1).max(128),
  expectedRev: z.number().int().positive(),
  selectedGroupIds: z.array(z.string().trim().min(1).max(128)).min(1).max(32),
  expectedVersions: changesetExpectedVersionsSchema.optional(),
}).strict()
export type PreviewClinicalChangesetSignInput = z.infer<typeof previewClinicalChangesetSignInputSchema>

export const previewClinicalChangesetSignRequestSchema = z.object({
  input: previewClinicalChangesetSignInputSchema,
}).strict()

export const previewClinicalChangesetSignResponseSchema = clinicalChangesetSignPreviewResultSchema
export type PreviewClinicalChangesetSignResponse = z.infer<typeof previewClinicalChangesetSignResponseSchema>

// ── Operation 7: clinical-changeset.sign ─────────────────────────────────────

export const changesetGroupClinicalOverrideInputSchema = z.object({
  groupId: z.string().trim().min(1).max(128),
  override: clinicalOverrideInputSchema,
}).strict()
export type ChangesetGroupClinicalOverrideInput = z.infer<typeof changesetGroupClinicalOverrideInputSchema>

export const signClinicalChangesetInputSchema = z.object({
  confirmReportReview: z.boolean().optional(),
  subjectKind: clinicalChangesetSubjectKindSchema,
  subjectId: z.string().trim().min(1).max(128),
  expectedRev: z.number().int().positive(),
  selectedGroupIds: z.array(z.string().trim().min(1).max(128)).min(1).max(32),
  previewDigest: z.string().regex(/^[0-9a-f]{64}$/),
  expectedVersions: changesetExpectedVersionsSchema.optional(),
  clinicalOverride: clinicalOverrideInputSchema.optional(),
  groupOverrides: z.array(changesetGroupClinicalOverrideInputSchema).max(32).optional(),
}).strict()
export type SignClinicalChangesetInput = z.infer<typeof signClinicalChangesetInputSchema>

export const signClinicalChangesetRequestSchema = z.object({
  input: signClinicalChangesetInputSchema,
}).strict()

export const changesetSignGroupOutcomeSchema = z.object({
  groupId: z.string().min(1),
  groupKind: clinicalChangesetGroupKindSchema,
  investigationKind: clinicalChangesetInvestigationKindSchema.nullable(),
  orderAction: clinicalChangesetOrderActionSchema.nullable(),
  stepNo: z.number().int().min(0).max(9),
  status: clinicalChangesetGroupStatusSchema,
  executionBinding: clinicalChangesetExecutionBindingSchema.nullable(),
  catalogOperationId: z.string().min(1).nullable(),
  commandOperation: z.string().min(1).nullable(),
  executionIdempotencyKey: z.string().min(1).nullable(),
  frozenPayloadSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  leaseVersion: z.number().int().nonnegative().optional(),
  reconciliationState: clinicalChangesetReconciliationStateSchema.nullable().optional(),
  directiveReceipt: clinicalDirectiveReceiptViewSchema.nullable().optional(),
  receipt: z.record(z.string(), z.unknown()).nullable(),
  error: changesetSignGroupErrorSchema.nullable(),
}).strict()
export type ChangesetSignGroupOutcome = z.infer<typeof changesetSignGroupOutcomeSchema>

export const signClinicalChangesetDataSchema = z.object({
  runId: z.string().min(1),
  outcome: z.enum(['committed', 'partial-attention-required']),
  changeset: clinicalChangesetViewSchema,
  groups: z.array(changesetSignGroupOutcomeSchema),
}).strict()
export type SignClinicalChangesetData = z.infer<typeof signClinicalChangesetDataSchema>

export const signClinicalChangesetResponseSchema = commandResponseSchema(
  signClinicalChangesetDataSchema,
)
export type SignClinicalChangesetResponse = z.infer<typeof signClinicalChangesetResponseSchema>

// ── Operation 8: clinical-changeset.recover ──────────────────────────────────

export const clinicalChangesetRecoverActionSchema = z.enum([
  'retry-original-key',
  'return-to-draft',
  'discard',
  'colleague-takeover',
  'reconcile-verdict',
])
export type ClinicalChangesetRecoverAction = z.infer<typeof clinicalChangesetRecoverActionSchema>

export const clinicalChangesetRecoverOutcomeSchema = z.enum([
  'reconciled-from-receipt',
  'replayed-and-committed',
  'returned-to-draft',
  'discarded',
  'taken-over',
  'takeover-voided-original-committed',
  'reconciled-confirmed-applied',
  'reconciled-confirmed-not-applied',
  'retry-failed',
  'frozen-ambiguous',
])
export type ClinicalChangesetRecoverOutcome = z.infer<typeof clinicalChangesetRecoverOutcomeSchema>

export const recoverClinicalChangesetInputSchema = z.object({
  subjectKind: clinicalChangesetSubjectKindSchema,
  subjectId: z.string().trim().min(1).max(128),
  groupId: z.string().trim().min(1).max(128),
  expectedGroupStatus: clinicalChangesetGroupStatusSchema,
  action: clinicalChangesetRecoverActionSchema,
  reconciliationVerdict: clinicalChangesetReconciliationVerdictSchema.optional(),
  externalReceiptId: z.string().trim().min(1).max(128).optional(),
  expectedAttemptActorId: z.string().trim().min(1).max(128).optional(),
  reason: z.string().trim().min(1).max(500).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.action === 'reconcile-verdict' && value.reconciliationVerdict === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['reconciliationVerdict'],
      message: 'reconciliationVerdict is required when action is reconcile-verdict',
    })
  }
  if (value.action !== 'reconcile-verdict' && value.reconciliationVerdict !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['reconciliationVerdict'],
      message: 'reconciliationVerdict is only allowed when action is reconcile-verdict',
    })
  }
})
export type RecoverClinicalChangesetInput = z.infer<typeof recoverClinicalChangesetInputSchema>

export const recoverClinicalChangesetRequestSchema = z.object({
  input: recoverClinicalChangesetInputSchema,
}).strict()

export const recoverClinicalChangesetDataSchema = z.object({
  action: clinicalChangesetRecoverActionSchema,
  outcome: clinicalChangesetRecoverOutcomeSchema,
  groupId: z.string().min(1),
  supersededByGroupId: z.string().min(1).nullable(),
  changeset: clinicalChangesetViewSchema,
  group: changesetSignGroupOutcomeSchema,
  replacementGroup: clinicalChangesetGroupViewSchema.nullable(),
}).strict()
export type RecoverClinicalChangesetData = z.infer<typeof recoverClinicalChangesetDataSchema>

export const recoverClinicalChangesetResponseSchema = commandResponseSchema(
  recoverClinicalChangesetDataSchema,
)
export type RecoverClinicalChangesetResponse = z.infer<typeof recoverClinicalChangesetResponseSchema>

// ── Operation 9: clinical-changeset.directive.acknowledge ────────────────────

export const acknowledgeClinicalDirectiveInputSchema = z.object({
  subjectKind: z.literal('outpatient').default('outpatient'),
  subjectId: z.string().trim().min(1).max(128),
  directiveId: z.string().trim().min(1).max(128),
  expectedStatus: clinicalDirectiveReceiptStatusSchema,
}).strict()
export type AcknowledgeClinicalDirectiveInput = z.infer<typeof acknowledgeClinicalDirectiveInputSchema>

export const acknowledgeClinicalDirectiveRequestSchema = z.object({
  input: acknowledgeClinicalDirectiveInputSchema,
}).strict()

export const acknowledgeClinicalDirectiveDataSchema = z.object({
  directive: clinicalDirectiveReceiptViewSchema,
  changeset: clinicalChangesetViewSchema,
}).strict()
export type AcknowledgeClinicalDirectiveData = z.infer<typeof acknowledgeClinicalDirectiveDataSchema>

export const acknowledgeClinicalDirectiveResponseSchema = commandResponseSchema(
  acknowledgeClinicalDirectiveDataSchema,
)
export type AcknowledgeClinicalDirectiveResponse = z.infer<typeof acknowledgeClinicalDirectiveResponseSchema>
