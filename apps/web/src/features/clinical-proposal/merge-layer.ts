import type { AgentContentBlock } from '@clinmesh/contracts/agent-sessions'
import {
  MAX_WESTERN_PATENT_PRESCRIPTION_ITEMS,
  splitOutpatientPrescriptionItems,
} from '@clinmesh/core/medication-safety'
import {
  CHANGESET_GROUP_ROOT_PREFIX,
  hasDraftClinicianContent,
  isEmptyDraftGroup,
  isPhysicalExamFindingFieldPath,
  ambientSegmentReference,
  isAllowedAmbientField,
  isPhysicalExamMeasurementFieldPath,
  parseChangesetFieldPath,
  physicalExamMeasurementItemSchema,
  proposeClinicalChangesetInputSchema,
  proposeClinicalChangesetRequestSchema,
  proposeClinicalChangesetResponseSchema,
  proposeClinicalChangesetDataSchema,
  type ChangesetAgentDraftEntry,
  type ChangesetSignPreviewGroupResult,
  type ChangesetSignPreviewIssue,
  type ChangesetStaticPrecheckIssue,
  type ClinicalChangesetGroupKind,
  type ClinicalChangesetGroupView,
  type ClinicalChangesetInvestigationKind,
  type ClinicalChangesetView,
  type ClinicalDirectiveReceiptView,
  type EnabledChangesetGroupKind,
  type PhysicalExamMeasurementItem,
} from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalDocumentContent } from '@clinmesh/contracts/his'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

// ── 门诊病历字段路径与工作区表单字段映射 ─────────────────────────────────────────

export type ClinicalNotePayloadScalarKey =
  | 'chiefComplaint'
  | 'presentIllness'
  | 'pastHistory'
  | 'allergyHistory'
  | 'familyHistory'
  | 'menstrualHistory'
  | 'obstetricHistory'
  | 'physicalExamination'
  | 'auxiliaryExamination'
  | 'assessment'
  | 'disposition'
  | 'followUp'

export const CLINICAL_DOCUMENT_TO_NOTE_FIELD: Readonly<
  Record<keyof ClinicalDocumentContent, ClinicalNotePayloadScalarKey>
> = Object.freeze({
  chiefComplaint: 'chiefComplaint',
  historyOfPresentIllness: 'presentIllness',
  priorMedicalHistory: 'pastHistory',
  allergyHistory: 'allergyHistory',
  familyHistory: 'familyHistory',
  menstrualHistory: 'menstrualHistory',
  obstetricHistory: 'obstetricHistory',
  physicalExamination: 'physicalExamination',
  auxiliaryExamination: 'auxiliaryExamination',
  assessment: 'assessment',
  disposition: 'disposition',
  followUp: 'followUp',
})

export const NOTE_TO_CLINICAL_DOCUMENT_FIELD: Readonly<
  Record<ClinicalNotePayloadScalarKey, keyof ClinicalDocumentContent>
> = Object.freeze({
  chiefComplaint: 'chiefComplaint',
  presentIllness: 'historyOfPresentIllness',
  pastHistory: 'priorMedicalHistory',
  allergyHistory: 'allergyHistory',
  familyHistory: 'familyHistory',
  menstrualHistory: 'menstrualHistory',
  obstetricHistory: 'obstetricHistory',
  physicalExamination: 'physicalExamination',
  auxiliaryExamination: 'auxiliaryExamination',
  assessment: 'assessment',
  disposition: 'disposition',
  followUp: 'followUp',
})

export function clinicalDocumentFieldToChangesetPath(field: keyof ClinicalDocumentContent): string {
  return `clinicalNote.${CLINICAL_DOCUMENT_TO_NOTE_FIELD[field]}`
}

// ── 前端合并层体格检查起草边界守卫（B5） ──────────────────────────────────────────

/**
 * 校验单条智能体草稿是否允许进入前端合并展示层：
 * - 体格检查发现只显示逐字绑定口述查体专道的建议；
 * - 指向客观测量字段（`clinicalNote.physicalExamMeasurements*`）时，仅放行携带合法 `Observation/<id>` 来源引用的客观测量值。
 */
export function isAllowedAgentDraftForMerge(
  groupKind: ClinicalChangesetGroupKind,
  entry: Pick<ChangesetAgentDraftEntry, 'fieldPath' | 'kind' | 'value' | 'ambientSource' | 'reportedFactReferences'>,
): boolean {
  const source = entry.ambientSource
  if (source) {
    const refs = entry.reportedFactReferences
    return groupKind === 'clinical-note' && source.finalized && source.endMs > source.startMs
      && source.text === entry.value && refs?.length === 1 && refs[0]!.sourceReference === ambientSegmentReference(source)
      && refs[0]!.sourceVersion === source.streamId && isAllowedAmbientField(source, entry.fieldPath)
      && (!source.examLane || entry.kind === 'suggestion')
  }
  if (groupKind !== 'clinical-note') return true
  if (isPhysicalExamFindingFieldPath(entry.fieldPath)) {
    return false
  }
  if (!isPhysicalExamMeasurementFieldPath(entry.fieldPath)) {
    return true
  }
  if (entry.kind === 'list-remove') return true
  const trimmed = entry.fieldPath.trim()
  if (trimmed === 'clinicalNote.physicalExamMeasurements' && Array.isArray(entry.value)) {
    return entry.value.length > 0 && entry.value.every(item => physicalExamMeasurementItemSchema.safeParse(item).success)
  }
  return physicalExamMeasurementItemSchema.safeParse(entry.value).success
}

export function filterSafeAgentDrafts(
  groupKind: ClinicalChangesetGroupKind,
  drafts: readonly ChangesetAgentDraftEntry[],
): ChangesetAgentDraftEntry[] {
  const safe = drafts.filter(entry => isAllowedAgentDraftForMerge(groupKind, entry))
  if (groupKind !== 'clinical-note') return safe
  return safe.filter(entry => entry.ambientSource || !entry.turnId.startsWith('ambient-trigger:')
    || !safe.some(other => !other.ambientSource && !other.turnId.startsWith('ambient-trigger:')
      && other.fieldPath === entry.fieldPath && other.proposedByActorId === entry.proposedByActorId))
}

export function hasInvalidDraftPayload(draft: ChangesetAgentDraftEntry): boolean {
  return draft.precheck.issues.some(issue => issue.code === 'CHANGESET_PAYLOAD_SCHEMA_INVALID')
}

export function batchDraftIds(drafts: readonly ChangesetAgentDraftEntry[]): string[] {
  return drafts.filter(draft => !draft.stale && !hasInvalidDraftPayload(draft)).map(draft => draft.draftId)
}

// 仅供列表行核对。采纳仍提交原 draftId，字段比较和编辑始终读取原始标量。
export function resolveListRowDisplayDrafts(group: ClinicalChangesetGroupView | undefined): ChangesetAgentDraftEntry[] {
  if (!group || group.groupKind === 'longitudinal-action') return []
  const { groupKind, investigationKind, orderAction } = group
  const items: unknown[] = Array.isArray(group.payload.items) ? group.payload.items : []
  return filterSafeAgentDrafts(groupKind, group.agentDrafts).flatMap<ChangesetAgentDraftEntry>(entry => {
    if (!entry.committedRow || entry.kind === 'list-remove') return entry
    const path = parseChangesetFieldPath(groupKind, entry.fieldPath, { investigationKind, orderAction })
    if (path?.kind !== 'list-row-field' || path.rowId !== entry.committedRow.rowId) return entry
    // 已进入后继组的行由 ListRowFieldDrafts 展示剩余字段，避免再次呈现为新增行。
    if (items.some(item => item !== null && typeof item === 'object' && 'rowId' in item && item.rowId === path.rowId)) return []
    return { ...entry, kind: 'list-add', value: { ...entry.committedRow, [path.subField]: entry.value } }
  })
}

export function extractPhysicalExamMeasurementDrafts(
  group: ClinicalChangesetGroupView | undefined,
): Array<{ readonly draft: ChangesetAgentDraftEntry; readonly items: readonly PhysicalExamMeasurementItem[] }> {
  if (group === undefined || group.groupKind !== 'clinical-note') return []
  const result: Array<{ readonly draft: ChangesetAgentDraftEntry; readonly items: readonly PhysicalExamMeasurementItem[] }> = []
  for (const draft of filterSafeAgentDrafts(group.groupKind, group.agentDrafts)) {
    if (!isPhysicalExamMeasurementFieldPath(draft.fieldPath) || draft.kind === 'list-remove') continue
    if (Array.isArray(draft.value)) {
      const items = draft.value
        .map(item => physicalExamMeasurementItemSchema.safeParse(item))
        .filter(parsed => parsed.success)
        .map(parsed => parsed.data)
      if (items.length > 0) result.push({ draft, items })
    } else {
      const parsed = physicalExamMeasurementItemSchema.safeParse(draft.value)
      if (parsed.success) result.push({ draft, items: [parsed.data] })
    }
  }
  return result
}

// ── 字段锁定与已采纳内容判定 ────────────────────────────────────────────────────

export function isFieldPathLocked(
  lockedPaths: readonly string[],
  fieldPath: string,
  groupKind: ClinicalChangesetGroupKind,
): boolean {
  const rootPrefix = groupKind in CHANGESET_GROUP_ROOT_PREFIX
    ? CHANGESET_GROUP_ROOT_PREFIX[groupKind as EnabledChangesetGroupKind]
    : ''
  const trimmed = fieldPath.trim()
  for (const locked of lockedPaths) {
    if (locked === '*' || (rootPrefix.length > 0 && locked === rootPrefix)) return true
    if (locked === trimmed) return true
    if (trimmed.startsWith(`${locked}.`)) return true
    if (trimmed.startsWith(`${locked}[`)) return true
  }
  return false
}

export { hasDraftClinicianContent, isEmptyDraftGroup }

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

// ── 标量字段原位草稿解析（B1） ─────────────────────────────────────────────────

export interface InlineFieldIssue {
  readonly severity: 'hard-block' | 'warning'
  readonly code: string
  readonly message: string
}

export type ScalarFieldDraftResolution =
  | {
      readonly mode: 'none'
      readonly issues: readonly InlineFieldIssue[]
    }
  | {
      readonly mode: 'fill'
      readonly draft: ChangesetAgentDraftEntry
      readonly draftValue: string
      readonly stale: boolean
      readonly issues: readonly InlineFieldIssue[]
    }
  | {
      readonly mode: 'suggestion'
      readonly draft: ChangesetAgentDraftEntry
      readonly suggestionText: string
      readonly stale: boolean
      readonly issues: readonly InlineFieldIssue[]
    }

function collectPrecheckIssuesForField(
  draft: ChangesetAgentDraftEntry | undefined,
  fieldPath: string,
  previewGroup?: ChangesetSignPreviewGroupResult | undefined,
): InlineFieldIssue[] {
  const issues: InlineFieldIssue[] = []
  const seen = new Set<string>()
  const push = (item: Pick<ChangesetStaticPrecheckIssue | ChangesetSignPreviewIssue, 'severity' | 'code' | 'message'>) => {
    const key = `${item.severity}:${item.code}:${item.message}`
    if (seen.has(key)) return
    seen.add(key)
    issues.push({ severity: item.severity, code: item.code, message: item.message })
  }
  if (draft !== undefined && draft.precheck.status !== 'passed') {
    for (const issue of draft.precheck.issues) {
      if (issue.fieldPath === undefined || issue.fieldPath === fieldPath) {
        push(issue)
      }
    }
  }
  if (previewGroup !== undefined) {
    for (const issue of previewGroup.issues) {
      if (issue.fieldPath === fieldPath) {
        push(issue)
      }
    }
  }
  return issues
}

export function resolveScalarFieldDraftState(input: {
  readonly group: ClinicalChangesetGroupView | undefined
  readonly fieldPath: string
  readonly doctorHasWritten?: boolean | undefined
  readonly previewGroup?: ChangesetSignPreviewGroupResult | undefined
}): ScalarFieldDraftResolution {
  const { group, fieldPath, doctorHasWritten = false, previewGroup } = input
  if (group === undefined || group.status !== 'draft') {
    return { mode: 'none', issues: collectPrecheckIssuesForField(undefined, fieldPath, previewGroup) }
  }
  const safeDrafts = filterSafeAgentDrafts(group.groupKind, group.agentDrafts)
    .filter(entry => entry.fieldPath === fieldPath)
  const locked = doctorHasWritten || isFieldPathLocked(group.lockedFieldPaths, fieldPath, group.groupKind)
  const latestDraft = safeDrafts.at(-1)
  if (latestDraft === undefined) {
    return { mode: 'none', issues: collectPrecheckIssuesForField(undefined, fieldPath, previewGroup) }
  }
  const valueText = typeof latestDraft.value === 'string'
    ? latestDraft.value
    : latestDraft.value === undefined || latestDraft.value === null
      ? ''
      : String(latestDraft.value)
  const issues = collectPrecheckIssuesForField(latestDraft, fieldPath, previewGroup)

  if (locked || latestDraft.kind === 'suggestion') {
    return {
      mode: 'suggestion',
      draft: latestDraft,
      suggestionText: valueText,
      stale: latestDraft.stale,
      issues,
    }
  }
  if (latestDraft.kind === 'fill') {
    return {
      mode: 'fill',
      draft: latestDraft,
      draftValue: valueText,
      stale: latestDraft.stale,
      issues,
    }
  }
  return { mode: 'none', issues }
}

// ── 列表行原位草稿解析（诊断 / 检查 / 处方 / 住院医嘱） ────────────────────────────

export function extractRowIssues(input: {
  readonly rowId: string
  readonly draft?: ChangesetAgentDraftEntry | undefined
  readonly previewGroup?: ChangesetSignPreviewGroupResult | undefined
}): InlineFieldIssue[] {
  const issues: InlineFieldIssue[] = []
  const seen = new Set<string>()
  const push = (item: { readonly severity: 'hard-block' | 'warning'; readonly code: string; readonly message: string }) => {
    const key = `${item.severity}:${item.code}:${item.message}`
    if (seen.has(key)) return
    seen.add(key)
    issues.push(item)
  }
  if (input.draft !== undefined && input.draft.precheck.status !== 'passed') {
    for (const issue of input.draft.precheck.issues) {
      if (
        issue.fieldPath === undefined
        || issue.fieldPath.includes(`[${input.rowId}]`)
        || issue.fieldPath === input.draft.fieldPath
      ) {
        push({ severity: issue.severity, code: issue.code, message: issue.message })
      }
    }
  }
  if (input.previewGroup !== undefined) {
    for (const issue of input.previewGroup.issues) {
      if (
        issue.rowId === input.rowId
        || (issue.fieldPath !== undefined && issue.fieldPath.includes(`[${input.rowId}]`))
      ) {
        push({ severity: issue.severity, code: issue.code, message: issue.message })
      }
    }
  }
  return issues
}

// ── 组查询、计数、恢复与结构化指令选择器 ────────────────────────────────────────

export function findOpenDraftGroup(
  changeset: ClinicalChangesetView | null | undefined,
  groupKind: ClinicalChangesetGroupKind,
  investigationKind?: ClinicalChangesetInvestigationKind | null,
): ClinicalChangesetGroupView | undefined {
  if (changeset === null || changeset === undefined) return undefined
  return changeset.groups.find(group => (
    group.status === 'draft'
    && group.groupKind === groupKind
    && (investigationKind === undefined ? true : group.investigationKind === investigationKind)
  ))
}

export function listSignableDraftGroups(
  changeset: ClinicalChangesetView | null | undefined,
): ClinicalChangesetGroupView[] {
  if (changeset === null || changeset === undefined || changeset.status === 'closed') return []
  return changeset.groups.filter(
    group => group.status === 'draft' && group.groupKind !== 'longitudinal-action'
      && hasAdoptedGroupContent(group.groupKind, group.payload),
  )
}

export function countSafeUnadoptedDraftsInGroup(
  group: ClinicalChangesetGroupView | undefined,
): number {
  if (group === undefined || group.status !== 'draft') return 0
  return filterSafeAgentDrafts(group.groupKind, group.agentDrafts).length
}

export function countTotalSafeUnadoptedDrafts(
  changeset: ClinicalChangesetView | null | undefined,
): number {
  if (changeset === null || changeset === undefined || changeset.status === 'closed') return 0
  return changeset.groups
    .filter(group => group.status === 'draft')
    .reduce((sum, group) => sum + countSafeUnadoptedDraftsInGroup(group), 0)
}

export function latestTurnIdInGroup(
  group: ClinicalChangesetGroupView | undefined,
): string | undefined {
  if (group === undefined || group.status !== 'draft') return undefined
  const safeDrafts = filterSafeAgentDrafts(group.groupKind, group.agentDrafts)
  return safeDrafts.at(-1)?.turnId
}

export function listFailedGroups(
  changeset: ClinicalChangesetView | null | undefined,
): ClinicalChangesetGroupView[] {
  if (changeset === null || changeset === undefined) return []
  return changeset.groups.filter(group => group.status === 'failed')
}

export function listReconciliationFrozenGroups(
  changeset: ClinicalChangesetView | null | undefined,
): ClinicalChangesetGroupView[] {
  if (changeset === null || changeset === undefined) return []
  return changeset.groups.filter(
    group => group.status === 'ambiguous' || group.reconciliationState === 'frozen',
  )
}

export function listAttentionGroups(
  changeset: ClinicalChangesetView | null | undefined,
): ClinicalChangesetGroupView[] {
  if (changeset === null || changeset === undefined) return []
  return changeset.groups.filter(
    group => group.status === 'failed' || group.status === 'ambiguous' || group.reconciliationState === 'frozen',
  )
}

export function listDirectiveReceipts(
  changeset: ClinicalChangesetView | null | undefined,
  filter?: {
    readonly directiveKind?: ClinicalDirectiveReceiptView['directiveKind']
    readonly investigationKind?: ClinicalChangesetInvestigationKind
    readonly unacknowledgedOnly?: boolean
  },
): Array<{ readonly group: ClinicalChangesetGroupView; readonly directive: ClinicalDirectiveReceiptView }> {
  if (changeset === null || changeset === undefined) return []
  const items: Array<{ readonly group: ClinicalChangesetGroupView; readonly directive: ClinicalDirectiveReceiptView }> = []
  for (const group of changeset.groups) {
    const directive = group.directiveReceipt
    if (directive === null || directive === undefined) continue
    if (filter?.directiveKind !== undefined && directive.directiveKind !== filter.directiveKind) continue
    if (
      filter?.investigationKind !== undefined
      && (directive.investigationKind ?? group.investigationKind) !== filter.investigationKind
    ) {
      continue
    }
    if (filter?.unacknowledgedOnly === true && directive.status !== 'pending-copy-acknowledgement') continue
    items.push({ group, directive })
  }
  return items
}

export type OutpatientChangesetSection = 'record' | 'diagnosis' | 'laboratory' | 'prescription'

export function mapGroupKindToOutpatientSection(
  groupKind: ClinicalChangesetGroupKind,
): OutpatientChangesetSection | undefined {
  switch (groupKind) {
    case 'clinical-note':
      return 'record'
    case 'diagnosis-set':
      return 'diagnosis'
    case 'investigation-batch':
      return 'laboratory'
    case 'prescription-sheet':
    case 'medication-conclusion':
      return 'prescription'
    default:
      return undefined
  }
}

/**
 * 计算门诊各页签的待处理角标数（仅统计待采纳助手草稿与已采纳未签批组；零时不返回）。
 */
export function computeOutpatientSectionBadgeCounts(
  changeset: ClinicalChangesetView | null | undefined,
  options?: { readonly excludePathology?: boolean | undefined },
): Readonly<Record<OutpatientChangesetSection, number>> {
  const counts: Record<OutpatientChangesetSection, number> = {
    record: 0,
    diagnosis: 0,
    laboratory: 0,
    prescription: 0,
  }
  if (changeset === null || changeset === undefined || changeset.status === 'closed') {
    return counts
  }
  for (const group of changeset.groups) {
    if (group.status !== 'draft') continue
    if (options?.excludePathology === true && group.groupKind === 'investigation-batch' && group.investigationKind === 'pathology') {
      continue
    }
    const section = mapGroupKindToOutpatientSection(group.groupKind)
    if (section === undefined) continue
    const unadopted = countSafeUnadoptedDraftsInGroup(group)
    const adoptedCount = hasAdoptedGroupContent(group.groupKind, group.payload) ? 1 : 0
    counts[section] += unadopted + adoptedCount
  }
  return counts
}

export function formatChangesetGroupLabel(
  groupKind: ClinicalChangesetGroupKind,
  investigationKind: ClinicalChangesetInvestigationKind | null | undefined,
  locale: WorkspaceLocale,
): string {
  const zh = locale === 'zh-CN'
  switch (groupKind) {
    case 'clinical-note':
      return zh ? '门诊病历' : 'Clinical note'
    case 'diagnosis-set':
      return zh ? '诊断' : 'Diagnosis'
    case 'investigation-batch':
      if (investigationKind === 'laboratory') return zh ? '检验申请' : 'Laboratory orders'
      if (investigationKind === 'examination') return zh ? '功能检查' : 'Functional examination'
      if (investigationKind === 'imaging') return zh ? '放射检查' : 'Radiology orders'
      if (investigationKind === 'pathology') return zh ? '病理会诊' : 'Pathology consultation'
      return zh ? '检查检验' : 'Investigations'
    case 'prescription-sheet':
      return zh ? '处方' : 'Prescription'
    case 'medication-conclusion':
      return zh ? '无需用药结论' : 'No-medication conclusion'
    case 'inpatient-order':
      return zh ? '住院医嘱' : 'Inpatient order'
    case 'inpatient-discharge':
      return zh ? '出院医嘱' : 'Discharge order'
    case 'longitudinal-action':
      return zh ? '随访计划' : 'Follow-up plan'
  }
}

// ── 右栏一行回执合并与解析（B2） ───────────────────────────────────────────────

export interface ProposalReceiptTarget {
  readonly targetKind: 'field' | 'section' | 'sign-bar'
  readonly section?: OutpatientChangesetSection | 'orders' | 'discharge' | 'investigations' | undefined
  readonly investigationKind?: ClinicalChangesetInvestigationKind | undefined
  readonly fieldPath?: string | undefined
  readonly primaryDiagnosis?: boolean | undefined
  readonly focusTarget?: boolean | undefined
  readonly groupId?: string | undefined
  readonly groupKind?: ClinicalChangesetGroupKind | undefined
}

export interface MergedProposalReceipt {
  readonly kind: 'clinical-draft' | 'tier2-action'
  readonly summaryText: string
  readonly locateLabel: string
  readonly target: ProposalReceiptTarget
  readonly itemCount: number
}

function parseJsonSafe(raw: string | undefined): unknown {
  if (raw === undefined || raw.trim().length === 0) return undefined
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
}

type DraftBucketKey =
  | 'clinical-note'
  | 'diagnosis-set'
  | 'investigation:laboratory'
  | 'investigation:examination'
  | 'investigation:imaging'
  | 'investigation:pathology'
  | 'prescription-sheet'
  | 'medication-conclusion'
  | 'inpatient-order'
  | 'inpatient-discharge'

const DRAFT_BUCKET_ORDER: readonly DraftBucketKey[] = [
  'clinical-note',
  'diagnosis-set',
  'investigation:laboratory',
  'investigation:examination',
  'investigation:imaging',
  'investigation:pathology',
  'prescription-sheet',
  'medication-conclusion',
  'inpatient-order',
  'inpatient-discharge',
]

function bucketLabelAndUnit(key: DraftBucketKey, count: number, zh: boolean): string {
  if (!zh) {
    switch (key) {
      case 'clinical-note': return `Clinical note (${count})`
      case 'diagnosis-set': return `Diagnosis (${count})`
      case 'investigation:laboratory': return `Laboratory (${count})`
      case 'investigation:examination': return `Examination (${count})`
      case 'investigation:imaging': return `Imaging (${count})`
      case 'investigation:pathology': return `Pathology (${count})`
      case 'prescription-sheet': return `Prescription (${count})`
      case 'medication-conclusion': return `Medication conclusion (${count})`
      case 'inpatient-order': return `Inpatient orders (${count})`
      case 'inpatient-discharge': return `Discharge (${count})`
    }
  }
  switch (key) {
    case 'clinical-note': return `病历 ${count} 项`
    case 'diagnosis-set': return `诊断 ${count} 条`
    case 'investigation:laboratory': return `检验 ${count} 项`
    case 'investigation:examination': return `功能检查 ${count} 项`
    case 'investigation:imaging': return `放射检查 ${count} 项`
    case 'investigation:pathology': return `病理会诊 ${count} 项`
    case 'prescription-sheet': return `处方 ${count} 项`
    case 'medication-conclusion': return `无需用药 ${count} 项`
    case 'inpatient-order': return `住院医嘱 ${count} 条`
    case 'inpatient-discharge': return `出院医嘱 ${count} 项`
  }
}

function mapGroupToTargetSection(
  groupKind: ClinicalChangesetGroupKind,
): ProposalReceiptTarget['section'] {
  if (groupKind === 'inpatient-order') return 'orders'
  if (groupKind === 'inpatient-discharge') return 'discharge'
  return mapGroupKindToOutpatientSection(groupKind)
}

function isExternalPrescriptionCatalogId(
  catalogItemId: string,
  entryValue: Record<string, unknown>,
  hospitalMedicationIds?: ReadonlySet<string> | undefined,
): boolean {
  if (hospitalMedicationIds !== undefined && hospitalMedicationIds.size > 0) {
    return !hospitalMedicationIds.has(catalogItemId)
  }
  if (entryValue.external === true || entryValue.source === 'external' || entryValue.source === 'reference') {
    return true
  }
  return catalogItemId.startsWith('nhsa-medication-product:')
}

/**
 * 将单轮助手回复中的多次 `clinical_changeset_propose` 合并为唯一一行中栏草稿回执（不含修订号与时间戳）；
 * 若存在成功的 `agent_action_propose`，单独生成指向底部签批栏的一行回执。
 */
export function extractProposalReceiptsFromBlocks(
  blocks: readonly AgentContentBlock[],
  locale: WorkspaceLocale,
  options?: { readonly hospitalMedicationIds?: ReadonlySet<string> | undefined },
): MergedProposalReceipt[] {
  const zh = locale === 'zh-CN'
  const bucketCounts = new Map<DraftBucketKey, number>()
  const prescriptionAddedItems: Array<{ readonly catalogItemId: string; readonly external: boolean }> = []
  let firstDraftTarget: ProposalReceiptTarget | undefined
  let draftCallCount = 0
  let tier2ActionCount = 0
  const countedOrderGroups = new Set<string>()

  for (const block of blocks) {
    if (block.type !== 'tool-call' || block.status !== 'done' || block.isError === true) continue

    if (block.name === 'clinical_changeset_propose') {
      const rawArgs = parseJsonSafe(block.argumentsJson)
      const request = proposeClinicalChangesetRequestSchema.safeParse(rawArgs)
      const parsedArgs = proposeClinicalChangesetInputSchema.safeParse(request.success ? request.data.input : rawArgs)
      const rawOutput = parseJsonSafe(block.output)
      const response = proposeClinicalChangesetResponseSchema.safeParse(rawOutput)
      const output = proposeClinicalChangesetDataSchema.safeParse(response.success ? response.data.data : rawOutput)
      if (!parsedArgs.success && !output.success) continue
      draftCallCount += 1
      const proposals = parsedArgs.success ? parsedArgs.data.proposals : []
      if (output.success) {
        const appliedIds = new Set(output.data.appliedDraftIds)
        for (const group of output.data.changeset.groups) {
          if (group.groupKind !== 'inpatient-order' || countedOrderGroups.has(group.groupId)
            || !group.agentDrafts.some(draft => appliedIds.has(draft.draftId) && isAllowedAgentDraftForMerge(group.groupKind, draft))) continue
          bucketCounts.set('inpatient-order', (bucketCounts.get('inpatient-order') ?? 0) + 1)
          countedOrderGroups.add(group.groupId)
          if (!parsedArgs.success) firstDraftTarget ??= { targetKind: 'field', section: group.orderAction === 'investigation-issue' ? 'investigations' : 'orders',
            groupKind: group.groupKind, groupId: group.groupId, fieldPath: group.agentDrafts.find(draft => appliedIds.has(draft.draftId) && isAllowedAgentDraftForMerge(group.groupKind, draft))?.fieldPath }
        }
      }
      let countedInBlock = 0

      for (const proposal of proposals) {
        const { groupKind, investigationKind, entries } = proposal
        const safeEntries = entries.filter(entry => isAllowedAgentDraftForMerge(groupKind, {
          fieldPath: entry.fieldPath,
          kind: entry.operation === 'list-remove' ? 'list-remove' : 'fill',
          value: entry.value,
        }))
        const safeEntryCount = safeEntries.length
        if (safeEntryCount <= 0) continue
        if (groupKind === 'prescription-sheet') {
          for (const entry of safeEntries) {
            if (entry.operation !== 'list-add') continue
            if (typeof entry.value !== 'object' || entry.value === null || Array.isArray(entry.value)) continue
            const itemObj = entry.value as Record<string, unknown>
            const catalogItemId = typeof itemObj.catalogItemId === 'string' ? itemObj.catalogItemId : undefined
            if (catalogItemId === undefined || catalogItemId.length === 0) continue
            prescriptionAddedItems.push({
              catalogItemId,
              external: isExternalPrescriptionCatalogId(catalogItemId, itemObj, options?.hospitalMedicationIds),
            })
          }
        }
        const responseGroup = output.success ? output.data.changeset.groups.find(group => proposal.groupId ? group.groupId === proposal.groupId : group.groupKind === groupKind && group.orderAction === (proposal.orderAction ?? null) && group.agentDrafts.some(draft => output.data.appliedDraftIds.includes(draft.draftId))) : undefined
        const groupId = responseGroup?.groupId ?? proposal.groupId
        const increment = groupKind === 'inpatient-order' ? 1 : safeEntryCount
        countedInBlock += increment
        const bucketKey: DraftBucketKey = groupKind === 'investigation-batch'
          ? `investigation:${investigationKind ?? 'laboratory'}`
          : groupKind === 'longitudinal-action'
            ? 'clinical-note'
            : groupKind
        if (groupKind !== 'inpatient-order') bucketCounts.set(bucketKey, (bucketCounts.get(bucketKey) ?? 0) + increment)
        else if (!output.success && (!groupId || !countedOrderGroups.has(groupId))) {
          bucketCounts.set(bucketKey, (bucketCounts.get(bucketKey) ?? 0) + increment)
          if (groupId) countedOrderGroups.add(groupId)
        }

        if (firstDraftTarget === undefined) {
          const firstEntry = entries.find(entry => isAllowedAgentDraftForMerge(groupKind, {
            fieldPath: entry.fieldPath, kind: entry.operation === 'list-remove' ? 'list-remove' : 'fill', value: entry.value,
          }))
          firstDraftTarget = {
            targetKind: firstEntry?.fieldPath !== undefined ? 'field' : 'section',
            section: groupKind === 'inpatient-order' && proposal.orderAction === 'investigation-issue' ? 'investigations' : mapGroupToTargetSection(groupKind),
            investigationKind,
            fieldPath: firstEntry?.fieldPath,
            ...(groupId ? { groupId } : {}),
            groupKind,
          }
        }
      }

      if (countedInBlock === 0 && !parsedArgs.success && output.success) {
        const orderDraftIds = new Set(output.data.changeset.groups.filter(group => group.groupKind === 'inpatient-order').flatMap(group => group.agentDrafts.map(draft => draft.draftId)))
        const fallbackCount = output.data.appliedDraftIds.filter(id => !orderDraftIds.has(id)).length
        bucketCounts.set('clinical-note', (bucketCounts.get('clinical-note') ?? 0) + fallbackCount)
        if (firstDraftTarget === undefined) {
          firstDraftTarget = { targetKind: 'section', section: 'record', groupKind: 'clinical-note' }
        }
      }
    } else if (block.name === 'agent_action_propose') {
      tier2ActionCount += 1
    }
  }

  const receipts: MergedProposalReceipt[] = []
  if (draftCallCount > 0) {
    const parts: string[] = []
    let totalCount = 0
    const prescriptionSplitCount = prescriptionAddedItems.length > 0
      ? splitOutpatientPrescriptionItems(prescriptionAddedItems, MAX_WESTERN_PATENT_PRESCRIPTION_ITEMS).length
      : 0
    for (const key of DRAFT_BUCKET_ORDER) {
      const count = bucketCounts.get(key) ?? 0
      if (count > 0) {
        let label = bucketLabelAndUnit(key, count, zh)
        if (key === 'prescription-sheet' && prescriptionSplitCount > 1) {
          label = zh
            ? `${label}（预计拆 ${prescriptionSplitCount} 张）`
            : `${label} (~${prescriptionSplitCount} Rx)`
        }
        parts.push(label)
        totalCount += count
      }
    }
    const summaryText = parts.length > 0
      ? (zh ? `已在中栏起草：${parts.join('、')}` : `Drafted in workspace: ${parts.join(', ')}`)
      : (zh ? '已在中栏起草临床记录' : 'Drafted in clinical workspace')
    receipts.push({
      kind: 'clinical-draft',
      summaryText,
      locateLabel: zh ? '定位' : 'Locate',
      target: firstDraftTarget ?? { targetKind: 'section', section: 'record' },
      itemCount: totalCount,
    })
  }

  if (tier2ActionCount > 0) {
    receipts.push({
      kind: 'tier2-action',
      summaryText: zh
        ? `已在中栏签批栏提交待批准操作（${tier2ActionCount} 项）`
        : `Submitted ${tier2ActionCount} action proposal(s) to the sign bar`,
      locateLabel: zh ? '定位' : 'Locate',
      target: { targetKind: 'sign-bar' },
      itemCount: tier2ActionCount,
    })
  }

  return receipts
}
