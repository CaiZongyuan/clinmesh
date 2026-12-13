import {
  clinicalNoteGroupPayloadSchema,
  diagnosisSetGroupPayloadSchema,
  investigationBatchGroupPayloadSchema,
  medicationConclusionGroupPayloadSchema,
  prescriptionSheetGroupPayloadSchema,
  type ChangesetSignPreviewIssue,
  type ClinicalChangesetGroupView,
} from '@clinmesh/contracts/clinical-proposal'

// undefined 表示加载中，null 表示查询失败或目录缺项。
export type SignItemName = (group: ClinicalChangesetGroupView, id: string) => string | null | undefined

function brief(text: string | undefined) {
  const value = text?.trim()
  if (!value) return []
  return [{ rowId: '', unresolved: false, text: value.length > 60 ? value.slice(0, 60) + '…' : value }]
}

export function outpatientSignFacts(group: ClinicalChangesetGroupView, zh: boolean, getItemName?: SignItemName) {
  const named = (rowId: string, id: string, prefix = '', suffix = '') => {
    const value = getItemName ? getItemName(group, id) : null
    const name = value?.trim()
    const fallback = value === undefined
      ? (zh ? '正在加载名称' : 'Loading name')
      : (zh ? '名称不可用，请返回重试' : 'Name unavailable, go back and retry')
    return { rowId, unresolved: !name, text: prefix + (name || fallback) + suffix }
  }
  const { payload } = group
  switch (group.groupKind) {
    case 'prescription-sheet':
      return (prescriptionSheetGroupPayloadSchema.safeParse(payload).data?.items ?? []).map(item =>
        named(item.rowId, item.catalogItemId, '', ` · ${item.doseText}`))
    case 'investigation-batch':
      return (investigationBatchGroupPayloadSchema.safeParse(payload).data?.items ?? []).map(item =>
        named(item.rowId, 'serviceId' in item ? item.serviceId : item.catalogItemId))
    case 'diagnosis-set':
      return (diagnosisSetGroupPayloadSchema.safeParse(payload).data?.items ?? []).map(item =>
        named(item.rowId, item.catalogItemId, `${item.role === 'primary' ? (zh ? '主诊断' : 'Primary') : (zh ? '次诊断' : 'Secondary')} · `))
    case 'clinical-note': {
      const note = clinicalNoteGroupPayloadSchema.safeParse(payload).data
      const measurement = note?.physicalExamMeasurements?.[0]
      return brief([
        note?.chiefComplaint, note?.presentIllness, note?.assessment, note?.disposition,
        note?.pastHistory, note?.allergyHistory, note?.familyHistory, note?.menstrualHistory,
        note?.obstetricHistory, note?.physicalExamination, note?.auxiliaryExamination, note?.followUp,
        measurement && `${measurement.label ?? measurement.code} ${measurement.value} ${measurement.unit}`,
      ].find(value => value?.trim()))
    }
    case 'medication-conclusion':
      return brief(medicationConclusionGroupPayloadSchema.safeParse(payload).data?.reason)
    default:
      return []
  }
}

export function locateSignIssues(facts: ReturnType<typeof outpatientSignFacts>, issues: readonly ChangesetSignPreviewIssue[]) {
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
