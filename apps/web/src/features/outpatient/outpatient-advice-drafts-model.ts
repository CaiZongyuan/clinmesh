import {
  diagnosisGroupItemSchema,
  diagnosisSetGroupPayloadSchema,
  investigationBatchGroupPayloadSchema,
  investigationBatchItemSchema,
  medicationConclusionGroupPayloadSchema,
  parseChangesetFieldPath,
  physicalExamMeasurementItemSchema,
  prescriptionGroupItemSchema,
  prescriptionSheetGroupPayloadSchema,
  type ChangesetAgentDraftEntry,
  type ChangesetStaticPrecheckIssue,
  type ClinicalChangesetGroupKind,
  type ClinicalChangesetGroupView,
  type ClinicalChangesetInvestigationKind,
  type ClinicalChangesetView,
} from '@clinmesh/contracts/clinical-proposal'
import {
  diagnosisVerificationStatusSchema,
  type CaseLaboratoryCatalogSearch,
  type ClinicalCatalog,
  type ClinicalDocumentContent,
  type DoctorCaseDetail,
} from '@clinmesh/contracts/his'
import { isActiveOutpatientPrescription } from '@clinmesh/core/medication-safety'
import {
  CLINICAL_DOCUMENT_TO_NOTE_FIELD,
  diagnosisRoleLabel,
  diagnosisStatusLabel,
  filterSafeAgentDrafts,
  formatChangesetGroupLabel,
  isFieldPathLocked,
  noteFields,
} from '../clinical-proposal/index.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export type AdviceDraftDomain = 'diagnosis' | 'investigation' | 'prescription' | 'record'

export const ADVICE_DRAFT_DOMAIN_ORDER: readonly AdviceDraftDomain[] = [
  'diagnosis',
  'investigation',
  'prescription',
  'record',
]

export type AdviceDraftStatus = 'pending' | 'conflict' | 'blocked' | 'stale' | 'adopted'

export interface AdviceDraftEvidenceSections {
  readonly rationale?: string | undefined
  readonly caseBasis?: readonly string[] | undefined
  readonly guidelineRef?: string | undefined
}

export interface AdviceDraftConflictResolution {
  readonly fieldPath: string
  readonly fieldLabel: string
  readonly currentValue: string
  readonly proposedValue: string
  readonly canAppend: boolean
}

export interface AdviceDraftUndoInfo {
  readonly kind: 'delete-row' | 'clear-medication-conclusion' | 'clear-note-field'
  readonly groupKind: ClinicalChangesetGroupKind
  readonly investigationKind?: ClinicalChangesetInvestigationKind | undefined
  readonly fieldPath: string
  readonly rowId?: string | undefined
  readonly rowSnapshot?: Record<string, unknown> | undefined
  readonly previousNoteValue?: string | undefined
  readonly medicationConclusionSnapshot?: { readonly reason?: string | undefined } | undefined
  readonly wasDoctorEdited: boolean
}

export interface AdviceDraftCardItem {
  readonly id: string
  readonly domain: AdviceDraftDomain
  readonly section: 'record' | 'diagnosis' | 'laboratory' | 'prescription'
  readonly groupKind: ClinicalChangesetGroupKind
  readonly investigationKind?: ClinicalChangesetInvestigationKind | undefined
  readonly fieldPath?: string | undefined
  readonly rowId?: string | undefined
  readonly groupId: string
  readonly draftId?: string | undefined
  readonly title: string
  /** 仅病历字段：不带草稿状态后缀的字段名。 */
  readonly fieldLabel?: string | undefined
  readonly code?: string | undefined
  readonly domainTag: string
  readonly sourceLabel: string
  readonly sourceCatalogLabel?: string | undefined
  readonly referencePriceText?: string | undefined
  readonly catalogUnavailableHint?: string | undefined
  readonly trackConflictText?: string | undefined
  readonly status: AdviceDraftStatus
  readonly preview: string
  readonly alertText?: string | undefined
  readonly citation?: string | undefined
  readonly evidenceSections?: AdviceDraftEvidenceSections | undefined
  readonly conflictResolution?: AdviceDraftConflictResolution | undefined
  readonly precheckIssues?: readonly ChangesetStaticPrecheckIssue[] | undefined
  readonly undoInfo?: AdviceDraftUndoInfo | undefined
  readonly canAdopt: boolean
  readonly canDismiss: boolean
}

export interface AdviceDismissedDraftCardItem {
  readonly id: string
  readonly groupId: string
  readonly draftId: string
  readonly domain: AdviceDraftDomain
  readonly domainTag: string
  readonly title: string
  readonly code?: string | undefined
  readonly preview: string
  readonly rationale?: string | undefined
  readonly proposedAt: string
}

export interface AdviceDraftsLookupContext {
  readonly catalog?: ClinicalCatalog | undefined
  readonly detail?: DoctorCaseDetail | undefined
  readonly workingDocument?: ClinicalDocumentContent | undefined
  readonly laboratoryCatalog?: ClinicalCatalog['laboratory'] | undefined
  readonly resolvedLaboratoryItems?: readonly CaseLaboratoryCatalogSearch['items'][number][] | undefined
  readonly serviceNames?: ReadonlyMap<string, string> | undefined
  readonly serviceLookupPending?: Readonly<Partial<Record<ClinicalChangesetInvestigationKind, boolean>>> | undefined
  readonly adviceCitations?: ReadonlyMap<string, string> | undefined
  readonly locale: WorkspaceLocale
}

const NOTE_FIELD_TO_DOC_KEY: Partial<Record<string, keyof ClinicalDocumentContent>> = Object.fromEntries(
  Object.entries(CLINICAL_DOCUMENT_TO_NOTE_FIELD).map(([docKey, noteKey]) => [noteKey, docKey as keyof ClinicalDocumentContent]),
)

export function formatFenPrice(priceFen: number | undefined): string | undefined {
  if (typeof priceFen !== 'number' || !Number.isFinite(priceFen) || priceFen < 0) return undefined
  return `¥${(priceFen / 100).toFixed(2)}`
}

function truncate(raw: string, maxLen = 140): string {
  const clean = raw.replace(/\s+/gu, ' ').trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 1)}…`
}

function stringProp(value: unknown, key: string): string | undefined {
  if (value === null || typeof value !== 'object' || !(key in value)) return undefined
  const prop = (value as Record<string, unknown>)[key]
  return typeof prop === 'string' && prop.trim().length > 0 ? prop.trim() : undefined
}

function noteFieldKey(fieldPath: string): string {
  const raw = fieldPath.trim().replace(/^clinicalNote\./u, '')
  return raw in CLINICAL_DOCUMENT_TO_NOTE_FIELD
    ? CLINICAL_DOCUMENT_TO_NOTE_FIELD[raw as keyof ClinicalDocumentContent]
    : raw
}

function noteFieldLabel(fieldPath: string, zh: boolean): string {
  const raw = fieldPath.trim().replace(/^clinicalNote\./u, '')
  if (raw === 'physicalExamMeasurements' || raw.startsWith('physicalExamMeasurements[')) {
    return zh ? '体格检查测量值' : 'Exam measurements'
  }
  const normalized = noteFieldKey(fieldPath)
  const match = noteFields.find(([key]) => key === normalized)
  return match ? (zh ? match[1] : match[2]) : (zh ? '病历字段' : 'Clinical note')
}

function resolveCurrentNoteFieldValue(
  group: ClinicalChangesetGroupView,
  fieldPath: string,
  ctx: AdviceDraftsLookupContext,
): string {
  const key = noteFieldKey(fieldPath)
  const fromPayload = group.payload[key]
  if (typeof fromPayload === 'string' && fromPayload.trim().length > 0) return fromPayload.trim()
  const docKey = NOTE_FIELD_TO_DOC_KEY[key]
  if (docKey) {
    const fromWorking = ctx.workingDocument?.[docKey]
    if (typeof fromWorking === 'string' && fromWorking.trim().length > 0) return fromWorking.trim()
    const fromDraft = ctx.detail?.clinicalDocument?.draft?.[docKey]
    if (typeof fromDraft === 'string' && fromDraft.trim().length > 0) return fromDraft.trim()
  }
  return ''
}

function resolveDiagnosisName(
  catalogItemId: string | undefined,
  rawValue: unknown,
  ctx: AdviceDraftsLookupContext,
  zh: boolean,
): { name: string; code?: string } {
  if (catalogItemId) {
    const fromCatalog = ctx.catalog?.diagnoses.find(item => item.id === catalogItemId)
    if (fromCatalog) {
      return { name: zh ? fromCatalog.nameZh : (fromCatalog.nameEn ?? fromCatalog.nameZh), code: fromCatalog.code }
    }
    const fromConfirmed = ctx.detail?.diagnosis?.confirmation?.entries.find(item => item.catalogItemId === catalogItemId)
    if (fromConfirmed) {
      return { name: fromConfirmed.display, code: fromConfirmed.code }
    }
  }
  const display = stringProp(rawValue, 'display') ?? stringProp(rawValue, 'name') ?? (zh ? '诊断建议条目' : 'Diagnosis item')
  const code = stringProp(rawValue, 'code')
  return code ? { name: display, code } : { name: display }
}

function resolveInvestigationInfo(
  kind: ClinicalChangesetInvestigationKind | null,
  itemId: string | undefined,
  rawValue: unknown,
  ctx: AdviceDraftsLookupContext,
  zh: boolean,
): {
  readonly name: string
  readonly priceText?: string | undefined
  readonly sourceCatalogLabel?: string | undefined
  readonly unavailableHint?: string | undefined
} {
  const labCatalog = ctx.laboratoryCatalog ?? ctx.catalog?.laboratory
  if (itemId) {
    if (kind === 'laboratory') {
      const lab = labCatalog?.find(item => item.id === itemId)
      if (lab) {
        const priceFen = lab.outpatientBilling?.priceFen ?? lab.priceFen
        return {
          name: zh ? lab.nameZh : (lab.nameEn ?? lab.nameZh),
          ...(formatFenPrice(priceFen) ? { priceText: formatFenPrice(priceFen) } : {}),
          sourceCatalogLabel: zh ? '本院检验目录' : 'Local lab catalog',
        }
      }
      const publishedLab = ctx.resolvedLaboratoryItems?.find(item => item.id === itemId)
      if (publishedLab) {
        const priceFen = publishedLab.outpatientBilling?.priceFen ?? publishedLab.priceFen
        return {
          name: zh ? publishedLab.nameZh : (publishedLab.nameEn ?? publishedLab.nameZh),
          ...(formatFenPrice(priceFen) ? { priceText: formatFenPrice(priceFen) } : {}),
          sourceCatalogLabel: zh ? '本院检验目录' : 'Local lab catalog',
        }
      }
      const fromRequest = ctx.detail?.laboratoryRequests?.requests.find(req => req.catalogItemId === itemId)
      const fromRequestName = zh
        ? (fromRequest?.laboratoryService?.nameZh ?? fromRequest?.referenceConcept?.display)
        : (fromRequest?.laboratoryService?.nameEn ?? fromRequest?.laboratoryService?.nameZh ?? fromRequest?.referenceConcept?.display)
      if (fromRequestName && fromRequestName.trim().length > 0) {
        return {
          name: fromRequestName.trim(),
          sourceCatalogLabel: zh ? '本院检验目录' : 'Local lab catalog',
        }
      }
      const cached = ctx.serviceNames?.get(itemId)
      if (cached && cached.trim().length > 0) {
        return {
          name: cached.trim(),
          sourceCatalogLabel: zh ? '本院检验目录' : 'Local lab catalog',
        }
      }
      if (ctx.serviceLookupPending?.laboratory) {
        return {
          name: stringProp(rawValue, 'name') ?? stringProp(rawValue, 'display') ?? (zh ? '正在加载检验名称…' : 'Loading test name…'),
        }
      }
      if (labCatalog && labCatalog.length > 0) {
        return {
          name: stringProp(rawValue, 'name') ?? stringProp(rawValue, 'display') ?? (itemId.startsWith('hospital-') ? (zh ? '检验项目' : 'Laboratory test') : itemId),
          sourceCatalogLabel: zh ? '参考目录' : 'Reference',
          unavailableHint: zh
            ? '本院检验目录暂未匹配该项目，请定位中栏手动检索替代项。'
            : 'Not matched in local lab catalog; select an alternative in the Orders tab.',
        }
      }
    } else {
      const cached = ctx.serviceNames?.get(itemId)
      if (cached && cached.trim().length > 0) return { name: cached.trim() }
      if (kind === 'imaging') {
        const req = ctx.detail?.imagingRequests?.requests.find(item => item.service.id === itemId)
        if (req) return { name: req.service.name }
      } else if (kind === 'pathology') {
        const req = ctx.detail?.pathologyRequests?.requests.find(item => item.service.id === itemId)
        if (req) return { name: req.service.name }
      } else if (kind === 'examination') {
        const req = ctx.detail?.examinationRequests?.requests.find(item => item.service.id === itemId)
        if (req) return { name: req.service.name }
      }
      if (kind !== null && ctx.serviceLookupPending?.[kind]) {
        return {
          name: stringProp(rawValue, 'name') ?? stringProp(rawValue, 'serviceName') ?? stringProp(rawValue, 'display') ?? (zh ? '正在加载检查名称…' : 'Loading service name…'),
        }
      }
    }
  }
  return {
    name: stringProp(rawValue, 'name') ?? stringProp(rawValue, 'serviceName') ?? stringProp(rawValue, 'display') ?? (zh ? '检查检验条目' : 'Investigation item'),
  }
}

function resolveMedicationInfo(
  catalogItemId: string | undefined,
  rawValue: unknown,
  ctx: AdviceDraftsLookupContext,
  zh: boolean,
): {
  readonly name: string
  readonly priceText?: string | undefined
  readonly sourceCatalogLabel?: string | undefined
  readonly unavailableHint?: string | undefined
} {
  const isExternalRef = stringProp(rawValue, 'sourceKind') === 'external-reference'
  if (catalogItemId) {
    const fromCatalog = ctx.catalog?.medications.find(item => item.id === catalogItemId)
    if (fromCatalog) {
      return {
        name: zh ? fromCatalog.nameZh : (fromCatalog.nameEn ?? fromCatalog.nameZh),
        ...(formatFenPrice(fromCatalog.priceFen) ? { priceText: formatFenPrice(fromCatalog.priceFen) } : {}),
        sourceCatalogLabel: zh ? '本院药房' : 'Hospital pharmacy',
      }
    }
    const matchedRx = ctx.detail?.medicationConclusion?.prescriptions?.find(rx =>
      rx.items.some(item => item.catalogItemId === catalogItemId),
    )
    const fromRx = matchedRx?.items.find(item => item.catalogItemId === catalogItemId)
    if (fromRx) {
      return {
        name: fromRx.display,
        sourceCatalogLabel: matchedRx?.category === 'external'
          ? (zh ? '国家参考目录（外延）' : 'National reference (External)')
          : (zh ? '本院药房' : 'Hospital pharmacy'),
      }
    }
    if (isExternalRef) {
      return {
        name: stringProp(rawValue, 'display') ?? stringProp(rawValue, 'name') ?? catalogItemId,
        sourceCatalogLabel: zh ? '国家参考目录（外延）' : 'National reference (External)',
      }
    }
    if (ctx.catalog && ctx.catalog.medications.length > 0) {
      return {
        name: stringProp(rawValue, 'display') ?? stringProp(rawValue, 'name') ?? catalogItemId,
        sourceCatalogLabel: zh ? '参考目录' : 'Reference catalog',
        unavailableHint: zh
          ? '本院药房目录暂未匹配该药品，请定位中栏处方页手动选用可开立剂型。'
          : 'Not matched in hospital pharmacy catalog; choose an available formulation in Prescription.',
      }
    }
  }
  return {
    name: stringProp(rawValue, 'display') ?? stringProp(rawValue, 'name') ?? (zh ? '处方用药条目' : 'Medication item'),
  }
}

function resolveDraftSourceLabel(draft: ChangesetAgentDraftEntry, zh: boolean): string {
  if (draft.ambientSource?.examLane) return zh ? '口述查体' : 'Exam dictation'
  if (draft.ambientSource !== undefined) return zh ? '诊间听写' : 'Dictation'
  if (draft.sourceReferences.some(ref => ref.reference.startsWith('DiagnosticReport/'))) return zh ? '报告修订建议' : 'Report summary'
  return zh ? '临床助手草稿' : 'Assistant draft'
}

function buildEvidenceSections(
  draft: ChangesetAgentDraftEntry,
  citation: string | undefined,
  zh: boolean,
): AdviceDraftEvidenceSections | undefined {
  const rationale = draft.rationale?.trim() || undefined
  const caseBasis: string[] = []
  if (draft.ambientSource?.text) {
    caseBasis.push(zh ? `听写原句：「${truncate(draft.ambientSource.text, 90)}」` : `Transcript: "${truncate(draft.ambientSource.text, 90)}"`)
  }
  for (const ref of draft.sourceReferences) {
    caseBasis.push(ref.versionId ? `${ref.reference} (v${ref.versionId})` : ref.reference)
  }
  for (const rep of draft.reportedFactReferences ?? []) {
    caseBasis.push(zh ? `患者自报依据：${rep.sourceReference}` : `Reported fact: ${rep.sourceReference}`)
  }
  const guidelineRef = citation?.trim() || undefined
  if (!rationale && caseBasis.length === 0 && !guidelineRef) return undefined
  return {
    ...(rationale ? { rationale } : {}),
    ...(caseBasis.length > 0 ? { caseBasis } : {}),
    ...(guidelineRef ? { guidelineRef } : {}),
  }
}

function resolveDraftStatus(
  group: ClinicalChangesetGroupView,
  draft: ChangesetAgentDraftEntry,
  safeIds: ReadonlySet<string>,
  zh: boolean,
): { status: AdviceDraftStatus; alertText?: string | undefined; canAdopt: boolean } {
  if (draft.precheck.status === 'blocked') {
    const reason = draft.precheck.issues.map(issue => issue.message).filter(Boolean).join('；')
    return {
      status: 'blocked',
      alertText: reason || (zh ? '触发临床安全预检拦截，暂不可直接采纳。' : 'Blocked by safety precheck.'),
      canAdopt: false,
    }
  }
  if (draft.stale) {
    return {
      status: 'stale',
      alertText: zh ? '底层临床资料或草稿已变化，请在中栏核对后再处理。' : 'Source clinical data changed; inspect in workspace before adopting.',
      canAdopt: false,
    }
  }
  const locked = isFieldPathLocked(group.lockedFieldPaths, draft.fieldPath, group.groupKind)
  if (locked) {
    return {
      status: 'conflict',
      alertText: zh ? '您改过这一段，请对比后处理。' : 'Manual clinician edit detected; compare to append or overwrite.',
      canAdopt: false,
    }
  }
  if (!safeIds.has(draft.draftId)) {
    const reason = draft.precheck.issues.map(issue => issue.message).filter(Boolean).join('；')
    return {
      status: 'stale',
      alertText: reason || (zh ? '请前往中栏核对完整字段后采纳。' : 'Review details in workspace before adopting.'),
      canAdopt: false,
    }
  }
  return { status: 'pending', canAdopt: true }
}

function summarizeDraftEntryForHistory(
  group: ClinicalChangesetGroupView,
  draft: ChangesetAgentDraftEntry,
  ctx: AdviceDraftsLookupContext,
  zh: boolean,
): AdviceDismissedDraftCardItem | null {
  if (group.groupKind === 'clinical-note') {
    const field = noteFieldLabel(draft.fieldPath, zh)
    const preview = typeof draft.value === 'string'
      ? truncate(draft.value, 110)
      : (zh ? '病历结构化草稿建议' : 'Clinical note draft')
    return {
      id: `dismissed:${group.groupId}:${draft.draftId}`,
      groupId: group.groupId,
      draftId: draft.draftId,
      domain: 'record',
      domainTag: zh ? '病历录入' : 'EMR',
      title: zh ? `「${field}」草稿建议` : `${field} draft`,
      preview,
      ...(draft.rationale ? { rationale: draft.rationale } : {}),
      proposedAt: draft.proposedAt,
    }
  }
  if (group.groupKind === 'diagnosis-set') {
    const candidate = diagnosisGroupItemSchema.safeParse(draft.value).data
    const resolved = resolveDiagnosisName(
      candidate?.catalogItemId ?? stringProp(draft.value, 'catalogItemId'),
      draft.value,
      ctx,
      zh,
    )
    return {
      id: `dismissed:${group.groupId}:${draft.draftId}`,
      groupId: group.groupId,
      draftId: draft.draftId,
      domain: 'diagnosis',
      domainTag: zh ? '诊断' : 'Diagnosis',
      title: resolved.name,
      ...(resolved.code ? { code: resolved.code } : {}),
      preview: candidate
        ? `${diagnosisRoleLabel(candidate, zh)} · ${diagnosisStatusLabel(ctx.locale, candidate.verificationStatus ?? 'provisional')}`
        : (zh ? '诊断建议条目' : 'Diagnosis draft'),
      ...(draft.rationale ? { rationale: draft.rationale } : {}),
      proposedAt: draft.proposedAt,
    }
  }
  if (group.groupKind === 'investigation-batch') {
    const kind = group.investigationKind
    const categoryTag = formatChangesetGroupLabel('investigation-batch', kind, ctx.locale)
    const candidate = investigationBatchItemSchema.safeParse(draft.value).data
    const itemId = candidate
      ? ('serviceId' in candidate ? candidate.serviceId : candidate.catalogItemId)
      : (stringProp(draft.value, 'serviceId') ?? stringProp(draft.value, 'catalogItemId'))
    const info = resolveInvestigationInfo(kind, itemId, draft.value, ctx, zh)
    const indication = stringProp(draft.value, 'indication') ?? stringProp(draft.value, 'purpose') ?? stringProp(draft.value, 'indicationCode')
    return {
      id: `dismissed:${group.groupId}:${draft.draftId}`,
      groupId: group.groupId,
      draftId: draft.draftId,
      domain: 'investigation',
      domainTag: categoryTag,
      title: info.name,
      preview: indication ? truncate(indication, 90) : (zh ? `${categoryTag}申请建议` : `${categoryTag} order`),
      ...(draft.rationale ? { rationale: draft.rationale } : {}),
      proposedAt: draft.proposedAt,
    }
  }
  if (group.groupKind === 'prescription-sheet') {
    const candidate = prescriptionGroupItemSchema.safeParse(draft.value).data
    const medId = candidate?.catalogItemId ?? stringProp(draft.value, 'catalogItemId')
    const info = resolveMedicationInfo(medId, draft.value, ctx, zh)
    const regimen = candidate
      ? [candidate.doseText, candidate.frequencyCode, candidate.routeCode].filter(Boolean).join(' · ')
      : (zh ? '处方用药建议' : 'Medication suggestion')
    return {
      id: `dismissed:${group.groupId}:${draft.draftId}`,
      groupId: group.groupId,
      draftId: draft.draftId,
      domain: 'prescription',
      domainTag: zh ? '处方' : 'Rx',
      title: info.name,
      preview: regimen,
      ...(draft.rationale ? { rationale: draft.rationale } : {}),
      proposedAt: draft.proposedAt,
    }
  }
  if (group.groupKind === 'medication-conclusion') {
    return {
      id: `dismissed:${group.groupId}:${draft.draftId}`,
      groupId: group.groupId,
      draftId: draft.draftId,
      domain: 'prescription',
      domainTag: zh ? '用药结论' : 'Medication',
      title: zh ? '无需用药结论建议' : 'No-medication conclusion suggestion',
      preview: typeof draft.value === 'string' && draft.value.trim().length > 0
        ? truncate(draft.value, 100)
        : (zh ? '无需用药结论草稿建议' : 'No medication draft'),
      ...(draft.rationale ? { rationale: draft.rationale } : {}),
      proposedAt: draft.proposedAt,
    }
  }
  return null
}

/**
 * 投影同诊次内已忽略（归档在 `dismissedAgentDrafts`）的智能体建议，供医生按需一键恢复。
 */
export function buildOutpatientDismissedDraftCards(
  changeset: ClinicalChangesetView | null | undefined,
  ctx: AdviceDraftsLookupContext,
): readonly AdviceDismissedDraftCardItem[] {
  if (!changeset) return []
  const zh = ctx.locale === 'zh-CN'
  const out: AdviceDismissedDraftCardItem[] = []
  for (const group of changeset.groups) {
    if (group.status !== 'draft' && group.status !== 'discarded') continue
    for (const draft of group.dismissedAgentDrafts ?? []) {
      const card = summarizeDraftEntryForHistory(group, draft, ctx, zh)
      if (card) out.push(card)
    }
  }
  return out
}

/**
 * 将共享单轨 `ClinicalChangeset` 中的四域未采纳 `agentDrafts` 与已采纳待签批行
 * 统一投影为右栏各行的草稿条目（零双真相源）。
 */
export function buildOutpatientAdviceDraftCards(
  changeset: ClinicalChangesetView | null | undefined,
  ctx: AdviceDraftsLookupContext,
): readonly AdviceDraftCardItem[] {
  if (!changeset) return []
  const zh = ctx.locale === 'zh-CN'
  const items: AdviceDraftCardItem[] = []

  const hasOpenRxAdopted = changeset.groups.some(
    g => g.status === 'draft' && g.groupKind === 'prescription-sheet' && Array.isArray(g.payload.items) && g.payload.items.length > 0,
  )
  const hasActiveIssuedRx = (ctx.detail?.medicationConclusion?.prescriptions ?? []).some(isActiveOutpatientPrescription)
  const hasOpenNoMedAdopted = changeset.groups.some(
    g => g.status === 'draft' && g.groupKind === 'medication-conclusion' && g.payload.decision === 'no-medication',
  )

  for (const group of changeset.groups) {
    if (group.status !== 'draft') continue
    const safeIds = new Set(filterSafeAgentDrafts(group.groupKind, group.agentDrafts).map(entry => entry.draftId))

    if (group.groupKind === 'clinical-note') {
      for (const draft of group.agentDrafts) {
        const field = noteFieldLabel(draft.fieldPath, zh)
        const { status, alertText, canAdopt } = resolveDraftStatus(group, draft, safeIds, zh)
        let preview = ''
        if (typeof draft.value === 'string') {
          preview = truncate(draft.value, 160)
        } else if (Array.isArray(draft.value)) {
          preview = draft.value
            .map(entry => physicalExamMeasurementItemSchema.safeParse(entry))
            .filter(parsed => parsed.success)
            .map(parsed => `${parsed.data.label ?? parsed.data.code} ${parsed.data.value} ${parsed.data.unit}`)
            .join('；')
        } else {
          const single = physicalExamMeasurementItemSchema.safeParse(draft.value)
          if (single.success) preview = `${single.data.label ?? single.data.code} ${single.data.value} ${single.data.unit}`
        }
        const citation = ctx.adviceCitations?.get(draft.draftId)
        const evidenceSections = buildEvidenceSections(draft, citation, zh)
        const conflictResolution: AdviceDraftConflictResolution | undefined =
          status === 'conflict' && typeof draft.value === 'string' && draft.value.trim().length > 0
            ? {
                fieldPath: draft.fieldPath,
                fieldLabel: field,
                currentValue: resolveCurrentNoteFieldValue(group, draft.fieldPath, ctx),
                proposedValue: draft.value.trim(),
                canAppend: resolveCurrentNoteFieldValue(group, draft.fieldPath, ctx).length > 0,
              }
            : undefined

        items.push({
          id: `${group.groupId}:${draft.draftId}`,
          domain: 'record',
          section: 'record',
          groupKind: group.groupKind,
          fieldPath: draft.fieldPath,
          groupId: group.groupId,
          draftId: draft.draftId,
          title: zh ? `「${field}」草稿建议` : `${field} draft`,
          fieldLabel: field,
          domainTag: zh ? '病历录入' : 'EMR',
          sourceLabel: resolveDraftSourceLabel(draft, zh),
          status,
          preview: preview || (zh ? '点击定位中栏查看完整内容' : 'Locate in EMR to review'),
          ...(alertText ? { alertText } : {}),
          ...(citation ? { citation } : {}),
          ...(evidenceSections ? { evidenceSections } : {}),
          ...(conflictResolution ? { conflictResolution } : {}),
          ...(draft.precheck.issues.length > 0 ? { precheckIssues: draft.precheck.issues } : {}),
          canAdopt,
          canDismiss: true,
        })
      }
      for (const [originPath, origin] of Object.entries(group.fieldOrigins ?? {})) {
        if (origin.adoptionMode !== 'ai-adopted' && origin.adoptionMode !== 'ai-edited') continue
        const payloadKey = noteFieldKey(originPath)
        const rawVal = group.payload[payloadKey]
        if (typeof rawVal !== 'string' || rawVal.trim().length === 0) continue
        const fieldPath = originPath.startsWith('clinicalNote.') ? originPath : `clinicalNote.${payloadKey}`
        const fieldLabel = noteFieldLabel(fieldPath, zh)
        const wasDoctorEdited = origin.adoptionMode === 'ai-edited'
        items.push({
          id: `adopted:${group.groupId}:${payloadKey}`,
          domain: 'record',
          section: 'record',
          groupKind: group.groupKind,
          fieldPath,
          groupId: group.groupId,
          title: zh ? `「${fieldLabel}」已采纳病历草稿` : `${fieldLabel} adopted draft`,
          fieldLabel,
          domainTag: zh ? '病历录入' : 'EMR',
          sourceLabel: origin.adoptionMode === 'ai-edited'
            ? (zh ? '已采纳并手改' : 'Adopted & edited')
            : (zh ? '已采纳草稿' : 'Adopted draft'),
          status: 'adopted',
          preview: truncate(rawVal, 140),
          undoInfo: {
            kind: 'clear-note-field',
            groupKind: group.groupKind,
            fieldPath,
            previousNoteValue: rawVal,
            wasDoctorEdited,
          },
          canAdopt: false,
          canDismiss: false,
        })
      }
      continue
    }

    if (group.groupKind === 'diagnosis-set') {
      const payloadEntries = diagnosisSetGroupPayloadSchema.safeParse(group.payload).data?.items ?? []
      for (const draft of group.agentDrafts) {
        const { status, alertText, canAdopt } = resolveDraftStatus(group, draft, safeIds, zh)
        const parsedPath = parseChangesetFieldPath('diagnosis-set', draft.fieldPath)
        const candidate = diagnosisGroupItemSchema.safeParse(draft.value).data
        const rowId = parsedPath?.kind === 'list-row' || parsedPath?.kind === 'list-row-field' ? parsedPath.rowId : candidate?.rowId
        const matchedRow = rowId ? payloadEntries.find(entry => entry.rowId === rowId) : undefined
        const resolved = resolveDiagnosisName(
          candidate?.catalogItemId ?? matchedRow?.catalogItemId ?? stringProp(draft.value, 'catalogItemId') ?? stringProp(draft.committedRow, 'catalogItemId'),
          draft.value ?? draft.committedRow,
          ctx,
          zh,
        )
        let preview = ''
        if (draft.kind === 'list-add' && candidate) {
          preview = `${diagnosisRoleLabel(candidate, zh)} · ${diagnosisStatusLabel(ctx.locale, candidate.verificationStatus ?? 'provisional')}${candidate.note ? ` · ${truncate(candidate.note, 60)}` : ''}`
        } else if (draft.kind === 'list-remove') {
          preview = zh ? '建议移除该诊断条目' : 'Suggest removing diagnosis'
        } else if (parsedPath?.kind === 'list-row-field' && parsedPath.subField === 'verificationStatus') {
          const parsedVerif = diagnosisVerificationStatusSchema.safeParse(draft.value)
          preview = parsedVerif.success
            ? (zh ? `建议更新诊断状态为「${diagnosisStatusLabel(ctx.locale, parsedVerif.data)}」` : `Update status to ${diagnosisStatusLabel(ctx.locale, parsedVerif.data)}`)
            : (zh ? '建议更新诊断状态' : 'Update diagnosis status')
        } else {
          preview = zh ? '建议更新诊断条目信息' : 'Update diagnosis entry'
        }
        const citation = ctx.adviceCitations?.get(draft.draftId)
        const evidenceSections = buildEvidenceSections(draft, citation, zh)
        items.push({
          id: `${group.groupId}:${draft.draftId}`,
          domain: 'diagnosis',
          section: 'diagnosis',
          groupKind: group.groupKind,
          rowId,
          groupId: group.groupId,
          draftId: draft.draftId,
          title: resolved.name,
          ...(resolved.code ? { code: resolved.code } : {}),
          domainTag: zh ? '诊断' : 'Diagnosis',
          sourceLabel: resolveDraftSourceLabel(draft, zh),
          status,
          preview,
          ...(alertText ? { alertText } : {}),
          ...(citation ? { citation } : {}),
          ...(evidenceSections ? { evidenceSections } : {}),
          ...(draft.precheck.issues.length > 0 ? { precheckIssues: draft.precheck.issues } : {}),
          canAdopt,
          canDismiss: true,
        })
      }
      for (const entry of payloadEntries) {
        const resolved = resolveDiagnosisName(entry.catalogItemId, entry, ctx, zh)
        const wasDoctorEdited = isFieldPathLocked(group.lockedFieldPaths, `diagnosis.items[${entry.rowId}]`, group.groupKind)
        items.push({
          id: `adopted:${group.groupId}:${entry.rowId}`,
          domain: 'diagnosis',
          section: 'diagnosis',
          groupKind: group.groupKind,
          rowId: entry.rowId,
          groupId: group.groupId,
          title: resolved.name,
          ...(resolved.code ? { code: resolved.code } : {}),
          domainTag: zh ? '诊断' : 'Diagnosis',
          sourceLabel: zh ? '待签批草稿' : 'In draft',
          status: 'adopted',
          preview: `${diagnosisRoleLabel(entry, zh)} · ${diagnosisStatusLabel(ctx.locale, entry.verificationStatus ?? 'provisional')}${entry.note ? ` · ${truncate(entry.note, 60)}` : ''}`,
          undoInfo: {
            kind: 'delete-row',
            groupKind: group.groupKind,
            fieldPath: 'diagnosis.items',
            rowId: entry.rowId,
            rowSnapshot: { ...entry } as Record<string, unknown>,
            wasDoctorEdited,
          },
          canAdopt: false,
          canDismiss: false,
        })
      }
      continue
    }

    if (group.groupKind === 'investigation-batch') {
      const kind = group.investigationKind
      const categoryTag = formatChangesetGroupLabel('investigation-batch', kind, ctx.locale)
      const payloadEntries = investigationBatchGroupPayloadSchema.safeParse(group.payload).data?.items ?? []
      for (const draft of group.agentDrafts) {
        const { status, alertText, canAdopt } = resolveDraftStatus(group, draft, safeIds, zh)
        const parsedPath = parseChangesetFieldPath('investigation-batch', draft.fieldPath, { investigationKind: kind })
        const candidate = investigationBatchItemSchema.safeParse(draft.value).data
        const rowId = parsedPath?.kind === 'list-row' || parsedPath?.kind === 'list-row-field' ? parsedPath.rowId : candidate?.rowId
        const matchedRow = rowId ? payloadEntries.find(entry => entry.rowId === rowId) : undefined
        const itemId = candidate
          ? ('serviceId' in candidate ? candidate.serviceId : candidate.catalogItemId)
          : matchedRow
            ? ('serviceId' in matchedRow ? matchedRow.serviceId : matchedRow.catalogItemId)
            : (stringProp(draft.value, 'serviceId') ?? stringProp(draft.value, 'catalogItemId'))
        const info = resolveInvestigationInfo(kind, itemId, draft.value ?? draft.committedRow, ctx, zh)
        const indication = stringProp(draft.value, 'indication') ?? stringProp(draft.value, 'purpose') ?? stringProp(draft.value, 'indicationCode')
        const citation = ctx.adviceCitations?.get(draft.draftId)
        const evidenceSections = buildEvidenceSections(draft, citation, zh)
        items.push({
          id: `${group.groupId}:${draft.draftId}`,
          domain: 'investigation',
          section: 'laboratory',
          groupKind: group.groupKind,
          ...(kind ? { investigationKind: kind } : {}),
          rowId,
          groupId: group.groupId,
          draftId: draft.draftId,
          title: info.name,
          domainTag: categoryTag,
          sourceLabel: resolveDraftSourceLabel(draft, zh),
          ...(info.sourceCatalogLabel ? { sourceCatalogLabel: info.sourceCatalogLabel } : {}),
          ...(info.priceText ? { referencePriceText: info.priceText } : {}),
          ...(info.unavailableHint ? { catalogUnavailableHint: info.unavailableHint } : {}),
          status,
          preview: indication
            ? (zh ? `指征 / 目的：${truncate(indication, 90)}` : `Indication: ${truncate(indication, 90)}`)
            : (zh ? `${categoryTag}申请建议，采纳后进入中栏待签发清单` : `${categoryTag} order suggestion`),
          ...(alertText ? { alertText } : {}),
          ...(citation ? { citation } : {}),
          ...(evidenceSections ? { evidenceSections } : {}),
          ...(draft.precheck.issues.length > 0 ? { precheckIssues: draft.precheck.issues } : {}),
          canAdopt,
          canDismiss: true,
        })
      }
      for (const entry of payloadEntries) {
        const itemId = 'serviceId' in entry ? entry.serviceId : entry.catalogItemId
        const info = resolveInvestigationInfo(kind, itemId, entry, ctx, zh)
        const detailText = 'indication' in entry && entry.indication
          ? entry.indication
          : 'purpose' in entry && entry.purpose
            ? entry.purpose
            : 'indicationCode' in entry && entry.indicationCode
              ? entry.indicationCode
              : (zh ? '已入中栏待签发清单' : 'Staged in orders')
        const wasDoctorEdited = isFieldPathLocked(group.lockedFieldPaths, `investigation.items[${entry.rowId}]`, group.groupKind)
        items.push({
          id: `adopted:${group.groupId}:${entry.rowId}`,
          domain: 'investigation',
          section: 'laboratory',
          groupKind: group.groupKind,
          ...(kind ? { investigationKind: kind } : {}),
          rowId: entry.rowId,
          groupId: group.groupId,
          title: info.name,
          domainTag: categoryTag,
          sourceLabel: zh ? '待签发草稿' : 'In draft',
          ...(info.sourceCatalogLabel ? { sourceCatalogLabel: info.sourceCatalogLabel } : {}),
          ...(info.priceText ? { referencePriceText: info.priceText } : {}),
          status: 'adopted',
          preview: truncate(detailText, 90),
          undoInfo: {
            kind: 'delete-row',
            groupKind: group.groupKind,
            ...(kind ? { investigationKind: kind } : {}),
            fieldPath: 'investigation.items',
            rowId: entry.rowId,
            rowSnapshot: { ...entry } as Record<string, unknown>,
            wasDoctorEdited,
          },
          canAdopt: false,
          canDismiss: false,
        })
      }
      continue
    }

    if (group.groupKind === 'prescription-sheet') {
      const payloadEntries = prescriptionSheetGroupPayloadSchema.safeParse(group.payload).data?.items ?? []
      const rxTrackConflict = hasOpenNoMedAdopted
        ? (zh ? '与当前「无需用药结论」互斥，签批前请二选一。' : 'Conflicts with active No-Medication conclusion.')
        : undefined
      for (const draft of group.agentDrafts) {
        const { status, alertText, canAdopt } = resolveDraftStatus(group, draft, safeIds, zh)
        const candidate = prescriptionGroupItemSchema.safeParse(draft.value).data
        const medId = candidate?.catalogItemId ?? stringProp(draft.value, 'catalogItemId') ?? stringProp(draft.committedRow, 'catalogItemId')
        const info = resolveMedicationInfo(medId, draft.value ?? draft.committedRow, ctx, zh)
        const regimen = candidate
          ? [
              candidate.doseText,
              candidate.frequencyCode,
              candidate.routeCode,
              candidate.courseDays ? `${candidate.courseDays}${zh ? '天' : 'd'}` : undefined,
              candidate.quantity ? `${candidate.quantity}` : undefined,
            ].filter(Boolean).join(' · ')
          : (zh ? '处方用药建议，请在中栏核对剂型与包装' : 'Medication suggestion')
        const citation = ctx.adviceCitations?.get(draft.draftId)
        const evidenceSections = buildEvidenceSections(draft, citation, zh)
        items.push({
          id: `${group.groupId}:${draft.draftId}`,
          domain: 'prescription',
          section: 'prescription',
          groupKind: group.groupKind,
          rowId: candidate?.rowId,
          groupId: group.groupId,
          draftId: draft.draftId,
          title: info.name,
          domainTag: zh ? '处方' : 'Rx',
          sourceLabel: resolveDraftSourceLabel(draft, zh),
          ...(info.sourceCatalogLabel ? { sourceCatalogLabel: info.sourceCatalogLabel } : {}),
          ...(info.priceText ? { referencePriceText: info.priceText } : {}),
          ...(info.unavailableHint ? { catalogUnavailableHint: info.unavailableHint } : {}),
          ...(rxTrackConflict ? { trackConflictText: rxTrackConflict } : {}),
          status,
          preview: regimen,
          ...(alertText ? { alertText } : {}),
          ...(citation ? { citation } : {}),
          ...(evidenceSections ? { evidenceSections } : {}),
          ...(draft.precheck.issues.length > 0 ? { precheckIssues: draft.precheck.issues } : {}),
          canAdopt,
          canDismiss: true,
        })
      }
      for (const entry of payloadEntries) {
        const info = resolveMedicationInfo(entry.catalogItemId, entry, ctx, zh)
        const regimen = [
          entry.doseText,
          entry.frequencyCode,
          entry.routeCode,
          entry.courseDays ? `${entry.courseDays}${zh ? '天' : 'd'}` : undefined,
        ].filter(Boolean).join(' · ')
        const wasDoctorEdited = isFieldPathLocked(group.lockedFieldPaths, `prescription.items[${entry.rowId}]`, group.groupKind)
        items.push({
          id: `adopted:${group.groupId}:${entry.rowId}`,
          domain: 'prescription',
          section: 'prescription',
          groupKind: group.groupKind,
          rowId: entry.rowId,
          groupId: group.groupId,
          title: info.name,
          domainTag: zh ? '处方' : 'Rx',
          sourceLabel: zh ? '处方草稿' : 'In Rx draft',
          ...(info.sourceCatalogLabel ? { sourceCatalogLabel: info.sourceCatalogLabel } : {}),
          ...(info.priceText ? { referencePriceText: info.priceText } : {}),
          ...(rxTrackConflict ? { trackConflictText: rxTrackConflict } : {}),
          status: 'adopted',
          preview: regimen || (zh ? '已入中栏处方草稿' : 'In prescription draft'),
          undoInfo: {
            kind: 'delete-row',
            groupKind: group.groupKind,
            fieldPath: 'prescription.items',
            rowId: entry.rowId,
            rowSnapshot: { ...entry } as Record<string, unknown>,
            wasDoctorEdited,
          },
          canAdopt: false,
          canDismiss: false,
        })
      }
      continue
    }

    if (group.groupKind === 'medication-conclusion') {
      const noMedTrackConflict = hasOpenRxAdopted
        ? (zh ? '与当前「处方草稿」互斥，签批前请二选一。' : 'Conflicts with active Prescription draft.')
        : hasActiveIssuedRx
          ? (zh ? '本诊次已存在生效处方，须先撤回全部生效处方后才可确认无需用药。' : 'Active prescriptions exist; withdraw all active prescriptions before confirming no medication.')
          : undefined
      for (const draft of group.agentDrafts) {
        const { status, alertText, canAdopt } = resolveDraftStatus(group, draft, safeIds, zh)
        const valueText = typeof draft.value === 'string' && draft.value.trim().length > 0
          ? truncate(draft.value, 120)
          : (draft.value === 'no-medication'
              ? (zh ? '建议确认本次就诊无需用药' : 'Suggest confirming no medication needed')
              : (zh ? '建议更新无需用药结论' : 'Suggest updating medication conclusion'))
        const citation = ctx.adviceCitations?.get(draft.draftId)
        const evidenceSections = buildEvidenceSections(draft, citation, zh)
        items.push({
          id: `${group.groupId}:${draft.draftId}`,
          domain: 'prescription',
          section: 'prescription',
          groupKind: group.groupKind,
          fieldPath: draft.fieldPath,
          groupId: group.groupId,
          draftId: draft.draftId,
          title: zh ? '无需用药结论建议' : 'No-medication conclusion suggestion',
          domainTag: zh ? '用药结论' : 'Medication',
          sourceLabel: resolveDraftSourceLabel(draft, zh),
          ...(noMedTrackConflict ? { trackConflictText: noMedTrackConflict } : {}),
          status,
          preview: valueText,
          ...(alertText ? { alertText } : {}),
          ...(citation ? { citation } : {}),
          ...(evidenceSections ? { evidenceSections } : {}),
          ...(draft.precheck.issues.length > 0 ? { precheckIssues: draft.precheck.issues } : {}),
          canAdopt,
          canDismiss: true,
        })
      }
      const parsed = medicationConclusionGroupPayloadSchema.safeParse(group.payload).data
      if (parsed?.decision === 'no-medication') {
        const wasDoctorEdited = isFieldPathLocked(group.lockedFieldPaths, 'medicationConclusion.decision', group.groupKind)
        items.push({
          id: `adopted:${group.groupId}:no-medication`,
          domain: 'prescription',
          section: 'prescription',
          groupKind: group.groupKind,
          groupId: group.groupId,
          title: zh ? '无需用药结论草稿' : 'No medication conclusion draft',
          domainTag: zh ? '用药结论' : 'Medication',
          sourceLabel: zh ? '待签批草稿' : 'In draft',
          ...(noMedTrackConflict ? { trackConflictText: noMedTrackConflict } : {}),
          status: 'adopted',
          preview: parsed.reason ? truncate(parsed.reason, 120) : (zh ? '已选择无需用药，待签批确认' : 'No medication selected; awaiting sign'),
          undoInfo: {
            kind: 'clear-medication-conclusion',
            groupKind: group.groupKind,
            fieldPath: 'medicationConclusion.decision',
            medicationConclusionSnapshot: parsed.reason ? { reason: parsed.reason } : {},
            wasDoctorEdited,
          },
          canAdopt: false,
          canDismiss: false,
        })
      }
    }
  }

  return items
}
