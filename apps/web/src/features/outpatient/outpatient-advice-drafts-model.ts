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
  type ClinicalChangesetGroupView,
  type ClinicalChangesetInvestigationKind,
  type ClinicalChangesetView,
} from '@clinmesh/contracts/clinical-proposal'
import {
  diagnosisVerificationStatusSchema,
  type ClinicalCatalog,
  type ClinicalDocumentContent,
  type DoctorCaseDetail,
} from '@clinmesh/contracts/his'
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

export interface AdviceDraftCardItem {
  readonly id: string
  readonly domain: AdviceDraftDomain
  readonly section: 'record' | 'diagnosis' | 'laboratory' | 'prescription'
  readonly investigationKind?: ClinicalChangesetInvestigationKind | undefined
  readonly fieldPath?: string | undefined
  readonly rowId?: string | undefined
  readonly groupId: string
  readonly draftId?: string | undefined
  readonly title: string
  readonly code?: string | undefined
  readonly domainTag: string
  readonly sourceLabel: string
  readonly status: AdviceDraftStatus
  readonly preview: string
  readonly alertText?: string | undefined
  readonly citation?: string | undefined
  readonly canAdopt: boolean
  readonly canDismiss: boolean
}

export interface AdviceDraftsLookupContext {
  readonly catalog?: ClinicalCatalog | undefined
  readonly detail?: DoctorCaseDetail | undefined
  readonly laboratoryCatalog?: ClinicalCatalog['laboratory'] | undefined
  readonly serviceNames?: ReadonlyMap<string, string> | undefined
  readonly adviceCitations?: ReadonlyMap<string, string> | undefined
  readonly locale: WorkspaceLocale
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

function noteFieldLabel(fieldPath: string, zh: boolean): string {
  const raw = fieldPath.trim().replace(/^clinicalNote\./u, '')
  if (raw === 'physicalExamMeasurements' || raw.startsWith('physicalExamMeasurements[')) {
    return zh ? '体格检查测量值' : 'Exam measurements'
  }
  const normalized = raw in CLINICAL_DOCUMENT_TO_NOTE_FIELD
    ? CLINICAL_DOCUMENT_TO_NOTE_FIELD[raw as keyof ClinicalDocumentContent]
    : raw
  const match = noteFields.find(([key]) => key === normalized)
  return match ? (zh ? match[1] : match[2]) : (zh ? '病历字段' : 'Clinical note')
}

function resolveDiagnosisName(catalogItemId: string | undefined, rawValue: unknown, ctx: AdviceDraftsLookupContext, zh: boolean): { name: string; code?: string } {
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

function resolveInvestigationName(
  kind: ClinicalChangesetInvestigationKind | null,
  itemId: string | undefined,
  rawValue: unknown,
  ctx: AdviceDraftsLookupContext,
  zh: boolean,
): string {
  if (itemId) {
    const cached = ctx.serviceNames?.get(itemId)
    if (cached && cached.trim().length > 0) return cached.trim()
    if (kind === 'laboratory') {
      const lab = (ctx.laboratoryCatalog ?? ctx.catalog?.laboratory)?.find(item => item.id === itemId)
      if (lab) return zh ? lab.nameZh : (lab.nameEn ?? lab.nameZh)
    } else if (kind === 'imaging') {
      const req = ctx.detail?.imagingRequests?.requests.find(item => item.service.id === itemId)
      if (req) return req.service.name
    } else if (kind === 'pathology') {
      const req = ctx.detail?.pathologyRequests?.requests.find(item => item.service.id === itemId)
      if (req) return req.service.name
    } else if (kind === 'examination') {
      const req = ctx.detail?.examinationRequests?.requests.find(item => item.service.id === itemId)
      if (req) return req.service.name
    }
  }
  return stringProp(rawValue, 'name') ?? stringProp(rawValue, 'serviceName') ?? stringProp(rawValue, 'display') ?? (zh ? '检查检验条目' : 'Investigation item')
}

function resolveMedicationName(catalogItemId: string | undefined, rawValue: unknown, ctx: AdviceDraftsLookupContext, zh: boolean): string {
  if (catalogItemId) {
    const fromCatalog = ctx.catalog?.medications.find(item => item.id === catalogItemId)
    if (fromCatalog) return zh ? fromCatalog.nameZh : (fromCatalog.nameEn ?? fromCatalog.nameZh)
    const fromRx = ctx.detail?.medicationConclusion?.prescription?.items.find(item => item.catalogItemId === catalogItemId)
    if (fromRx) return fromRx.display
  }
  return stringProp(rawValue, 'display') ?? stringProp(rawValue, 'name') ?? (zh ? '处方用药条目' : 'Medication item')
}

function resolveDraftSourceLabel(draft: ChangesetAgentDraftEntry, zh: boolean): string {
  if (draft.ambientSource?.examLane) return zh ? '口述查体' : 'Exam dictation'
  if (draft.ambientSource !== undefined) return zh ? '诊间听写' : 'Dictation'
  if (draft.sourceReferences.some(ref => ref.reference.startsWith('DiagnosticReport/'))) return zh ? '报告修订建议' : 'Report summary'
  return zh ? '临床助手草稿' : 'Assistant draft'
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
      alertText: zh ? '中栏该字段存在医生手改内容，请定位中栏核对选择替换或追加（绝不静默覆盖）。' : 'Manual clinician edit detected in this field; review in workspace to replace or append.',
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

/**
 * 将共享单轨 `ClinicalChangeset` 中的四域未采纳 `agentDrafts` 与已采纳待签批行
 * 统一投影为 1030 风格的底部折叠草稿明细卡片（零双真相源）。
 */
export function buildOutpatientAdviceDraftCards(
  changeset: ClinicalChangesetView | null | undefined,
  ctx: AdviceDraftsLookupContext,
): readonly AdviceDraftCardItem[] {
  if (!changeset) return []
  const zh = ctx.locale === 'zh-CN'
  const items: AdviceDraftCardItem[] = []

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
        items.push({
          id: `${group.groupId}:${draft.draftId}`,
          domain: 'record',
          section: 'record',
          fieldPath: draft.fieldPath,
          groupId: group.groupId,
          draftId: draft.draftId,
          title: zh ? `「${field}」草稿建议` : `${field} draft`,
          domainTag: zh ? '病历录入' : 'EMR',
          sourceLabel: resolveDraftSourceLabel(draft, zh),
          status,
          preview: preview || (zh ? '点击定位中栏查看完整内容' : 'Locate in EMR to review'),
          ...(alertText ? { alertText } : {}),
          ...(ctx.adviceCitations?.get(draft.draftId) ? { citation: ctx.adviceCitations.get(draft.draftId) } : {}),
          canAdopt,
          canDismiss: true,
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
        items.push({
          id: `${group.groupId}:${draft.draftId}`,
          domain: 'diagnosis',
          section: 'diagnosis',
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
          ...(ctx.adviceCitations?.get(draft.draftId) ? { citation: ctx.adviceCitations.get(draft.draftId) } : {}),
          canAdopt,
          canDismiss: true,
        })
      }
      for (const entry of payloadEntries) {
        const resolved = resolveDiagnosisName(entry.catalogItemId, entry, ctx, zh)
        items.push({
          id: `adopted:${group.groupId}:${entry.rowId}`,
          domain: 'diagnosis',
          section: 'diagnosis',
          rowId: entry.rowId,
          groupId: group.groupId,
          title: resolved.name,
          ...(resolved.code ? { code: resolved.code } : {}),
          domainTag: zh ? '诊断' : 'Diagnosis',
          sourceLabel: zh ? '待签批草稿' : 'In draft',
          status: 'adopted',
          preview: `${diagnosisRoleLabel(entry, zh)} · ${diagnosisStatusLabel(ctx.locale, entry.verificationStatus ?? 'provisional')}${entry.note ? ` · ${truncate(entry.note, 60)}` : ''}`,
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
        const name = resolveInvestigationName(kind, itemId, draft.value ?? draft.committedRow, ctx, zh)
        const indication = stringProp(draft.value, 'indication') ?? stringProp(draft.value, 'purpose') ?? stringProp(draft.value, 'indicationCode')
        items.push({
          id: `${group.groupId}:${draft.draftId}`,
          domain: 'investigation',
          section: 'laboratory',
          ...(kind ? { investigationKind: kind } : {}),
          rowId,
          groupId: group.groupId,
          draftId: draft.draftId,
          title: name,
          domainTag: categoryTag,
          sourceLabel: resolveDraftSourceLabel(draft, zh),
          status,
          preview: indication
            ? (zh ? `指征 / 目的：${truncate(indication, 90)}` : `Indication: ${truncate(indication, 90)}`)
            : (zh ? `${categoryTag}申请建议，采纳后进入中栏待签发清单` : `${categoryTag} order suggestion`),
          ...(alertText ? { alertText } : {}),
          ...(ctx.adviceCitations?.get(draft.draftId) ? { citation: ctx.adviceCitations.get(draft.draftId) } : {}),
          canAdopt,
          canDismiss: true,
        })
      }
      for (const entry of payloadEntries) {
        const itemId = 'serviceId' in entry ? entry.serviceId : entry.catalogItemId
        const name = resolveInvestigationName(kind, itemId, entry, ctx, zh)
        const detailText = 'indication' in entry && entry.indication
          ? entry.indication
          : 'purpose' in entry && entry.purpose
            ? entry.purpose
            : 'indicationCode' in entry && entry.indicationCode
              ? entry.indicationCode
              : (zh ? '已入中栏待签发清单' : 'Staged in orders')
        items.push({
          id: `adopted:${group.groupId}:${entry.rowId}`,
          domain: 'investigation',
          section: 'laboratory',
          ...(kind ? { investigationKind: kind } : {}),
          rowId: entry.rowId,
          groupId: group.groupId,
          title: name,
          domainTag: categoryTag,
          sourceLabel: zh ? '待签发草稿' : 'In draft',
          status: 'adopted',
          preview: truncate(detailText, 90),
          canAdopt: false,
          canDismiss: false,
        })
      }
      continue
    }

    if (group.groupKind === 'prescription-sheet') {
      const payloadEntries = prescriptionSheetGroupPayloadSchema.safeParse(group.payload).data?.items ?? []
      for (const draft of group.agentDrafts) {
        const { status, alertText, canAdopt } = resolveDraftStatus(group, draft, safeIds, zh)
        const candidate = prescriptionGroupItemSchema.safeParse(draft.value).data
        const medId = candidate?.catalogItemId ?? stringProp(draft.value, 'catalogItemId') ?? stringProp(draft.committedRow, 'catalogItemId')
        const name = resolveMedicationName(medId, draft.value ?? draft.committedRow, ctx, zh)
        const regimen = candidate
          ? [
              candidate.doseText,
              candidate.frequencyCode,
              candidate.routeCode,
              candidate.courseDays ? `${candidate.courseDays}${zh ? '天' : 'd'}` : undefined,
              candidate.quantity ? `${candidate.quantity}` : undefined,
            ].filter(Boolean).join(' · ')
          : (zh ? '处方用药建议，请在中栏核对剂型与包装' : 'Medication suggestion')
        items.push({
          id: `${group.groupId}:${draft.draftId}`,
          domain: 'prescription',
          section: 'prescription',
          rowId: candidate?.rowId,
          groupId: group.groupId,
          draftId: draft.draftId,
          title: name,
          domainTag: zh ? '处方' : 'Rx',
          sourceLabel: resolveDraftSourceLabel(draft, zh),
          status,
          preview: regimen,
          ...(alertText ? { alertText } : {}),
          ...(ctx.adviceCitations?.get(draft.draftId) ? { citation: ctx.adviceCitations.get(draft.draftId) } : {}),
          canAdopt,
          canDismiss: true,
        })
      }
      for (const entry of payloadEntries) {
        const name = resolveMedicationName(entry.catalogItemId, entry, ctx, zh)
        const regimen = [
          entry.doseText,
          entry.frequencyCode,
          entry.routeCode,
          entry.courseDays ? `${entry.courseDays}${zh ? '天' : 'd'}` : undefined,
        ].filter(Boolean).join(' · ')
        items.push({
          id: `adopted:${group.groupId}:${entry.rowId}`,
          domain: 'prescription',
          section: 'prescription',
          rowId: entry.rowId,
          groupId: group.groupId,
          title: name,
          domainTag: zh ? '处方' : 'Rx',
          sourceLabel: zh ? '处方草稿' : 'In Rx draft',
          status: 'adopted',
          preview: regimen || (zh ? '已入中栏处方草稿' : 'In prescription draft'),
          canAdopt: false,
          canDismiss: false,
        })
      }
      continue
    }

    if (group.groupKind === 'medication-conclusion') {
      for (const draft of group.agentDrafts) {
        const { status, alertText, canAdopt } = resolveDraftStatus(group, draft, safeIds, zh)
        const valueText = typeof draft.value === 'string' && draft.value.trim().length > 0
          ? truncate(draft.value, 120)
          : (draft.value === 'no-medication'
              ? (zh ? '建议确认本次就诊无需用药' : 'Suggest confirming no medication needed')
              : (zh ? '建议更新无需用药结论' : 'Suggest updating medication conclusion'))
        items.push({
          id: `${group.groupId}:${draft.draftId}`,
          domain: 'prescription',
          section: 'prescription',
          fieldPath: draft.fieldPath,
          groupId: group.groupId,
          draftId: draft.draftId,
          title: zh ? '无需用药结论建议' : 'No-medication conclusion suggestion',
          domainTag: zh ? '用药结论' : 'Medication',
          sourceLabel: resolveDraftSourceLabel(draft, zh),
          status,
          preview: valueText,
          ...(alertText ? { alertText } : {}),
          ...(ctx.adviceCitations?.get(draft.draftId) ? { citation: ctx.adviceCitations.get(draft.draftId) } : {}),
          canAdopt,
          canDismiss: true,
        })
      }
      const parsed = medicationConclusionGroupPayloadSchema.safeParse(group.payload).data
      if (parsed?.decision === 'no-medication') {
        items.push({
          id: `adopted:${group.groupId}:no-medication`,
          domain: 'prescription',
          section: 'prescription',
          groupId: group.groupId,
          title: zh ? '无需用药结论草稿' : 'No medication conclusion draft',
          domainTag: zh ? '用药结论' : 'Medication',
          sourceLabel: zh ? '待签批草稿' : 'In draft',
          status: 'adopted',
          preview: parsed.reason ? truncate(parsed.reason, 120) : (zh ? '已选择无需用药，待签批确认' : 'No medication selected; awaiting sign'),
          canAdopt: false,
          canDismiss: false,
        })
      }
    }
  }

  return items
}
