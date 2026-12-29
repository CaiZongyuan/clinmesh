import { diagnosisRoleLabel, diagnosisStatusLabel } from './diagnosis-role.ts'
import {
  clinicalNoteGroupPayloadSchema,
  diagnosisSetGroupPayloadSchema,
  inpatientOrderIssueGroupPayloadSchema,
  investigationBatchGroupPayloadSchema,
  medicationConclusionGroupPayloadSchema,
  prescriptionSheetGroupPayloadSchema,
  type ChangesetSignPreviewGroupResult,
  type ChangesetSignPreviewIssue,
  type ClinicalChangesetGroupView,
  type PrescriptionSplitPreview,
} from '@clinmesh/contracts/clinical-proposal'
import { resolveInpatientOrderTiming } from '@clinmesh/core/inpatient-dose'
import {
  MAX_WESTERN_PATENT_PRESCRIPTION_ITEMS,
  splitOutpatientPrescriptionItems,
} from '@clinmesh/core/medication-safety'

// undefined 表示加载中，null 表示查询失败或目录缺项。
export type SignItemName = (group: ClinicalChangesetGroupView, id: string) => string | null | undefined

function medicationDetails(item: { doseText?: string | undefined; frequencyCode?: string | undefined; routeCode?: string | undefined }, zh: boolean) {
  return [
    item.doseText,
    item.frequencyCode && `${zh ? '频次' : 'Frequency'} ${item.frequencyCode}`,
    item.routeCode && `${zh ? '途径' : 'Route'} ${item.routeCode}`,
  ]
}

export const noteFields = [
  ['chiefComplaint', '主诉', 'Chief complaint'], ['presentIllness', '现病史', 'Present illness'],
  ['pastHistory', '既往史', 'Past history'], ['familyHistory', '家族史', 'Family history'],
  ['allergyHistory', '过敏史', 'Allergies'], ['menstrualHistory', '月经史', 'Menstrual history'],
  ['obstetricHistory', '孕产史', 'Obstetric history'], ['physicalExamination', '体格检查', 'Physical examination'],
  ['auxiliaryExamination', '辅助检查', 'Investigations'], ['assessment', '评估', 'Assessment'],
  ['disposition', '处置', 'Disposition'], ['followUp', '随访', 'Follow-up'],
] as const

export interface SignFactItem {
  readonly rowId: string
  readonly unresolved: boolean
  readonly text: string
  readonly label?: string | undefined
  readonly value?: string | undefined
}

export function signFacts(group: ClinicalChangesetGroupView, zh: boolean, getItemName?: SignItemName): SignFactItem[] {
  const named = (rowId: string, id: string, prefix = '', suffix = ''): SignFactItem => {
    const value = getItemName ? getItemName(group, id) : null
    const name = value?.trim()
    const fallback = value === undefined
      ? (zh ? '正在加载名称' : 'Loading name')
      : (zh ? '名称不可用，请返回重试' : 'Name unavailable, go back and retry')
    return { rowId, unresolved: !name, text: prefix + (name || fallback) + suffix }
  }
  const { payload } = group
  switch (group.groupKind) {
    case 'inpatient-order': {
      if (group.orderAction !== 'issue') return []
      const order = inpatientOrderIssueGroupPayloadSchema.safeParse(payload).data
      if (order?.kind !== 'medication') return []
      const name = named('', order.catalogItemId ?? '')
      const timing = resolveInpatientOrderTiming(order)
      const duration = { temporary: zh ? '临时' : 'Temporary', long: zh ? '长期' : 'Long-term' }
      const text = [
        name.unresolved && name.text,
        ...medicationDetails({ ...order, frequencyCode: timing.frequencyCode }, zh),
        order.doseQuantity && `${zh ? '每次数量' : 'Quantity per dose'} ${order.doseQuantity}`,
        timing.duration && duration[timing.duration],
        order.reason,
      ].filter(Boolean).join(' · ')
      return [{ ...name, text }]
    }
    case 'prescription-sheet':
      return (prescriptionSheetGroupPayloadSchema.safeParse(payload).data?.items ?? []).map(item =>
        named(item.rowId, item.catalogItemId, '', ' · ' + [
          ...medicationDetails(item, zh),
          `${zh ? '数量' : 'Quantity'} ${item.quantity}`,
          item.courseDays && (zh ? `疗程 ${item.courseDays} 天` : `Course ${item.courseDays} days`),
          item.instructions,
        ].filter(Boolean).join(' · ')))
    case 'investigation-batch':
      return (investigationBatchGroupPayloadSchema.safeParse(payload).data?.items ?? []).map(item =>
        'serviceId' in item
          ? named(item.rowId, item.serviceId, '', ' · ' + ('purpose' in item ? item.purpose : item.indication))
          : named(item.rowId, item.catalogItemId))
    case 'diagnosis-set': {
      const locale = zh ? 'zh-CN' : 'en-US'
      return (diagnosisSetGroupPayloadSchema.safeParse(payload).data?.items ?? []).map(item => {
        const role = diagnosisRoleLabel(item, zh)
        const details = [diagnosisStatusLabel(locale, item.verificationStatus ?? 'provisional'), item.note].filter(Boolean)
        return named(item.rowId, item.catalogItemId, role + ' · ', details.length ? ' · ' + details.join(' · ') : '')
      })
    }
    case 'clinical-note': {
      const note = clinicalNoteGroupPayloadSchema.safeParse(payload).data
      if (!note) return []
      return [
        ...noteFields.flatMap(([rowId, cn, en]) => {
          const value = note[rowId]?.trim()
          const label = zh ? cn : en
          return value ? [{ rowId, unresolved: false, label, value, text: `${label} · ${value}` }] : []
        }),
        ...(note.physicalExamMeasurements ?? []).map(item => ({
          rowId: 'measurement.' + item.rowId,
          unresolved: false,
          value: `${item.label ?? item.code} ${item.value} ${item.unit}`,
          text: `${item.label ?? item.code} ${item.value} ${item.unit}`,
        })),
      ]
    }
    case 'medication-conclusion': {
      const reason = medicationConclusionGroupPayloadSchema.safeParse(payload).data?.reason
      return reason ? [{ rowId: 'reason', unresolved: false, text: reason }] : []
    }
    default:
      return []
  }
}

export function locateSignIssues(facts: ReturnType<typeof signFacts>, issues: readonly ChangesetSignPreviewIssue[]) {
  const rows = facts.map(fact => ({ ...fact, issues: new Array<ChangesetSignPreviewIssue>() }))
  const groupIssues: ChangesetSignPreviewIssue[] = []
  for (const issue of issues) {
    const id = issue.rowId ?? issue.fieldPath?.match(/\[([^\]]+)\]/u)?.[1]
    const row = rows.find(item => item.rowId === id)
    if (row) row.issues.push(issue)
    else groupIssues.push(issue)
  }
  return { rows, groupIssues }
}

export function resolvePrescriptionSplitPreview(
  group: ClinicalChangesetGroupView,
  previewGroup?: ChangesetSignPreviewGroupResult | undefined,
  hospitalMedicationIds?: ReadonlySet<string> | undefined,
): PrescriptionSplitPreview | undefined {
  if (previewGroup?.prescriptionSplit !== undefined) {
    return previewGroup.prescriptionSplit
  }
  if (group.groupKind !== 'prescription-sheet') return undefined
  const items = prescriptionSheetGroupPayloadSchema.safeParse(group.payload).data?.items ?? []
  if (items.length === 0) return undefined
  const hasHospitalCatalog = hospitalMedicationIds !== undefined && hospitalMedicationIds.size > 0
  const buckets = splitOutpatientPrescriptionItems(
    items.map(item => ({
      rowId: item.rowId,
      catalogItemId: item.catalogItemId,
      external: hasHospitalCatalog ? !hospitalMedicationIds.has(item.catalogItemId) : false,
    })),
    MAX_WESTERN_PATENT_PRESCRIPTION_ITEMS,
  )
  return {
    totalItemCount: items.length,
    prescriptionCount: buckets.length,
    localPrescriptionCount: buckets.filter(bucket => bucket.category === 'western-or-patent').length,
    externalPrescriptionCount: buckets.filter(bucket => bucket.category === 'external').length,
    buckets: buckets.map(bucket => ({
      category: bucket.category,
      batchSequence: bucket.batchSequence,
      batchTotal: bucket.batchTotal,
      itemCount: bucket.items.length,
      rowIds: bucket.items.map(item => item.rowId),
      catalogItemIds: bucket.items.map(item => item.catalogItemId),
    })),
  }
}

export function outpatientSignAction(
  groups: readonly ClinicalChangesetGroupView[],
  zh: boolean,
  previewByGroupId?: ReadonlyMap<string, ChangesetSignPreviewGroupResult> | undefined,
  hospitalMedicationIds?: ReadonlySet<string> | undefined,
) {
  const [group] = groups
  if (!group) return { review: zh ? '请选择内容' : 'Select items', sign: '' }
  const issue = groups.every(item => item.groupKind === 'investigation-batch' || item.groupKind === 'prescription-sheet')
  const subject = () => {
    if (groups.every(item => item.groupKind === 'investigation-batch')) {
      const count = groups.reduce((sum, item) => sum + (investigationBatchGroupPayloadSchema.safeParse(item.payload).data?.items.length ?? 0), 0)
      return zh ? `${count} 项检验检查` : `investigations (${count})`
    }
    if (groups.length > 1) return zh ? `${groups.length} 组医嘱与记录` : `orders and records (${groups.length})`
    switch (group.groupKind) {
      case 'clinical-note': return zh ? '门诊病历' : 'clinical note'
      case 'diagnosis-set': {
        const count = diagnosisSetGroupPayloadSchema.safeParse(group.payload).data?.items.length ?? 0
        return zh ? `${count} 项诊断` : `diagnoses (${count})`
      }
      case 'prescription-sheet': {
        const count = prescriptionSheetGroupPayloadSchema.safeParse(group.payload).data?.items.length ?? 0
        const estimatedSplitCount = resolvePrescriptionSplitPreview(
          group,
          previewByGroupId?.get(group.groupId),
          hospitalMedicationIds,
        )?.prescriptionCount ?? 1
        if (estimatedSplitCount > 1) {
          return zh
            ? `处方（${count} 种药 · 拆 ${estimatedSplitCount} 张）`
            : `prescriptions (${count} items · ${estimatedSplitCount} Rx)`
        }
        return zh ? `处方（${count} 种药）` : `prescription (${count} items)`
      }
      case 'medication-conclusion': return zh ? '无需用药结论' : 'no-medication decision'
      default: return zh ? '门诊记录' : 'outpatient record'
    }
  }
  const label = subject()
  return {
    review: zh ? '核对' + label : 'Review ' + label,
    sign: zh ? (issue ? '签发' : '签署') + label : (issue ? 'Issue ' : 'Sign ') + label,
  }
}
