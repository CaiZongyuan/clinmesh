import {
  clinicalNoteGroupPayloadSchema,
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
import type {
  WorkspaceTabPendingDetail,
  WorkspaceTabPendingTooltip,
} from '../../shell/workspace-card-layout.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  CLINICAL_DOCUMENT_TO_NOTE_FIELD,
  diagnosisRoleLabel,
  diagnosisStatusLabel,
  filterSafeAgentDrafts,
  formatChangesetGroupLabel,
  hasAdoptedGroupContent,
  isFieldPathLocked,
  mapGroupKindToOutpatientSection,
  noteFields,
  type OutpatientChangesetSection,
} from '../clinical-proposal/index.ts'

const MAX_SNIPPET_CHARS = 42
const MAX_PREVIEW_ITEMS = 3

interface TooltipLookupContext {
  readonly catalog?: ClinicalCatalog | undefined
  readonly detail: DoctorCaseDetail
  readonly laboratoryCatalog?: ClinicalCatalog['laboratory'] | undefined
  readonly locale: WorkspaceLocale
  readonly serviceNames?: ReadonlyMap<string, string> | undefined
  readonly zh: boolean
}

function truncateText(raw: string, maxLength = MAX_SNIPPET_CHARS): string {
  const normalized = raw.replace(/\s+/gu, ' ').trim()
  if (normalized.length <= maxLength) return normalized
  return `${normalized.slice(0, maxLength - 1)}…`
}

function formatPreviewList(names: readonly string[], zh: boolean, unitZh = '项'): string {
  const clean = names.map(name => name.trim()).filter(name => name.length > 0)
  if (clean.length === 0) return ''
  if (clean.length <= MAX_PREVIEW_ITEMS) return clean.join(zh ? '、' : ', ')
  const head = clean.slice(0, MAX_PREVIEW_ITEMS).join(zh ? '、' : ', ')
  return zh ? `${head} 等 ${clean.length} ${unitZh}` : `${head} (+${clean.length - MAX_PREVIEW_ITEMS} more)`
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
  if (match !== undefined) return zh ? match[1] : match[2]
  return zh ? '病历字段' : 'Clinical note'
}

function stringProp(value: unknown, key: string): string | undefined {
  if (value === null || typeof value !== 'object' || !(key in value)) return undefined
  const prop = (value as Record<string, unknown>)[key]
  return typeof prop === 'string' && prop.trim().length > 0 ? prop.trim() : undefined
}

function resolveDiagnosisName(
  catalogItemId: string | undefined,
  rawValue: unknown,
  ctx: TooltipLookupContext,
): string | undefined {
  if (catalogItemId !== undefined) {
    const fromCatalog = ctx.catalog?.diagnoses.find(item => item.id === catalogItemId)
    if (fromCatalog !== undefined) return ctx.zh ? fromCatalog.nameZh : fromCatalog.nameEn ?? fromCatalog.nameZh
    const fromConfirmed = ctx.detail.diagnosis?.confirmation?.entries.find(item => item.catalogItemId === catalogItemId)
    if (fromConfirmed !== undefined) return fromConfirmed.display
  }
  return stringProp(rawValue, 'display') ?? stringProp(rawValue, 'name')
}

function resolveInvestigationName(
  kind: ClinicalChangesetInvestigationKind | null,
  itemId: string | undefined,
  rawValue: unknown,
  ctx: TooltipLookupContext,
): string | undefined {
  if (itemId !== undefined) {
    const cachedService = ctx.serviceNames?.get(itemId)
    if (cachedService !== undefined && cachedService.trim().length > 0) return cachedService.trim()
    if (kind === 'laboratory') {
      const fromLab = (ctx.laboratoryCatalog ?? ctx.catalog?.laboratory)?.find(item => item.id === itemId)
      if (fromLab !== undefined) return ctx.zh ? fromLab.nameZh : fromLab.nameEn ?? fromLab.nameZh
    } else if (kind === 'imaging') {
      const fromImaging = ctx.detail.imagingRequests?.requests.find(req => req.service.id === itemId)
      if (fromImaging !== undefined) return fromImaging.service.name
    } else if (kind === 'pathology') {
      const fromPathology = ctx.detail.pathologyRequests?.requests.find(req => req.service.id === itemId)
      if (fromPathology !== undefined) return fromPathology.service.name
    } else if (kind === 'examination') {
      const fromExam = ctx.detail.examinationRequests?.requests.find(req => req.service.id === itemId)
      if (fromExam !== undefined) return fromExam.service.name
    }
  }
  return stringProp(rawValue, 'name') ?? stringProp(rawValue, 'serviceName') ?? stringProp(rawValue, 'display')
}

function resolveMedicationName(
  catalogItemId: string | undefined,
  rawValue: unknown,
  ctx: TooltipLookupContext,
): string | undefined {
  if (catalogItemId !== undefined) {
    const fromCatalog = ctx.catalog?.medications.find(item => item.id === catalogItemId)
    if (fromCatalog !== undefined) return ctx.zh ? fromCatalog.nameZh : fromCatalog.nameEn ?? fromCatalog.nameZh
    const fromRx = ctx.detail.medicationConclusion?.prescriptions
      ?.flatMap(rx => rx.items)
      .find(item => item.catalogItemId === catalogItemId)
    if (fromRx !== undefined) return fromRx.display
  }
  return stringProp(rawValue, 'display') ?? stringProp(rawValue, 'name')
}

function describeClinicalNoteDraft(
  group: ClinicalChangesetGroupView,
  draft: ChangesetAgentDraftEntry,
  zh: boolean,
): WorkspaceTabPendingDetail {
  const field = noteFieldLabel(draft.fieldPath, zh)
  const locked = isFieldPathLocked(group.lockedFieldPaths, draft.fieldPath, 'clinical-note')
  const tag = draft.stale
    ? (zh ? '待核对' : 'Needs review')
    : draft.ambientSource !== undefined
      ? (zh ? '听写建议' : 'Dictation')
      : draft.kind === 'suggestion' || locked
        ? (zh ? '待采纳建议' : 'Suggested update')
        : (zh ? '助手草稿' : 'Assistant draft')
  let snippet = ''
  if (typeof draft.value === 'string') {
    snippet = truncateText(draft.value)
  } else if (Array.isArray(draft.value)) {
    const measurements = draft.value
      .map(entry => physicalExamMeasurementItemSchema.safeParse(entry))
      .filter(parsed => parsed.success)
      .map(parsed => `${parsed.data.label ?? parsed.data.code} ${parsed.data.value} ${parsed.data.unit}`)
    snippet = formatPreviewList(measurements, zh)
  } else {
    const single = physicalExamMeasurementItemSchema.safeParse(draft.value)
    if (single.success) {
      snippet = `${single.data.label ?? single.data.code} ${single.data.value} ${single.data.unit}`
    }
  }
  const actionHint = draft.stale
    ? (zh ? '来源已更新，请核对后采纳或忽略' : 'Source changed; review before adopting or dismissing')
    : (zh ? '待采纳或忽略' : 'Adopt or dismiss')
  return {
    label: `${field} · ${tag}`,
    detail: snippet.length > 0 ? (zh ? `「${snippet}」${actionHint}` : `"${snippet}" — ${actionHint}`) : actionHint,
    tone: 'warning',
  }
}

function buildRecordItems(
  groups: readonly ClinicalChangesetGroupView[],
  ctx: TooltipLookupContext,
): WorkspaceTabPendingDetail[] {
  const { detail, zh } = ctx
  const items: WorkspaceTabPendingDetail[] = []
  const hasSigned = (detail.clinicalDocument?.signed.length ?? 0) > 0
  for (const group of groups) {
    if (hasAdoptedGroupContent('clinical-note', group.payload)) {
      const note = clinicalNoteGroupPayloadSchema.safeParse(group.payload).data
      const filledLabels = note === undefined
        ? []
        : [
            ...noteFields.flatMap(([key, cn, en]) => (note[key]?.trim().length ? [zh ? cn : en] : [])),
            ...((note.physicalExamMeasurements?.length ?? 0) > 0 ? [zh ? '体格检查测量值' : 'Exam measurements'] : []),
          ]
      const preview = formatPreviewList(filledLabels, zh)
      items.push({
        label: hasSigned
          ? (zh ? '病历修订草稿待签署' : 'Record revision draft awaiting signature')
          : (zh ? '门诊病历草稿待签署' : 'Clinical record draft awaiting signature'),
        detail: preview.length > 0
          ? (zh ? `已编辑：${preview}，核对后正式签署` : `Edited: ${preview}; review and sign`)
          : (zh ? '存在未签署的病历内容，请核对并签署' : 'Unsigned clinical note content; review and sign'),
        tone: 'warning',
      })
    }
    for (const draft of filterSafeAgentDrafts('clinical-note', group.agentDrafts)) {
      items.push(describeClinicalNoteDraft(group, draft, zh))
    }
  }
  return items
}

function buildDiagnosisItems(
  groups: readonly ClinicalChangesetGroupView[],
  ctx: TooltipLookupContext,
): WorkspaceTabPendingDetail[] {
  const { locale, zh } = ctx
  const items: WorkspaceTabPendingDetail[] = []
  for (const group of groups) {
    const parsedPayload = diagnosisSetGroupPayloadSchema.safeParse(group.payload).data
    const payloadEntries = parsedPayload?.items ?? []
    if (hasAdoptedGroupContent('diagnosis-set', group.payload)) {
      const summaryParts = payloadEntries.slice(0, MAX_PREVIEW_ITEMS).map(entry => {
        const role = diagnosisRoleLabel(entry, zh)
        const status = diagnosisStatusLabel(locale, entry.verificationStatus ?? 'provisional')
        const name = resolveDiagnosisName(entry.catalogItemId, entry, ctx)
        return name !== undefined
          ? (zh ? `${role}：${name}（${status}）` : `${role}: ${name} (${status})`)
          : (zh ? `${role}（${status}）` : `${role} (${status})`)
      })
      const suffix = payloadEntries.length > MAX_PREVIEW_ITEMS
        ? (zh ? ` 等 ${payloadEntries.length} 项` : ` (+${payloadEntries.length - MAX_PREVIEW_ITEMS} more)`)
        : ''
      items.push({
        label: zh ? `待签署诊断草稿（${payloadEntries.length} 项）` : `Diagnosis draft awaiting sign (${payloadEntries.length})`,
        detail: summaryParts.length > 0
          ? `${summaryParts.join(zh ? '；' : '; ')}${suffix}`
          : (zh ? '存在已编辑诊断草稿，待核对并正式签署' : 'Edited diagnosis draft awaiting review and sign'),
        tone: 'warning',
      })
    }
    for (const draft of filterSafeAgentDrafts('diagnosis-set', group.agentDrafts)) {
      const parsedPath = parseChangesetFieldPath('diagnosis-set', draft.fieldPath)
      if (draft.kind === 'list-add') {
        const candidate = diagnosisGroupItemSchema.safeParse(draft.value).data
        const name = resolveDiagnosisName(candidate?.catalogItemId ?? stringProp(draft.value, 'catalogItemId'), draft.value, ctx)
        const role = candidate ? diagnosisRoleLabel(candidate, zh) : undefined
        const status = candidate ? diagnosisStatusLabel(locale, candidate.verificationStatus ?? 'provisional') : undefined
        const meta = [role, status].filter(Boolean).join(' · ')
        items.push({
          label: name !== undefined
            ? (zh ? `建议新增诊断 · ${name}` : `Suggested diagnosis · ${name}`)
            : (zh ? '建议新增诊断' : 'Suggested diagnosis'),
          detail: meta.length > 0
            ? (zh ? `${meta}，待采纳或忽略` : `${meta}; adopt or dismiss`)
            : (zh ? '助手建议新增诊断，待采纳或忽略' : 'Assistant suggests adding diagnosis; adopt or dismiss'),
          tone: 'info',
        })
      } else if (draft.kind === 'list-remove') {
        const rowId = parsedPath?.kind === 'list-row' || parsedPath?.kind === 'list-row-field' ? parsedPath.rowId : undefined
        const matchedRow = rowId ? payloadEntries.find(item => item.rowId === rowId) : undefined
        const name = resolveDiagnosisName(
          matchedRow?.catalogItemId ?? stringProp(draft.committedRow, 'catalogItemId'),
          draft.committedRow ?? draft.value,
          ctx,
        )
        items.push({
          label: name !== undefined
            ? (zh ? `建议移除诊断 · ${name}` : `Suggest removing · ${name}`)
            : (zh ? '建议移除诊断' : 'Suggest removing diagnosis'),
          detail: zh ? '待确认是否移除该诊断' : 'Review diagnosis removal suggestion',
          tone: 'info',
        })
      } else {
        const rowId = parsedPath?.kind === 'list-row-field' ? parsedPath.rowId : undefined
        const matchedRow = rowId ? payloadEntries.find(item => item.rowId === rowId) : undefined
        const name = resolveDiagnosisName(
          matchedRow?.catalogItemId ?? stringProp(draft.committedRow, 'catalogItemId'),
          draft.committedRow,
          ctx,
        )
        let detailText = zh ? '助手建议更新诊断信息，待采纳或忽略' : 'Suggested diagnosis update; adopt or dismiss'
        if (parsedPath?.kind === 'list-row-field' && parsedPath.subField === 'verificationStatus') {
          const parsedStatus = diagnosisVerificationStatusSchema.safeParse(draft.value)
          if (parsedStatus.success) {
            const statusText = diagnosisStatusLabel(locale, parsedStatus.data)
            detailText = zh ? `建议状态改为「${statusText}」，待采纳或忽略` : `Suggest changing status to "${statusText}"`
          }
        } else if (parsedPath?.kind === 'list-row-field' && parsedPath.subField === 'role') {
          const nextRole = draft.value === 'primary' ? (zh ? '主诊断' : 'Primary') : (zh ? '次诊断' : 'Secondary')
          detailText = zh ? `建议调整为${nextRole}，待采纳或忽略` : `Suggest setting role to ${nextRole}`
        } else if (parsedPath?.kind === 'list-row-field' && parsedPath.subField === 'note' && typeof draft.value === 'string') {
          detailText = zh ? `建议备注「${truncateText(draft.value)}」，待采纳或忽略` : `Suggested note "${truncateText(draft.value)}"`
        } else if (parsedPath?.kind === 'list-row-field' && parsedPath.subField === 'evidence') {
          detailText = zh ? '建议补充诊断依据，待采纳或忽略' : 'Suggested diagnostic evidence; adopt or dismiss'
        }
        items.push({
          label: name !== undefined
            ? (zh ? `建议更新诊断 · ${name}` : `Update diagnosis · ${name}`)
            : (zh ? '建议更新诊断' : 'Update diagnosis'),
          detail: detailText,
          tone: 'info',
        })
      }
    }
  }
  return items
}

function buildLaboratoryItems(
  groups: readonly ClinicalChangesetGroupView[],
  ctx: TooltipLookupContext,
): WorkspaceTabPendingDetail[] {
  const { locale, zh } = ctx
  const items: WorkspaceTabPendingDetail[] = []
  for (const group of groups) {
    const kind = group.investigationKind
    const categoryLabel = formatChangesetGroupLabel('investigation-batch', kind, locale)
    const parsedPayload = investigationBatchGroupPayloadSchema.safeParse(group.payload).data
    const payloadEntries = parsedPayload?.items ?? []
    if (hasAdoptedGroupContent('investigation-batch', group.payload)) {
      const names = payloadEntries.map(entry => {
        const itemId = 'serviceId' in entry ? entry.serviceId : entry.catalogItemId
        return resolveInvestigationName(kind, itemId, entry, ctx) ?? ''
      })
      const preview = formatPreviewList(names, zh)
      items.push({
        label: zh ? `${categoryLabel}待签发（${payloadEntries.length} 项）` : `${categoryLabel} awaiting issue (${payloadEntries.length})`,
        detail: preview.length > 0
          ? (zh ? `${preview}，待核对并签发` : `${preview}; review and issue`)
          : (zh ? `已选 ${payloadEntries.length} 项，待核对并签发` : `${payloadEntries.length} item(s) selected; review and issue`),
        tone: 'warning',
      })
    }
    for (const draft of filterSafeAgentDrafts('investigation-batch', group.agentDrafts)) {
      const parsedPath = parseChangesetFieldPath('investigation-batch', draft.fieldPath, { investigationKind: kind })
      const rowId = parsedPath?.kind === 'list-row' || parsedPath?.kind === 'list-row-field' ? parsedPath.rowId : undefined
      const matchedRow = rowId !== undefined ? payloadEntries.find(entry => entry.rowId === rowId) : undefined
      const candidate = investigationBatchItemSchema.safeParse(draft.value).data
      const itemId = candidate !== undefined
        ? ('serviceId' in candidate ? candidate.serviceId : candidate.catalogItemId)
        : matchedRow !== undefined
          ? ('serviceId' in matchedRow ? matchedRow.serviceId : matchedRow.catalogItemId)
          : (stringProp(draft.value, 'serviceId') ?? stringProp(draft.value, 'catalogItemId')
            ?? stringProp(draft.committedRow, 'serviceId') ?? stringProp(draft.committedRow, 'catalogItemId'))
      const name = resolveInvestigationName(kind, itemId, draft.value ?? draft.committedRow, ctx)
      const isFieldUpdate = parsedPath?.kind === 'list-row-field' && draft.kind !== 'list-add' && draft.kind !== 'list-remove'
      const updateDetail = isFieldUpdate
        ? (typeof draft.value === 'string' && draft.value.trim().length > 0
            ? (zh ? `建议更新为「${truncateText(draft.value)}」，待采纳或忽略` : `Suggest updating to "${truncateText(draft.value)}"; adopt or dismiss`)
            : (zh ? '助手建议修改申请信息，待采纳或忽略' : 'Assistant suggests updating order; adopt or dismiss'))
        : undefined
      items.push({
        label: name !== undefined
          ? (zh ? `${categoryLabel}${isFieldUpdate ? '修改建议' : '建议'} · ${name}` : `${categoryLabel} · ${name}`)
          : (zh ? `${categoryLabel}${isFieldUpdate ? '修改建议' : '建议'}` : `${categoryLabel} suggestion`),
        detail: draft.kind === 'list-remove'
          ? (zh ? '建议移除该申请项，待采纳或忽略' : 'Suggest removing item; adopt or dismiss')
          : updateDetail ?? (draft.stale
            ? (zh ? '来源已更新，请核对后采纳或忽略' : 'Source changed; review before adopting')
            : (zh ? '助手建议开具，待采纳或忽略' : 'Assistant suggests ordering; adopt or dismiss')),
        tone: 'info',
      })
    }
  }
  return items
}

function buildPrescriptionItems(
  groups: readonly ClinicalChangesetGroupView[],
  ctx: TooltipLookupContext,
): WorkspaceTabPendingDetail[] {
  const { zh } = ctx
  const items: WorkspaceTabPendingDetail[] = []
  for (const group of groups) {
    if (group.groupKind === 'prescription-sheet') {
      const parsedPayload = prescriptionSheetGroupPayloadSchema.safeParse(group.payload).data
      const payloadEntries = parsedPayload?.items ?? []
      if (hasAdoptedGroupContent('prescription-sheet', group.payload)) {
        const names = payloadEntries.map(entry =>
          resolveMedicationName(entry.catalogItemId, entry, ctx) ?? '')
        const preview = formatPreviewList(names, zh, '种')
        items.push({
          label: zh ? `处方草稿待签发（${payloadEntries.length} 种药）` : `Prescription draft awaiting issue (${payloadEntries.length})`,
          detail: preview.length > 0
            ? (zh ? `${preview}，待核对并签发` : `${preview}; review and issue`)
            : (zh ? `已添加 ${payloadEntries.length} 种药品，待核对并签发` : `${payloadEntries.length} medication(s) added; review and issue`),
          tone: 'warning',
        })
      }
      for (const draft of filterSafeAgentDrafts('prescription-sheet', group.agentDrafts)) {
        const parsedPath = parseChangesetFieldPath('prescription-sheet', draft.fieldPath)
        const rowId = parsedPath?.kind === 'list-row' || parsedPath?.kind === 'list-row-field' ? parsedPath.rowId : undefined
        const matchedRow = rowId !== undefined ? payloadEntries.find(entry => entry.rowId === rowId) : undefined
        const candidate = prescriptionGroupItemSchema.safeParse(draft.value).data
        const medId = candidate?.catalogItemId
          ?? matchedRow?.catalogItemId
          ?? stringProp(draft.value, 'catalogItemId')
          ?? stringProp(draft.committedRow, 'catalogItemId')
        const name = resolveMedicationName(medId, draft.value ?? draft.committedRow, ctx)
        const isFieldUpdate = parsedPath?.kind === 'list-row-field' && draft.kind !== 'list-add' && draft.kind !== 'list-remove'
        const regimen = candidate !== undefined
          ? [
              candidate.doseText,
              candidate.frequencyCode,
              candidate.courseDays !== undefined ? (zh ? `${candidate.courseDays} 天` : `${candidate.courseDays}d`) : undefined,
            ].filter(Boolean).join(' · ')
          : ''
        const updateDetail = isFieldUpdate
          ? (typeof draft.value === 'string' || typeof draft.value === 'number'
              ? (zh ? `建议修改用法为「${truncateText(String(draft.value))}」，待采纳或忽略` : `Suggest updating to "${truncateText(String(draft.value))}"; adopt or dismiss`)
              : (zh ? '助手建议修改处方用法，待采纳或忽略' : 'Assistant suggests updating prescription; adopt or dismiss'))
          : undefined
        items.push({
          label: name !== undefined
            ? (zh ? `${isFieldUpdate ? '处方修改建议' : '处方建议'} · ${name}` : `${isFieldUpdate ? 'Prescription update' : 'Medication suggestion'} · ${name}`)
            : (zh ? (isFieldUpdate ? '处方修改建议' : '处方建议') : (isFieldUpdate ? 'Prescription update' : 'Medication suggestion')),
          detail: draft.kind === 'list-remove'
            ? (zh ? '建议移除该药品，待采纳或忽略' : 'Suggest removing medication; adopt or dismiss')
            : updateDetail ?? (regimen.length > 0
              ? (zh ? `${regimen}，待采纳或忽略` : `${regimen}; adopt or dismiss`)
              : (zh ? '助手建议开具，待采纳或忽略' : 'Assistant suggests prescribing; adopt or dismiss')),
          tone: 'info',
        })
      }
    } else if (group.groupKind === 'medication-conclusion') {
      const parsedPayload = medicationConclusionGroupPayloadSchema.safeParse(group.payload).data
      if (hasAdoptedGroupContent('medication-conclusion', group.payload)) {
        const reason = parsedPayload?.reason?.trim()
        items.push({
          label: zh ? '无需用药结论待签署' : 'No-medication conclusion awaiting sign',
          detail: reason && reason.length > 0
            ? truncateText(reason)
            : (zh ? '已选择「无需用药」，核对后正式签署' : 'Selected "No medication"; review and sign'),
          tone: 'warning',
        })
      }
      for (const draft of filterSafeAgentDrafts('medication-conclusion', group.agentDrafts)) {
        const snippet = typeof draft.value === 'string'
          ? truncateText(draft.value)
          : stringProp(draft.value, 'reason')
        items.push({
          label: zh ? '建议确认无需用药' : 'Suggest no-medication conclusion',
          detail: snippet && snippet.length > 0
            ? (zh ? `理由「${truncateText(snippet)}」，待采纳或忽略` : `Reason: "${truncateText(snippet)}"; adopt or dismiss`)
            : (zh ? '助手建议记录无需用药，待采纳或忽略' : 'Assistant suggests recording no medication'),
          tone: 'info',
        })
      }
    }
  }
  return items
}

export function buildOutpatientTabPendingTooltip({
  catalog,
  changeset,
  detail,
  isActive,
  laboratoryCatalog,
  locale,
  pathologyDisabled = false,
  section,
  sectionLabel,
  serviceNames,
}: {
  readonly catalog?: ClinicalCatalog | undefined
  readonly changeset: ClinicalChangesetView | null | undefined
  readonly detail: DoctorCaseDetail
  readonly isActive: boolean
  readonly laboratoryCatalog?: ClinicalCatalog['laboratory'] | undefined
  readonly locale: WorkspaceLocale
  readonly pathologyDisabled?: boolean | undefined
  readonly section: OutpatientChangesetSection
  readonly sectionLabel: string
  readonly serviceNames?: ReadonlyMap<string, string> | undefined
}): WorkspaceTabPendingTooltip | undefined {
  if (
    changeset === null
    || changeset === undefined
    || changeset.status === 'closed'
    || changeset.subjectId !== detail.caseId
    || changeset.patientId !== detail.patient.id
  ) {
    return undefined
  }
  const zh = locale === 'zh-CN'
  const groups = changeset.groups.filter(group => {
    if (group.status !== 'draft') return false
    if (mapGroupKindToOutpatientSection(group.groupKind) !== section) return false
    if (pathologyDisabled && group.groupKind === 'investigation-batch' && group.investigationKind === 'pathology') {
      return false
    }
    return true
  })
  if (groups.length === 0) return undefined

  const ctx: TooltipLookupContext = { catalog, detail, laboratoryCatalog, locale, serviceNames, zh }
  let items: WorkspaceTabPendingDetail[]
  switch (section) {
    case 'record':
      items = buildRecordItems(groups, ctx)
      break
    case 'diagnosis':
      items = buildDiagnosisItems(groups, ctx)
      break
    case 'laboratory':
      items = buildLaboratoryItems(groups, ctx)
      break
    case 'prescription':
      items = buildPrescriptionItems(groups, ctx)
      break
  }

  if (items.length === 0) return undefined
  const hasWarningItems = items.some(item => item.tone !== 'info')
  return {
    title: hasWarningItems
      ? (zh ? `${sectionLabel} · 待处理` : `${sectionLabel} · Pending`)
      : (zh ? `${sectionLabel} · 助手建议` : `${sectionLabel} · Suggestions`),
    items,
    ...(isActive ? {} : {
      hint: zh ? '点击页签前往处理并签批' : 'Click tab to review and sign',
    }),
  }
}
