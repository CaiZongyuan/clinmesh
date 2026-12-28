import type {
  ClinicalCatalog,
  ClinicalDocumentContent,
  DoctorCompletedCaseDetail,
} from '@clinmesh/contracts/his'
import { isActiveOutpatientPrescription } from '@clinmesh/core/medication-safety'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export type CompletedDocumentFieldKey = keyof ClinicalDocumentContent

export interface CompletedDocumentFieldSpec {
  readonly fhirSection: string
  readonly femaleOnly?: boolean
  readonly key: CompletedDocumentFieldKey
  readonly labelEn: string
  readonly labelZh: string
  readonly loinc: string
  readonly required: boolean
}

export const COMPLETED_DOCUMENT_FIELDS: readonly CompletedDocumentFieldSpec[] = [
  { key: 'chiefComplaint', labelZh: '主诉', labelEn: 'Chief complaint', required: true, fhirSection: 'Composition.section[chief-complaint]', loinc: '10154-3' },
  { key: 'historyOfPresentIllness', labelZh: '现病史', labelEn: 'History of present illness', required: true, fhirSection: 'Composition.section[hpi]', loinc: '10164-2' },
  { key: 'priorMedicalHistory', labelZh: '既往史', labelEn: 'Past medical history', required: false, fhirSection: 'Composition.section[past-history]', loinc: '11348-0' },
  { key: 'familyHistory', labelZh: '家族史', labelEn: 'Family history', required: false, fhirSection: 'Composition.section[family-history]', loinc: '10157-6' },
  { key: 'allergyHistory', labelZh: '过敏史', labelEn: 'Allergy history', required: false, fhirSection: 'Composition.section[allergies]', loinc: '48765-2' },
  { key: 'menstrualHistory', labelZh: '月经史', labelEn: 'Menstrual history', required: false, fhirSection: 'Composition.section[menstrual]', loinc: '8665-2', femaleOnly: true },
  { key: 'obstetricHistory', labelZh: '孕产史', labelEn: 'Obstetric history', required: false, fhirSection: 'Composition.section[obstetric]', loinc: '10162-6', femaleOnly: true },
  { key: 'physicalExamination', labelZh: '体格检查', labelEn: 'Physical examination', required: true, fhirSection: 'Composition.section[physical-exam]', loinc: '29545-1' },
  { key: 'auxiliaryExamination', labelZh: '辅助检查', labelEn: 'Auxiliary examination', required: false, fhirSection: 'Composition.section[results]', loinc: '30954-2' },
  { key: 'assessment', labelZh: '评估', labelEn: 'Assessment', required: true, fhirSection: 'Composition.section[assessment]', loinc: '51848-0' },
  { key: 'disposition', labelZh: '处置', labelEn: 'Disposition', required: true, fhirSection: 'Composition.section[plan]', loinc: '18776-5' },
  { key: 'followUp', labelZh: '随访', labelEn: 'Follow-up', required: true, fhirSection: 'Composition.section[follow-up]', loinc: '18776-5#followup' },
]

export type CompletedClinicalDocument = DoctorCompletedCaseDetail['clinicalDocuments'][number]
export type CompletedLaboratoryRequest = DoctorCompletedCaseDetail['laboratoryRequests'][number]
export type CompletedLaboratoryReport = NonNullable<CompletedLaboratoryRequest['report']>
export type CompletedLaboratoryResult = CompletedLaboratoryReport['results'][number]
export type CompletedPrescriptionRecord = NonNullable<
  NonNullable<DoctorCompletedCaseDetail['medicationConclusion']>['prescriptions']
>[number]
export type CompletedNoMedicationRecord = NonNullable<
  NonNullable<DoctorCompletedCaseDetail['medicationConclusion']>['noMedication']
>

export type CompletedMedicationRevision =
  | {
      authoredAt: string
      isCurrent: boolean
      key: string
      kind: 'prescription'
      record: CompletedPrescriptionRecord
      versionNumber: number
    }
  | {
      authoredAt: string
      isCurrent: boolean
      key: string
      kind: 'no-medication'
      record: CompletedNoMedicationRecord
      versionNumber: number
    }

export type CompletedMedicationCohort =
  | {
      readonly authoredAt: string
      readonly batchId: string | undefined
      readonly isCurrent: boolean
      readonly key: string
      readonly kind: 'prescription-batch'
      readonly prescriptions: readonly CompletedPrescriptionRecord[]
      readonly versionNumber: number
    }
  | {
      readonly authoredAt: string
      readonly isCurrent: boolean
      readonly key: string
      readonly kind: 'no-medication'
      readonly record: CompletedNoMedicationRecord
      readonly versionNumber: number
    }

export interface CompletedMedicationHistorySummary {
  readonly activeNoMedication: CompletedNoMedicationRecord | undefined
  readonly activePrescription: CompletedPrescriptionRecord | undefined
  readonly activePrescriptions: CompletedPrescriptionRecord[]
  readonly allNoMedications: CompletedNoMedicationRecord[]
  readonly allPrescriptions: CompletedPrescriptionRecord[]
  readonly cohorts: CompletedMedicationCohort[]
  readonly hasFullHistory: boolean
  readonly latestAuthoredAt: string | undefined
  readonly revisions: CompletedMedicationRevision[]
  readonly withdrawnCount: number
}

function parseSortableTime(value: string): number {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}

export function resolveCompletedMedicationHistory(
  conclusion: DoctorCompletedCaseDetail['medicationConclusion'],
): CompletedMedicationHistorySummary {
  const prescriptions = conclusion?.prescriptions ?? []
  const noMedication = conclusion?.noMedication
  const allPrescriptions = [
    ...new Map(
      [...(conclusion?.prescriptionHistory ?? []), ...prescriptions]
        .map(item => [item.id, item]),
    ).values(),
  ]
  const allNoMedications = [
    ...new Map(
      [...(conclusion?.noMedicationHistory ?? []), ...(noMedication === undefined ? [] : [noMedication])]
        .map(item => [item.id, item]),
    ).values(),
  ]
  const activePrescriptions = prescriptions.filter(isActiveOutpatientPrescription)
  const activePrescription = activePrescriptions[0]
  const activePrescriptionIds = new Set(activePrescriptions.map(item => item.id))
  const activeNoMedication = noMedication !== undefined && noMedication.withdrawal === undefined
    ? noMedication
    : undefined

  const unsorted: Array<
    | { authoredAt: string; isCurrent: boolean; key: string; kind: 'prescription'; record: CompletedPrescriptionRecord }
    | { authoredAt: string; isCurrent: boolean; key: string; kind: 'no-medication'; record: CompletedNoMedicationRecord }
  > = [
    ...allPrescriptions.map(record => ({
      authoredAt: record.authoredAt,
      isCurrent: activePrescriptionIds.has(record.id),
      key: `prescription:${record.id}`,
      kind: 'prescription' as const,
      record,
    })),
    ...allNoMedications.map(record => ({
      authoredAt: record.authoredAt,
      isCurrent: activeNoMedication !== undefined && record.id === activeNoMedication.id,
      key: `no-medication:${record.id}`,
      kind: 'no-medication' as const,
      record,
    })),
  ]

  const sorted = unsorted.toSorted((left, right) => {
    const delta = parseSortableTime(left.authoredAt) - parseSortableTime(right.authoredAt)
    if (delta !== 0) return delta
    if (left.isCurrent !== right.isCurrent) return left.isCurrent ? 1 : -1
    return left.key.localeCompare(right.key)
  })

  const revisions: CompletedMedicationRevision[] = sorted.map((entry, index) => ({
    ...entry,
    versionNumber: index + 1,
  }))

  // 按 batchId（无 batchId 时退化为处方 id）归并同批并存处方，避免将同批拆方误算为替换版本。
  const prescriptionBatches = new Map<string, CompletedPrescriptionRecord[]>()
  for (const record of allPrescriptions) {
    const batchKey = record.batchId ?? record.id
    const bucket = prescriptionBatches.get(batchKey)
    if (bucket !== undefined) bucket.push(record)
    else prescriptionBatches.set(batchKey, [record])
  }
  const unsortedCohorts: Array<
    | {
        authoredAt: string
        batchId: string | undefined
        isCurrent: boolean
        key: string
        kind: 'prescription-batch'
        prescriptions: CompletedPrescriptionRecord[]
      }
    | {
        authoredAt: string
        isCurrent: boolean
        key: string
        kind: 'no-medication'
        record: CompletedNoMedicationRecord
      }
  > = [
    ...[...prescriptionBatches.entries()].map(([batchKey, batchRecords]) => {
      const orderedRecords = [...batchRecords].toSorted((left, right) => {
        const seqDelta = (left.batchSequence ?? Number.MAX_SAFE_INTEGER) - (right.batchSequence ?? Number.MAX_SAFE_INTEGER)
        if (seqDelta !== 0) return seqDelta
        const timeDelta = parseSortableTime(left.authoredAt) - parseSortableTime(right.authoredAt)
        return timeDelta !== 0 ? timeDelta : left.id.localeCompare(right.id)
      })
      const earliestAuthoredAt = orderedRecords.reduce(
        (earliest, current) => (parseSortableTime(current.authoredAt) < parseSortableTime(earliest) ? current.authoredAt : earliest),
        orderedRecords[0]!.authoredAt,
      )
      return {
        authoredAt: earliestAuthoredAt,
        batchId: orderedRecords[0]!.batchId,
        isCurrent: orderedRecords.some(record => activePrescriptionIds.has(record.id)),
        key: `prescription-batch:${batchKey}`,
        kind: 'prescription-batch' as const,
        prescriptions: orderedRecords,
      }
    }),
    ...allNoMedications.map(record => ({
      authoredAt: record.authoredAt,
      isCurrent: activeNoMedication !== undefined && record.id === activeNoMedication.id,
      key: `no-medication:${record.id}`,
      kind: 'no-medication' as const,
      record,
    })),
  ]
  const sortedCohorts = unsortedCohorts.toSorted((left, right) => {
    const delta = parseSortableTime(left.authoredAt) - parseSortableTime(right.authoredAt)
    if (delta !== 0) return delta
    if (left.isCurrent !== right.isCurrent) return left.isCurrent ? 1 : -1
    return left.key.localeCompare(right.key)
  })
  const cohorts: CompletedMedicationCohort[] = sortedCohorts.map((entry, index) => ({
    ...entry,
    versionNumber: index + 1,
  }))

  const withdrawnCount = allPrescriptions.filter(item => item.status === 'withdrawn').length
    + allNoMedications.filter(item => item.withdrawal !== undefined).length
  const latestAuthoredAt = activePrescriptions.reduce<string | undefined>(
    (latest, current) => (latest === undefined || parseSortableTime(current.authoredAt) > parseSortableTime(latest) ? current.authoredAt : latest),
    undefined,
  ) ?? activeNoMedication?.authoredAt
    ?? revisions.at(-1)?.authoredAt
  const hasFullHistory = conclusion?.prescriptionHistory !== undefined
    || conclusion?.noMedicationHistory !== undefined

  return {
    activeNoMedication,
    activePrescription,
    activePrescriptions,
    allNoMedications,
    allPrescriptions,
    cohorts,
    hasFullHistory,
    latestAuthoredAt,
    revisions,
    withdrawnCount,
  }
}

export const EXAMINATION_ABNORMAL_PATTERN = /压低|抬高|倒置|异常|狭窄|减弱|缺血|梗死/
export const IMAGING_ABNORMAL_PATTERN = /异常|渗出|实变|占位|结节|积液|气胸|骨折|狭窄|梗死/

export function isStructuredDocumentContent(
  content: CompletedClinicalDocument['content'],
): content is ClinicalDocumentContent {
  return !('plan' in content)
}

export function sortClinicalDocumentsLatestFirst(
  documents: readonly CompletedClinicalDocument[],
): CompletedClinicalDocument[] {
  return [...documents].toSorted((left, right) => right.revisionNumber - left.revisionNumber)
}

export function resolveCompletedLaboratoryName(
  request: CompletedLaboratoryRequest,
  catalog: ClinicalCatalog | undefined,
  locale: WorkspaceLocale,
): string {
  const zh = locale === 'zh-CN'
  return catalog?.laboratory.find(item => item.id === request.catalogItemId)?.[zh ? 'nameZh' : 'nameEn']
    ?? (zh ? request.laboratoryService?.nameZh : (request.laboratoryService?.nameEn ?? request.laboratoryService?.nameZh))
    ?? request.catalogDisplay
    ?? request.catalogItemId
    ?? (zh ? '检验项目' : 'Laboratory test')
}

export function formatCompletedLabRawValue(value: CompletedLaboratoryResult['value'], locale: WorkspaceLocale): string {
  if (typeof value === 'number') return value.toLocaleString(locale)
  if (typeof value === 'boolean') return locale === 'zh-CN' ? (value ? '阳性' : '阴性') : (value ? 'Positive' : 'Negative')
  if (typeof value === 'object' && value !== null && 'display' in value) return value.display
  return String(value)
}

export function diffIsoMinutes(startIso: string | undefined, endIso: string | undefined): number | undefined {
  if (startIso === undefined || endIso === undefined) return undefined
  const startMs = Date.parse(startIso)
  const endMs = Date.parse(endIso)
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return undefined
  return Math.round((endMs - startMs) / 60_000)
}

export interface ParsedLabRangeGeometry {
  readonly dotPct: number
  readonly lowerTickLabel: string
  readonly lowerTickPct: number
  readonly normLeftPct: number
  readonly normWidthPct: number
  readonly upperTickLabel?: string | undefined
  readonly upperTickPct?: number | undefined
}

export function parseLabReferenceRangeGeometry(
  value: CompletedLaboratoryResult['value'],
  referenceRangeText: string | undefined,
  locale: WorkspaceLocale,
): ParsedLabRangeGeometry | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || referenceRangeText === undefined) {
    return undefined
  }
  const normalized = referenceRangeText.trim().replaceAll('，', ',').replaceAll('～', '-').replaceAll('—', '-').replaceAll('–', '-').replaceAll('~', '-')
  const zh = locale === 'zh-CN'

  const betweenMatch = /(-?\d+(?:\.\d+)?)\s*-\s*(-?\d+(?:\.\d+)?)/.exec(normalized)
  if (betweenMatch !== null) {
    const min = Number(betweenMatch[1])
    const max = Number(betweenMatch[2])
    if (Number.isFinite(min) && Number.isFinite(max) && max > min) {
      const span = max - min
      const domainMin = Math.min(min - span * 0.65, value - span * 0.15)
      const domainMax = Math.max(max + span * 0.65, value + span * 0.15)
      const pct = (v: number) => ((v - domainMin) / (domainMax - domainMin)) * 100
      const normLeftPct = Math.max(0, pct(min))
      const normRightPct = Math.min(100, pct(max))
      return {
        dotPct: Math.max(4, Math.min(96, pct(value))),
        lowerTickLabel: String(min),
        lowerTickPct: Math.max(10, Math.min(44, normLeftPct)),
        normLeftPct,
        normWidthPct: Math.max(10, normRightPct - normLeftPct),
        upperTickLabel: String(max),
        upperTickPct: Math.max(56, Math.min(90, normRightPct)),
      }
    }
  }

  const upperMatch = /(?:<=|≤|<)\s*(\d+(?:\.\d+)?)/.exec(normalized)
  if (upperMatch !== null) {
    const max = Number(upperMatch[1])
    if (Number.isFinite(max) && max > 0) {
      const domainMax = Math.max(max * 3.0, value * 1.15)
      const pct = (v: number) => (v / domainMax) * 100
      const normRightPct = Math.min(82, Math.max(14, pct(max)))
      return {
        dotPct: Math.max(4, Math.min(96, pct(Math.max(0, value)))),
        lowerTickLabel: '0',
        lowerTickPct: 0,
        normLeftPct: 0,
        normWidthPct: normRightPct,
        upperTickLabel: `${zh ? '上限' : 'Max'} ${max}`,
        upperTickPct: Math.max(22, Math.min(82, normRightPct)),
      }
    }
  }

  const lowerMatch = /(?:>=|≥|>)\s*(\d+(?:\.\d+)?)/.exec(normalized)
  if (lowerMatch !== null) {
    const min = Number(lowerMatch[1])
    if (Number.isFinite(min) && min > 0) {
      const domainMin = Math.min(min * 0.35, Math.max(0, value * 0.78))
      const domainMax = Math.max(min * 2.0, value * 1.15)
      const pct = (v: number) => ((v - domainMin) / (domainMax - domainMin)) * 100
      const normLeftPct = Math.max(16, Math.min(82, pct(min)))
      return {
        dotPct: Math.max(4, Math.min(96, pct(value))),
        lowerTickLabel: `${zh ? '下限' : 'Min'} ${min}`,
        lowerTickPct: Math.max(18, Math.min(78, normLeftPct)),
        normLeftPct,
        normWidthPct: Math.max(14, 100 - normLeftPct),
      }
    }
  }

  return undefined
}

export interface AbnormalLabHighlight {
  readonly conclusion: string
  readonly requestId: string
  readonly result: CompletedLaboratoryResult
  readonly serviceName: string
}

export interface AbnormalNonLabHighlight {
  readonly detail: string
  readonly kind: 'examination' | 'imaging' | 'pathology'
  readonly kindLabel: string
  readonly requestId: string
  readonly title: string
}

export interface CompletedCaseGovernanceMetrics {
  readonly abnormalLabs: AbnormalLabHighlight[]
  readonly abnormalNonLabs: AbnormalNonLabHighlight[]
  readonly acknowledgedInvestigationCount: number
  readonly activeInvestigationCount: number
  readonly applicableFieldCount: number
  readonly cancelledInvestigationCount: number
  readonly codedDiagnosisCount: number
  readonly completenessPct: number
  readonly criticalCount: number
  readonly durationMinutes?: number | undefined
  readonly encounterStartAt?: string | undefined
  readonly filledApplicableFields: number
  readonly isLegacyDocument: boolean
  readonly medicationClosureLabel: string
  readonly medicationClosureTone: 'info' | 'secondary' | 'success' | 'warning'
  readonly requiredFilledCount: number
  readonly requiredTotalCount: number
  readonly resourceCount: number
  readonly revisedReportCount: number
  readonly revisionCount: number
  readonly standardLabBadge?: string | undefined
  readonly totalAbnormalCount: number
  readonly totalDiagnosisCount: number
  readonly totalLabResultCount: number
}

export function isNonNormalInterpretation(interpretation: string | undefined): boolean {
  return interpretation !== undefined && interpretation !== 'normal'
}

const IMPRESSION_NEGATION_PATTERN = /未见|未及|未发现|未显示|无|排除/g
const IMPRESSION_AFFIRMING_PATTERN = /见|示|呈/

/** 按分句判断印象文本是否存在未被否定词覆盖的阳性异常关键词，避免“未见明显异常/气胸”被误判为异常。 */
export function hasPositiveImpressionFinding(text: string, positivePattern: RegExp): boolean {
  const globalPositive = new RegExp(positivePattern.source, 'g')
  const sentences = text.split(/[。；;\n]/).map(s => s.trim()).filter(Boolean)
  return sentences.some(sentence =>
    sentence.split(/[，,：:]/).map(c => c.trim()).filter(Boolean).some((clause) => {
      const negations = [...clause.matchAll(IMPRESSION_NEGATION_PATTERN)]
      return [...clause.matchAll(globalPositive)].some((match) => {
        const matchIndex = match.index ?? 0
        const precedingNegation = negations.findLast(neg => (neg.index ?? 0) + neg[0].length <= matchIndex)
        if (precedingNegation === undefined) return true
        const between = clause.slice((precedingNegation.index ?? 0) + precedingNegation[0].length, matchIndex)
        return IMPRESSION_AFFIRMING_PATTERN.test(between)
      })
    }),
  )
}

export function computeCompletedCaseGovernanceMetrics(
  detail: DoctorCompletedCaseDetail,
  catalog: ClinicalCatalog | undefined,
  locale: WorkspaceLocale,
  precomputedResourceCount?: number,
): CompletedCaseGovernanceMetrics {
  const zh = locale === 'zh-CN'
  const sortedDocs = sortClinicalDocumentsLatestFirst(detail.clinicalDocuments)
  const latestDoc = sortedDocs[0]
  const isLegacyDocument = latestDoc !== undefined && !isStructuredDocumentContent(latestDoc.content)

  let applicableFieldCount = 0
  let filledApplicableFields = 0
  let requiredTotalCount = 0
  let requiredFilledCount = 0

  if (latestDoc !== undefined) {
    if (isStructuredDocumentContent(latestDoc.content)) {
      const content = latestDoc.content
      const applicable = COMPLETED_DOCUMENT_FIELDS.filter(
        field => !field.femaleOnly || detail.patient.gender === 'female',
      )
      applicableFieldCount = applicable.length
      filledApplicableFields = applicable.filter(field => (content[field.key] ?? '').trim().length > 0).length
      const required = COMPLETED_DOCUMENT_FIELDS.filter(field => field.required)
      requiredTotalCount = required.length
      requiredFilledCount = required.filter(field => (content[field.key] ?? '').trim().length > 0).length
    } else {
      applicableFieldCount = 2
      requiredTotalCount = 2
      filledApplicableFields = [latestDoc.content.assessment, latestDoc.content.plan].filter(v => v.trim().length > 0).length
      requiredFilledCount = filledApplicableFields
    }
  }

  const completenessPct = applicableFieldCount === 0
    ? 0
    : Math.round((filledApplicableFields / applicableFieldCount) * 100)

  const dxEntries = detail.diagnosis?.entries ?? []
  const codedDiagnosisCount = dxEntries.filter(entry => entry.code.trim().length > 0).length
  const standardLabBadge = detail.laboratoryRequests.find(
    request => request.laboratoryService?.standardStatus?.standard !== undefined,
  )?.laboratoryService?.standardStatus?.standard

  const allInvestigations = [
    ...detail.laboratoryRequests,
    ...detail.examinationRequests,
    ...detail.imagingRequests,
    ...detail.pathologyRequests,
  ]
  const activeInvestigations = allInvestigations.filter(request => request.status !== 'cancelled')
  const cancelledInvestigationCount = allInvestigations.length - activeInvestigations.length
  const acknowledgedInvestigationCount = activeInvestigations.filter(
    request => request.status === 'acknowledged' || request.report?.acknowledgement !== undefined,
  ).length
  const revisedReportCount = allInvestigations.filter(request => request.previousReports.length > 0).length

  const abnormalLabs: AbnormalLabHighlight[] = []
  let totalLabResultCount = 0
  let criticalCount = 0
  for (const request of detail.laboratoryRequests) {
    if (request.report === undefined) continue
    const serviceName = resolveCompletedLaboratoryName(request, catalog, locale)
    for (const result of request.report.results) {
      totalLabResultCount += 1
      if (result.critical === true) criticalCount += 1
      if (result.critical === true || isNonNormalInterpretation(result.interpretation)) {
        abnormalLabs.push({
          conclusion: request.report.conclusion,
          requestId: request.id,
          result,
          serviceName,
        })
      }
    }
  }
  abnormalLabs.sort((left, right) => Number(right.result.critical === true) - Number(left.result.critical === true))

  const abnormalNonLabs: AbnormalNonLabHighlight[] = []
  for (const request of detail.examinationRequests) {
    if (request.report === undefined) continue
    const hasAbnormal = request.report.results.some(r => isNonNormalInterpretation(r.interpretation))
      || hasPositiveImpressionFinding(request.report.impression, EXAMINATION_ABNORMAL_PATTERN)
    if (hasAbnormal) {
      abnormalNonLabs.push({
        detail: request.report.impression,
        kind: 'examination',
        kindLabel: zh ? '功能检查' : 'Functional exam',
        requestId: request.id,
        title: request.service.name,
      })
    }
  }
  for (const request of detail.imagingRequests) {
    if (request.report === undefined) continue
    const hasAbnormal = hasPositiveImpressionFinding(
      request.report.impression,
      IMAGING_ABNORMAL_PATTERN,
    )
    if (hasAbnormal) {
      abnormalNonLabs.push({
        detail: request.report.impression,
        kind: 'imaging',
        kindLabel: zh ? '放射检查' : 'Radiology',
        requestId: request.id,
        title: request.service.name,
      })
    }
  }
  for (const request of detail.pathologyRequests) {
    if (request.report === undefined) continue
    abnormalNonLabs.push({
      detail: request.report.diagnosis,
      kind: 'pathology',
      kindLabel: zh ? '病理会诊' : 'Pathology',
      requestId: request.id,
      title: request.service.name,
    })
  }

  let medicationClosureLabel = zh ? '未记录用药结论' : 'No medication record'
  let medicationClosureTone: 'info' | 'secondary' | 'success' | 'warning' = 'secondary'
  const medicationSummary = resolveCompletedMedicationHistory(detail.medicationConclusion)
  const { activeNoMedication, activePrescriptions } = medicationSummary
  const prescription = activePrescriptions[0] ?? medicationSummary.allPrescriptions.at(-1)
  if (activePrescriptions.length > 1) {
    const localActive = activePrescriptions.filter(item => item.category !== 'external')
    const allLocalDispensed = localActive.length > 0 && localActive.every(item => item.status === 'dispensed')
    const anyDispensed = localActive.some(item => item.status === 'dispensed')
    const allLocalPaidOrDispensed = localActive.length > 0 && localActive.every(item => item.status === 'paid' || item.status === 'dispensed')
    if (allLocalDispensed) {
      medicationClosureLabel = zh ? `共 ${activePrescriptions.length} 张处方 · 已发药` : `${activePrescriptions.length} Rx · Dispensed`
      medicationClosureTone = 'success'
    } else if (anyDispensed) {
      medicationClosureLabel = zh ? `共 ${activePrescriptions.length} 张处方 · 部分已发药` : `${activePrescriptions.length} Rx · Partial dispense`
      medicationClosureTone = 'info'
    } else if (allLocalPaidOrDispensed) {
      medicationClosureLabel = zh ? `共 ${activePrescriptions.length} 张处方 · 已收费` : `${activePrescriptions.length} Rx · Paid`
      medicationClosureTone = 'info'
    } else {
      medicationClosureLabel = zh ? `共 ${activePrescriptions.length} 张处方 · 已签发` : `${activePrescriptions.length} Rx · Signed`
      medicationClosureTone = 'info'
    }
  } else if (prescription !== undefined) {
    if (prescription.status === 'dispensed') {
      medicationClosureLabel = zh ? '处方已发药' : 'Dispensed'
      medicationClosureTone = 'success'
    } else if (prescription.status === 'paid') {
      medicationClosureLabel = zh ? '处方已收费' : 'Paid'
      medicationClosureTone = 'info'
    } else if (prescription.status === 'signed') {
      medicationClosureLabel = zh ? '处方已签发' : 'Signed'
      medicationClosureTone = 'info'
    } else if (prescription.status === 'returned') {
      medicationClosureLabel = zh ? '处方已退回' : 'Returned'
      medicationClosureTone = 'warning'
    } else if (prescription.status === 'withdrawn') {
      medicationClosureLabel = activeNoMedication !== undefined
        ? (zh ? '已撤回并确认无需用药' : 'Withdrawn · No med')
        : (zh ? '处方已撤回' : 'Withdrawn')
      medicationClosureTone = 'warning'
    }
  } else if (activeNoMedication !== undefined) {
    medicationClosureLabel = zh ? '确认无需用药' : 'No medication'
    medicationClosureTone = 'success'
  } else if (medicationSummary.allNoMedications.length > 0) {
    medicationClosureLabel = zh ? '无需用药已撤回' : 'No-med withdrawn'
    medicationClosureTone = 'warning'
  }

  const timestamps = [
    ...(detail.consultation?.turns.map(turn => turn.recordedAt) ?? []),
    ...detail.timeline.map(event => event.occurredAt),
    ...detail.clinicalDocuments.map(doc => doc.signedAt),
  ].map(raw => ({ ms: Date.parse(raw), raw })).filter(entry => Number.isFinite(entry.ms))
  timestamps.sort((left, right) => left.ms - right.ms)
  const encounterStartAt = timestamps[0]?.raw
  const durationMinutes = diffIsoMinutes(encounterStartAt, detail.completedAt)

  const docRevisionCount = Math.max(0, detail.clinicalDocuments.length - 1)
  const dxRevisionCount = Math.max(0, (detail.diagnosis?.revisionNumber ?? 1) - 1)
  const revisionCount = docRevisionCount + revisedReportCount + dxRevisionCount + medicationSummary.withdrawnCount

  const resourceCount = precomputedResourceCount ?? buildCompletedCaseLineageGraph(detail, catalog, locale).nodes.length

  return {
    abnormalLabs,
    abnormalNonLabs,
    acknowledgedInvestigationCount,
    activeInvestigationCount: activeInvestigations.length,
    applicableFieldCount,
    cancelledInvestigationCount,
    codedDiagnosisCount,
    completenessPct,
    criticalCount,
    durationMinutes,
    encounterStartAt,
    filledApplicableFields,
    isLegacyDocument,
    medicationClosureLabel,
    medicationClosureTone,
    requiredFilledCount,
    requiredTotalCount,
    resourceCount,
    revisedReportCount,
    revisionCount,
    standardLabBadge,
    totalAbnormalCount: abnormalLabs.length + abnormalNonLabs.length,
    totalDiagnosisCount: dxEntries.length,
    totalLabResultCount,
  }
}

/* ── FHIR R5 Lineage DAG Builder (5-Column Deterministic Layered Layout) ── */

export type LineageTone = 'destructive' | 'info' | 'muted' | 'success' | 'warning'

export interface LineageNode {
  readonly col: 0 | 1 | 2 | 3 | 4
  readonly h: number
  readonly id: string
  readonly meta: Record<string, unknown>
  readonly sub: string
  readonly title: string
  readonly tone: LineageTone
  readonly type: string
  readonly w: number
  readonly x: number
  readonly y: number
}

export interface LineageEdge {
  readonly from: string
  readonly label: string
  readonly to: string
}

export interface LineageGraph {
  readonly aliases: ReadonlyMap<string, string>
  readonly canvasWidth: number
  readonly edges: readonly LineageEdge[]
  readonly height: number
  readonly nodeMap: ReadonlyMap<string, LineageNode>
  readonly nodes: readonly LineageNode[]
}

interface RawLineageNode {
  col: 0 | 1 | 2 | 3 | 4
  id: string
  meta: Record<string, unknown>
  sub: string
  title: string
  tone: LineageTone
  type: string
}

export function buildCompletedCaseLineageGraph(
  detail: DoctorCompletedCaseDetail,
  catalog: ClinicalCatalog | undefined,
  locale: WorkspaceLocale,
): LineageGraph {
  const zh = locale === 'zh-CN'
  const rawNodes: RawLineageNode[] = []
  const rawMap = new Map<string, RawLineageNode>()
  const aliases = new Map<string, string>()
  const edges: LineageEdge[] = []

  const addNode = (node: RawLineageNode): void => {
    if (rawMap.has(node.id)) return
    rawMap.set(node.id, node)
    rawNodes.push(node)
  }
  const addEdge = (from: string, to: string, label: string): void => {
    if (!rawMap.has(from) || !rawMap.has(to) || from === to) return
    if (edges.some(edge => edge.from === from && edge.to === to)) return
    edges.push({ from, label, to })
  }

  // Col 0: Patient & Encounter Anchor
  const patRef = `Patient/${detail.patient.id}`
  const encRef = `Encounter/${detail.encounter.id}`
  addNode({
    col: 0,
    id: patRef,
    meta: {
      birthDate: detail.patient.birthDate ?? null,
      gender: detail.patient.gender ?? null,
      id: detail.patient.id,
      identifier: detail.patient.identifier,
      resourceType: 'Patient',
    },
    sub: detail.patient.identifier,
    title: detail.patient.name,
    tone: 'info',
    type: 'Patient',
  })
  addNode({
    col: 0,
    id: encRef,
    meta: {
      caseId: detail.caseId,
      completedAt: detail.completedAt,
      id: detail.encounter.id,
      resourceType: 'Encounter',
      status: detail.encounter.status,
      versionId: detail.encounter.versionId,
    },
    sub: `v${detail.encounter.versionId} · completed`,
    title: zh ? `完诊归档 · v${detail.encounter.versionId}` : `Completed · v${detail.encounter.versionId}`,
    tone: 'success',
    type: 'Encounter',
  })
  addEdge(patRef, encRef, 'subject')

  // Col 1: Consultation + Signed Clinical Documents + Provenance
  const firstTurn = detail.consultation?.turns[0]
  if (firstTurn !== undefined && detail.consultation !== undefined) {
    const turnRef = `ConsultationTurn/${firstTurn.id}`
    addNode({
      col: 1,
      id: turnRef,
      meta: {
        firstRecordedAt: firstTurn.recordedAt,
        resourceType: 'ConsultationSession',
        turnCount: detail.consultation.turns.length,
        version: detail.consultation.version,
      },
      sub: zh ? '非结构化原始采集' : 'Raw consultation capture',
      title: zh ? `诊室问诊 (${detail.consultation.turns.length} 轮)` : `Consultation (${detail.consultation.turns.length} turns)`,
      tone: 'info',
      type: 'Consultation',
    })
    addEdge(encRef, turnRef, 'capture')
  }

  const docsChron = [...detail.clinicalDocuments].toSorted((left, right) => left.revisionNumber - right.revisionNumber)
  const latestDoc = docsChron.at(-1)
  for (const doc of docsChron) {
    const compRef = `Composition/${doc.compositionId}`
    const isLatest = latestDoc?.compositionId === doc.compositionId
    addNode({
      col: 1,
      id: compRef,
      meta: {
        bundleId: doc.bundleId,
        compositionVersion: doc.compositionVersion,
        documentId: doc.documentId,
        id: doc.compositionId,
        provenanceId: doc.provenanceId,
        resourceType: 'Composition',
        revisionNumber: doc.revisionNumber,
        revisionOfCompositionId: doc.revisionOfCompositionId ?? null,
        revisionReason: doc.revisionReason ?? null,
        signedAt: doc.signedAt,
      },
      sub: doc.revisionReason !== undefined ? (zh ? '留痕修订' : 'Amended') : (zh ? '首版签署' : 'Initial sign'),
      title: zh ? `门急诊病历 v${doc.revisionNumber}` : `Clinical record v${doc.revisionNumber}`,
      tone: isLatest ? 'info' : 'muted',
      type: 'Composition',
    })
    addEdge(encRef, compRef, 'documents')
    if (firstTurn !== undefined && doc.revisionNumber === 1) {
      addEdge(`ConsultationTurn/${firstTurn.id}`, compRef, 'extractedTo')
    }
    if (doc.revisionOfCompositionId !== undefined) {
      addEdge(`Composition/${doc.revisionOfCompositionId}`, compRef, 'revisionOf')
    }
  }
  if (latestDoc !== undefined) {
    const provRef = `Provenance/${latestDoc.provenanceId}`
    addNode({
      col: 1,
      id: provRef,
      meta: {
        bundle: `Bundle/${latestDoc.bundleId}`,
        id: latestDoc.provenanceId,
        recorded: latestDoc.signedAt,
        resourceType: 'Provenance',
        target: `Composition/${latestDoc.compositionId}`,
      },
      sub: `Bundle/${latestDoc.bundleId}`,
      title: zh ? `签章溯源 · v${latestDoc.revisionNumber}` : `Signature · v${latestDoc.revisionNumber}`,
      tone: 'success',
      type: 'Provenance',
    })
    addEdge(`Composition/${latestDoc.compositionId}`, provRef, 'attestedBy')
  }

  // Col 2: Coded Conditions (ICD-10)
  const docAnchorRef = latestDoc === undefined ? encRef : `Composition/${latestDoc.compositionId}`
  for (const entry of detail.diagnosis?.entries ?? []) {
    const condRef = `Condition/${entry.conditionId}`
    addNode({
      col: 2,
      id: condRef,
      meta: {
        code: entry.code,
        confirmedAt: detail.diagnosis?.confirmedAt ?? null,
        display: entry.display,
        id: entry.conditionId,
        note: entry.note ?? null,
        resourceType: 'Condition',
        role: entry.role,
        system: entry.system,
        verificationStatus: entry.verificationStatus,
      },
      sub: `${entry.code} · ${entry.verificationStatus}`,
      title: `${entry.role === 'primary' ? '#1 ' : ''}${entry.display}`,
      tone: entry.verificationStatus === 'refuted' ? 'muted' : entry.role === 'primary' ? 'success' : 'info',
      type: 'Condition',
    })
    addEdge(docAnchorRef, condRef, 'supports')
  }

  // Col 3: Diagnostics (Lab / Exam / Imaging / Pathology)
  const primaryDx = detail.diagnosis?.entries.find(e => e.role === 'primary') ?? detail.diagnosis?.entries[0]
  const diagSourceRef = primaryDx === undefined ? docAnchorRef : `Condition/${primaryDx.conditionId}`

  for (const request of detail.laboratoryRequests) {
    const srRef = `ServiceRequest/${request.serviceRequestId}`
    const name = resolveCompletedLaboratoryName(request, catalog, locale)
    addNode({
      col: 3,
      id: srRef,
      meta: {
        authoredAt: request.authoredAt ?? null,
        id: request.serviceRequestId,
        indicationCode: request.indicationCode,
        resourceType: 'ServiceRequest',
        standard: request.laboratoryService?.standardStatus?.standard ?? null,
        status: request.status,
      },
      sub: request.status === 'cancelled'
        ? (zh ? '已取消留痕' : 'Cancelled')
        : `${request.laboratoryService?.standardStatus?.standard ?? 'Lab'} · ${request.status}`,
      title: name,
      tone: request.status === 'cancelled' ? 'muted' : 'info',
      type: 'ServiceRequest',
    })
    addEdge(diagSourceRef, srRef, 'orderedFor')

    if (request.report !== undefined) {
      const drRef = `DiagnosticReport/${request.report.diagnosticReportId}`
      const hasCrit = request.report.results.some(r => r.critical === true)
      const hasAbn = request.report.results.some(r => isNonNormalInterpretation(r.interpretation))
      addNode({
        col: 3,
        id: drRef,
        meta: {
          acknowledgement: request.report.acknowledgement ?? null,
          conclusion: request.report.conclusion,
          id: request.report.diagnosticReportId,
          issuedAt: request.report.issuedAt,
          observations: request.report.results.map(r => ({
            code: r.code,
            critical: r.critical === true,
            display: r.display,
            id: `Observation/${r.observationId}`,
            interpretation: r.interpretation ?? null,
            value: formatCompletedLabRawValue(r.value, locale),
          })),
          resourceType: 'DiagnosticReport',
          revisionNumber: request.report.revisionNumber,
          revisionOf: request.report.revisionOfDiagnosticReportId ?? null,
          revisionReason: request.report.revisionReason ?? null,
          specimen: `Specimen/${request.report.specimenId}`,
        },
        sub: `${request.report.specimenId} · ${request.report.acknowledgement !== undefined ? (zh ? '已阅' : 'Acked') : (zh ? '待阅' : 'Unread')}`,
        title: zh
          ? `检验报告 v${request.report.revisionNumber} (${request.report.results.length}项)`
          : `Lab report v${request.report.revisionNumber} (${request.report.results.length})`,
        tone: hasCrit ? 'destructive' : hasAbn ? 'warning' : 'success',
        type: 'DiagnosticReport',
      })
      addEdge(srRef, drRef, 'resultedIn')
      const reportMs = Date.parse(request.report.issuedAt)
      const latestDocMs = latestDoc === undefined ? Number.NaN : Date.parse(latestDoc.signedAt)
      if (
        latestDoc !== undefined
        && latestDoc.revisionNumber > 1
        && Number.isFinite(reportMs)
        && Number.isFinite(latestDocMs)
        && reportMs <= latestDocMs
      ) {
        addEdge(drRef, `Composition/${latestDoc.compositionId}`, 'informedRevision')
      }
    }
  }

  for (const request of detail.examinationRequests) {
    const srRef = `ServiceRequest/${request.serviceRequestId}`
    const hasAbn = request.report?.results.some(r => isNonNormalInterpretation(r.interpretation)) === true
    addNode({
      col: 3,
      id: srRef,
      meta: {
        diagnosticReportId: request.report?.diagnosticReportId ?? null,
        id: request.serviceRequestId,
        impression: request.report?.impression ?? null,
        resourceType: 'ServiceRequest',
        service: request.service.name,
        status: request.status,
      },
      sub: request.report !== undefined ? request.report.diagnosticReportId : request.status,
      title: request.service.name,
      tone: request.status === 'cancelled' ? 'muted' : hasAbn ? 'warning' : 'success',
      type: 'Examination',
    })
    addEdge(diagSourceRef, srRef, 'evaluatedBy')
  }

  for (const request of detail.imagingRequests) {
    const srRef = `ServiceRequest/${request.serviceRequestId}`
    addNode({
      col: 3,
      id: srRef,
      meta: {
        diagnosticReportId: request.report?.diagnosticReportId ?? null,
        id: request.serviceRequestId,
        impression: request.report?.impression ?? null,
        resourceType: 'ServiceRequest',
        service: request.service.name,
        status: request.status,
      },
      sub: request.report !== undefined ? request.report.diagnosticReportId : request.status,
      title: request.service.name,
      tone: request.status === 'cancelled' ? 'muted' : 'success',
      type: 'Imaging',
    })
    addEdge(diagSourceRef, srRef, 'evaluatedBy')
  }

  for (const request of detail.pathologyRequests) {
    const srRef = `ServiceRequest/${request.serviceRequestId}`
    addNode({
      col: 3,
      id: srRef,
      meta: {
        diagnosis: request.report?.diagnosis ?? null,
        diagnosticReportId: request.report?.diagnosticReportId ?? null,
        id: request.serviceRequestId,
        resourceType: 'ServiceRequest',
        service: request.service.name,
        specimenId: request.report?.specimen.specimenId ?? null,
        status: request.status,
      },
      sub: request.report !== undefined ? request.report.specimen.specimenId : request.status,
      title: request.service.name,
      tone: request.status === 'cancelled' ? 'muted' : 'success',
      type: 'Pathology',
    })
    addEdge(diagSourceRef, srRef, 'evaluatedBy')
  }

  // Col 4: Medication / No-Medication Closure
  const { allNoMedications, allPrescriptions } = resolveCompletedMedicationHistory(detail.medicationConclusion)
  const firstDrNode = rawNodes.find(n => n.col === 3 && n.type === 'DiagnosticReport')
  let activeRxRef: string | undefined
  let withdrawnRxRef: string | undefined
  for (const record of allPrescriptions) {
    const nodeRef = record.items[0] !== undefined
      ? `MedicationRequest/${record.items[0].medicationRequestId}`
      : `Prescription/${record.id}`
    aliases.set(`Prescription/${record.id}`, nodeRef)
    for (const item of record.items) {
      aliases.set(`MedicationRequest/${item.medicationRequestId}`, nodeRef)
    }
    if (record.withdrawal !== undefined) {
      aliases.set(`PrescriptionWithdrawal/${record.withdrawal.id}`, nodeRef)
    }
    if (record.status === 'withdrawn') {
      withdrawnRxRef ??= nodeRef
    } else {
      activeRxRef ??= nodeRef
    }
    addNode({
      col: 4,
      id: nodeRef,
      meta: {
        authoredAt: record.authoredAt,
        authoredByName: record.authoredByName ?? null,
        items: record.items.map(item => ({
          display: item.display,
          doseText: item.doseText,
          frequencyCode: item.frequencyCode,
          id: `MedicationRequest/${item.medicationRequestId}`,
          quantity: item.quantity,
          routeCode: item.routeCode,
        })),
        number: record.number,
        resourceType: 'MedicationRequestBundle',
        status: record.status,
        withdrawal: record.withdrawal ?? null,
      },
      sub: `${record.items.length} ${zh ? '种药品' : 'meds'} · ${record.status}`,
      title: `${zh ? '处方' : 'Rx'} ${record.number}`,
      tone: record.status === 'withdrawn' || record.status === 'returned' ? 'warning' : 'success',
      type: 'MedicationRequest',
    })
    addEdge(diagSourceRef, nodeRef, 'treats')
    if (firstDrNode !== undefined) addEdge(firstDrNode.id, nodeRef, 'informedBy')
  }

  for (const record of allNoMedications) {
    const nmRef = `NoMedicationConclusion/${record.id}`
    const isWithdrawn = record.withdrawal !== undefined
    addNode({
      col: 4,
      id: nmRef,
      meta: {
        authoredAt: record.authoredAt,
        authoredByActorId: record.authoredByActorId,
        id: record.id,
        resourceType: 'NoMedicationConclusion',
        version: record.version,
        withdrawal: record.withdrawal ?? null,
      },
      sub: isWithdrawn
        ? (zh ? '已撤回留痕' : 'Withdrawn')
        : (zh ? '显式无用药结案' : 'Explicit attestation'),
      title: isWithdrawn
        ? (zh ? '无需用药（已撤回）' : 'No medication (withdrawn)')
        : (zh ? '确认无需用药' : 'No medication'),
      tone: isWithdrawn ? 'warning' : 'success',
      type: 'Attestation',
    })
    addEdge(diagSourceRef, nmRef, 'concludedAs')
    if (!isWithdrawn && withdrawnRxRef !== undefined) {
      addEdge(withdrawnRxRef, nmRef, 'replacedBy')
    } else if (isWithdrawn && activeRxRef !== undefined) {
      addEdge(nmRef, activeRxRef, 'replacedBy')
    }
  }

  for (const event of detail.timeline) {
    const sourceRef = aliases.get(event.reference) ?? event.reference
    for (const related of event.relatedReferences) {
      const targetRef = aliases.get(related) ?? related
      const a = rawMap.get(sourceRef)
      const b = rawMap.get(targetRef)
      if (a !== undefined && b !== undefined) {
        const alreadyLinked = edges.some(
          edge => (edge.from === sourceRef && edge.to === targetRef)
            || (edge.from === targetRef && edge.to === sourceRef),
        )
        if (alreadyLinked) continue
        if (a.col <= b.col) addEdge(sourceRef, targetRef, 'linked')
        else addEdge(targetRef, sourceRef, 'linked')
      }
    }
  }

  const colWidth = 160
  const colGap = 60
  const nodeH = 64
  const rowGap = 36
  const topOffset = 58
  const padX = 16
  const buckets: [RawLineageNode[], RawLineageNode[], RawLineageNode[], RawLineageNode[], RawLineageNode[]] = [[], [], [], [], []]
  for (const node of rawNodes) {
    buckets[node.col].push(node)
  }

  let maxNodeBottom = 340
  const nodes: LineageNode[] = []
  const nodeMap = new Map<string, LineageNode>()
  buckets.forEach((bucket, colIdx) => {
    bucket.forEach((raw, rowIdx) => {
      const positioned: LineageNode = {
        ...raw,
        h: nodeH,
        w: colWidth,
        x: padX + colIdx * (colWidth + colGap),
        y: topOffset + rowIdx * (nodeH + rowGap),
      }
      nodes.push(positioned)
      nodeMap.set(positioned.id, positioned)
      maxNodeBottom = Math.max(maxNodeBottom, positioned.y + nodeH)
    })
  })

  const hasFeedbackEdge = edges.some(edge => {
    const src = nodeMap.get(edge.from)
    const dst = nodeMap.get(edge.to)
    return src !== undefined && dst !== undefined && src.col > dst.col
  })

  return {
    aliases,
    canvasWidth: padX * 2 + colWidth * 5 + colGap * 4,
    edges,
    height: maxNodeBottom + (hasFeedbackEdge ? 68 : 34),
    nodeMap,
    nodes,
  }
}

/* ── SQL on FHIR v2 Projection (Aligned with data/view-definitions/*.view.json) ── */

export type SqlOnFhirViewName =
  | 'clinical_observations'
  | 'clinical_conditions'
  | 'clinical_encounters'
  | 'patient_demographics'

export interface SqlOnFhirProjection {
  readonly columns: readonly string[]
  readonly resource: string
  readonly rows: readonly (readonly string[])[]
  readonly viewDefinitionId: string
}

export function projectCompletedCaseSqlOnFhir(
  detail: DoctorCompletedCaseDetail,
  viewName: SqlOnFhirViewName,
  locale: WorkspaceLocale,
): SqlOnFhirProjection {
  const namespace = 'urn:clinmesh:operational:outpatient'
  if (viewName === 'patient_demographics') {
    const family = detail.patient.name.slice(0, 1)
    const given = detail.patient.name.slice(1)
    return {
      columns: ['patient_id', 'family_name', 'given_name', 'display_name', 'gender', 'birth_date', 'source_namespace'],
      resource: 'Patient',
      rows: [[
        detail.patient.id,
        family || '—',
        given || '—',
        detail.patient.name,
        detail.patient.gender ?? 'unknown',
        detail.patient.birthDate ?? '—',
        namespace,
      ]],
      viewDefinitionId: 'clinmesh-patient-demographics-v1',
    }
  }

  if (viewName === 'clinical_encounters') {
    const latestDoc = sortClinicalDocumentsLatestFirst(detail.clinicalDocuments)[0]
    const reasonText = latestDoc === undefined
      ? (detail.diagnosis?.entries[0]?.display ?? '—')
      : isStructuredDocumentContent(latestDoc.content)
        ? latestDoc.content.chiefComplaint
        : latestDoc.content.assessment
    const firstTimestamp = detail.consultation?.turns[0]?.recordedAt
      ?? detail.timeline[0]?.occurredAt
      ?? detail.completedAt
    return {
      columns: ['encounter_id', 'patient_id', 'status', 'class_code', 'period_start', 'period_end', 'reason_text', 'source_namespace'],
      resource: 'Encounter',
      rows: [[
        detail.encounter.id,
        detail.patient.id,
        detail.encounter.status,
        'AMB',
        firstTimestamp,
        detail.completedAt,
        reasonText,
        namespace,
      ]],
      viewDefinitionId: 'clinmesh-clinical-encounters-v1',
    }
  }

  if (viewName === 'clinical_conditions') {
    return {
      columns: ['condition_id', 'patient_id', 'encounter_id', 'clinical_status', 'code_system', 'code', 'display', 'recorded_date', 'source_namespace'],
      resource: 'Condition',
      rows: (detail.diagnosis?.entries ?? []).map(entry => [
        entry.conditionId,
        detail.patient.id,
        detail.encounter.id,
        entry.verificationStatus === 'refuted' ? 'inactive' : 'active',
        entry.system,
        entry.code,
        entry.display,
        detail.diagnosis?.confirmedAt ?? detail.completedAt,
        namespace,
      ]),
      viewDefinitionId: 'clinmesh-clinical-conditions-v1',
    }
  }

  const rows: string[][] = []
  for (const request of detail.laboratoryRequests) {
    if (request.report === undefined) continue
    for (const result of request.report.results) {
      rows.push([
        result.observationId,
        detail.patient.id,
        detail.encounter.id,
        request.report.status,
        'http://loinc.org',
        result.code,
        result.display,
        typeof result.value === 'number' ? String(result.value) : '—',
        result.unit?.display ?? '—',
        typeof result.value === 'number'
          ? '—'
          : formatCompletedLabRawValue(result.value, locale),
        request.report.issuedAt,
        namespace,
      ])
    }
  }
  return {
    columns: ['observation_id', 'patient_id', 'encounter_id', 'status', 'code_system', 'code', 'display', 'value_quantity', 'value_unit', 'value_string', 'effective_datetime', 'source_namespace'],
    resource: 'Observation',
    rows,
    viewDefinitionId: 'clinmesh-clinical-observations-v1',
  }
}

export function buildCompletedCaseSnapshot(
  detail: DoctorCompletedCaseDetail,
  metrics: CompletedCaseGovernanceMetrics,
): Record<string, unknown> {
  const latestDoc = sortClinicalDocumentsLatestFirst(detail.clinicalDocuments)[0]
  return {
    schema: 'clinmesh.completed-encounter.v1',
    fhirVersion: '5.0.0',
    caseId: detail.caseId,
    completedAt: detail.completedAt,
    encounter: detail.encounter,
    patient: {
      birthDate: detail.patient.birthDate ?? null,
      gender: detail.patient.gender ?? null,
      id: detail.patient.id,
      identifier: detail.patient.identifier,
    },
    governancePosture: {
      completenessPct: metrics.completenessPct,
      filledFields: `${metrics.filledApplicableFields}/${metrics.applicableFieldCount}`,
      codedDiagnoses: `${metrics.codedDiagnosisCount}/${metrics.totalDiagnosisCount}`,
      standardLaboratory: metrics.standardLabBadge ?? null,
      reportsAcknowledged: `${metrics.acknowledgedInvestigationCount}/${metrics.activeInvestigationCount}`,
      medicationClosure: metrics.medicationClosureLabel,
      fhirResourceCount: metrics.resourceCount,
      auditRevisions: metrics.revisionCount,
    },
    activeDocument: latestDoc === undefined ? null : {
      bundleId: latestDoc.bundleId,
      compositionId: latestDoc.compositionId,
      provenanceId: latestDoc.provenanceId,
      revisionNumber: latestDoc.revisionNumber,
      signedAt: latestDoc.signedAt,
    },
    sqlOnFhirViews: [
      'patient_demographics',
      'clinical_encounters',
      'clinical_conditions',
      'clinical_observations',
    ],
  }
}
